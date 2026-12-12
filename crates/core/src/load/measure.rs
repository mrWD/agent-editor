//! Measuring: how busy the whole computer is, and how much of that each task's processes take.
//!
//! Two questions are put to the system, neither of which needs an administrator:
//! - how many ticks of the processors were busy and how many idle (macOS: the
//!   host's load counters; Linux: the first line of `/proc/stat`);
//! - which processes there are, who started each, which group it is in and how
//!   much processor time it has used, itself and through children that have
//!   ended (macOS: `libproc`; Linux: `/proc/<pid>/stat`).
//!
//! A task's share is what its trees of processes used between two looks,
//! divided by what all processors together could have done in that time. A
//! tree is a process the editor started (an agent, a terminal, a check) with
//! everything that descends from it, and whatever else sits in the same
//! process groups: a server that was sent to the background keeps its group
//! when it loses its parent.
//!
//! That is not enough for what an agent leaves behind. Claude Code runs every command in a
//! session and a group of its own, so a server it sends to the background is in a group the
//! tree no longer reaches once the shell that started it is gone, and its parent is the
//! system. Everything the editor starts for a task therefore carries the task's id in its
//! environment (`MARK`), which whatever it starts inherits, however it is started. A process
//! with a task's mark that is in none of the task's trees is counted with the task all the
//! same. The environment of a process is read once, when the process is first seen, and only
//! the mark is taken from it.
//!
//! macOS does not show the environment of the programs it ships itself (`/bin/sh`, `sleep`,
//! `make`). For those the groups help: a group that was seen in a task's tree stays the task's
//! for as long as anything is in it, so what such a shell left behind is found when the shell
//! was there at one look at least.
//!
//! Memory is asked about in the same breath: how much of the computer's memory
//! is taken (what is neither free nor given up at once when asked for: on
//! macOS the free and the inactive pages count as there to have, on Linux
//! what the system calls available), and how much each process holds.
//!
//! The time of children that have ended is counted with their parent. Without
//! it a build made of a thousand short compiler runs would look idle: each run
//! is gone before the next look.

use std::collections::{HashMap, HashSet};
use std::time::Instant;

/// A process is worth slowing down when it took at least this much of the whole machine since the last look.
const HOT: f64 = 0.005;

/// One process as the system lists it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Proc {
    pub pid: u32,
    pub parent: u32,
    pub group: u32,
    /// When it started, as the system counts it. Only ever compared with itself: two processes
    /// with one number and different starts are different processes.
    pub started: u64,
    /// Processor seconds it has used itself since it started. `None` when the system does not
    /// say: a process of another user.
    pub own: Option<f64>,
    /// Processor seconds of the children it has seen end, and of theirs.
    pub ended: Option<f64>,
    /// What it holds in memory, in bytes, when the system says.
    pub memory: Option<u64>,
}

/// The name of the variable in which everything the editor starts for a task carries the task's id.
pub const MARK: &str = "AE_TASK";

/// What a task's processes are called that are in none of its trees any more.
pub const LEFT: &str = "what it left running in the background";

/// The task a list of `NAME=value` entries is marked for. A mark is an id: short, and of
/// letters, digits, `-` and `_` alone. Anything else is not one.
// A system that cannot be measured reads no environment.
#[cfg_attr(not(any(target_os = "macos", target_os = "linux", test)), allow(dead_code))]
fn mark_among<'a>(entries: impl Iterator<Item = &'a [u8]>) -> Option<String> {
    let prefix = format!("{MARK}=");
    let mut entries = entries;
    // The first one counts, as it does for the program itself.
    let value = entries.find_map(|entry| entry.strip_prefix(prefix.as_bytes()))?;
    let fine = |byte: &u8| byte.is_ascii_alphanumeric() || *byte == b'-' || *byte == b'_';
    (!value.is_empty() && value.len() <= 80 && value.iter().all(fine))
        .then(|| String::from_utf8_lossy(value).into_owned())
}

/// The mark in what Linux keeps as `/proc/<pid>/environ`: the entries, each ended by a zero.
#[cfg(any(target_os = "linux", test))]
fn mark_in_environ(environ: &[u8]) -> Option<String> {
    mark_among(environ.split(|byte| *byte == 0))
}

/// The mark in what macOS answers to `KERN_PROCARGS2`: the number of arguments, the path of the
/// program, zeroes up to a word's edge, the arguments, then the environment, each ended by a zero.
#[cfg(any(target_os = "macos", test))]
fn mark_in_procargs(answer: &[u8]) -> Option<String> {
    let count = i32::from_ne_bytes(answer.get(..4)?.try_into().ok()?);
    let mut rest = answer.get(4..)?;
    // The path, and the zeroes after it.
    rest = rest.get(rest.iter().position(|byte| *byte == 0)?..)?;
    rest = rest.get(rest.iter().position(|byte| *byte != 0)?..)?;
    for _ in 0..count.max(0) {
        rest = rest.get(rest.iter().position(|byte| *byte == 0)? + 1..)?;
    }
    // The environment ends at the first empty entry.
    mark_among(rest.split(|byte| *byte == 0).take_while(|entry| !entry.is_empty()))
}

/// Something the editor started for a task: the process at the head of a tree, and what it is called.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Root {
    pub name: String,
    pub pid: u32,
    /// True for the agent itself: the process the editor talks to is never slowed down.
    pub agent: bool,
}

/// What one task took since the last look.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TaskUse {
    /// Its share of the whole machine, 0 to 1.
    pub share: f64,
    /// The same by what the editor started for it: the agent with its commands, each terminal, each check.
    pub parts: Vec<(String, f64)>,
    /// The processes that did the taking, for slowing down. The agent's own process is never among them.
    pub hot: Vec<u32>,
    /// Every process of the task but the agent's own, for putting back to full speed.
    pub all: Vec<u32>,
    /// What its processes hold in memory, in bytes.
    pub memory: u64,
    /// The same by what the editor started for it.
    pub memory_parts: Vec<(String, u64)>,
    /// What its containers hold of the memory Docker has, where Docker keeps memory of its own.
    pub docker_memory: u64,
}

/// How much memory there is and how much of it is taken, in bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Memory {
    pub used: u64,
    pub total: u64,
}

