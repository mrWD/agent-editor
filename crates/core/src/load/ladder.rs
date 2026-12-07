//! The ladder: what to do next about the load, one step at a time.
//!
//! Nothing here touches a process or a task. A round is given the load, the
//! limit and the tasks as they stand, and answers with the steps to take;
//! whoever calls carries them out. So every rule is in one place and can be
//! tried with made-up numbers and a made-up clock.
//!
//! The rules:
//! - The load must be over the limit for a while before anything is done, and
//!   under it by a margin for a while before anything is undone.
//! - One step, then a wait long enough to see what it did.
//! - First nothing new is started. Then one task at a time climbs: its agent
//!   is asked to lighten the load, its commands are slowed down, its next turn
//!   is held. Only when it has no rung left does another task begin.
//! - Tasks in the background go first, then the heaviest. A task the user
//!   marked as important comes after all the others.
//! - Never: the task on screen, the last task that is working, a task that
//!   waits for the user's answer (its commands may still be slowed).
//! - Undoing goes the other way round, one task at a time, the last one held first.
//! - No task is held for ever: when its wait is up it goes on, and the next
//!   one takes its place.

use std::collections::{HashMap, HashSet};

/// How far under the limit the load must be before anything is let go, in points of a percent.
pub const MARGIN: f64 = 10.0;
/// A task that takes less of the machine than this, in percent, is not worth touching.
pub const WORTH: f64 = 3.0;

/// How long each thing takes, in milliseconds. All of it follows from how often the load is looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pace {
    /// The load is the average over this long.
    pub window: u64,
    /// Over the limit for this long: time to act.
    pub act_after: u64,
    /// After a step, this long passes before the next one.
    pub settle: u64,
    /// Under the limit by the margin for this long: time to let go.
    pub release_after: u64,
    /// The longest a task is held.
    pub max_hold: u64,
}

impl Pace {
    /// Looking every three seconds: a window of half a minute, twenty seconds over before acting,
    /// half a minute between steps, ten minutes at most for one task.
    pub fn of(every_ms: u64) -> Self {
        Self {
            window: every_ms * 10,
            act_after: every_ms * 7,
            settle: every_ms * 10,
            release_after: every_ms * 10,
            max_hold: every_ms * 200,
        }
    }
}

/// What a task's agent is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Doing {
    /// In the middle of a turn.
    Working,
    /// Its turn is over; it waits for the next message.
    Idle,
    /// It asked the user something and waits for the answer.
    Asks,
    /// No agent process.
    Asleep,
}

/// A task as a round sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct Seen {
    pub id: String,
    /// What its processes take of the whole machine, in percent, averaged over the window.
    pub share: f64,
    pub doing: Doing,
    /// A window of the editor shows it.
    pub on_screen: bool,
    /// Started by an automation, or an entrant of a race.
    pub background: bool,
    /// Marked by the user as one that matters: its turn to be held back comes last.
    pub important: bool,
    /// Its agent can be sent a note: it speaks the protocol and is running.
    pub can_be_told: bool,
    /// It has processes that are busy, and this system can slow a process down.
    pub can_be_slowed: bool,
    /// Something will start its next turn without the user: a team that is under way.
    pub has_next_turn: bool,
}

/// A task that is being held back.
#[derive(Debug, Clone, PartialEq)]
pub struct Held {
    pub task_id: String,
    /// Its commands run in the system's background class.
    pub slowed: bool,
    /// Its next turn does not begin.
    pub held: bool,
    pub since: u64,
    /// What it took when the first step was taken, in percent.
    pub share: f64,
    /// The load and the limit at that moment, and for how long the load had been over.
    pub busy: f64,
    pub limit: u8,
    pub over_for: u64,
}

