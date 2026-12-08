//! The containers of a task: what they take of the processor, and holding them back.
//!
//! A task's services in the Run tab are a compose project named after the
//! task. Their work is done inside Docker, and on a computer where Docker
//! keeps a virtual machine of its own the system sees one process for all of
//! it. So the containers are asked about through Docker itself: which run for
//! which compose project, and how much each takes.
//!
//! Only containers of a compose project the editor started for one of its own
//! tasks are ever looked at closely or changed. Everything else that runs in
//! the same Docker is somebody else's and is left exactly as it is.
//!
//! Holding a container back is a smaller share of the processor for it
//! (`docker update`), and letting it go is the share it had before. Three
//! cases, each with a way back that was tried on a real container:
//! - it has a limit in processors (`--cpus`, what a compose file's `cpus`
//!   becomes): a smaller number, and back to the number it had;
//! - it has a quota of its own: a smaller quota, and back to the one it had;
//! - it has no limit: a quota is set, and `--cpu-quota -1` takes it away again.
//!   `--cpus` is of no use there: once set it cannot be unset, only raised.
//!
//! What a container had before is written down before it is changed, so the
//! way back is known after a restart of the editor too.

use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// How long Docker is given to answer. One that does not is taken as not there.
const PATIENCE: Duration = Duration::from_secs(15);
/// The label Docker Compose puts on everything of a project.
const PROJECT: &str = "com.docker.compose.project";
const SERVICE: &str = "com.docker.compose.service";
/// The length of the stretch of time a quota is counted in, in microseconds, where a container has none of its own.
const PERIOD: i64 = 100_000;
/// The least a container is left with: a tenth of one processor.
pub const LEAST: f64 = 0.1;

/// A running container of a compose project.
#[derive(Debug, Clone, PartialEq)]
pub struct Running {
    pub id: String,
    pub project: String,
    pub service: String,
    /// How many processors' worth it takes right now: 1.5 is one and a half.
    pub cores: f64,
    /// What it holds in memory, in bytes, when Docker said.
    pub memory: Option<u64>,
}

/// What a container was allowed before the editor changed it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Before {
    /// Its limit in billionths of a processor; zero for none.
    pub nano: i64,
    /// Its quota in microseconds of each period; zero or less for none.
    pub quota: i64,
    pub period: i64,
}

/// Runs Docker and returns what it printed. `None` when it is not there, failed, or did not answer in time.
fn docker(program: &Path, args: &[&str]) -> Option<String> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < PATIENCE => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let output = child.wait_with_output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// The running containers of the compose projects named, with what each takes. Containers of
/// any other project are not asked about at all, unless `whole` says that Docker's memory as a
/// whole is wanted too: then every running container is asked what it holds, in the same breath,
/// and the second answer is what all of them hold together. The pool is one, and it is full when
/// all of them together fill it. Only numbers are read; nothing is changed.
pub fn running(program: &Path, projects: &[String], whole: bool) -> (Vec<Running>, Option<u64>) {
    if projects.is_empty() {
        return (vec![], None);
    }
    let format = format!("{{{{.ID}}}}\t{{{{.Label \"{PROJECT}\"}}}}\t{{{{.Label \"{SERVICE}\"}}}}");
    let filter = format!("label={PROJECT}");
    let Some(listed) = docker(program, &["ps", "--filter", &filter, "--format", &format]) else {
        return (vec![], None);
    };
    let mut found = listed_of(&listed, projects);
    if found.is_empty() {
        return (found, None);
    }
    let mut args = vec!["stats", "--no-stream", "--format", "{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}"];
    if !whole {
        args.extend(found.iter().map(|one| one.id.as_str()));
    }
    // Without the second answer the containers are still known to run; only their numbers are missing.
    let used = docker(program, &args);
    take_stats(&mut found, used.as_deref().unwrap_or_default());
    let held = used.filter(|_| whole).map(|used| held_in_all(&used));
    (found, held)
}

/// How much memory Docker has for all its containers together, in bytes.
pub fn memory_there_is(program: &Path) -> Option<u64> {
    docker(program, &["info", "--format", "{{.MemTotal}}"])?.trim().parse().ok().filter(|total| *total > 0)
}