/// One look at the machine.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Measured {
    /// How much of the whole machine was busy since the last look, 0 to 1.
    pub busy: f64,
    pub tasks: HashMap<String, TaskUse>,
    /// The memory of the computer, when the system says.
    pub memory: Option<Memory>,
    /// The memory Docker has for all its containers, where that is a pool of its own: a virtual
    /// machine of a set size, in which containers run out of memory long before the computer does.
    pub docker: Option<Memory>,
    /// Whether the computer runs on its battery right now. `None` when the system does not say,
    /// or it has none.
    pub on_battery: Option<bool>,
}

/// Busy and idle ticks of all processors together, counted since the system started.
// A system that cannot be measured never makes one.
#[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Ticks {
    busy: u64,
    idle: u64,
    /// How many bits the system counts in: the counters start again from zero when they are full.
    bits: u32,
}

impl Ticks {
    /// How much of the time since `earlier` was busy, 0 to 1. `None` when no time passed.
    fn busy_since(&self, earlier: &Ticks) -> Option<f64> {
        let mask = if self.bits >= 64 { u64::MAX } else { (1u64 << self.bits) - 1 };
        let busy = self.busy.wrapping_sub(earlier.busy) & mask;
        let idle = self.idle.wrapping_sub(earlier.idle) & mask;
        let all = busy.checked_add(idle).filter(|all| *all > 0)?;
        Some(busy as f64 / all as f64)
    }
}

/// The first line of `/proc/stat`: user, nice, system, idle, waiting for a disk, and the rest.
/// Waiting for a disk is idle time: the processors had nothing to do.
#[cfg(any(target_os = "linux", test))]
fn ticks_of(stat: &str) -> Option<Ticks> {
    let line = stat.lines().find(|line| line.starts_with("cpu "))?;
    let numbers: Vec<u64> = line.split_whitespace().skip(1).filter_map(|text| text.parse().ok()).collect();
    if numbers.len() < 4 {
        return None;
    }
    let idle = numbers[3] + numbers.get(4).copied().unwrap_or(0);
    let all: u64 = numbers.iter().take(8).sum();
    Some(Ticks { busy: all.saturating_sub(idle), idle, bits: 64 })
}

/// One `/proc/<pid>/stat`. The name of the program stands in brackets and may hold spaces and
/// brackets of its own, so the numbers are counted from the last closing bracket.
#[cfg(any(target_os = "linux", test))]
fn stat_line(text: &str, ticks_a_second: f64, page: u64) -> Option<Proc> {
    let pid = text.split_whitespace().next()?.parse().ok()?;
    let rest: Vec<&str> = text.get(text.rfind(')')? + 1..)?.split_whitespace().collect();
    let number = |at: usize| rest.get(at)?.parse::<u64>().ok();
    let seconds = |a: usize, b: usize| Some((number(a)? + number(b)?) as f64 / ticks_a_second);
    Some(Proc {
        pid,
        parent: rest.get(1)?.parse().ok()?,
        group: rest.get(2)?.parse().ok()?,
        started: number(19).unwrap_or(0),
        own: seconds(11, 12),
        ended: seconds(13, 14),
        // The pages it has in memory right now.
        memory: number(21).map(|pages| pages * page),
    })
}

/// `/proc/meminfo`: what there is, and what the system says could be had without swapping.
#[cfg(any(target_os = "linux", test))]
fn meminfo(text: &str) -> Option<Memory> {
    let kilobytes = |name: &str| {
        let line = text.lines().find(|line| line.starts_with(name))?;
        line[name.len()..].split_whitespace().next()?.parse::<u64>().ok()
    };
    let total = kilobytes("MemTotal:")? * 1024;
    let available = kilobytes("MemAvailable:")? * 1024;
    (total > 0).then(|| Memory { used: total.saturating_sub(available), total })
}

#[cfg(target_os = "macos")]
mod system {
    use super::{Memory, Proc, Ticks};
    use std::sync::OnceLock;

    // Declared here: the `libc` crate marks its own declarations of these two as on their way out.
    unsafe extern "C" {
        fn mach_host_self() -> libc::mach_port_t;
        fn mach_timebase_info(info: *mut [u32; 2]) -> libc::c_int;
    }

    /// The name this process has for the computer it runs on.
    fn host() -> libc::mach_port_t {
        static HOST: OnceLock<libc::mach_port_t> = OnceLock::new();
        // SAFETY: takes nothing and returns a name for this computer, good for as long as the process lives.
        *HOST.get_or_init(|| unsafe { mach_host_self() })
    }

    pub fn memory() -> Option<Memory> {
        // SAFETY: a structure of plain numbers, for which all zeroes is a value.
        let mut info: libc::vm_statistics64 = unsafe { std::mem::zeroed() };
        let mut count = libc::HOST_VM_INFO64_COUNT;
        // SAFETY: the buffer is the structure this flavour fills, and `count` says how long it is.
        let answer =
            unsafe { libc::host_statistics64(host(), libc::HOST_VM_INFO64, (&raw mut info).cast(), &raw mut count) };
        if answer != 0 {
            return None;
        }
        let mut total: u64 = 0;
        let mut size = size_of::<u64>();
        // SAFETY: the name ends with a zero, and the buffer is the eight bytes `size` says it is.
        let read = unsafe {
            libc::sysctlbyname(c"hw.memsize".as_ptr(), (&raw mut total).cast(), &raw mut size, std::ptr::null_mut(), 0)
        };
        // SAFETY: asks for one number of the system and touches no memory.
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if read != 0 || total == 0 || page <= 0 {
            return None;
        }
        // Free pages, and the ones the system hands over the moment they are asked for.
        let (free, inactive) = (info.free_count, info.inactive_count);
        let there_to_have = (u64::from(free) + u64::from(inactive)) * page as u64;
        Some(Memory { used: total.saturating_sub(there_to_have), total })
    }

    pub fn ticks() -> Option<Ticks> {
        let host = host();
        let mut info = libc::host_cpu_load_info { cpu_ticks: [0; libc::CPU_STATE_MAX as usize] };
        let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
        // SAFETY: the buffer is the structure this flavour fills, and `count` says how long it is.
        let answer =
            unsafe { libc::host_statistics64(host, libc::HOST_CPU_LOAD_INFO, (&raw mut info).cast(), &raw mut count) };
        if answer != 0 {
            return None;
        }
        let [user, system, idle, nice] = info.cpu_ticks;
        Some(Ticks { busy: u64::from(user.wrapping_add(system).wrapping_add(nice)), idle: u64::from(idle), bits: 32 })
    }