/// Why a task is let go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// The load fell.
    Lower,
    /// It waited as long as a task is held.
    Waited,
    /// The user opened it.
    Opened,
    /// The user wrote to it.
    Wrote,
    /// The user let it go.
    ByHand,
    /// The limit was turned off.
    NoLimit,
    /// The task is no more.
    Gone,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    /// From now on nothing new is started by the editor itself.
    HoldNew,
    /// The load is down and everything is let go: what waited may start.
    LetNew,
    /// Ask the task's agent to lighten the load.
    Tell {
        task_id: String,
    },
    /// Slow the task's busy commands down.
    Slow {
        task_id: String,
    },
    /// Do not begin the task's next turn.
    Hold {
        task_id: String,
    },
    Release {
        held: Held,
        why: Why,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Rung {
    Tell,
    Slow,
    Hold,
}

/// Where the editor stands with the load.
#[derive(Debug, Default)]
pub struct Ladder {
    over_since: Option<u64>,
    under_since: Option<u64>,
    last_step: Option<u64>,
    /// True from the first step until everything is let go again: one stretch of overload.
    pub episode: bool,
    /// The tasks held back, in the order they were first touched.
    pub held: Vec<Held>,
    /// The tasks whose agent was asked in this episode. Each is asked once.
    pub told: HashSet<String>,
    /// The tasks whose wait was up, with when: they go to the back of the queue.
    rested: HashMap<String, u64>,
    /// The tasks the user took out of it by hand in this episode.
    spared: HashSet<String>,
}

impl Ladder {
    /// For how long the load has been over the limit.
    pub fn over_for(&self, now: u64) -> Option<u64> {
        self.over_since.map(|since| now.saturating_sub(since))
    }

    pub fn holds(&self, task_id: &str) -> Option<&Held> {
        self.held.iter().find(|held| held.task_id == task_id)
    }

    /// Whether a task's next turn is being held.
    pub fn holds_turn(&self, task_id: &str) -> bool {
        self.holds(task_id).is_some_and(|held| held.held)
    }

    /// Lets one task go because the user wants it to. It is not held again in this episode.
    pub fn release(&mut self, task_id: &str, why: Why) -> Option<Step> {
        let at = self.held.iter().position(|held| held.task_id == task_id)?;
        if matches!(why, Why::ByHand | Why::Wrote) {
            self.spared.insert(task_id.to_string());
        }
        Some(Step::Release { held: self.held.remove(at), why })
    }

    /// Everything is let go at once and the episode is over.
    fn end(&mut self, why: Why) -> Vec<Step> {
        let mut steps: Vec<Step> = self.held.drain(..).rev().map(|held| Step::Release { held, why }).collect();
        if self.episode {
            steps.push(Step::LetNew);
        }
        *self = Self::default();
        steps
    }

    /// One look: `busy` is the load in percent, averaged over the window. Answers the steps to
    /// take now, which this has already written down as taken.
    pub fn round(&mut self, now: u64, busy: f64, limit: Option<u8>, tasks: &[Seen], pace: &Pace) -> Vec<Step> {
        // A limit of 100 limits nothing: the load is shown and that is all.
        let Some(limit) = limit.filter(|limit| *limit < 100) else { return self.end(Why::NoLimit) };
        let mut steps = Vec::new();
        // A task that is gone, or that the user has opened, is not held any more.
        let mut at = 0;
        while at < self.held.len() {
            let seen = tasks.iter().find(|task| task.id == self.held[at].task_id);
            match seen {
                Some(task) if !task.on_screen => at += 1,
                Some(_) => steps.push(Step::Release { held: self.held.remove(at), why: Why::Opened }),
                None => steps.push(Step::Release { held: self.held.remove(at), why: Why::Gone }),
            }
        }

        let limit_f = f64::from(limit);
        if busy > limit_f {
            self.over_since.get_or_insert(now);
        } else {
            self.over_since = None;
        }
        if busy < limit_f - MARGIN.min(limit_f / 2.0) {
            self.under_since.get_or_insert(now);
        } else {
            self.under_since = None;
        }

        // A wait that is up ends whatever the load: the next round picks who is held in its place.
        if let Some(at) = self.held.iter().position(|held| now.saturating_sub(held.since) >= pace.max_hold) {
            let held = self.held.remove(at);
            self.rested.insert(held.task_id.clone(), now);
            self.last_step = Some(now);
            steps.push(Step::Release { held, why: Why::Waited });
            return steps;
        }

        let settled = self.last_step.is_none_or(|at| now.saturating_sub(at) >= pace.settle);
        let over_for = self.over_for(now);
        if over_for.is_some_and(|over| over >= pace.act_after) {
            if !self.episode {
                self.episode = true;
                steps.push(Step::HoldNew);
            }
            if settled && let Some((task, rung)) = self.pick(tasks) {
                let task_id = task.id.clone();
                self.last_step = Some(now);
                if rung == Rung::Tell {
                    self.told.insert(task_id.clone());
                    steps.push(Step::Tell { task_id });
                } else {
                    let fresh = Held {
                        task_id: task_id.clone(),
                        slowed: false,
                        held: false,
                        since: now,
                        share: task.share,
                        busy,
                        limit,
                        over_for: over_for.unwrap_or(0),
                    };
                    if self.holds(&task_id).is_none() {
                        self.held.push(fresh);
                    }
                    let entry = self.held.iter_mut().find(|held| held.task_id == task_id).expect("just added");
                    if rung == Rung::Slow {
                        entry.slowed = true;
                        steps.push(Step::Slow { task_id });
                    } else {
                        entry.held = true;
                        steps.push(Step::Hold { task_id });
                    }
                }
            }
            return steps;
        }

        let under = self.under_since.is_some_and(|since| now.saturating_sub(since) >= pace.release_after);
        if under && settled {
            if let Some(held) = self.held.pop() {
                self.last_step = Some(now);
                steps.push(Step::Release { held, why: Why::Lower });
            } else if self.episode {
                self.episode = false;
                self.told.clear();
                self.rested.clear();
                self.spared.clear();
                self.last_step = None;
                steps.push(Step::LetNew);
            }
        }
        steps
    }

    /// The next rung of a task, if it has one left.
    fn rung(&self, task: &Seen, working_free: usize) -> Option<Rung> {
        let entry = self.holds(&task.id);
        // At least one task goes on working, always: the last one that does is left alone.
        if task.doing == Doing::Working && !entry.is_some_and(|held| held.held) && working_free <= 1 {
            return None;
        }
        // One that waits for the user's answer takes nothing itself; only its commands can be slowed.
        let asks = task.doing == Doing::Asks;
        if !asks && task.can_be_told && !self.told.contains(&task.id) {
            return Some(Rung::Tell);
        }
        if task.can_be_slowed && !entry.is_some_and(|held| held.slowed) {
            return Some(Rung::Slow);
        }
        let turns = task.doing == Doing::Working || task.has_next_turn;
        if !asks && turns && !entry.is_some_and(|held| held.held) {
            return Some(Rung::Hold);
        }
        None
    }

    /// The task to take the next step with, and the step.
    fn pick<'a>(&self, tasks: &'a [Seen]) -> Option<(&'a Seen, Rung)> {
        let working_free =
            tasks.iter().filter(|task| task.doing == Doing::Working && !self.holds_turn(&task.id)).count();
        let mut queue: Vec<&Seen> = tasks
            .iter()
            .filter(|task| !task.on_screen && task.share >= WORTH && !self.spared.contains(&task.id))
            .collect();
        // A task that is on the ladder climbs on before another one begins: the one touched last first.
        // Then those in the background, then the heaviest; among those, the ones the user marked as
        // important come after all that are not. One whose wait was up comes last.
        let rank = |task: &Seen| -> (u8, u64, u8) {
            if let Some(at) = self.rested.get(&task.id) {
                return (2, *at, 0);
            }
            if let Some(place) = self.held.iter().position(|held| held.task_id == task.id) {
                return (0, (self.held.len() - place) as u64, 0);
            }
            if self.told.contains(&task.id) {
                return (0, u64::MAX, 0);
            }
            (1, u64::from(task.important), u8::from(!task.background))
        };
        queue.sort_by(|a, b| rank(a).cmp(&rank(b)).then(b.share.total_cmp(&a.share)).then(a.id.cmp(&b.id)));
        queue.into_iter().find_map(|task| Some((task, self.rung(task, working_free)?)))
    }

    /// Why no step is taken although the load is over the limit: in words for the user, or `None`
    /// when there is a step to take.
    pub fn stuck(&self, tasks: &[Seen]) -> Option<&'static str> {
        if !self.episode || self.over_since.is_none() || self.pick(tasks).is_some() {
            return None;
        }
        let heavy = |task: &&Seen| task.share >= WORTH && self.holds(&task.id).is_none();
        Some(if tasks.iter().filter(heavy).count() == 0 {
            "Nothing more of the editor’s to hold back: the rest is other programs on this computer."
        } else {
            "The editor has no step left to take. What still runs is the task on screen, the last task that is \
             working, one that waits for you or one you let go on, none of which it holds back, or it has nothing \
             left to slow down or hold."
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A second between looks: a window of 10 s, 7 s over before acting, 10 s between steps, 200 s at most.
    const PACE: Pace =
        Pace { window: 10_000, act_after: 7_000, settle: 10_000, release_after: 10_000, max_hold: 200_000 };

    fn task(id: &str, share: f64) -> Seen {
        Seen {
            id: id.into(),
            share,
            doing: Doing::Working,
            on_screen: false,
            background: false,
            important: false,
            can_be_told: true,
            can_be_slowed: true,
            has_next_turn: false,
        }
    }

    /// Looks every second from `from` for `seconds` at a load that stays the same, and returns
    /// the steps with the second each was taken in.
    fn run(ladder: &mut Ladder, from: u64, seconds: u64, busy: f64, tasks: &[Seen]) -> Vec<(u64, Step)> {
        let mut taken = Vec::new();
        for second in from..from + seconds {
            for step in ladder.round(second * 1000, busy, Some(70), tasks, &PACE) {
                taken.push((second, step));
            }
        }
        taken
    }

    fn names(taken: &[(u64, Step)]) -> Vec<String> {
        taken
            .iter()
            .map(|(second, step)| {
                let what = match step {
                    Step::HoldNew => "hold new".to_string(),
                    Step::LetNew => "let new".to_string(),
                    Step::Tell { task_id } => format!("tell {task_id}"),
                    Step::Slow { task_id } => format!("slow {task_id}"),
                    Step::Hold { task_id } => format!("hold {task_id}"),
                    Step::Release { held, why } => format!("release {} {why:?}", held.task_id),
                };
                format!("{second}: {what}")
            })
            .collect()
    }

    #[test]
    fn a_short_burst_is_no_reason_and_a_long_one_is_answered_one_step_at_a_time() {
        let tasks = [task("a", 35.0), task("b", 20.0)];
        let mut ladder = Ladder::default();
        // Six seconds over, then under again: nothing.
        assert_eq!(names(&run(&mut ladder, 0, 6, 82.0, &tasks)), Vec::<String>::new());
        assert_eq!(names(&run(&mut ladder, 6, 3, 60.0, &tasks)), Vec::<String>::new());
        assert!(!ladder.episode);

        // Over for good: after 7 s nothing new starts and the heaviest task is asked; each next
        // step waits 10 s to see what the last one did, and the task climbs one rung at a time.
        let taken = run(&mut ladder, 10, 60, 82.0, &tasks);
        assert_eq!(names(&taken), ["17: hold new", "17: tell a", "27: slow a", "37: hold a"]);
        // b is the last one working now: nothing is done to it, however long the load stays up.
        assert_eq!(names(&run(&mut ladder, 70, 30, 82.0, &tasks)), Vec::<String>::new());
        assert!(ladder.stuck(&tasks).is_some_and(|why| why.contains("the last task that is working")));
        let a = ladder.holds("a").unwrap();
        assert_eq!((a.slowed, a.held, a.since, a.share, a.over_for), (true, true, 27_000, 35.0, 17_000));
        assert!(ladder.holds_turn("a") && !ladder.holds_turn("b"));
    }

    #[test]
    fn when_the_load_falls_tasks_are_let_go_one_at_a_time_the_last_one_first() {
        let tasks = [task("a", 35.0), task("b", 20.0), task("c", 10.0)];
        let mut ladder = Ladder::default();
        let taken = run(&mut ladder, 0, 80, 82.0, &tasks);
        assert_eq!(names(&taken)[4..], ["37: tell b", "47: slow b", "57: hold b"]);
        assert_eq!(ladder.held.iter().map(|held| held.task_id.as_str()).collect::<Vec<_>>(), ["a", "b"]);

        // Under the limit but not by the margin: everything stays as it is.
        assert_eq!(names(&run(&mut ladder, 80, 30, 65.0, &tasks)), Vec::<String>::new());
        // Under by the margin for 10 s: b goes first, a 10 s later, and then what waited may start.
        let taken = run(&mut ladder, 110, 40, 55.0, &tasks);
        assert_eq!(names(&taken), ["120: release b Lower", "130: release a Lower", "140: let new"]);
        assert!(!ladder.episode && ladder.told.is_empty());

        // A new episode: each agent may be asked again.
        let again = run(&mut ladder, 150, 10, 82.0, &tasks);
        assert_eq!(names(&again), ["157: hold new", "157: tell a"]);
    }

    #[test]
    fn the_task_on_screen_the_last_one_working_and_one_that_asks_are_left_alone() {
        // The user is looking at a task whose turn is over, with a heavy server of its own.
        let mut on_screen = task("a", 50.0);
        on_screen.on_screen = true;
        on_screen.doing = Doing::Idle;
        let mut asks = task("b", 20.0);
        asks.doing = Doing::Asks;
        let only = task("c", 10.0);
        // Too light to be worth a step.
        let mut light = task("d", 1.0);
        light.doing = Doing::Idle;
        let tasks = [on_screen, asks, only, light];
        let mut ladder = Ladder::default();
        // The one that asks is not told and its turn is not held, but its commands are slowed.
        let taken = run(&mut ladder, 0, 60, 90.0, &tasks);
        assert_eq!(names(&taken), ["7: hold new", "7: slow b"]);
        assert!(ladder.stuck(&tasks).is_some());

        // A second task at work: now one of the two can be held, and the other never is.
        let mut tasks = tasks.to_vec();
        tasks.push(task("e", 8.0));
        let taken = run(&mut ladder, 60, 60, 90.0, &tasks);
        assert_eq!(names(&taken), ["60: tell c", "70: slow c", "80: hold c"]);
    }

    #[test]
    fn background_tasks_go_first_then_the_heaviest_and_idle_ones_are_not_held() {
        let mut background = task("b", 5.0);
        background.background = true;
        let mut idle = task("c", 40.0);
        idle.doing = Doing::Idle;
        let tasks = [task("a", 30.0), background, idle, task("d", 6.0)];
        let mut ladder = Ladder::default();
        let taken = run(&mut ladder, 0, 100, 90.0, &tasks);
        // An idle task has no next turn to hold: it is asked and slowed, and that is all.
        assert_eq!(
            names(&taken),
            [
                "7: hold new",
                "7: tell b",
                "17: slow b",
                "27: hold b",
                "37: tell c",
                "47: slow c",
                "57: tell a",
                "67: slow a",
                "77: hold a"
            ]
        );
        // d is the last one working: it is left alone.
        assert!(ladder.holds("d").is_none() && !ladder.told.contains("d"));
        // With a team under way an idle task has a next turn, and that can be held.
        let mut team = task("t", 40.0);
        team.doing = Doing::Idle;
        team.has_next_turn = true;
        team.can_be_told = false;
        team.can_be_slowed = false;
        let mut ladder = Ladder::default();
        assert_eq!(names(&run(&mut ladder, 0, 10, 90.0, &[team])), ["7: hold new", "7: hold t"]);
    }

    #[test]
    fn a_task_marked_as_important_is_the_last_to_be_held_back() {
        let mut heavy = task("a", 40.0);
        heavy.important = true;
        // Important beats both "the heaviest first" and "background first".
        let mut important_background = task("d", 30.0);
        important_background.important = true;
        important_background.background = true;
        let tasks = [heavy, task("b", 20.0), task("c", 10.0), important_background];
        let mut ladder = Ladder::default();
        let taken = run(&mut ladder, 0, 100, 90.0, &tasks);
        assert_eq!(
            names(&taken),
            [
                "7: hold new",
                "7: tell b",
                "17: slow b",
                "27: hold b",
                "37: tell c",
                "47: slow c",
                "57: hold c",
                // Only when the others are held: the important ones, the one in the background first.
                "67: tell d",
                "77: slow d",
                "87: hold d"
            ]
        );
        // The one that is left is the last task that is working: important or not, it is left alone.
        assert!(!ladder.told.contains("a"));
        // It is last in the queue, not out of it: with nobody else to hold, it is held.
        let mut alone = [task("a", 40.0), task("z", 1.0)];
        alone[0].important = true;
        let mut ladder = Ladder::default();
        assert_eq!(names(&run(&mut ladder, 0, 10, 90.0, &alone)), ["7: hold new", "7: tell a"]);
    }

    #[test]
    fn no_task_is_held_for_ever_and_the_next_one_takes_its_place() {
        // Nothing but holding the turn, to keep the story short.
        let plain = |id: &str, share: f64| {
            let mut one = task(id, share);
            one.can_be_told = false;
            one.can_be_slowed = false;
            one
        };
        let tasks = [plain("a", 35.0), plain("b", 20.0), plain("c", 10.0)];
        let mut ladder = Ladder::default();
        assert_eq!(names(&run(&mut ladder, 0, 30, 90.0, &tasks)), ["7: hold new", "7: hold a", "17: hold b"]);
        // 200 s after each was held it goes on. With a and b at work again c is not the last one
        // working any more, and it has not had its turn at waiting: it takes their place.
        let taken = run(&mut ladder, 30, 200, 90.0, &tasks);
        assert_eq!(names(&taken), ["207: release a Waited", "217: release b Waited", "227: hold c"]);
        // Then the one that has rested longest: round and round, and never all three at once.
        let taken = run(&mut ladder, 230, 20, 90.0, &tasks);
        assert_eq!(names(&taken), ["237: hold a"]);
        assert!(ladder.holds_turn("a") && ladder.holds_turn("c") && !ladder.holds_turn("b"));
        assert_eq!(names(&run(&mut ladder, 250, 30, 90.0, &tasks)), Vec::<String>::new(), "b is the last one working");
    }

    #[test]
    fn a_task_the_user_opens_writes_to_or_lets_go_is_let_go_at_once() {
        let tasks = [task("a", 35.0), task("b", 20.0), task("c", 10.0)];
        let mut ladder = Ladder::default();
        run(&mut ladder, 0, 80, 82.0, &tasks);
        assert!(ladder.holds("a").is_some() && ladder.holds("b").is_some());

        // Opened: let go in the next round, whatever the load. With b at work again, c is not the
        // last one working any more and takes its place.
        let mut opened = tasks.to_vec();
        opened[1].on_screen = true;
        assert_eq!(names(&run(&mut ladder, 80, 1, 82.0, &opened)), ["80: release b Opened", "80: tell c"]);

        // Let go by hand: not held again in this episode, although it is the heaviest.
        assert!(matches!(ladder.release("a", Why::ByHand), Some(Step::Release { why: Why::ByHand, .. })));
        assert_eq!(ladder.release("a", Why::ByHand), None, "it is not held any more");
        let taken = run(&mut ladder, 81, 60, 82.0, &tasks);
        assert!(
            taken
                .iter()
                .all(|(_, step)| !matches!(step, Step::Slow { task_id } | Step::Hold { task_id } if task_id == "a")),
            "{:?}",
            names(&taken)
        );

        // A task that is no more is dropped without a word to anyone.
        let mut ladder = Ladder::default();
        run(&mut ladder, 0, 40, 82.0, &tasks);
        let left = [tasks[1].clone(), tasks[2].clone()];
        assert_eq!(names(&run(&mut ladder, 40, 1, 82.0, &left)), ["40: release a Gone"]);
    }

    #[test]
    fn without_a_limit_everything_is_let_go_and_a_hundred_is_no_limit() {
        let tasks = [task("a", 35.0), task("b", 20.0)];
        let mut ladder = Ladder::default();
        run(&mut ladder, 0, 40, 82.0, &tasks);
        assert!(ladder.holds("a").is_some());
        let steps = ladder.round(41_000, 82.0, None, &tasks, &PACE);
        assert!(matches!(steps.as_slice(), [Step::Release { why: Why::NoLimit, .. }, Step::LetNew]), "{steps:?}");
        assert!(!ladder.episode && ladder.held.is_empty());
        for second in 42..90 {
            assert_eq!(ladder.round(second * 1000, 99.0, Some(100), &tasks, &PACE), vec![]);
        }
    }

    #[test]
    fn a_low_limit_has_a_margin_that_fits_under_it() {
        let tasks = [task("a", 35.0), task("b", 20.0)];
        let mut ladder = Ladder::default();
        for second in 0..40 {
            ladder.round(second * 1000, 30.0, Some(10), &tasks, &PACE);
        }
        assert!(ladder.holds("a").is_some());
        // Under 5 % (half of the limit) counts as down; a margin of 10 points would never be reached.
        let mut let_go = Vec::new();
        for second in 40..60 {
            let_go.extend(ladder.round(second * 1000, 4.0, Some(10), &tasks, &PACE));
        }
        assert!(let_go.iter().any(|step| matches!(step, Step::Release { why: Why::Lower, .. })), "{let_go:?}");
    }
}