/// What `docker stats` printed for every container, added up: the third piece of each line is
/// "used / of".
fn held_in_all(used: &str) -> u64 {
    used.lines()
        .filter_map(|line| line.split('\t').nth(2)?.split('/').next())
        .filter_map(crate::runner::resources::bytes)
        .sum()
}

/// What `docker ps` listed, as the containers of the projects asked for.
fn listed_of(listed: &str, projects: &[String]) -> Vec<Running> {
    listed
        .lines()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let (id, project, service) = (parts.next()?.trim(), parts.next()?.trim(), parts.next()?.trim());
            (!id.is_empty() && projects.iter().any(|wanted| wanted == project)).then(|| Running {
                id: id.to_string(),
                project: project.to_string(),
                service: if service.is_empty() { id.to_string() } else { service.to_string() },
                cores: 0.0,
                memory: None,
            })
        })
        .collect()
}

/// Puts what `docker stats` printed with the containers it is about.
fn take_stats(found: &mut [Running], used: &str) {
    for line in used.lines() {
        let mut parts = line.split('\t');
        let (Some(id), Some(cpu)) = (parts.next(), parts.next()) else { continue };
        // Docker shortens an id to twelve letters in one listing and not in another.
        let Some(one) = found.iter_mut().find(|one| one.id.starts_with(id.trim()) || id.trim().starts_with(&one.id))
        else {
            continue;
        };
        // "150.25%" is one and a half processors.
        if let Ok(percent) = cpu.trim().trim_end_matches('%').parse::<f64>() {
            one.cores = (percent / 100.0).max(0.0);
        }
        one.memory = parts.next().and_then(|usage| usage.split('/').next()).and_then(crate::runner::resources::bytes);
    }
}

/// What a container is allowed right now.
pub fn before(program: &Path, id: &str) -> Option<Before> {
    let format = "{{.HostConfig.NanoCpus}} {{.HostConfig.CpuQuota}} {{.HostConfig.CpuPeriod}}";
    let said = docker(program, &["inspect", "--format", format, id])?;
    let mut numbers = said.split_whitespace().map(|text| text.parse::<i64>());
    Some(Before { nano: numbers.next()?.ok()?, quota: numbers.next()?.ok()?, period: numbers.next()?.ok()? })
}

/// How many processors a container may use as it stands. `None` for no limit.
fn allowed(before: &Before) -> Option<f64> {
    if before.nano > 0 {
        Some(before.nano as f64 / 1e9)
    } else if before.quota > 0 {
        Some(before.quota as f64 / if before.period > 0 { before.period } else { PERIOD } as f64)
    } else {
        None
    }
}

/// The arguments of `docker update` that leave a container `cores` processors. `None` when it
/// is allowed no more than that already: a container is never given more than it had.
fn limit_args(before: &Before, cores: f64) -> Option<Vec<String>> {
    let cores = cores.max(LEAST);
    if allowed(before).is_some_and(|now| now <= cores) {
        return None;
    }
    if before.nano > 0 {
        return Some(vec!["--cpus".into(), format!("{cores:.2}")]);
    }
    let period = if before.period > 0 { before.period } else { PERIOD };
    let quota = ((cores * period as f64).round() as i64).max(1000);
    let mut args = Vec::new();
    if before.period <= 0 {
        args.extend(["--cpu-period".to_string(), period.to_string()]);
    }
    args.extend(["--cpu-quota".to_string(), quota.to_string()]);
    Some(args)
}

/// The arguments of `docker update` that give a container back what it had.
fn restore_args(before: &Before) -> Vec<String> {
    if before.nano > 0 {
        return vec!["--cpus".into(), format!("{}", before.nano as f64 / 1e9)];
    }
    // A quota of zero would be read as "leave it as it is"; minus one is "none".
    vec!["--cpu-quota".into(), if before.quota > 0 { before.quota } else { -1 }.to_string()]
}

/// Leaves a container `cores` processors and answers what it had before, for the way back.
/// `None` when nothing was changed: it had no more than that, or Docker refused.
pub fn limit(program: &Path, id: &str, cores: f64) -> Option<Before> {
    let had = before(program, id)?;
    let args = limit_args(&had, cores)?;
    let mut all = vec!["update"];
    all.extend(args.iter().map(String::as_str));
    all.push(id);
    docker(program, &all).map(|_| had)
}

