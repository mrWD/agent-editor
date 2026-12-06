//! The traces of the requests the editor sends: taken in, kept for a while, and read back.
//!
//! A request sent from the API view carries a `traceparent` header with a
//! number the editor made up. A service that runs with OpenTelemetry's
//! instrumentation takes that number as the trace of everything it does for
//! the request, and posts what it did to the address it was started with.
//! That address is the core's own, under the task's name (see [`address`]).
//!
//! Only the traces the editor asked for are kept: a service that is being
//! used by a page as well sends a trace for every request of the page, and
//! none of those are wanted. What is kept is kept in memory, for the last
//! requests of each task, and is gone with the core.
//!
//! The service sends a moment after it answers, in batches, so the trace of a
//! request is waited for (see [`wait`]), not read at once.

use super::breakdown::{self, Breakdown};
use super::otlp::{self, Span};
use anyhow::{Result, bail};
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::{Duration, Instant};

/// How many requests of a task have their traces kept. The oldest is forgotten first.
const MOST_TRACES: usize = 200;
/// How many spans one request may have. A request with more is its own finding, and the rest add nothing.
const MOST_SPANS: usize = 20_000;
/// The longest body of traces that is read, packed or not.
pub const MAX_BODY: usize = 32 * 1024 * 1024;

#[derive(Default)]
struct OfTask {
    /// The traces the editor asked for, the oldest first.
    asked: VecDeque<String>,
    spans: HashMap<String, Vec<Span>>,
    /// How many things the answer to the request of a trace held, where the editor read it.
    answered: HashMap<String, u64>,
    /// When the service of this task last sent anything at all: it is instrumented, then.
    heard: Option<Instant>,
}

#[derive(Default)]
struct Kept {
    tasks: Mutex<HashMap<String, OfTask>>,
    /// Told whenever spans come in, for those who wait for a trace.
    came: Condvar,
}

static KEPT: LazyLock<Kept> = LazyLock::new(Kept::default);

/// Where a task's service sends its traces: what `OTEL_EXPORTER_OTLP_ENDPOINT` is set to.
/// The exporter adds `/v1/traces` itself.
pub fn address(base: &str, task_id: &str) -> String {
    format!("{base}/otlp/{task_id}")
}

/// A new trace for a request of a task, and the header that carries it. From now on the spans
/// of that trace are kept when they come.
pub fn begin(task_id: &str) -> (String, String) {
    let trace = uuid::Uuid::new_v4().simple().to_string();
    // The span the service's own spans hang under: the editor's sending, which is no span of anybody's.
    let parent = &uuid::Uuid::new_v4().simple().to_string()[..16];
    let mut tasks = KEPT.tasks.lock().unwrap();
    let of_task = tasks.entry(task_id.to_string()).or_default();
    of_task.asked.push_back(trace.clone());
    while of_task.asked.len() > MOST_TRACES {
        if let Some(old) = of_task.asked.pop_front() {
            of_task.spans.remove(&old);
            of_task.answered.remove(&old);
        }
    }
    // "01": sampled. A service that samples by its parent then records the whole request.
    let header = format!("00-{trace}-{parent}-01");
    (trace, header)
}

/// Notes how many things the answer to the request of a trace held (see `breakdown::things`):
/// the rows the service read for it are then set against that. Only for a trace that was asked for.
pub fn answered(task_id: &str, trace: &str, things: u64) {
    let mut tasks = KEPT.tasks.lock().unwrap();
    if let Some(of_task) = tasks.get_mut(task_id).filter(|of_task| of_task.asked.iter().any(|asked| asked == trace)) {
        of_task.answered.insert(trace.to_string(), things);
    }
}

/// Whether the service of a task has sent traces lately: a trace is then worth waiting for.
pub fn heard(task_id: &str, within: Duration) -> bool {
    let tasks = KEPT.tasks.lock().unwrap();
    tasks.get(task_id).and_then(|of_task| of_task.heard).is_some_and(|at| at.elapsed() <= within)
}

/// Unpacks a body that came packed, up to the most that is read.
fn unpacked(body: &[u8], encoding: &str) -> Result<Vec<u8>> {
    match encoding.trim().to_ascii_lowercase().as_str() {
        "" | "identity" => Ok(body.to_vec()),
        "gzip" => {
            let mut out = Vec::new();
            flate2::read::GzDecoder::new(body).take(MAX_BODY as u64 + 1).read_to_end(&mut out)?;
            if out.len() > MAX_BODY {
                bail!("The traces are too long to read");
            }
            Ok(out)
        }
        other => bail!("Traces packed as {other} are not read. Send them as they are, or as gzip."),
    }
}

