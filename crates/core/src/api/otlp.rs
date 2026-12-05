//! Traces as a service sends them: OTLP over HTTP, as protobuf or as JSON.
//!
//! A service started with OpenTelemetry's instrumentation says what it did for
//! a request: every query it sent to its database, every call it made to
//! another service, each with the time it took. It posts that to
//! `/v1/traces`, in the encoding its SDK prefers: protobuf from most, JSON
//! from some.
//!
//! Only a handful of fields are wanted here, so the protobuf is read by hand:
//! a message is a run of fields, each a number and a value, and a field that
//! is not wanted is stepped over. That is the whole of the format, and it
//! saves a schema compiler in the build. The numbers of the fields are those
//! of `opentelemetry/proto/trace/v1/trace.proto`.

use anyhow::{Result, anyhow, bail};
use serde_json::Value;
use std::collections::BTreeMap;

/// What a span stands for, as its sender says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Work inside the service.
    Internal,
    /// A request the service took in.
    Server,
    /// A request the service sent out: to a database, to another service.
    Client,
    Other,
}

impl Kind {
    fn of(number: u64) -> Kind {
        match number {
            1 => Kind::Internal,
            2 => Kind::Server,
            3 => Kind::Client,
            _ => Kind::Other,
        }
    }

    /// The JSON encoding has the number, or the name of the number.
    fn named(value: &Value) -> Kind {
        match value {
            Value::Number(number) => Kind::of(number.as_u64().unwrap_or(0)),
            Value::String(name) => match name.as_str() {
                "SPAN_KIND_INTERNAL" => Kind::Internal,
                "SPAN_KIND_SERVER" => Kind::Server,
                "SPAN_KIND_CLIENT" => Kind::Client,
                other => Kind::of(other.parse().unwrap_or(0)),
            },
            _ => Kind::Other,
        }
    }
}

/// One piece of what a service did for a request.
#[derive(Debug, Clone, PartialEq)]
pub struct Span {
    /// The request it belongs to, in hex: the same for every span of one request.
    pub trace: String,
    pub id: String,
    /// The span it happened inside. Empty for the first one of a trace.
    pub parent: String,
    pub name: String,
    pub kind: Kind,
    /// When it began and ended, in nanoseconds since 1970.
    pub start: u64,
    pub end: u64,
    /// What is said about it, such as `db.statement`. Every value as text.
    pub attributes: BTreeMap<String, String>,
    /// The sender marked it as failed.
    pub failed: bool,
    /// What made the span, such as `opentelemetry.instrumentation.sqlalchemy`.
    pub scope: String,
}

// ----- protobuf -----

/// One value of a message, as it lies on the wire.
enum Wire<'a> {
    Varint(u64),
    Fixed64(u64),
    /// Four bytes of a number: no field that is read here is one.
    Fixed32,
    Bytes(&'a [u8]),
}

/// Reads the fields of one message, one after another.
struct Fields<'a> {
    bytes: &'a [u8],
}

impl<'a> Fields<'a> {
    fn of(bytes: &'a [u8]) -> Fields<'a> {
        Fields { bytes }
    }

    fn take(&mut self, count: usize) -> Result<&'a [u8]> {
        if count > self.bytes.len() {
            bail!("The trace breaks off in the middle of a field");
        }
        let (taken, rest) = self.bytes.split_at(count);
        self.bytes = rest;
        Ok(taken)
    }

