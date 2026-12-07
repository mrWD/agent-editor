//! Slowing a process down and putting it back to full speed.
//!
//! The usual way to slow a process, a lower priority, is a one-way street: a
//! user may lower it and may not raise it again. So it is no good for holding
//! something back for a while.
//!
//! macOS has a second way that goes both ways: a process can be put in the
//! system's "background" class and taken out of it again, by its own user. A
//! process in that class keeps running, on the cores the system keeps for
//! work that can wait, and gives way to everything else. What it starts from
//! then on is in the class too.
//!
//! Linux and Windows have nothing of the kind without an administrator or a
//! setup of control groups, so there the editor does not slow processes down.

/// Whether this system can slow a process down and put it back.
pub fn available() -> bool {
    cfg!(target_os = "macos")
}

/// Puts a process in the background class. False when the system refused: the process is gone,
/// or it is not the user's.
#[cfg(target_os = "macos")]
pub fn slow(pid: u32) -> bool {
    // SAFETY: three numbers; touches no memory of this process.
    unsafe { libc::setpriority(libc::PRIO_DARWIN_PROCESS, pid as libc::id_t, libc::PRIO_DARWIN_BG) == 0 }
}

/// Takes a process out of the background class. One that is not in it stays as it is.
#[cfg(target_os = "macos")]
pub fn restore(pid: u32) -> bool {
    // SAFETY: as above.
    unsafe { libc::setpriority(libc::PRIO_DARWIN_PROCESS, pid as libc::id_t, 0) == 0 }
}

#[cfg(not(target_os = "macos"))]
pub fn slow(_pid: u32) -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub fn restore(_pid: u32) -> bool {
    false
}

/// Whether a process is in the background class right now. `None` when the system does not say.
///
/// The system has no question for this that works for another process than the one asking,
/// so `ps` is asked for the priority the process runs at: in the background class that is 4,
/// the lowest there is for a program. Slow to ask; the tests ask, the editor does not.
#[cfg(target_os = "macos")]
pub fn is_slow(pid: u32) -> Option<bool> {
    let said = std::process::Command::new("ps").args(["-o", "pri=", "-p", &pid.to_string()]).output().ok()?;
    let priority: u32 = String::from_utf8_lossy(&said.stdout).trim().parse().ok()?;
    Some(priority <= 4)
}

#[cfg(not(target_os = "macos"))]
pub fn is_slow(_pid: u32) -> Option<bool> {
    None
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn a_process_is_slowed_and_put_back_and_one_that_is_gone_is_refused() {
        let mut sleeper = std::process::Command::new("/bin/sleep").arg("60").spawn().unwrap();
        let pid = sleeper.id();
        assert_eq!(is_slow(pid), Some(false));
        assert!(slow(pid));
        assert_eq!(is_slow(pid), Some(true));
        assert!(slow(pid), "slowing twice is slowing once");
        assert!(restore(pid));
        assert_eq!(is_slow(pid), Some(false));
        assert!(restore(pid), "one that is at full speed stays there");
        sleeper.kill().unwrap();
        sleeper.wait().unwrap();
        assert!(!slow(pid), "a process that is gone cannot be slowed");
    }
}