/// Gives a container back what it had. False when Docker refused: the container is gone.
pub fn restore(program: &Path, id: &str, had: &Before) -> bool {
    let args = restore_args(had);
    let mut all = vec!["update"];
    all.extend(args.iter().map(String::as_str));
    all.push(id);
    docker(program, &all).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_containers_of_the_projects_asked_for_are_taken() {
        let listed = "aaa111bbb222\tae-shop-1a2b\tdb\nccc333ddd444\tsomebody-elses\tbackend\neee555fff666\tae-shop-1a2b\t\n\nrubbish\n";
        let mut found = listed_of(listed, &["ae-shop-1a2b".to_string(), "ae-shop-9f9f".to_string()]);
        assert_eq!(found.iter().map(|one| one.id.as_str()).collect::<Vec<_>>(), ["aaa111bbb222", "eee555fff666"]);
        assert_eq!(found[0].service, "db");
        assert_eq!(found[1].service, "eee555fff666", "a container without a service is called by its id");

        // Docker's numbers: percent of one processor, and memory as "used / of".
        let used = "aaa111bbb222\t150.25%\t120MiB / 7.651GiB\neee555\tnonsense\t--\nzzz999\t50.00%\t1MiB / 1GiB\n";
        take_stats(&mut found, used);
        assert!((found[0].cores - 1.5025).abs() < 1e-9);
        assert_eq!(found[0].memory, Some(125_829_120));
        assert_eq!((found[1].cores, found[1].memory), (0.0, None), "what cannot be read is left out");
        assert!(listed_of(listed, &[]).is_empty());
    }

    #[test]
    fn the_memory_of_every_container_is_added_up() {
        let used = "aaa111\t1.00%\t120MiB / 7.651GiB\nccc333\t250.00%\t1GiB / 7.651GiB\nddd444\t--\t-- / --\n\n";
        assert_eq!(held_in_all(used), (120 << 20) + (1 << 30));
        assert_eq!(held_in_all(""), 0);
        assert_eq!(memory_there_is(Path::new("/nonexistent/ae-test/docker")), None);
    }

    #[test]
    fn each_kind_of_limit_has_its_way_down_and_its_way_back() {
        let args = |list: Option<Vec<String>>| list.map(|list| list.join(" "));
        // No limit: a quota is set, and minus one takes it away again.
        let free = Before { nano: 0, quota: 0, period: 0 };
        assert_eq!(args(limit_args(&free, 0.5)).as_deref(), Some("--cpu-period 100000 --cpu-quota 50000"));
        assert_eq!(restore_args(&free).join(" "), "--cpu-quota -1");
        // One the editor let go once already: the period is there, the quota says "none".
        let let_go = Before { nano: 0, quota: -1, period: 100_000 };
        assert_eq!(args(limit_args(&let_go, 0.25)).as_deref(), Some("--cpu-quota 25000"));
        assert_eq!(restore_args(&let_go).join(" "), "--cpu-quota -1");
        // A limit in processors, as a compose file's `cpus` sets it.
        let in_cpus = Before { nano: 1_500_000_000, quota: 0, period: 0 };
        assert_eq!(args(limit_args(&in_cpus, 0.75)).as_deref(), Some("--cpus 0.75"));
        assert_eq!(restore_args(&in_cpus).join(" "), "--cpus 1.5");
        // A quota of its own, in its own period.
        let own = Before { nano: 0, quota: 40_000, period: 50_000 };
        assert_eq!(args(limit_args(&own, 0.4)).as_deref(), Some("--cpu-quota 20000"));
        assert_eq!(restore_args(&own).join(" "), "--cpu-quota 40000");

        // Never more than it had, and never less than a tenth of a processor.
        assert_eq!(limit_args(&in_cpus, 2.0), None);
        assert_eq!(limit_args(&own, 0.8), None);
        assert_eq!(args(limit_args(&free, 0.01)).as_deref(), Some("--cpu-period 100000 --cpu-quota 10000"));
    }

    #[test]
    fn a_docker_that_is_not_there_has_no_containers() {
        let missing = Path::new("/nonexistent/ae-test/docker");
        assert_eq!(running(missing, &["ae-shop-1a2b".to_string()], true), (vec![], None));
        assert_eq!(before(missing, "aaa111"), None);
        assert_eq!(limit(missing, "aaa111", 0.5), None);
        assert!(!restore(missing, "aaa111", &Before { nano: 0, quota: 0, period: 0 }));
    }
}