    /// How many seconds one unit of the system's own clock is. Processor time is counted in these units.
    fn unit() -> f64 {
        static UNIT: OnceLock<f64> = OnceLock::new();
        *UNIT.get_or_init(|| {
            let mut base = [0u32; 2];
            // SAFETY: fills the two numbers it is given room for.
            let answer = unsafe { mach_timebase_info(&raw mut base) };
            if answer != 0 || base[1] == 0 {
                return 1e-9;
            }
            f64::from(base[0]) / f64::from(base[1]) / 1e9
        })
    }

    pub fn processes() -> Vec<Proc> {
        // SAFETY: with no buffer the call only says how many processes there are.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        if count <= 0 {
            return vec![];
        }
        // Room for those that start between the two calls.
        let mut pids = vec![0 as libc::pid_t; count as usize + 64];
        let bytes = (pids.len() * size_of::<libc::pid_t>()) as libc::c_int;
        // SAFETY: the buffer is `bytes` long, and no more than that is written.
        let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        pids.truncate(filled.max(0) as usize);
        let unit = unit();
        pids.into_iter().filter(|pid| *pid > 0).filter_map(|pid| one(pid, unit)).collect()
    }

    fn one(pid: libc::pid_t, unit: f64) -> Option<Proc> {
        // SAFETY: a structure of plain numbers, for which all zeroes is a value.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: the buffer is the structure this flavour fills and `size` is its length.
        let got = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
        if got != size {
            return None;
        }
        // SAFETY: as above.
        let mut used: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        // SAFETY: the buffer is the structure of the flavour asked for. A process of another user is refused.
        let known = unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, (&raw mut used).cast()) } == 0;
        let seconds = |a: u64, b: u64| known.then(|| a.saturating_add(b) as f64 * unit);
        Some(Proc {
            pid: pid as u32,
            parent: info.pbi_ppid,
            group: info.pbi_pgid,
            started: info.pbi_start_tvsec.wrapping_mul(1_000_000).wrapping_add(info.pbi_start_tvusec),
            own: seconds(used.ri_user_time, used.ri_system_time),
            ended: seconds(used.ri_child_user_time, used.ri_child_system_time),
            memory: known.then_some(used.ri_phys_footprint),
        })
    }

    /// The task a process is marked for, read from its environment. `None` for a process of
    /// another user, for one that is gone, and for one without a mark.
    pub fn mark(pid: u32) -> Option<String> {
        static LONGEST: OnceLock<usize> = OnceLock::new();
        // The system says how long the arguments and the environment of a process can be together.
        let longest = *LONGEST.get_or_init(|| {
            let mut most: libc::c_int = 0;
            let mut size = size_of::<libc::c_int>();
            let mut name = [libc::CTL_KERN, libc::KERN_ARGMAX];
            // SAFETY: the name is two numbers long, and the buffer is the one number `size` says it is.
            let read = unsafe {
                libc::sysctl(name.as_mut_ptr(), 2, (&raw mut most).cast(), &raw mut size, std::ptr::null_mut(), 0)
            };
            if read == 0 && most > 0 { most as usize } else { 1 << 20 }
        });
        let mut answer = vec![0u8; longest];
        let mut size = answer.len();
        let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as libc::c_int];
        // SAFETY: the name is three numbers long, the buffer is `size` bytes long, and no more than that is written.
        let read = unsafe {
            libc::sysctl(name.as_mut_ptr(), 3, answer.as_mut_ptr().cast(), &raw mut size, std::ptr::null_mut(), 0)
        };
        if read != 0 {
            return None;
        }
        super::mark_in_procargs(answer.get(..size)?)
    }
}

#[cfg(target_os = "linux")]
mod system {
    use super::{Memory, Proc, Ticks};

    pub fn ticks() -> Option<Ticks> {
        super::ticks_of(&std::fs::read_to_string("/proc/stat").ok()?)
    }

    pub fn memory() -> Option<Memory> {
        super::meminfo(&std::fs::read_to_string("/proc/meminfo").ok()?)
    }

    pub fn processes() -> Vec<Proc> {
        // SAFETY: asks for one number of the system and touches no memory.
        let asked = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        let ticks_a_second = if asked > 0 { asked as f64 } else { 100.0 };
        // SAFETY: as above.
        let asked = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        let page = if asked > 0 { asked as u64 } else { 4096 };
        let Ok(listed) = std::fs::read_dir("/proc") else { return vec![] };
        listed
            .filter_map(|entry| {
                let name = entry.ok()?.file_name();
                let name = name.to_str()?;
                if !name.bytes().all(|byte| byte.is_ascii_digit()) {
                    return None;
                }
                // A process that ended since it was listed has no file any more.
                super::stat_line(&std::fs::read_to_string(format!("/proc/{name}/stat")).ok()?, ticks_a_second, page)
            })
            .collect()
    }