/// Takes in what a service posted to `/v1/traces`. Gives how many spans were kept.
pub fn take_in(task_id: &str, body: &[u8], content_type: &str, encoding: &str) -> Result<usize> {
    let body = unpacked(body, encoding)?;
    let spans = match content_type.to_ascii_lowercase().contains("json") {
        true => otlp::from_json(&body)?,
        false => otlp::from_protobuf(&body)?,
    };
    let mut kept = 0;
    {
        let mut tasks = KEPT.tasks.lock().unwrap();
        let of_task = tasks.entry(task_id.to_string()).or_default();
        of_task.heard = Some(Instant::now());
        for span in spans {
            if !of_task.asked.contains(&span.trace) {
                continue;
            }
            let of_trace = of_task.spans.entry(span.trace.clone()).or_default();
            if of_trace.len() < MOST_SPANS {
                of_trace.push(span);
                kept += 1;
            }
        }
    }
    KEPT.came.notify_all();
    Ok(kept)
}

/// The breakdown of one request, waited for at most this long. `None` when the span of the
/// request itself did not come in that time: the service is not instrumented, or does not send here.
pub fn wait(task_id: &str, trace: &str, patience: Duration) -> Option<Breakdown> {
    let until = Instant::now() + patience;
    let mut tasks = KEPT.tasks.lock().unwrap();
    loop {
        let found = tasks.get(task_id).and_then(|of_task| {
            let answered = of_task.answered.get(trace).copied();
            breakdown::of_answered(of_task.spans.get(trace)?, trace, answered)
        });
        if found.is_some() {
            return found;
        }
        let left = until.checked_duration_since(Instant::now())?;
        tasks = KEPT.came.wait_timeout(tasks, left).unwrap().0;
    }
}

/// Forgets everything kept for a task.
pub fn forget(task_id: &str) {
    KEPT.tasks.lock().unwrap().remove(task_id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// One span of a trace as a service posts it in JSON.
    fn posted(trace: &str, kind: u8, id: &str, parent: &str, from: u64, to: u64) -> Vec<u8> {
        json!({ "resourceSpans": [{ "scopeSpans": [{ "spans": [{
            "traceId": trace, "spanId": id, "parentSpanId": parent, "name": "GET /orders", "kind": kind,
            "startTimeUnixNano": (from * 1_000_000).to_string(), "endTimeUnixNano": (to * 1_000_000).to_string(),
            "attributes": [{ "key": "db.system", "value": { "stringValue": "sqlite" } }]
        }] }] }] })
        .to_string()
        .into_bytes()
    }

    #[test]
    fn only_the_traces_the_editor_asked_for_are_kept_and_a_trace_is_waited_for() {
        let task = "traces-test-kept";
        let (trace, header) = begin(task);
        let parts: Vec<&str> = header.split('-').collect();
        assert_eq!((parts[0], parts[1], parts[2].len(), parts[3]), ("00", trace.as_str(), 16, "01"));
        assert!(!heard(task, Duration::from_secs(60)));

        // A trace nobody asked for is dropped, but the service has been heard from.
        let stray = posted("ffffffffffffffffffffffffffffffff", 2, "aa", "", 0, 5);
        assert_eq!(take_in(task, &stray, "application/json", "").unwrap(), 0);
        assert!(heard(task, Duration::from_secs(60)));
        assert_eq!(wait(task, &trace, Duration::from_millis(30)), None);

        // The query of the request comes first: there is no breakdown yet. Then the request itself.
        take_in(task, &posted(&trace, 3, "bb", "aa", 1, 3), "application/json", "").unwrap();
        assert_eq!(wait(task, &trace, Duration::from_millis(30)), None);
        let waiting = {
            let trace = trace.clone();
            std::thread::spawn(move || wait("traces-test-kept", &trace, Duration::from_secs(5)))
        };
        std::thread::sleep(Duration::from_millis(50));
        take_in(task, &posted(&trace, 2, "aa", parts[2], 0, 10), "application/json; charset=utf-8", "").unwrap();
        let found = waiting.join().unwrap().expect("the one who waits is told when it comes");
        assert_eq!((found.total, found.sql, found.own), (10.0, 2.0, 8.0));

        forget(task);
        assert_eq!(wait(task, &trace, Duration::from_millis(10)), None);
    }

    #[test]
    fn a_packed_body_is_unpacked_and_another_packing_is_refused() {
        use std::io::Write;
        let task = "traces-test-packed";
        let (trace, _) = begin(task);
        let mut packer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        packer.write_all(&posted(&trace, 2, "aa", "", 0, 4)).unwrap();
        assert_eq!(take_in(task, &packer.finish().unwrap(), "application/json", "gzip").unwrap(), 1);
        let error = take_in(task, b"x", "application/json", "br").unwrap_err().to_string();
        assert!(error.contains("packed as br"), "{error}");
        // What is not a trace at all is refused, not kept.
        assert!(take_in(task, b"{", "application/json", "").is_err());
        assert!(take_in(task, &[0xff, 0xff, 0xff], "application/x-protobuf", "").is_err());
        forget(task);
    }

    #[test]
    fn the_oldest_traces_of_a_task_are_forgotten_first() {
        let task = "traces-test-oldest";
        let (first, _) = begin(task);
        take_in(task, &posted(&first, 2, "aa", "", 0, 4), "application/json", "").unwrap();
        assert!(wait(task, &first, Duration::from_millis(10)).is_some());
        for _ in 0..MOST_TRACES {
            begin(task);
        }
        assert_eq!(wait(task, &first, Duration::from_millis(10)), None);
        forget(task);
    }
}