    fn varint(&mut self) -> Result<u64> {
        let mut value = 0u64;
        for shift in (0..64).step_by(7) {
            let byte = self.take(1)?[0];
            value |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        bail!("A number of the trace is longer than a number can be")
    }

    /// The next field: its number and its value. `None` at the end of the message.
    fn next(&mut self) -> Result<Option<(u64, Wire<'a>)>> {
        if self.bytes.is_empty() {
            return Ok(None);
        }
        let key = self.varint()?;
        let value = match key & 7 {
            0 => Wire::Varint(self.varint()?),
            1 => Wire::Fixed64(u64::from_le_bytes(self.take(8)?.try_into().expect("eight bytes"))),
            2 => {
                let count = self.varint()?;
                Wire::Bytes(
                    self.take(usize::try_from(count).map_err(|_| anyhow!("A field of the trace is too long"))?)?,
                )
            }
            5 => {
                self.take(4)?;
                Wire::Fixed32
            }
            other => bail!("The trace has a field of a kind that is not read: {other}"),
        };
        Ok(Some((key >> 3, value)))
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn utf8(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// An `AnyValue`, as text. A list or a map is not wanted and reads as nothing.
fn any_value(bytes: &[u8]) -> Result<Option<String>> {
    let mut fields = Fields::of(bytes);
    let mut read = None;
    while let Some((number, value)) = fields.next()? {
        read = match (number, value) {
            (1, Wire::Bytes(text)) => Some(utf8(text)),
            (2, Wire::Varint(flag)) => Some((flag != 0).to_string()),
            // An int64 is written as the unsigned number of the same bits.
            (3, Wire::Varint(whole)) => Some((whole as i64).to_string()),
            (4, Wire::Fixed64(bits)) => Some(f64::from_bits(bits).to_string()),
            _ => read,
        };
    }
    Ok(read)
}

/// A `KeyValue`: one thing said about a span.
fn key_value(bytes: &[u8]) -> Result<Option<(String, String)>> {
    let mut fields = Fields::of(bytes);
    let (mut key, mut said) = (String::new(), None);
    while let Some((number, value)) = fields.next()? {
        match (number, value) {
            (1, Wire::Bytes(text)) => key = utf8(text),
            (2, Wire::Bytes(inner)) => said = any_value(inner)?,
            _ => {}
        }
    }
    Ok(said.map(|said| (key, said)))
}

fn span(bytes: &[u8], scope: &str) -> Result<Span> {
    let mut fields = Fields::of(bytes);
    let mut span = Span {
        trace: String::new(),
        id: String::new(),
        parent: String::new(),
        name: String::new(),
        kind: Kind::Other,
        start: 0,
        end: 0,
        attributes: BTreeMap::new(),
        failed: false,
        scope: scope.to_string(),
    };
    while let Some((number, value)) = fields.next()? {
        match (number, value) {
            (1, Wire::Bytes(id)) => span.trace = hex(id),
            (2, Wire::Bytes(id)) => span.id = hex(id),
            (4, Wire::Bytes(id)) => span.parent = hex(id),
            (5, Wire::Bytes(name)) => span.name = utf8(name),
            (6, Wire::Varint(kind)) => span.kind = Kind::of(kind),
            (7, Wire::Fixed64(at)) => span.start = at,
            (8, Wire::Fixed64(at)) => span.end = at,
            (9, Wire::Bytes(inner)) => {
                if let Some((key, said)) = key_value(inner)? {
                    span.attributes.insert(key, said);
                }
            }
            // The status: its code is 2 when the span failed.
            (15, Wire::Bytes(inner)) => {
                let mut status = Fields::of(inner);
                while let Some((number, value)) = status.next()? {
                    if let (3, Wire::Varint(code)) = (number, value) {
                        span.failed = code == 2;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(span)
}

/// The spans of an `ExportTraceServiceRequest` written as protobuf.
pub fn from_protobuf(bytes: &[u8]) -> Result<Vec<Span>> {
    let mut spans = Vec::new();
    let mut request = Fields::of(bytes);
    while let Some((number, value)) = request.next()? {
        // resource_spans
        let (1, Wire::Bytes(of_resource)) = (number, value) else { continue };
        let mut resource = Fields::of(of_resource);
        while let Some((number, value)) = resource.next()? {
            // scope_spans
            let (2, Wire::Bytes(of_scope)) = (number, value) else { continue };
            // The scope stands before its spans, but nothing says it must: it is looked for first.
            let mut name = String::new();
            let mut scope = Fields::of(of_scope);
            while let Some((number, value)) = scope.next()? {
                let (1, Wire::Bytes(inner)) = (number, value) else { continue };
                let mut inner = Fields::of(inner);
                while let Some((number, value)) = inner.next()? {
                    if let (1, Wire::Bytes(text)) = (number, value) {
                        name = utf8(text);
                    }
                }
            }
            let mut scope = Fields::of(of_scope);
            while let Some((number, value)) = scope.next()? {
                if let (2, Wire::Bytes(one)) = (number, value) {
                    spans.push(span(one, &name)?);
                }
            }
        }
    }
    Ok(spans)
}

// ----- JSON -----

/// A number the JSON encoding may write as a number or as text: 64 bits do not fit a JSON number.
fn number(value: &Value) -> u64 {
    match value {
        Value::Number(number) => number.as_u64().unwrap_or(0),
        Value::String(text) => text.parse().unwrap_or(0),
        _ => 0,
    }
}

fn text_of(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_string()
}

/// An `AnyValue` of the JSON encoding, as text.
fn json_value(value: &Value) -> Option<String> {
    let one = |name: &str| value.get(name);
    if let Some(text) = one("stringValue").and_then(Value::as_str) {
        return Some(text.to_string());
    }
    if let Some(flag) = one("boolValue").and_then(Value::as_bool) {
        return Some(flag.to_string());
    }
    if let Some(whole) = one("intValue") {
        return Some(match whole {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        });
    }
    one("doubleValue").map(|number| number.to_string())
}

/// The spans of an `ExportTraceServiceRequest` written as JSON.
pub fn from_json(bytes: &[u8]) -> Result<Vec<Span>> {
    let request: Value = serde_json::from_slice(bytes).map_err(|error| anyhow!("The trace is not JSON: {error}"))?;
    let list = |value: &Value, name: &str| value.get(name).and_then(Value::as_array).cloned().unwrap_or_default();
    let mut spans = Vec::new();
    for resource in list(&request, "resourceSpans") {
        for scope in list(&resource, "scopeSpans") {
            let name = scope.pointer("/scope/name").map(text_of).unwrap_or_default();
            for one in list(&scope, "spans") {
                let attributes = list(&one, "attributes")
                    .iter()
                    .filter_map(|pair| Some((pair.get("key")?.as_str()?.to_string(), json_value(pair.get("value")?)?)))
                    .collect();
                let code = one.pointer("/status/code").cloned().unwrap_or(Value::Null);
                spans.push(Span {
                    trace: text_of(&one["traceId"]).to_ascii_lowercase(),
                    id: text_of(&one["spanId"]).to_ascii_lowercase(),
                    parent: text_of(&one["parentSpanId"]).to_ascii_lowercase(),
                    name: text_of(&one["name"]),
                    kind: Kind::named(&one["kind"]),
                    start: number(&one["startTimeUnixNano"]),
                    end: number(&one["endTimeUnixNano"]),
                    attributes,
                    failed: code == 2 || code == "STATUS_CODE_ERROR",
                    scope: name.clone(),
                });
            }
        }
    }
    Ok(spans)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a FastAPI service with SQLAlchemy and httpx sent for one request, as it came:
    /// `opentelemetry-instrument` of the Python SDK 1.46, over HTTP as protobuf. The request
    /// read a list, then one row at a time five times, and called two addresses.
    const REAL: &[u8] = include_bytes!("../../tests/fixtures/otlp-orders.bin");
    const TRACE: &str = "0af7651916cd43dd8448eb211c80319c";

    #[test]
    fn what_a_real_service_sends_is_read() {
        let spans = from_protobuf(REAL).unwrap();
        assert!(spans.iter().all(|span| span.trace == TRACE), "every span is of the request that was sent");
        assert!(spans.iter().all(|span| span.id.len() == 16 && span.end >= span.start));

        // The request itself, under the span the editor made up.
        let request = spans.iter().find(|span| span.name == "GET /orders" && span.kind == Kind::Server).unwrap();
        assert_eq!(request.parent, "b7ad6b7169203331");
        assert_eq!(request.attributes.get("http.route").map(String::as_str), Some("/orders"));
        assert_eq!(
            request.attributes.get("http.status_code").map(String::as_str),
            Some("200"),
            "a number reads as text"
        );
        assert!(request.scope.ends_with("fastapi"));

        // The queries: their text without the values, which is how the instrumentation gives it.
        let queries: Vec<&Span> = spans.iter().filter(|span| span.attributes.contains_key("db.statement")).collect();
        assert_eq!(queries.len(), 6);
        assert!(queries.iter().all(|span| span.kind == Kind::Client && span.parent == request.id));
        let one_row =
            queries.iter().filter(|span| span.attributes["db.statement"] == "select sku from orders where id = ?");
        assert_eq!(one_row.count(), 5);
        assert!(queries.iter().all(|span| !span.attributes.contains_key("db.response.returned_rows")));

        // The calls to another service, with what each was answered.
        let calls: Vec<&Span> = spans.iter().filter(|span| span.scope.ends_with("httpx")).collect();
        let statuses: Vec<&str> = calls.iter().map(|span| span.attributes["http.status_code"].as_str()).collect();
        assert_eq!(statuses, ["200", "404"]);
        assert!(calls[1].attributes["http.url"].ends_with("/nope"));
    }

    #[test]
    fn a_trace_that_breaks_off_is_refused_in_words() {
        let error = from_protobuf(&REAL[..REAL.len() / 2 + 1]).unwrap_err().to_string();
        assert!(error.contains("breaks off"), "{error}");
        assert_eq!(from_protobuf(&[]).unwrap(), []);
    }

    #[test]
    fn the_json_encoding_is_read_with_its_numbers_as_text_and_its_names_as_names() {
        let body = serde_json::json!({ "resourceSpans": [{ "scopeSpans": [{
            "scope": { "name": "@opentelemetry/instrumentation-pg" },
            "spans": [{
                "traceId": "0AF7651916CD43DD8448EB211C80319C", "spanId": "00f067aa0ba902b7", "parentSpanId": "b7ad6b7169203331",
                "name": "pg.query:SELECT shop", "kind": "SPAN_KIND_CLIENT",
                "startTimeUnixNano": "1700000000000000000", "endTimeUnixNano": 1700000000004000000u64,
                "attributes": [
                    { "key": "db.query.text", "value": { "stringValue": "select 1" } },
                    { "key": "db.response.returned_rows", "value": { "intValue": "40" } },
                    { "key": "sampled", "value": { "boolValue": true } },
                    { "key": "tags", "value": { "arrayValue": { "values": [] } } }
                ],
                "status": { "code": "STATUS_CODE_ERROR" }
            }, { "traceId": TRACE, "spanId": "aa", "name": "GET /", "kind": 2, "status": { "code": 2 } }]
        }] }] });
        let spans = from_json(body.to_string().as_bytes()).unwrap();
        let query = &spans[0];
        assert_eq!((query.trace.as_str(), query.kind, query.failed), (TRACE, Kind::Client, true));
        assert_eq!(query.end - query.start, 4_000_000);
        assert_eq!(query.attributes.get("db.response.returned_rows").map(String::as_str), Some("40"));
        assert_eq!(query.attributes.get("sampled").map(String::as_str), Some("true"));
        assert!(!query.attributes.contains_key("tags"), "a list is not wanted");
        assert_eq!((spans[1].kind, spans[1].failed, spans[1].parent.as_str()), (Kind::Server, true, ""));
        assert!(from_json(b"not json").is_err());
    }
}