    /// The task a process is marked for, read from its environment. `None` for a process of
    /// another user, for one that is gone, and for one without a mark.
    pub fn mark(pid: u32) -> Option<String> {
        super::mark_in_environ(&std::fs::read(format!("/proc/{pid}/environ")).ok()?)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod system {
    use super::{Memory, Proc, Ticks};

    pub fn ticks() -> Option<Ticks> {
        None
    }

    pub fn memory() -> Option<Memory> {
        None
    }

    pub fn processes() -> Vec<Proc> {
        vec![]
    }

    pub fn mark(_pid: u32) -> Option<String> {
        None
    }
}

/// What the computer draws its power from is asked every this many looks.
const POWER_EVERY: u32 = 10;

/// What `pmset -g batt` says first: "Now drawing from 'Battery Power'", or "'AC Power'".
#[cfg(any(target_os = "macos", test))]
fn battery_of_pmset(said: &str) -> Option<bool> {
    let first = said.lines().next()?;
    if first.contains("'Battery Power'") {
        Some(true)
    } else if first.contains("'AC Power'") || first.contains("'UPS Power'") {
        Some(false)
    } else {
        None
    }
}

/// What Linux says of its power supplies, each as (type, online, status): on the battery when
/// one is being emptied, on the mains when a supply that is not a battery is online.
#[cfg(any(target_os = "linux", test))]
fn battery_of_supplies(supplies: &[(String, Option<bool>, String)]) -> Option<bool> {
    let battery = |kind: &str| kind.eq_ignore_ascii_case("battery");
    if supplies.iter().any(|(kind, online, _)| !battery(kind) && *online == Some(true)) {
        return Some(false);
    }
    if supplies.iter().any(|(kind, _, status)| battery(kind) && status.eq_ignore_ascii_case("discharging")) {
        return Some(true);
    }
    // A battery that is there and is not being emptied is being fed.
    supplies.iter().any(|(kind, _, _)| battery(kind)).then_some(false)
}

/// Whether the computer runs on its battery. `None` when it has none, or does not say.
#[cfg(target_os = "macos")]
fn on_battery() -> Option<bool> {
    let said = std::process::Command::new("pmset").args(["-g", "batt"]).stdin(std::process::Stdio::null()).output();
    battery_of_pmset(&String::from_utf8_lossy(&said.ok()?.stdout))
}

#[cfg(target_os = "linux")]
fn on_battery() -> Option<bool> {
    let read = |file: std::path::PathBuf| std::fs::read_to_string(file).map(|text| text.trim().to_string()).ok();
    let supplies: Vec<(String, Option<bool>, String)> = std::fs::read_dir("/sys/class/power_supply")
        .ok()?
        .filter_map(|entry| {
            let folder = entry.ok()?.path();
            let online = read(folder.join("online")).map(|text| text == "1");
            Some((read(folder.join("type"))?, online, read(folder.join("status")).unwrap_or_default()))
        })
        .collect();
    battery_of_supplies(&supplies)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn on_battery() -> Option<bool> {
    None
}

/// Why this system cannot be measured, when it cannot.
pub fn unavailable() -> Option<&'static str> {
    if cfg!(any(target_os = "macos", target_os = "linux")) {
        None
    } else if cfg!(windows) {
        Some("Not available on Windows yet: the editor does not measure the processor there.")
    } else {
        Some("Not available on this system yet.")
    }
}

/// How many processors share the work. One when the system does not say.
pub fn processors() -> f64 {
    std::thread::available_parallelism().map_or(1.0, |count| count.get() as f64)
}

/// The processes of one tree, as places in `table`: `root`, everything that descends from it,
/// and whatever else is in the groups those are in. `not` is a group that is never followed:
/// the editor's own, should something of a tree have stayed in it.
fn tree(table: &[Proc], root: u32, not: u32) -> Vec<usize> {
    let mut children: HashMap<u32, Vec<usize>> = HashMap::new();
    let mut groups: HashMap<u32, Vec<usize>> = HashMap::new();
    let mut place: HashMap<u32, usize> = HashMap::new();
    for (at, process) in table.iter().enumerate() {
        children.entry(process.parent).or_default().push(at);
        groups.entry(process.group).or_default().push(at);
        place.insert(process.pid, at);
    }
    let Some(first) = place.get(&root).copied() else { return vec![] };
    let mut found: Vec<usize> = vec![first];
    let mut seen: HashSet<usize> = HashSet::from([first]);
    let mut followed: HashSet<u32> = HashSet::from([not]);
    let mut next = 0;
    while next < found.len() {
        let process = table[found[next]];
        next += 1;
        let mut more: Vec<usize> = children.get(&process.pid).cloned().unwrap_or_default();
        if followed.insert(process.group) {
            more.extend(groups.get(&process.group).into_iter().flatten());
        }
        for at in more {
            // Process 0 is its own parent on some systems: nothing is followed twice.
            if seen.insert(at) {
                found.push(at);
            }
        }
    }
    found
}

/// A list of named amounts with each name once: amounts of one name are added up, in the order the names came.
fn summed<T: Copy + std::ops::AddAssign>(parts: Vec<(String, T)>) -> Vec<(String, T)> {
    let mut once: Vec<(String, T)> = Vec::with_capacity(parts.len());
    for (name, amount) in parts {
        match once.iter_mut().find(|(known, _)| *known == name) {
            Some((_, sum)) => *sum += amount,
            None => once.push((name, amount)),
        }
    }
    once
}

/// Remembers the last look, so the next one can say what happened in between.
#[derive(Default)]
pub struct Probe {
    ticks: Option<Ticks>,
    at: Option<Instant>,
    /// The most processor seconds each tree was ever seen to have used, by task and head of the tree.
    trees: HashMap<(String, u32), f64>,
    /// What each process had used itself at the last look.
    own: HashMap<u32, f64>,
    /// The task each process is marked for, with when the process started: its environment is read once.
    marks: HashMap<u32, (u64, Option<String>)>,
    /// The groups that were in each task's trees at the last look.
    groups: HashMap<String, HashSet<u32>>,
    /// How many looks there were, and what the last question about the power said.
    looks: u32,
    on_battery: Option<bool>,
}

impl Probe {
    /// Looks at the machine. `None` the first time, when there is nothing to compare with, and
    /// on a system that cannot be measured.
    pub fn look(&mut self, roots: &HashMap<String, Vec<Root>>) -> Option<Measured> {
        let ticks = system::ticks()?;
        let table = system::processes();
        let now = Instant::now();
        let busy = self.ticks.replace(ticks).and_then(|earlier| ticks.busy_since(&earlier));
        let seconds = self.at.replace(now).map(|earlier| now.duration_since(earlier).as_secs_f64());
        let marked = self.marked(&table, system::mark);
        let tasks = self.shares(&table, roots, &marked, seconds.map(|seconds| seconds * processors()));
        // What it draws its power from is asked now and then: it changes when a plug is pulled.
        if self.looks.is_multiple_of(POWER_EVERY) {
            self.on_battery = on_battery();
        }
        self.looks = self.looks.wrapping_add(1);
        Some(Measured { busy: busy?, tasks, memory: system::memory(), docker: None, on_battery: self.on_battery })
    }

    /// The task each process is marked for. `read` asks the system about one process, and is asked
    /// once for each: a process that was there at the last look is remembered, as long as it is
    /// the same process and not a new one that was given its number.
    fn marked(&mut self, table: &[Proc], read: impl Fn(u32) -> Option<String>) -> HashMap<u32, String> {
        let mut marks = HashMap::with_capacity(table.len());
        for process in table {
            let known = self.marks.remove(&process.pid).filter(|(started, _)| *started == process.started);
            // A process of another user says nothing of how much it used, and nothing of its environment either.
            let mark = known.map_or_else(|| process.own.and_then(|_| read(process.pid)), |(_, mark)| mark);
            marks.insert(process.pid, (process.started, mark));
        }
        self.marks = marks;
        self.marks.iter().filter_map(|(pid, (_, mark))| Some((*pid, mark.clone()?))).collect()
    }

    /// What each task's trees used since the last look, as shares of `capacity`: the processor
    /// seconds all processors together had in that time. Without a capacity (the first look) every
    /// share is zero, and the look only notes where each tree stands. `marked` says which task a
    /// process carries the mark of: what has a task's mark and is in none of its trees is a tree
    /// of the task all the same, called `LEFT`.
    fn shares(
        &mut self,
        table: &[Proc],
        roots: &HashMap<String, Vec<Root>>,
        marked: &HashMap<u32, String>,
        capacity: Option<f64>,
    ) -> HashMap<String, TaskUse> {
        let own_group = table.iter().find(|process| process.pid == std::process::id()).map_or(0, |me| me.group);
        let share = |seconds: f64| capacity.filter(|all| *all > 0.0).map_or(0.0, |all| (seconds / all).min(1.0));
        let mut tasks = HashMap::new();
        let mut trees_now = HashMap::new();
        let mut groups_now = HashMap::new();
        // A task whose agent sleeps has no tree, and may still have left something running.
        let mut task_ids: Vec<&String> = roots.keys().chain(marked.values()).collect();
        task_ids.sort_unstable();
        task_ids.dedup();
        for task_id in task_ids {
            let mut used = TaskUse::default();
            let mut counted: HashSet<u32> = HashSet::new();
            let mut heads: Vec<Root> = roots.get(task_id).cloned().unwrap_or_default();
            let given = heads.len();
            let mut at = 0;
            loop {
                if at == given {
                    // The trees are counted. What else carries the task's mark was started by one of
                    // them and has left it: each such process that was not started by another is a head.
                    // So is what sits in a group that was in one of the trees a look ago.
                    let groups = self.groups.get(task_id);
                    let of_task = |process: &Proc| {
                        marked.get(&process.pid) == Some(task_id)
                            || (process.group != own_group
                                && groups.is_some_and(|known| known.contains(&process.group)))
                    };
                    let left: HashSet<u32> = table
                        .iter()
                        .filter(|process| of_task(process) && !counted.contains(&process.pid))
                        .map(|process| process.pid)
                        .collect();
                    let mut more: Vec<u32> = table
                        .iter()
                        .filter(|process| left.contains(&process.pid) && !left.contains(&process.parent))
                        .map(|process| process.pid)
                        .collect();
                    more.sort_unstable();
                    heads.extend(more.into_iter().map(|pid| Root { name: LEFT.into(), pid, agent: false }));
                }
                let Some(root) = heads.get(at).cloned() else { break };
                at += 1;
                // Two heads of one task may share processes; each process is counted once.
                let members: Vec<Proc> = tree(table, root.pid, own_group)
                    .into_iter()
                    .map(|at| table[at])
                    .filter(|process| counted.insert(process.pid))
                    .collect();
                if members.is_empty() {
                    continue;
                }
                let held: u64 = members.iter().filter_map(|process| process.memory).sum();
                used.memory += held;
                used.memory_parts.push((root.name.clone(), held));
                let total: f64 =
                    members.iter().map(|process| process.own.unwrap_or(0.0) + process.ended.unwrap_or(0.0)).sum();
                let key = (task_id.clone(), root.pid);
                // A tree seen for the first time has used nothing "since the last look" that can be said.
                let before = self.trees.get(&key).copied();
                let part = share(before.map_or(0.0, |before| (total - before).max(0.0)));
                // The highest total counts: a child that has ended is missing for a moment, until
                // its parent has taken note of it, and must not be counted twice when it is back.
                trees_now.insert(key, before.map_or(total, |before| before.max(total)));
                used.share += part;
                used.parts.push((root.name.clone(), part));

                // The agent's own process is never slowed, however busy, and neither is what it
                // started merely for being its child.
                let spared = |pid: &u32| root.agent && *pid == root.pid;
                // A process that was not there at the last look has used all of its time since.
                let spent = |process: &Proc| {
                    let before = self.own.get(&process.pid).copied().unwrap_or(0.0);
                    process.own.map_or(0.0, |now| (now - before).max(0.0))
                };
                let whole = !root.agent && part >= HOT;
                let mut hot: HashSet<u32> = members
                    .iter()
                    .filter(|process| !spared(&process.pid) && (whole || share(spent(process)) >= HOT))
                    .map(|process| process.pid)
                    .collect();
                // What a busy process started is slowed with it, however deep.
                loop {
                    let more: Vec<u32> = members
                        .iter()
                        .filter(|process| hot.contains(&process.parent) && !hot.contains(&process.pid))
                        .map(|process| process.pid)
                        .collect();
                    if more.is_empty() {
                        break;
                    }
                    hot.extend(more);
                }
                used.hot
                    .extend(members.iter().map(|process| process.pid).filter(|pid| hot.contains(pid) && !spared(pid)));
                used.all.extend(members.iter().map(|process| process.pid).filter(|pid| !spared(pid)));
            }
            used.share = used.share.min(1.0);
            let in_trees: HashSet<u32> = table
                .iter()
                .filter(|process| counted.contains(&process.pid) && process.group != own_group && process.group != 0)
                .map(|process| process.group)
                .collect();
            if !in_trees.is_empty() {
                groups_now.insert(task_id.clone(), in_trees);
            }
            // Several things left running are one line, not one each.
            used.parts = summed(used.parts);
            used.memory_parts = summed(used.memory_parts);
            if given > 0 || !used.all.is_empty() {
                tasks.insert(task_id.clone(), used);
            }
        }
        // Trees and processes that are gone are forgotten.
        self.trees = trees_now;
        self.groups = groups_now;
        self.own = table.iter().filter_map(|process| Some((process.pid, process.own?))).collect();
        tasks
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(pid: u32, parent: u32, group: u32, own: f64, ended: f64) -> Proc {
        // Every process of these tables holds a megabyte for each of its number.
        Proc { pid, parent, group, started: 1, own: Some(own), ended: Some(ended), memory: Some(u64::from(pid) << 20) }
    }

    fn pids(table: &[Proc], root: u32) -> Vec<u32> {
        let mut found: Vec<u32> = tree(table, root, 1).into_iter().map(|at| table[at].pid).collect();
        found.sort_unstable();
        found
    }

    #[test]
    fn a_tree_is_what_descends_from_its_head_and_what_shares_its_groups() {
        let table = [
            process(1, 0, 1, 0.0, 0.0),
            // The agent, the shell it runs, the tests that shell runs.
            process(10, 1, 10, 0.0, 0.0),
            process(11, 10, 10, 0.0, 0.0),
            process(12, 11, 12, 0.0, 0.0),
            // A server the shell sent to the background and that lost its parent: it kept its group.
            process(13, 1, 12, 0.0, 0.0),
            // Somebody else's.
            process(20, 1, 20, 0.0, 0.0),
            process(21, 20, 20, 0.0, 0.0),
        ];
        assert_eq!(pids(&table, 10), vec![10, 11, 12, 13]);
        assert_eq!(pids(&table, 20), vec![20, 21]);
        assert_eq!(pids(&table, 999), Vec::<u32>::new(), "a process that is gone has no tree");
        // Something left in the editor's own group is not a reason to take in the whole editor.
        let stray = [process(1, 0, 1, 0.0, 0.0), process(5, 1, 1, 0.0, 0.0), process(6, 5, 1, 0.0, 0.0)];
        assert_eq!(pids(&stray, 5), vec![5, 6]);
    }

    #[test]
    fn a_share_is_what_the_trees_of_a_task_used_out_of_what_the_machine_had() {
        let roots = HashMap::from([
            (
                "a".to_string(),
                vec![
                    Root { name: "agent".into(), pid: 10, agent: true },
                    Root { name: "Terminal 1".into(), pid: 30, agent: false },
                ],
            ),
            ("b".to_string(), vec![Root { name: "agent".into(), pid: 20, agent: true }]),
        ]);
        let mut probe = Probe::default();
        let first = [
            process(10, 1, 10, 1.0, 0.0),
            process(11, 10, 10, 5.0, 100.0),
            process(20, 1, 20, 2.0, 0.0),
            process(30, 1, 30, 0.5, 0.0),
        ];
        let noted = probe.shares(&first, &roots, &HashMap::new(), None);
        assert_eq!(noted["a"].share, 0.0, "the first look only notes where each tree stands");

        // Ten seconds on four processors: forty processor seconds to share.
        let second = [
            process(10, 1, 10, 1.2, 0.0),
            // The shell ran a compiler that has ended already: its 6 seconds are with the shell now.
            process(11, 10, 10, 5.0, 106.0),
            // Tests that are still running, started since the last look.
            process(12, 11, 12, 3.8, 0.0),
            process(20, 1, 20, 2.4, 0.0),
            process(30, 1, 30, 0.5, 0.0),
        ];
        let used = probe.shares(&second, &roots, &HashMap::new(), Some(40.0));
        assert!((used["a"].share - 0.25).abs() < 1e-9, "{:?}", used["a"]);
        assert_eq!(used["a"].parts.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(), ["agent", "Terminal 1"]);
        assert!((used["b"].share - 0.01).abs() < 1e-9);
        // The tests took 3.8 of 40 seconds and are worth slowing; the agent's own process never is.
        assert_eq!(used["a"].hot, vec![12]);
        assert_eq!(used["a"].all, vec![11, 12, 30]);
        // What a task holds in memory is what its processes hold, by what the editor started for it.
        assert_eq!(used["a"].memory, (10 + 11 + 12 + 30) << 20);
        assert_eq!(used["a"].memory_parts, [("agent".to_string(), 33 << 20), ("Terminal 1".to_string(), 30 << 20)]);
        assert!(used["b"].hot.is_empty(), "the agent itself is all task b has");

        // A child that has ended and is not yet with its parent: the tree's total dips. Nothing is negative,
        // and nothing is counted twice when the total is back.
        let dip = [process(10, 1, 10, 1.2, 0.0), process(11, 10, 10, 5.0, 106.0), process(20, 1, 20, 2.4, 0.0)];
        assert_eq!(probe.shares(&dip, &roots, &HashMap::new(), Some(40.0))["a"].share, 0.0);
        let back = [process(10, 1, 10, 1.2, 0.0), process(11, 10, 10, 5.0, 109.8), process(20, 1, 20, 2.4, 0.0)];
        assert_eq!(probe.shares(&back, &roots, &HashMap::new(), Some(40.0))["a"].share, 0.0);
    }

    #[test]
    fn what_a_task_left_running_outside_its_trees_is_counted_by_its_mark() {
        let roots = HashMap::from([("a".to_string(), vec![Root { name: "agent".into(), pid: 10, agent: true }])]);
        let mark = |pid: u32, task: &str| (pid, task.to_string());
        // The agent and a command of it; a benchmark with a worker and a server, both started by
        // shells of the agent that are gone, each in the group of its shell; something task b left
        // running, whose agent sleeps; and somebody else's program, which has no mark.
        let marked =
            HashMap::from([mark(10, "a"), mark(12, "a"), mark(40, "a"), mark(41, "a"), mark(45, "a"), mark(50, "b")]);
        let table = |command: f64, worker: f64, server: f64, of_b: f64, other: f64| {
            [
                process(1, 0, 1, 0.0, 0.0),
                process(10, 1, 10, 1.0, 0.0),
                process(12, 10, 12, command, 0.0),
                process(40, 1, 39, 0.0, 0.0),
                process(41, 40, 39, worker, 0.0),
                process(45, 1, 44, server, 0.0),
                process(50, 1, 49, of_b, 0.0),
                process(60, 1, 60, other, 0.0),
            ]
        };
        let mut probe = Probe::default();
        probe.shares(&table(0.0, 0.0, 0.0, 0.0, 0.0), &roots, &marked, None);
        let used = probe.shares(&table(0.4, 8.0, 4.0, 2.0, 20.0), &roots, &marked, Some(40.0));

        // The command is in the agent's tree; the benchmark and the server are not, and are the task's all the same.
        assert!((used["a"].share - 0.31).abs() < 1e-9, "{:?}", used["a"]);
        let parts: Vec<(&str, i64)> =
            used["a"].parts.iter().map(|(name, part)| (name.as_str(), (part * 1000.0).round() as i64)).collect();
        assert_eq!(parts, [("agent", 10), (LEFT, 300)], "what was left running is one line, however many it is");
        // All of it can be slowed down and put back, the worker with the benchmark that started it.
        assert_eq!(used["a"].hot, vec![12, 40, 41, 45]);
        assert_eq!(used["a"].all, vec![12, 40, 41, 45]);
        assert_eq!(used["a"].memory, (10 + 12 + 40 + 41 + 45) << 20);

        // A task without an agent has no tree, and what it left running is still its own.
        assert!((used["b"].share - 0.05).abs() < 1e-9, "{:?}", used["b"]);
        assert_eq!(used["b"].all, vec![50]);
        // A program the system ships shows no mark. Its group does: the shell that started it was in the
        // agent's tree at the last look, so what is left in that group is the task's at this one.
        let mut probe_of_groups = Probe::default();
        let with_shell = [process(1, 0, 1, 0.0, 0.0), process(10, 1, 10, 1.0, 0.0), process(30, 10, 30, 0.0, 0.0)];
        probe_of_groups.shares(&with_shell, &roots, &HashMap::new(), None);
        let shell_gone = [process(1, 0, 1, 0.0, 0.0), process(10, 1, 10, 1.0, 0.0), process(31, 1, 30, 4.0, 0.0)];
        let found = probe_of_groups.shares(&shell_gone, &roots, &HashMap::new(), Some(40.0));
        assert_eq!(found["a"].all, vec![31]);
        // It is seen for the first time, so what it used is known from the next look on, and its group is kept.
        let later = [process(1, 0, 1, 0.0, 0.0), process(10, 1, 10, 1.0, 0.0), process(31, 1, 30, 8.0, 0.0)];
        let found = probe_of_groups.shares(&later, &roots, &HashMap::new(), Some(40.0));
        assert!((found["a"].share - 0.1).abs() < 1e-9, "{:?}", found["a"]);

        // A program without a mark is nobody's, and a mark alone makes no task out of nothing.
        assert_eq!(used.len(), 2);
        assert!(!probe.shares(&table(0.4, 8.0, 4.0, 2.0, 20.0), &roots, &HashMap::new(), Some(40.0)).contains_key("b"));
    }

    #[test]
    fn the_mark_of_a_process_is_read_once_and_again_for_a_new_process_with_its_number() {
        let asked = std::cell::RefCell::new(Vec::new());
        let read = |pid: u32| {
            asked.borrow_mut().push(pid);
            (pid == 40).then(|| "a".to_string())
        };
        let mut probe = Probe::default();
        let mut other_user = process(70, 1, 70, 0.0, 0.0);
        other_user.own = None;
        let table = [process(10, 1, 10, 0.0, 0.0), process(40, 1, 39, 0.0, 0.0), other_user];
        assert_eq!(probe.marked(&table, read), HashMap::from([(40, "a".to_string())]));
        // A process of another user says nothing about itself and is not asked.
        asked.borrow_mut().sort_unstable();
        assert_eq!(*asked.borrow(), [10, 40]);

        // The same processes at the next look: nothing is read again, and the mark is still known.
        asked.borrow_mut().clear();
        assert_eq!(probe.marked(&table, read), HashMap::from([(40, "a".to_string())]));
        assert!(asked.borrow().is_empty());

        // Process 10 ended and another one was given its number: that one is asked.
        let mut again = process(10, 1, 10, 0.0, 0.0);
        again.started = 2;
        assert_eq!(probe.marked(&[again, process(40, 1, 39, 0.0, 0.0)], read).len(), 1);
        assert_eq!(*asked.borrow(), [10]);
    }

    #[test]
    fn the_mark_is_found_in_what_each_system_says_of_a_process() {
        // Linux: the entries of the environment, each ended by a zero.
        assert_eq!(mark_in_environ(b"PATH=/usr/bin\0AE_TASK=7c9e-1f\0HOME=/home/me\0"), Some("7c9e-1f".to_string()));
        assert_eq!(mark_in_environ(b"PATH=/usr/bin\0NOT_AE_TASK=x\0"), None);
        assert_eq!(mark_in_environ(b""), None);
        // What is not an id is not a mark: nothing a program wrote there is taken for a task.
        assert_eq!(mark_in_environ(b"AE_TASK=\0"), None);
        assert_eq!(mark_in_environ(b"AE_TASK=../../etc\0"), None);
        assert_eq!(mark_in_environ(format!("AE_TASK={}\0", "a".repeat(81)).as_bytes()), None);

        // macOS: the number of arguments, the path, zeroes, the arguments, then the environment.
        let mut answer = 2i32.to_ne_bytes().to_vec();
        answer.extend_from_slice(
            b"/usr/bin/python3\0\0\0\0python3\0AE_TASK=an-argument\0PATH=/usr/bin\0AE_TASK=7c9e-1f\0\0\0",
        );
        assert_eq!(
            mark_in_procargs(&answer),
            Some("7c9e-1f".to_string()),
            "an argument that looks like the mark is not it"
        );
        let mut none = 1i32.to_ne_bytes().to_vec();
        none.extend_from_slice(b"/bin/sh\0sh\0PATH=/usr/bin\0\0AE_TASK=after-the-end\0");
        assert_eq!(mark_in_procargs(&none), None);
        assert_eq!(mark_in_procargs(b"\x01"), None, "an answer cut short");
    }

    /// Stands in for a program an agent leaves running: it waits and does nothing. Run only by the test below.
    #[test]
    #[ignore = "a program for another test to start"]
    fn a_program_that_only_waits() {
        std::thread::sleep(std::time::Duration::from_secs(30));
    }

    /// Asks the real system: a shell with the mark in its environment sends a program to the
    /// background and ends, as an agent's command does. The program's parent is the system
    /// then, and the mark is still read from it. The program is this test binary itself:
    /// macOS does not show the environment of the programs it ships, such as `sleep`.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn this_system_says_the_mark_of_a_process_that_lost_its_parent() {
        let waits = r#""$TEST_BINARY" --ignored --exact load::measure::tests::a_program_that_only_waits >/dev/null 2>&1 & echo $!"#;
        let said = std::process::Command::new("sh")
            .args(["-c", waits])
            .env("TEST_BINARY", std::env::current_exe().unwrap())
            .env(MARK, "the-mark-of-this-test")
            .output()
            .unwrap();
        let pid: u32 = String::from_utf8_lossy(&said.stdout).trim().parse().unwrap();
        // The shell is gone; the program may need a moment to become itself.
        let mut mark = None;
        for _ in 0..50 {
            mark = system::mark(pid);
            if mark.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        // SAFETY: only sends a signal, to the one process this test started.
        unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
        assert_eq!(mark, Some("the-mark-of-this-test".to_string()));
        assert_eq!(system::mark(u32::MAX >> 1), None, "no such process");
    }

    #[test]
    fn a_terminal_that_is_busy_is_slowed_as_a_whole() {
        let roots = HashMap::from([("a".to_string(), vec![Root { name: "web".into(), pid: 30, agent: false }])]);
        let mut probe = Probe::default();
        probe.shares(&[process(30, 1, 30, 0.0, 0.0), process(31, 30, 31, 0.0, 0.0)], &roots, &HashMap::new(), None);
        let used = probe.shares(
            &[process(30, 1, 30, 0.0, 0.0), process(31, 30, 31, 2.0, 0.0)],
            &roots,
            &HashMap::new(),
            Some(40.0),
        );
        // The shell too: what it starts next is then slow from its first moment.
        assert_eq!(used["a"].hot, vec![30, 31]);
    }

    #[test]
    fn busy_time_is_read_from_counters_that_start_again_when_full() {
        let earlier = Ticks { busy: u64::from(u32::MAX) - 10, idle: 1000, bits: 32 };
        let later = Ticks { busy: 20, idle: 1094, bits: 32 };
        // 31 busy ticks (the counter went round) and 94 idle ones.
        assert!((later.busy_since(&earlier).unwrap() - 31.0 / 125.0).abs() < 1e-9);
        assert_eq!(later.busy_since(&later), None, "no time passed");
    }

    #[test]
    fn what_the_computer_draws_its_power_from_is_read() {
        let on_battery = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t81%; discharging; 4:10 remaining present: true\n";
        let plugged =
            "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t17%; AC attached; not charging present: true\n";
        assert_eq!(battery_of_pmset(on_battery), Some(true));
        assert_eq!(battery_of_pmset(plugged), Some(false));
        assert_eq!(battery_of_pmset(""), None);
        assert_eq!(battery_of_pmset("something new\n"), None);

        let supply = |kind: &str, online: Option<bool>, status: &str| (kind.to_string(), online, status.to_string());
        assert_eq!(
            battery_of_supplies(&[supply("Mains", Some(false), ""), supply("Battery", None, "Discharging")]),
            Some(true)
        );
        assert_eq!(
            battery_of_supplies(&[supply("Mains", Some(true), ""), supply("Battery", None, "Charging")]),
            Some(false)
        );
        assert_eq!(battery_of_supplies(&[supply("Battery", None, "Full")]), Some(false));
        assert_eq!(
            battery_of_supplies(&[supply("USB", Some(true), ""), supply("Battery", None, "Discharging")]),
            Some(false)
        );
        assert_eq!(battery_of_supplies(&[supply("Mains", Some(true), "")]), Some(false), "a desktop computer");
        assert_eq!(battery_of_supplies(&[]), None);
    }

    #[test]
    fn linux_says_it_in_text() {
        let stat = "cpu  100 5 45 800 50 0 0 0 0 0\ncpu0 50 2 20 400 25 0 0 0 0 0\nintr 1\n";
        assert_eq!(ticks_of(stat), Some(Ticks { busy: 150, idle: 850, bits: 64 }));
        assert_eq!(ticks_of("nothing"), None);

        // A program whose name holds a space and a bracket.
        let line = "4242 (tmux: server (1)) S 1 4242 4242 0 -1 4194560 100 0 0 0 250 50 1200 300 20 0 1 0 100 1000 10";
        assert_eq!(
            stat_line(line, 100.0, 4096),
            Some(Proc {
                pid: 4242,
                parent: 1,
                group: 4242,
                started: 100,
                own: Some(3.0),
                ended: Some(15.0),
                memory: Some(10 * 4096)
            })
        );
        assert_eq!(stat_line("rubbish", 100.0, 4096), None);

        let memory =
            "MemTotal:       16000000 kB\nMemFree:          500000 kB\nMemAvailable:    4000000 kB\nBuffers: 1 kB\n";
        assert_eq!(meminfo(memory), Some(Memory { used: 12_000_000 * 1024, total: 16_000_000 * 1024 }));
        assert_eq!(meminfo("MemTotal: 16000000 kB\n"), None, "an old system that does not say what is available");
    }

    /// The one test here that asks the real system, and uses a real processor for a moment: a
    /// shell runs a short busy loop in a child and waits for it, and the child's time must be
    /// found with the shell, in seconds and not in some other unit.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn this_system_says_what_a_process_and_its_ended_children_used() {
        use std::os::unix::process::CommandExt;
        let mut shell = std::process::Command::new("/bin/sh")
            .args(["-c", "/bin/sh -c 'i=0; while [ $i -lt 60000 ]; do i=$((i+1)); done'; sleep 30"])
            .process_group(0)
            .spawn()
            .unwrap();
        let mut seen = None;
        for _ in 0..600 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            let found = system::processes().into_iter().find(|process| process.pid == shell.id());
            if found.is_some_and(|process| process.ended.is_some_and(|ended| ended > 0.0)) {
                seen = found;
                break;
            }
        }
        // SAFETY: only sends a signal, to the group this test started.
        unsafe { libc::killpg(shell.id() as libc::pid_t, libc::SIGKILL) };
        let _ = shell.wait();
        let seen = seen.expect("the shell was listed with the time of its ended child");
        assert_eq!(seen.parent, std::process::id());
        let ended = seen.ended.unwrap();
        assert!((0.005..20.0).contains(&ended), "a short loop takes a moment of processor time, not {ended} s");
        assert!(system::ticks().is_some());
        // Memory: the shell holds some, and the computer has more than is taken.
        assert!(seen.memory.is_some_and(|held| held > 0), "{seen:?}");
        let memory = system::memory().expect("this system says how much memory is taken");
        assert!(memory.used > 0 && memory.used <= memory.total, "{memory:?}");
    }
}
