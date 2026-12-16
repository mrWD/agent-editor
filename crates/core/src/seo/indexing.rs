//! Whether a search robot can find and index the whole site a task serves.
//!
//! `crawl` walks the site and gathers; this says what is wrong with what was
//! gathered, by rules that are each a fact about the site and none a matter of
//! taste:
//!
//! - **robots.txt**: a server that fails over it, a file that closes the
//!   whole site to Googlebot, to Bingbot or to all robots, the lines robots
//!   skip, a sitemap it names that is not there;
//! - **the sitemap**: a file robots cannot read, more addresses than the
//!   protocol allows, an address that does not answer 200, that robots.txt
//!   closes, that keeps itself out of the index (`noindex`), a day that has not
//!   come yet;
//! - **answers**: an address pages link to that answers 4xx or 5xx, a page
//!   that answers 200 and says it is not found, a redirect that takes more
//!   than one step or runs in a ring, a redirect "for now" between two ways
//!   of writing one address;
//! - **canonical addresses**: a page that names as canonical a page which is
//!   not canonical itself, and one page answering under two addresses;
//! - **orphans**: a page of the sitemap no page of the site links to.
//!
//! With the base of the task running on this computer, the same walk is made
//! through the base, and every finding is marked as new with the task or as
//! it was before; what the task fixed is listed too.
//!
//! A walk takes a while, so it is started by a press and runs beside
//! everything else: `indexing.run` starts it, `indexing.stop` ends it after
//! the request it is at, and what it found is kept with the task until the
//! next one (`kept`).

use super::crawl::{self, Caps, Cut, Page, Walk, plain_address, same_address};
use super::fetch::{Caller, Robot, Site};
use super::findings::{Finding, Level, Place};
use super::robots::Standing;
use super::sitemap::Day;
use crate::preview::Target;
use crate::server::AppState;
use crate::tasks::{Manager, now_ms};
use anyhow::{Result, anyhow, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

/// The robots a site is looked at for: the two large search engines by name, and every robot
/// that has no rules of its own.
const SEARCH_ROBOTS: [&str; 3] = ["Googlebot", "Bingbot", "*"];
/// How many findings of one kind are said one by one. The rest are counted.
const MOST_ALIKE: usize = 40;
/// How many pages the base has and the task was never led to are asked of the task.
const MOST_GONE: usize = 50;
/// How many of the pages that link to an address are named in a finding.
const MOST_NAMED: usize = 3;

/// What a robot is called in a sentence.
fn robot_name(robot: &str) -> &str {
    if robot == "*" { "all robots" } else { robot }
}

fn listed(paths: &[String]) -> String {
    let named: Vec<String> = paths.iter().take(MOST_NAMED).map(|path| format!("`{path}`")).collect();
    match paths.len() {
        0..=MOST_NAMED => named.join(", "),
        more => format!("{} and {} more", named.join(", "), more - MOST_NAMED),
    }
}

/// Names as they stand in a sentence: "Googlebot, Bingbot and all robots".
fn in_a_row(names: &[&str]) -> String {
    match names.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => names.join(""),
    }
}

/// What an address answered, as it is said in a finding: "answers 404", "does not answer (…)".
fn answered(page: &Page) -> String {
    match &page.silent {
        Some(why) => format!("does not answer ({why})"),
        None => format!("answers {}", page.status),
    }
}

/// The findings of one walk, gathered kind by kind so that a long list of one kind is cut.
struct Found {
    all: Vec<Finding>,
    counts: HashMap<&'static str, usize>,
}

impl Found {
    fn add(&mut self, finding: Finding) {
        let count = self.counts.entry(finding.kind).or_insert(0);
        *count += 1;
        if *count <= MOST_ALIKE {
            self.all.push(finding);
        }
    }

    fn error(&mut self, kind: &'static str, subject: &str, text: String) {
        self.add(Finding::error(kind, text).about(subject));
    }

    fn warning(&mut self, kind: &'static str, subject: &str, text: String) {
        self.add(Finding::warning(kind, text).about(subject));
    }

    /// The findings, the errors first, with a line for each kind that had more than are listed.
    fn done(mut self) -> Vec<Finding> {
        let mut more: Vec<(&'static str, usize)> =
            self.counts.iter().filter(|(_, count)| **count > MOST_ALIKE).map(|(kind, count)| (*kind, *count)).collect();
        more.sort();
        for (kind, count) in more {
            let level = self.all.iter().find(|finding| finding.kind == kind).map_or(Level::Warning, |one| one.level);
            let text = format!("{} more findings of this kind (`{kind}`) are not listed.", count - MOST_ALIKE);
            self.all.push(Finding { level, ..Finding::warning(kind, text).about("more") });
        }
        self.all.sort_by_key(|finding| finding.level != Level::Error);
        self.all
    }
}

/// The robots of `SEARCH_ROBOTS` an address is closed to, by robots.txt.
fn closed_to(walk: &Walk, path: &str) -> Vec<&'static str> {
    SEARCH_ROBOTS.into_iter().filter(|robot| !walk.robots.robots.allows(robot, path).allowed).collect()
}

/// A file of the site as a place in the task's code, when the server sent a file of the task as it is.
fn file_place(root: Option<&Path>, path: &str, sent: &str, line: u32) -> Option<Place> {
    let file = super::source::file_served(root?, path, sent)?;
    Some(Place { file, line: (line > 0).then_some(line), column: None, nearby: false })
}

fn about_robots(walk: &Walk, root: Option<&Path>, found: &mut Found) {
    let file = &walk.robots;
    let robots = &file.robots;
    if robots.standing == Standing::Unreachable {
        let how = match file.status {
            Some(status) => format!("answers {status}"),
            None => "gives no answer".to_string(),
        };
        let text = format!(
            "`/robots.txt` {how}. A robot that cannot read the rules takes the whole site for closed until it can. A site without rules answers 404 there, not an error."
        );
        found.error("robots.unreachable", "", text);
    }
    if let Some(note) = file.note.as_ref().filter(|_| file.status.is_some_and(|status| status < 400)) {
        found.warning("robots.notfile", "", format!("`/robots.txt`: {note}"));
    }
    // Said once for the robots that go by the same lines.
    let all_closed = robots.standing == Standing::Read && robots.closes_all("*");
    for robot in SEARCH_ROBOTS {
        let (_, goes_by) = robots.rules_for(robot);
        let own = robot == "*" || goes_by == Some("own");
        if robots.standing != Standing::Read || !robots.closes_all(robot) || (!own && all_closed) {
            continue;
        }
        let line = robots.allows(robot, "/").rule.map_or(0, |rule| rule.line);
        let whom = match robot {
            "*" => "every robot that has no rules of its own, the search engines among them".to_string(),
            named => named.to_string(),
        };
        let text = format!(
            "`/robots.txt` closes the whole site to {whom} (`Disallow: /`, line {line}). Nothing of the site is read, and in time nothing of it is found."
        );
        let mut finding = Finding::error("robots.closed", text).about(robot);
        finding.place = file_place(root, "/robots.txt", &file.sent, line);
        found.add(finding);
    }
    for problem in &robots.problems {
        let text = match problem.line {
            0 => format!("`/robots.txt`: {}", problem.text),
            line => format!("`/robots.txt`, line {line}: {}", problem.text),
        };
        let mut finding = Finding::warning("robots.line", text).about(problem.text.clone());
        finding.place = file_place(root, "/robots.txt", &file.sent, problem.line);
        found.add(finding);
    }
    for (address, line) in &robots.sitemaps {
        let named =
            walk.sitemaps.iter().find(|one| one.from == "robots.txt" && sitemap_named(walk, address, &one.path));
        let Some(named) = named else { continue };
        let problem = match named.status {
            Some(200) => continue,
            Some(status) => format!("which answers {status}"),
            None if named.path.contains("://") || !named.path.starts_with('/') => {
                "which is not an address of this site, so it was not asked".to_string()
            }
            None => "which gives no answer".to_string(),
        };
        let text = format!("`/robots.txt` names the sitemap `{address}` (line {line}), {problem}.");
        let mut finding = match named.status {
            None if !named.path.starts_with('/') || named.path.contains("://") => {
                Finding::warning("robots.sitemap", text)
            }
            _ => Finding::error("robots.sitemap", text),
        };
        finding = finding.about(address.clone());
        finding.place = file_place(root, "/robots.txt", &file.sent, *line);
        found.add(finding);
    }
}

/// Whether a `Sitemap` line of robots.txt is the file the walk asked for at `path`.
fn sitemap_named(walk: &Walk, address: &str, path: &str) -> bool {
    address == path || crawl::own_path(&walk.site, address).is_some_and(|own| own == path)
}

fn about_sitemaps(walk: &Walk, root: Option<&Path>, found: &mut Found) {
    let read = walk.sitemaps.iter().filter(|file| file.kind.is_some()).count();
    let broken = walk.sitemaps.iter().filter(|file| file.broken.is_some()).count();
    if read == 0 && broken == 0 && walk.robots.robots.sitemaps.is_empty() {
        let text = "The site has no sitemap: `/robots.txt` names none, and there is none at `/sitemap.xml`. Robots then find only the pages that other pages link to.";
        found.warning("sitemap.none", "", text.into());
    }
    for file in &walk.sitemaps {
        if file.from == "guess" && file.kind.is_some() && walk.robots.robots.standing == Standing::Read {
            let text = format!(
                "The sitemap at `{}` is not named in `/robots.txt`. A line `Sitemap:` with its whole address tells every robot where it is.",
                file.path
            );
            found.warning("sitemap.unnamed", &file.path, text);
        }
        if let Some(problem) = &file.broken {
            let text = format!(
                "The sitemap `{}` cannot be read (line {}, column {}): {} Robots take nothing from it.",
                file.path, problem.line, problem.column, problem.text
            );
            let mut finding = Finding::error("sitemap.broken", text).about(file.path.clone());
            finding.place = file_place(root, &file.path, &file.sent, problem.line);
            found.add(finding);
        }
        for problem in &file.problems {
            let (kind, level): (&'static str, Level) = match problem.kind {
                "count" => ("sitemap.count", Level::Error),
                "size" => ("sitemap.size", Level::Error),
                "loc.missing" | "loc.form" | "loc.long" => ("sitemap.address", Level::Error),
                "lastmod.future" => ("sitemap.future", Level::Warning),
                _ => ("sitemap.day", Level::Warning),
            };
            let text = match problem.line {
                0 => format!("The sitemap `{}`: {}", file.path, problem.text),
                line => format!("The sitemap `{}`, line {line}: {}", file.path, problem.text),
            };
            let mut finding =
                Finding { level, ..Finding::warning(kind, text) }.about(format!("{} {}", file.path, problem.text));
            finding.place = file_place(root, &file.path, &file.sent, problem.line);
            found.add(finding);
        }
    }
    if walk.listed_elsewhere > 0 {
        let text = format!(
            "{} of the sitemap {} not of this site, such as `{}`. A sitemap lists the addresses of its own site; robots drop the others.",
            if walk.listed_elsewhere == 1 {
                "One address".to_string()
            } else {
                format!("{} addresses", walk.listed_elsewhere)
            },
            if walk.listed_elsewhere == 1 { "is" } else { "are" },
            walk.first_elsewhere.as_deref().unwrap_or_default(),
        );
        found.warning("sitemap.elsewhere", "", text);
    }

    let mut seen = HashSet::new();
    for listed in walk.listed.iter().filter(|listed| seen.insert(listed.path.as_str())) {
        let path = &listed.path;
        let place = |found_at: &crawl::Listed| {
            let sent = walk.sitemaps.iter().find(|file| file.path == found_at.file).map(|file| file.sent.as_str());
            file_place(root, &found_at.file, sent.unwrap_or_default(), found_at.line)
        };
        let closed = closed_to(walk, path);
        if !closed.is_empty() && walk.robots.robots.standing == Standing::Read {
            let rule = walk.robots.robots.allows(closed[0], path).rule;
            let by =
                rule.map_or_else(String::new, |rule| format!(" (`Disallow: {}`, line {})", rule.pattern, rule.line));
            let whom: Vec<&str> = closed.iter().map(|robot| robot_name(robot)).collect();
            let text = format!(
                "`{path}` is in the sitemap, and `/robots.txt` closes it to {}{by}. The site asks robots to find a page it forbids them to read.",
                in_a_row(&whom)
            );
            let mut finding = Finding::error("sitemap.closed", text).about(path.clone());
            finding.place = place(listed);
            found.add(finding);
        }
        let Some(page) = walk.page(path) else { continue };
        let problem = if page.silent.is_some() || page.status >= 400 {
            Some((
                "sitemap.answer",
                Level::Error,
                format!("`{path}` is in the sitemap and {}. A sitemap lists pages that are there.", answered(page)),
            ))
        } else if page.is_redirect() {
            let text = format!(
                "`{path}` is in the sitemap and redirects to `{}` ({}). A sitemap names the page itself, not a way to it.",
                page.to.as_deref().unwrap_or_default(),
                page.status
            );
            Some(("sitemap.answer", Level::Error, text))
        } else if page.noindex {
            let text = format!(
                "`{path}` is in the sitemap and tells robots to keep it out of the index (`noindex`). The sitemap asks for what the page forbids."
            );
            Some(("sitemap.noindex", Level::Error, text))
        } else if page.is_page && !page.is_own_canonical() {
            let text = format!(
                "`{path}` is in the sitemap and names `{}` as its canonical address. A sitemap lists canonical pages; this one says it is a copy.",
                page.canonical
            );
            Some(("sitemap.copy", Level::Warning, text))
        } else {
            None
        };
        if let Some((kind, level, text)) = problem {
            let mut finding = Finding { level, ..Finding::warning(kind, text) }.about(path.clone());
            finding.place = place(listed);
            found.add(finding);
        }
    }
}

/// Whether two addresses are one address written two ways: they differ in the case of their
/// letters, in the closing slash or in `index.html`, and in nothing else.
fn written_two_ways(one: &str, other: &str) -> bool {
    let query = |path: &str| path.split_once('?').map(|(_, query)| query.to_string());
    one != other && plain_address(one) == plain_address(other) && query(one) == query(other)
}

fn about_answers(walk: &Walk, found: &mut Found) {
    for page in &walk.pages {
        let path = &page.path;
        if (page.silent.is_some() || page.status >= 400) && page.linked > 0 {
            let text = format!("`{path}` {}. It is linked from {}.", answered(page), linked_from(page));
            found.error("link.broken", path, text);
        }
        if page.is_page && page.status == 200 && page.says_not_found {
            let text = format!(
                "`{path}` answers 200 and says it is not found (its title is “{}”). A robot takes the answer at its word and keeps an empty page in the index; a page that is not there answers 404.",
                page.title
            );
            found.warning("soft404", path, text);
        }
        if !page.is_redirect() || page.leaves {
            continue;
        }
        let to = page.to.as_deref().unwrap_or_default();
        if matches!(page.status, 302 | 303 | 307) && written_two_ways(path, to) {
            let text = format!(
                "`{path}` redirects to `{to}` with {}, which says “for now”. The two are one address written two ways, and that does not change back: 301 tells robots to keep the second and forget the first.",
                page.status
            );
            found.warning("redirect.temporary", path, text);
        }
        // A way is told from its first address: one that a page links to, or that the sitemap lists.
        let is_start = page.linked > 0 || page.listed.is_some() || page.source == crawl::Source::Root;
        if !is_start {
            continue;
        }
        let (way, ring) = walk.way(path);
        let shown = way.iter().map(|step| format!("`{step}`")).collect::<Vec<_>>().join(" → ");
        if ring {
            let text =
                format!("`{path}` redirects in a ring: {shown}. No reader ever arrives, and a robot gives up on it.");
            found.error("redirect.ring", path, text);
            continue;
        }
        let last = way.last().expect("a way has its first address");
        if way.len() > 2 {
            let text = format!(
                "`{path}` reaches its page in {} redirects: {shown}. Each step costs a robot a request and passes on a little less; redirect straight to `{last}`.",
                way.len() - 1
            );
            found.warning("redirect.chain", path, text);
        }
        if let Some(end) = walk.page(last).filter(|end| end.silent.is_some() || end.status >= 400) {
            let text = format!("`{path}` redirects to `{last}`, which {}.", answered(end));
            found.error("redirect.broken", path, text);
        }
    }
    if let Some(status) = walk.no_such_page.filter(|status| (200..300).contains(status)) {
        let text = format!(
            "The service answers {status} to an address that does not exist (`/ae-no-such-page-7c1d9e42` was made up to see). Robots then cannot tell a page that is gone from one that is there, and keep both. An address with no page answers 404."
        );
        found.warning("soft404.any", "", text);
    }
    for link in walk.outside.iter().filter(|link| link.asked) {
        let problem = match (link.status, &link.silent) {
            (Some(status @ (404 | 410 | 500..=599)), _) => format!("answers {status}"),
            (None, Some(why)) => format!("does not answer ({why})"),
            // A site may refuse a question without a browser behind it (401, 403, 429): that is not a broken link.
            _ => continue,
        };
        let text = format!("`{}`, which `{}` links to, {problem}.", link.url, link.from);
        found.warning("link.outside", &link.url, text);
    }
}

/// The pages that link to an address, named, with the count of the rest.
fn linked_from(page: &Page) -> String {
    let named: Vec<String> = page.from.iter().take(MOST_NAMED).map(|path| format!("`{path}`")).collect();
    match page.linked.saturating_sub(named.len()) {
        0 => named.join(", "),
        more => format!("{} and {more} more", named.join(", ")),
    }
}

fn about_canonicals(walk: &Walk, found: &mut Found) {
    let pages: Vec<&Page> = walk.pages.iter().filter(|page| page.is_page && page.status == 200).collect();
    for page in pages.iter().filter(|page| !page.is_own_canonical() && page.canonical.starts_with('/')) {
        let named = &page.canonical;
        let target = walk.page(named).or_else(|| walk.pages.iter().find(|other| same_address(&other.path, named)));
        // A page the walk did not get to is not judged.
        let Some(target) = target else { continue };
        let closed = closed_to(walk, named);
        let why = if target.silent.is_some() || target.status >= 400 {
            Some(format!("which {}", answered(target)))
        } else if target.is_redirect() {
            Some(format!("which redirects to `{}`", target.to.as_deref().unwrap_or_default()))
        } else if target.noindex {
            Some("which keeps itself out of the index (`noindex`)".to_string())
        } else if !closed.is_empty() {
            Some(format!("which `/robots.txt` closes to {}", robot_name(closed[0])))
        } else if !target.is_own_canonical() {
            Some(format!("which names `{}` as canonical in turn", target.canonical))
        } else {
            None
        };
        if let Some(why) = why {
            let text = format!(
                "`{}` names `{named}` as its canonical address, {why}. A canonical points at a page that is canonical itself; robots drop one that does not.",
                page.path
            );
            found.error("canonical.target", &page.path, text);
        }
    }

    // The same page under two addresses, where nothing tells robots which of them counts.
    let mut alike: HashMap<(u64, String), Vec<&Page>> = HashMap::new();
    for page in &pages {
        alike.entry((page.print, plain_address(&page.path))).or_default().push(page);
    }
    let mut groups: Vec<Vec<&Page>> = alike.into_values().filter(|group| group.len() > 1).collect();
    groups.sort_by(|a, b| a[0].path.cmp(&b[0].path));
    for group in groups {
        let canonicals: HashSet<&str> = group.iter().map(|page| page.canonical.as_str()).collect();
        if canonicals.len() == 1 && !canonicals.contains("") {
            continue;
        }
        let mut paths: Vec<String> = group.iter().map(|page| page.path.clone()).collect();
        paths.sort();
        let differ = {
            let before = |path: &str| path.split('?').next().unwrap_or_default().to_string();
            let bare: HashSet<String> = paths.iter().map(|path| before(path)).collect();
            let lower: HashSet<String> = bare.iter().map(|path| path.to_lowercase()).collect();
            let index = |path: &String| path.ends_with("/index.html") || path.ends_with("/index.htm");
            let without_slash: HashSet<&str> = bare.iter().map(|path| path.trim_end_matches('/')).collect();
            let mut ways = Vec::new();
            if paths.iter().any(|path| path.contains('?')) {
                ways.push("what follows the question mark");
            }
            if lower.len() < bare.len() {
                ways.push("the case of their letters");
            }
            if bare.iter().any(index) && !bare.iter().all(index) {
                ways.push("`index.html` at the end");
            }
            if without_slash.len() < bare.len() {
                ways.push("the closing slash");
            }
            in_a_row(&ways)
        };
        let text = format!(
            "{} answer with the same page, and they do not name one canonical address. They differ only in {differ}; robots take them for {} pages and split between them what links to the page.",
            listed(&paths),
            paths.len()
        );
        found.warning("duplicate", &paths.join(" "), text);
    }
}

/// The addresses a page of the site leads to, through its links and through the redirects behind them.
fn reached(walk: &Walk) -> HashSet<String> {
    let mut reached = HashSet::new();
    for page in walk.pages.iter().filter(|page| page.linked > 0 || page.source == crawl::Source::Root) {
        reached.extend(walk.way(&page.path).0);
    }
    reached
}

fn about_what_is_listed(walk: &Walk, found: &mut Found) {
    let has_sitemap = walk.sitemaps.iter().any(|file| file.kind.is_some());
    if !has_sitemap {
        return;
    }
    let found_by_links = reached(walk);
    let whole = walk.cut.is_none();
    // A page the sitemap lists under another address (the same title and text) is in the sitemap:
    // that it answers twice is said of the two addresses, not of the sitemap.
    let listed_pages: HashSet<u64> =
        walk.pages.iter().filter(|page| page.is_page && page.listed.is_some()).map(|page| page.print).collect();
    for page in walk.pages.iter().filter(|page| page.is_page && page.status == 200) {
        let path = &page.path;
        // What only a walk to the end can say: a page the walk did not get to may be the one that links here.
        if whole && page.listed.is_some() && !found_by_links.iter().any(|other| same_address(other, path)) {
            let text = format!(
                "`{path}` is in the sitemap, and no page of the site links to it. Robots find it through the sitemap alone and give little weight to a page its own site does not link to."
            );
            found.warning("orphan", path, text);
        }
        let open = !page.noindex && page.is_own_canonical() && !page.says_not_found && closed_to(walk, path).is_empty();
        let listed_so =
            listed_pages.contains(&page.print) || walk.listed.iter().any(|one| same_address(&one.path, path));
        if page.listed.is_none() && open && !listed_so {
            let text = format!(
                "`{path}` is a page robots may index, and it is not in the sitemap. Robots find it only when they come across a link to it."
            );
            found.warning("sitemap.lacks", path, text);
        }
    }
}

/// Everything that is wrong with a site as a walk found it. `root` is the folder the task works
/// in: a robots.txt or a sitemap that is a file of it has its findings on the lines of that file.
pub fn judge(walk: &Walk, root: Option<&Path>) -> Vec<Finding> {
    let mut found = Found { all: Vec::new(), counts: HashMap::new() };
    about_robots(walk, root, &mut found);
    about_sitemaps(walk, root, &mut found);
    about_answers(walk, &mut found);
    about_canonicals(walk, &mut found);
    about_what_is_listed(walk, &mut found);
    found.done()
}

/// One address of the site, as a line of the table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub path: String,
    /// What it answered; `0` when it did not answer.
    pub status: u16,
    pub silent: Option<String>,
    /// Where it redirects, when it does.
    pub to: Option<String>,
    /// Whether it answered with a page of HTML.
    pub is_page: bool,
    pub title: String,
    /// The canonical address it names; empty when it names none.
    pub canonical: String,
    /// Whether that is the page itself.
    pub canonical_own: bool,
    pub in_sitemap: bool,
    /// The robots among Googlebot, Bingbot and `*` that robots.txt closes it to.
    pub closed: Vec<&'static str>,
    pub noindex: bool,
    /// How many pages of the site link to it.
    pub linked: usize,
    pub errors: usize,
    pub warnings: usize,
    /// "new" for an address the walk through the base did not come across.
    pub against: Option<&'static str>,
}

/// The table of a walk: every address that was asked, the ones with something wrong first.
pub fn table(walk: &Walk, findings: &[Finding]) -> Vec<Row> {
    let mut rows: Vec<Row> = walk
        .pages
        .iter()
        .map(|page| {
            let of = |level: Level| {
                let about = |finding: &&Finding| finding.level == level && finding.subject == page.path;
                findings.iter().filter(about).count()
            };
            Row {
                path: page.path.clone(),
                status: page.status,
                silent: page.silent.clone(),
                to: page.to.clone(),
                is_page: page.is_page,
                title: page.title.chars().take(200).collect(),
                canonical: page.canonical.clone(),
                canonical_own: !page.canonical.is_empty() && page.is_own_canonical(),
                in_sitemap: page.listed.is_some(),
                closed: closed_to(walk, &page.path),
                noindex: page.noindex,
                linked: page.linked,
                errors: of(Level::Error),
                warnings: of(Level::Warning),
                against: None,
            }
        })
        .collect();
    rows.sort_by(|a, b| (b.errors, b.warnings).cmp(&(a.errors, a.warnings)).then_with(|| a.path.cmp(&b.path)));
    rows
}

/// Sets the findings of the task's walk against those of the base's: marks each as new or as
/// before, adds what only the two side by side can tell, and gives what the base had and the
/// task has not. `asks` asks the task's service for an address and gives its status.
pub fn compare(
    found: &mut Vec<Finding>,
    rows: &mut [Row],
    walk: &Walk,
    base: &Walk,
    base_found: Vec<Finding>,
    asks: &dyn Fn(&str) -> Option<u16>,
) -> Vec<Finding> {
    // A redirect that was for good on the base and is "for now" with the task.
    for page in walk.pages.iter().filter(|page| page.is_redirect() && matches!(page.status, 302 | 303 | 307)) {
        let before = base.page(&page.path).filter(|before| matches!(before.status, 301 | 308));
        if let Some(before) = before {
            let text = format!(
                "`{}` redirected with {} on the base and redirects with {} now. {} said “for good”; {} says “for now”, and robots keep the old address in the index.",
                page.path, before.status, page.status, before.status, page.status
            );
            found.push(Finding::warning("redirect.became", text).about(page.path.clone()));
        }
    }
    // A page of the base that the walk through the task was never led to, and that is gone.
    if walk.cut.is_none() {
        let known: HashSet<&str> = walk.pages.iter().map(|page| page.path.as_str()).collect();
        let lost =
            base.pages.iter().filter(|page| page.is_page && page.status == 200 && !known.contains(page.path.as_str()));
        for page in lost.take(MOST_GONE) {
            if let Some(status @ 400..=599) = asks(&page.path) {
                let text = format!(
                    "`{}` was a page of the base and answers {status} with this task. Nothing redirects it, so every link and every search result that leads there now ends at an error.",
                    page.path
                );
                found.push(Finding::error("page.gone", text).about(page.path.clone()));
            }
        }
    }
    let theirs: HashSet<String> = base_found.iter().map(Finding::key).collect();
    let mine: HashSet<String> = found.iter().map(Finding::key).collect();
    for finding in found.iter_mut() {
        finding.against = Some(if theirs.contains(&finding.key()) { "before" } else { "new" });
    }
    found.sort_by_key(|finding| finding.level != Level::Error);
    // An address is new when the base was walked to its end and never came across it.
    if base.cut.is_none() {
        let before: HashSet<&str> = base.pages.iter().map(|page| page.path.as_str()).collect();
        for row in rows.iter_mut().filter(|row| !before.contains(row.path.as_str())) {
            row.against = Some("new");
        }
    }
    base_found.into_iter().filter(|finding| !mine.contains(&finding.key())).collect()
}

/// What `run` is given.
pub struct Running<'a> {
    pub site: Site,
    /// Where the base runs, when the walk is to be set against it.
    pub base: Option<Target>,
    pub caps: Caps,
    pub outside: bool,
    /// The folder the task works in.
    pub root: &'a Path,
    pub stop: &'a AtomicBool,
    /// Told while it goes: which side is walked ("task" or "base"), how many pages were read, how many more are known.
    pub progress: &'a (dyn Fn(&'static str, usize, usize) + Sync),
    pub today: Day,
}

fn robots_json(walk: &Walk, root: &Path) -> Value {
    let file = &walk.robots;
    let closed: Vec<Value> = SEARCH_ROBOTS
        .into_iter()
        .map(|robot| {
            json!({
                "robot": robot,
                "goesBy": file.robots.rules_for(robot).1,
                "patterns": file.robots.closed_for(robot),
                "whole": file.robots.closes_all(robot),
            })
        })
        .collect();
    json!({
        "standing": file.robots.standing,
        "status": file.status,
        "text": file.text,
        "note": file.note,
        "file": super::source::file_served(root, "/robots.txt", &file.sent),
        "problems": file.robots.problems,
        "sitemaps": file.robots.sitemaps.iter().map(|(address, _)| address.clone()).collect::<Vec<_>>(),
        "closed": closed,
    })
}

fn counts(findings: &[Finding]) -> (usize, usize) {
    let errors = findings.iter().filter(|finding| finding.level == Level::Error).count();
    (errors, findings.len() - errors)
}

/// Walks the site of a task, judges it, and sets it against the base when there is one. Asks the
/// task's service, and the base's, many times over, so it is not to be called from where waiting
/// is not allowed. An error is a service that does not answer at all.
pub fn run(running: &Running) -> Result<Value> {
    let asking = |site: Site, side: &'static str| {
        let progress = move |read: usize, known: usize| (running.progress)(side, read, known);
        crawl::walk(&crawl::Asking {
            site,
            caps: running.caps,
            outside: running.outside && side == "task",
            stop: running.stop,
            progress: &progress,
            today: running.today,
        })
    };
    let walk = asking(running.site.clone(), "task")?;
    let mut found = judge(&walk, Some(running.root));
    let mut rows = table(&walk, &found);
    let mut fixed = Vec::new();
    let mut base = json!({ "state": "none" });
    if let Some(target) = running.base.as_ref().filter(|_| walk.cut != Some(Cut::Stopped)) {
        let at = target.authority();
        // The base is the same site: what the task's sitemap names as its host, the base's names too.
        let base_site = Site { target: target.clone(), relays: Vec::new(), published: walk.site.published.clone() };
        match asking(base_site, "base") {
            Err(why) => base = json!({ "state": "silent", "address": at, "note": why.to_string() }),
            Ok(theirs) => {
                let base_found = judge(&theirs, None);
                let (base_errors, base_warnings) = counts(&base_found);
                let caller = Caller::new(running.site.target.clone());
                let asks = |path: &str| {
                    let patience = Duration::from_secs(5);
                    caller.ask(path, Robot::Browser.user_agent(), patience, 0).ok().map(|answer| answer.status)
                };
                fixed = compare(&mut found, &mut rows, &walk, &theirs, base_found, &asks);
                // The table counts what stands in the list: what only the comparison found is in it now.
                for row in rows.iter_mut() {
                    let of =
                        |level: Level| found.iter().filter(|one| one.level == level && one.subject == row.path).count();
                    (row.errors, row.warnings) = (of(Level::Error), of(Level::Warning));
                }
                base = json!({
                    "state": "compared",
                    "address": at,
                    "pages": theirs.pages.len(),
                    "cut": theirs.cut,
                    // How the base stood by itself: what a summary of the task says it was.
                    "counts": { "errors": base_errors, "warnings": base_warnings },
                    "note": theirs.cut.map(|_| "The walk through the base was cut short too, so an address is not called new, and a page the base has and this task has not is not looked for."),
                });
            }
        }
    }
    let (errors, warnings) = counts(&found);
    let asked = walk.outside.iter().filter(|link| link.asked).count();
    Ok(json!({
        "site": running.site.target.authority(),
        "at": now_ms(),
        "tookMs": walk.took.as_millis() as u64,
        "caps": running.caps,
        "cut": walk.cut,
        "left": walk.left,
        "takenForOwn": walk.taken_for_own,
        "robots": robots_json(&walk, running.root),
        "sitemaps": walk.sitemaps,
        "listed": walk.listed.len() + walk.listed_more,
        "pages": rows,
        "findings": found,
        "fixed": fixed,
        "counts": {
            "errors": errors,
            "warnings": warnings,
            "new": found.iter().filter(|finding| finding.against == Some("new")).count(),
            "fixed": fixed.len(),
        },
        "outside": {
            "allowed": running.outside,
            "links": walk.outside.len() + walk.outside_more,
            "asked": asked,
        },
        "base": base,
    }))
}

// ----- the commands -----

/// A walk that is going: the word that ends it, and how far it is.
struct Going {
    stop: AtomicBool,
    /// 0 while the task's site is walked, 1 while the base's is.
    side: AtomicUsize,
    read: AtomicUsize,
    known: AtomicUsize,
}

/// The walks that are going, by task.
static GOING: LazyLock<Mutex<HashMap<String, Arc<Going>>>> = LazyLock::new(Default::default);

fn result_key(task_id: &str) -> String {
    format!("task.{task_id}.indexing.result")
}

fn problem_key(task_id: &str) -> String {
    format!("task.{task_id}.indexing.problem")
}

/// What the last walk through the site of a task found, as `run` gave it. `None` before the first.
pub fn kept(manager: &Manager, task_id: &str) -> Option<Value> {
    super::kept(manager, &result_key(task_id)).and_then(|text| serde_json::from_str(&text).ok())
}

/// Keeps what a walk found as the last of its task, and says so: the panel shows it whoever
/// started the walk, a press or a line of "Done when".
pub(crate) fn keep(manager: &Manager, task_id: &str, result: &Value) {
    let store = manager.store();
    let _ = store.set_setting(&result_key(task_id), Some(&result.to_string()));
    let _ = store.set_setting(&problem_key(task_id), None);
    manager.broadcast("indexing.changed", json!({ "taskId": task_id }));
}

/// How far a walk is held, as the project keeps it.
pub(crate) fn caps_of(manager: &Manager, project_id: &str) -> Caps {
    let number = |name: &str| {
        super::kept(manager, &super::project_key(project_id, name)).and_then(|text| text.parse::<u64>().ok())
    };
    Caps {
        pages: number("walk.pages").map_or(Caps::USUAL.pages, |pages| pages as usize).clamp(1, Caps::WIDEST.pages),
        seconds: number("walk.seconds").unwrap_or(Caps::USUAL.seconds).clamp(5, Caps::WIDEST.seconds),
    }
}

fn progress_json(going: &Going) -> Value {
    json!({
        "side": if going.side.load(Ordering::Relaxed) == 0 { "task" } else { "base" },
        "read": going.read.load(Ordering::Relaxed),
        "known": going.known.load(Ordering::Relaxed),
    })
}

/// The commands of the list "Indexing" in Checks.
///
/// - `indexing.get { taskId }` gives what is kept and how a walk stands: `{ service, serviceFrom, base,
///   baseFrom, outside, caps: { pages, seconds }, running, progress, result, problem }`. `service` is the
///   address of the site that is walked and `serviceFrom` who gave it ("here", "preview", "run" or null).
/// - `indexing.set { taskId, service?, pages?, seconds?, outside? }` keeps the address of the task's site,
///   how far a walk may go, and whether links to other sites may be asked. An empty address takes it away.
/// - `indexing.run { taskId, compare? }` starts a walk and answers at once; `indexing.progress` is
///   broadcast while it goes and `indexing.changed` when it ends. `compare: false` leaves the base out.
/// - `indexing.stop { taskId }` ends the walk after the request it is at. What it gathered is still judged.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let manager = state.manager.clone();
    let task_id = super::text(params, "taskId")?.to_string();
    let (place, project_id) = crate::runner::place_of(&manager, &task_id)?;
    match method {
        "indexing.get" => {
            let (service, from) = super::service_said(state, &task_id).await.unzip();
            let (base, base_from) = super::base_said(&manager, &task_id, &project_id);
            let going = GOING.lock().unwrap().get(&task_id).cloned();
            Ok(json!({
                "service": service.unwrap_or_default(),
                "serviceFrom": from,
                "base": base,
                "baseFrom": (!base.is_empty()).then_some(base_from),
                "site": super::kept(&manager, &super::project_key(&project_id, "site")).unwrap_or_default(),
                "outside": super::kept(&manager, &super::project_key(&project_id, "walk.outside")).is_some(),
                "caps": caps_of(&manager, &project_id),
                "running": going.is_some(),
                "progress": going.as_deref().map(progress_json),
                "result": kept(&manager, &task_id),
                "problem": super::kept(&manager, &problem_key(&task_id)),
            }))
        }
        "indexing.set" => {
            if let Some(service) = params.get("service").and_then(Value::as_str).map(str::trim) {
                super::keep_service(&manager, &task_id, service)?;
            }
            let store = manager.store();
            for (name, least, most) in [("pages", 1, Caps::WIDEST.pages as u64), ("seconds", 5, Caps::WIDEST.seconds)] {
                let Some(given) = params.get(name) else { continue };
                let number = given
                    .as_u64()
                    .filter(|number| (least..=most).contains(number))
                    .ok_or_else(|| anyhow!("A walk is held to {least} to {most} {name}."))?;
                store.set_setting(
                    &super::project_key(&project_id, &format!("walk.{name}")),
                    Some(&number.to_string()),
                )?;
            }
            if let Some(outside) = params.get("outside").and_then(Value::as_bool) {
                store.set_setting(&super::project_key(&project_id, "walk.outside"), outside.then_some("on"))?;
            }
            Ok(json!({}))
        }
        "indexing.run" => {
            let site = super::site_known(state, &task_id, &project_id).await?;
            let compare = params.get("compare").and_then(Value::as_bool).unwrap_or(true);
            let (said, _) = super::base_said(&manager, &task_id, &project_id);
            let mut refused = None;
            let base = match (compare && !said.is_empty()).then(|| super::base_target(&said, &site.target)) {
                Some(Ok(target)) => Some(target),
                Some(Err(why)) => {
                    refused = Some(json!({ "state": "refused", "address": said, "note": why.to_string() }));
                    None
                }
                None => None,
            };
            let going = {
                let mut all = GOING.lock().unwrap();
                if all.contains_key(&task_id) {
                    bail!("The site of this task is being gone through already. Wait for it, or stop it.");
                }
                let going = Arc::new(Going {
                    stop: AtomicBool::new(false),
                    side: AtomicUsize::new(0),
                    read: AtomicUsize::new(0),
                    known: AtomicUsize::new(0),
                });
                all.insert(task_id.clone(), going.clone());
                going
            };
            let caps = caps_of(&manager, &project_id);
            let outside = super::kept(&manager, &super::project_key(&project_id, "walk.outside")).is_some();
            let root = place.root.clone();
            tokio::task::spawn_blocking(move || {
                let told = Mutex::new(std::time::Instant::now());
                let progress = |side: &'static str, read: usize, known: usize| {
                    going.side.store(usize::from(side == "base"), Ordering::Relaxed);
                    going.read.store(read, Ordering::Relaxed);
                    going.known.store(known, Ordering::Relaxed);
                    // Said a few times a second at most: a site on this computer answers faster than a screen is read.
                    let mut last = told.lock().unwrap();
                    if last.elapsed() >= Duration::from_millis(250) {
                        *last = std::time::Instant::now();
                        manager.broadcast(
                            "indexing.progress",
                            json!({ "taskId": task_id, "progress": progress_json(&going) }),
                        );
                    }
                };
                let made = run(&Running {
                    site,
                    base,
                    caps,
                    outside,
                    root: &root,
                    stop: &going.stop,
                    progress: &progress,
                    today: Day::today(),
                });
                let store = manager.store();
                match made {
                    Ok(mut result) => {
                        if let Some(refused) = refused {
                            result["base"] = refused;
                        }
                        let _ = store.set_setting(&result_key(&task_id), Some(&result.to_string()));
                        let _ = store.set_setting(&problem_key(&task_id), None);
                    }
                    Err(why) => {
                        let _ = store.set_setting(&problem_key(&task_id), Some(&why.to_string()));
                    }
                }
                GOING.lock().unwrap().remove(&task_id);
                manager.broadcast("indexing.changed", json!({ "taskId": task_id }));
            });
            Ok(json!({ "running": true }))
        }
        "indexing.stop" => {
            let found = GOING.lock().unwrap().get(&task_id).cloned();
            if let Some(going) = &found {
                going.stop.store(true, Ordering::Relaxed);
            }
            Ok(json!({ "stopped": found.is_some() }))
        }
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::seo::testing::{Answer, Request, serve};
    use std::sync::Mutex;

    const TODAY: (i64, u32, u32) = (2026, 12, 16);

    fn page(title: &str, head: &str, body: &str) -> Answer {
        Answer::html(&format!(
            "<!doctype html><html lang=\"en\"><head><title>{title}</title>{head}</head><body><h1>{title}</h1>{body}</body></html>"
        ))
    }

    fn links(to: &[&str]) -> String {
        to.iter().map(|path| format!("<a href=\"{path}\">{path}</a> ")).collect()
    }

    fn site_at(port: u16) -> Site {
        Site::of(Target::parse(&format!("localhost:{port}")).unwrap())
    }

    /// A walk through the site at `port`, held to `caps`.
    fn walked(port: u16, caps: Caps, outside: bool, stop: bool) -> Walk {
        walked_through(site_at(port), caps, outside, stop)
    }

    fn walked_through(site: Site, caps: Caps, outside: bool, stop: bool) -> Walk {
        let stop = AtomicBool::new(stop);
        crawl::walk(&crawl::Asking {
            site,
            caps,
            outside,
            stop: &stop,
            progress: &|_, _| {},
            today: Day::of(TODAY.0, TODAY.1, TODAY.2),
        })
        .unwrap()
    }

    fn said(found: &[Finding]) -> Vec<(&'static str, &str)> {
        found.iter().map(|finding| (finding.kind, finding.subject.as_str())).collect()
    }

    fn text_of<'a>(found: &'a [Finding], kind: &str, subject: &str) -> &'a str {
        let finding = found.iter().find(|finding| finding.kind == kind && finding.subject == subject);
        &finding.unwrap_or_else(|| panic!("no finding {kind} about {subject:?} in {:?}", said(found))).text
    }

    /// A shop with one of everything that can be wrong with a site.
    fn shop(request: &Request) -> Answer {
        let tea = "<p>Loose leaf green tea, picked in May.</p>";
        match request.path.as_str() {
            "/robots.txt" => Answer::status(200).with("Content-Type", "text/plain").body(
                "User-agent: *\nDisallow: /private/\nCrawl-delay: 5\n\nSitemap: https://shop.example/sitemap.xml\n",
            ),
            "/sitemap.xml" => Answer::status(200).with("Content-Type", "application/xml").body(
                "<?xml version=\"1.0\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n\
                 <url><loc>https://shop.example/</loc></url>\n\
                 <url><loc>https://shop.example/tea</loc><lastmod>2030-01-01</lastmod></url>\n\
                 <url><loc>https://shop.example/private/notes</loc></url>\n\
                 <url><loc>https://shop.example/hidden</loc></url>\n\
                 <url><loc>https://shop.example/lonely</loc></url>\n\
                 <url><loc>https://shop.example/moved</loc></url>\n\
                 <url><loc>https://shop.example/gone</loc></url>\n\
                 <url><loc>https://other.example/elsewhere</loc></url>\n</urlset>",
            ),
            "/" => page(
                "Tea shop",
                "",
                &links(&[
                    "/tea",
                    "/Tea",
                    "/a",
                    "/ring",
                    "/missing",
                    "/soft",
                    "/tea?ref=nav",
                    "/copy",
                    "/cups/",
                    "/cups",
                    "/private/notes",
                    "#top",
                    "mailto:tea@shop.example",
                ]),
            ),
            "/tea" => page(
                "Green tea",
                "<link rel=\"canonical\" href=\"https://shop.example/tea\">",
                &format!("{tea}{}", links(&["/", "/hidden", "/tea"])),
            ),
            "/tea?ref=nav" => page("Green tea", "", &format!("{tea}{}", links(&["/", "/hidden", "/tea"]))),
            "/Tea" => Answer::redirect(302, "/tea"),
            "/a" => Answer::redirect(301, "/b"),
            "/b" => Answer::redirect(301, "/c"),
            "/c" => page("Pots", "", "<p>Iron pots.</p>"),
            "/ring" => Answer::redirect(302, "/ring2"),
            "/ring2" => Answer::redirect(302, "/ring"),
            "/soft" => page("Page not found", "", "<p>Sorry.</p>"),
            "/copy" => page("Copy", "<link rel=\"canonical\" href=\"/hidden\">", "<p>A copy.</p>"),
            "/hidden" => page("Hidden", "<meta name=\"robots\" content=\"noindex\">", "<p>Kept out.</p>"),
            "/cups/" | "/cups" => page("Cups", "", "<p>Small cups.</p>"),
            "/private/notes" => page("Notes", "", "<p>Ours.</p>"),
            "/lonely" => page("Lonely", "", "<p>Nobody links here.</p>"),
            "/moved" => Answer::redirect(301, "/tea"),
            "/gone" => Answer::status(410),
            _ => Answer::status(404),
        }
    }

    #[test]
    fn a_walk_goes_from_the_first_page_and_from_the_sitemap_and_asks_every_address_once() {
        let asked: &'static Mutex<Vec<String>> = Box::leak(Box::default());
        let port = serve(move |request| {
            asked.lock().unwrap().push(request.path.clone());
            shop(request)
        });
        let walk = walked(port, Caps::USUAL, false, false);
        assert_eq!(walk.taken_for_own.as_deref(), Some("shop.example"), "the host the sitemap names is the site's own");
        assert_eq!((walk.cut, walk.left), (None, 0));
        let mut paths: Vec<&str> = walk.pages.iter().map(|page| page.path.as_str()).collect();
        paths.sort();
        assert_eq!(
            paths,
            [
                "/",
                "/Tea",
                "/a",
                "/b",
                "/c",
                "/copy",
                "/cups",
                "/cups/",
                "/gone",
                "/hidden",
                "/lonely",
                "/missing",
                "/moved",
                "/private/notes",
                "/ring",
                "/ring2",
                "/soft",
                "/tea",
                "/tea?ref=nav"
            ]
        );
        let asked = asked.lock().unwrap();
        let mut once = asked.clone();
        once.sort();
        once.dedup();
        assert_eq!(asked.len(), once.len(), "no address is asked twice: {asked:?}");
        assert_eq!(
            asked.len(),
            paths.len() + 3,
            "the pages, robots.txt, the sitemap, and one address that does not exist"
        );

        assert_eq!((walk.listed.len(), walk.listed_elsewhere), (7, 1));
        assert_eq!(walk.first_elsewhere.as_deref(), Some("https://other.example/elsewhere"));
        let tea = walk.page("/tea").unwrap();
        assert_eq!(
            (tea.status, tea.is_page, tea.title.as_str(), tea.canonical.as_str()),
            (200, true, "Green tea", "/tea")
        );
        assert_eq!(
            (tea.linked, tea.from.clone()),
            (2, vec!["/".to_string(), "/tea?ref=nav".to_string()]),
            "its own link aside"
        );
        assert!(tea.listed.is_some() && tea.is_own_canonical());
        assert_eq!(walk.way("/a"), (vec!["/a".to_string(), "/b".to_string(), "/c".to_string()], false));
        assert_eq!(walk.way("/ring"), (vec!["/ring".to_string(), "/ring2".to_string(), "/ring".to_string()], true));
        assert_eq!(walk.no_such_page, Some(404));
        assert!(walk.page("/hidden").unwrap().noindex && walk.page("/soft").unwrap().says_not_found);
    }

    #[test]
    fn what_is_wrong_with_a_site_is_said_rule_by_rule() {
        let walk = walked(serve(shop), Caps::USUAL, false, false);
        let found = judge(&walk, None);
        let mut all = said(&found);
        all.sort();
        assert_eq!(
            all,
            [
                ("canonical.target", "/copy"),
                ("duplicate", "/cups /cups/"),
                ("duplicate", "/tea /tea?ref=nav"),
                ("link.broken", "/missing"),
                ("orphan", "/lonely"),
                ("redirect.chain", "/a"),
                ("redirect.ring", "/ring"),
                ("redirect.temporary", "/Tea"),
                (
                    "robots.line",
                    "`Crawl-delay` is not part of the standard: Google ignores it, and other robots may or may not obey it."
                ),
                ("sitemap.answer", "/gone"),
                ("sitemap.answer", "/moved"),
                ("sitemap.closed", "/private/notes"),
                ("sitemap.elsewhere", ""),
                (
                    "sitemap.future",
                    "/sitemap.xml `https://shop.example/tea` is said to have last changed on 2030-01-01, a day that has not come yet. Robots stop trusting the days of a sitemap that says such things."
                ),
                ("sitemap.lacks", "/c"),
                ("sitemap.lacks", "/cups"),
                ("sitemap.lacks", "/cups/"),
                ("sitemap.noindex", "/hidden"),
                ("soft404", "/soft"),
            ]
        );
        let errors: Vec<&str> =
            found.iter().take_while(|finding| finding.level == Level::Error).map(|one| one.kind).collect();
        assert_eq!(
            errors,
            [
                "sitemap.closed",
                "sitemap.noindex",
                "sitemap.answer",
                "sitemap.answer",
                "redirect.ring",
                "link.broken",
                "canonical.target"
            ],
            "the errors stand first"
        );
        assert_eq!(found.iter().filter(|finding| finding.level == Level::Error).count(), errors.len());

        assert_eq!(
            text_of(&found, "sitemap.closed", "/private/notes"),
            "`/private/notes` is in the sitemap, and `/robots.txt` closes it to Googlebot, Bingbot and all robots (`Disallow: /private/`, line 2). The site asks robots to find a page it forbids them to read."
        );
        assert_eq!(
            text_of(&found, "sitemap.noindex", "/hidden"),
            "`/hidden` is in the sitemap and tells robots to keep it out of the index (`noindex`). The sitemap asks for what the page forbids."
        );
        assert_eq!(
            text_of(&found, "sitemap.answer", "/moved"),
            "`/moved` is in the sitemap and redirects to `/tea` (301). A sitemap names the page itself, not a way to it."
        );
        assert_eq!(
            text_of(&found, "sitemap.answer", "/gone"),
            "`/gone` is in the sitemap and answers 410. A sitemap lists pages that are there."
        );
        assert_eq!(text_of(&found, "link.broken", "/missing"), "`/missing` answers 404. It is linked from `/`.");
        assert_eq!(
            text_of(&found, "redirect.ring", "/ring"),
            "`/ring` redirects in a ring: `/ring` → `/ring2` → `/ring`. No reader ever arrives, and a robot gives up on it."
        );
        assert_eq!(
            text_of(&found, "redirect.chain", "/a"),
            "`/a` reaches its page in 2 redirects: `/a` → `/b` → `/c`. Each step costs a robot a request and passes on a little less; redirect straight to `/c`."
        );
        assert!(
            text_of(&found, "redirect.temporary", "/Tea")
                .starts_with("`/Tea` redirects to `/tea` with 302, which says “for now”.")
        );
        assert_eq!(
            text_of(&found, "canonical.target", "/copy"),
            "`/copy` names `/hidden` as its canonical address, which keeps itself out of the index (`noindex`). A canonical points at a page that is canonical itself; robots drop one that does not."
        );
        assert!(
            text_of(&found, "duplicate", "/cups /cups/")
                .contains("They differ only in the closing slash; robots take them for 2 pages")
        );
        assert!(
            text_of(&found, "duplicate", "/tea /tea?ref=nav")
                .contains("They differ only in what follows the question mark;")
        );
        assert!(
            text_of(&found, "soft404", "/soft")
                .starts_with("`/soft` answers 200 and says it is not found (its title is “Page not found”).")
        );
        assert!(
            text_of(&found, "sitemap.elsewhere", "").starts_with(
                "One address of the sitemap is not of this site, such as `https://other.example/elsewhere`."
            )
        );

        // The table: every address once, the ones with something wrong first.
        let rows = table(&walk, &found);
        assert_eq!(rows.len(), walk.pages.len());
        assert!(rows[0].errors > 0 && rows.last().unwrap().errors + rows.last().unwrap().warnings == 0);
        let row = |path: &str| rows.iter().find(|row| row.path == path).unwrap();
        let notes = row("/private/notes");
        assert_eq!(
            (notes.status, notes.in_sitemap, notes.closed.clone(), notes.errors),
            (200, true, vec!["Googlebot", "Bingbot", "*"], 1)
        );
        let tea = row("/tea");
        assert_eq!(
            (tea.canonical.as_str(), tea.canonical_own, tea.in_sitemap, tea.linked, tea.errors),
            ("/tea", true, true, 2, 0)
        );
        assert_eq!((row("/Tea").status, row("/Tea").to.as_deref(), row("/Tea").warnings), (302, Some("/tea"), 1));
        assert!(row("/hidden").noindex && !row("/c").in_sitemap);
    }

    #[test]
    fn robots_txt_that_fails_closes_all_or_is_no_file() {
        let home = |request: &Request| match request.path.as_str() {
            "/" => Some(page("Shop", "", "")),
            _ => None,
        };
        let kinds = |port: u16| {
            let found = judge(&walked(port, Caps::USUAL, false, false), None);
            found.iter().map(|finding| (finding.kind, finding.level, finding.text.clone())).collect::<Vec<_>>()
        };
        let failing = kinds(serve(move |request| {
            home(request).unwrap_or_else(|| Answer::status(if request.path == "/robots.txt" { 503 } else { 404 }))
        }));
        assert_eq!(failing[0].0, "robots.unreachable");
        assert_eq!(
            failing[0].2,
            "`/robots.txt` answers 503. A robot that cannot read the rules takes the whole site for closed until it can. A site without rules answers 404 there, not an error."
        );

        let closed = kinds(serve(move |request| {
            home(request).unwrap_or_else(|| match request.path.as_str() {
                "/robots.txt" => {
                    Answer::status(200).body("User-agent: Bingbot\nDisallow: /\n\nUser-agent: *\nDisallow: /\n")
                }
                _ => Answer::status(404),
            })
        }));
        let whole: Vec<&str> = closed.iter().filter(|one| one.0 == "robots.closed").map(|one| one.2.as_str()).collect();
        assert_eq!(
            whole,
            [
                "`/robots.txt` closes the whole site to Bingbot (`Disallow: /`, line 2). Nothing of the site is read, and in time nothing of it is found.",
                "`/robots.txt` closes the whole site to every robot that has no rules of its own, the search engines among them (`Disallow: /`, line 5). Nothing of the site is read, and in time nothing of it is found.",
            ],
            "Googlebot goes by the lines for all, and is not said twice"
        );

        // A site that answers every address with its page: no rules, no sitemap, and 200 for what does not exist.
        let shell = kinds(serve(|_| page("Shop", "", "<div id=\"root\"></div>")));
        let said: Vec<&str> = shell.iter().map(|one| one.0).collect();
        assert_eq!(said, ["robots.notfile", "sitemap.none", "soft404.any"]);
        assert!(shell[0].2.contains("The server answers with a page of HTML, not with a robots.txt."));
        assert!(shell.iter().all(|one| one.1 == Level::Warning));

        // A site with no robots.txt and no sitemap has one thing said of it.
        let bare = kinds(serve(move |request| home(request).unwrap_or_else(|| Answer::status(404))));
        assert_eq!(bare.iter().map(|one| one.0).collect::<Vec<_>>(), ["sitemap.none"]);
    }

    #[test]
    fn a_sitemap_that_cannot_be_read_and_one_named_that_is_not_there() {
        let port = serve(|request| {
            match request.path.as_str() {
            "/" => page("Shop", "", ""),
            "/robots.txt" => Answer::status(200).body("Sitemap: /maps/index.xml\nSitemap: /maps/none.xml\n"),
            "/maps/index.xml" => Answer::status(200).body(
                "<sitemapindex><sitemap><loc>https://shop.example/maps/broken.xml</loc></sitemap><sitemap><loc>https://shop.example/maps/good.xml</loc></sitemap></sitemapindex>",
            ),
            "/maps/broken.xml" => Answer::status(200).body("<urlset>\n<url><loc>https://shop.example/a</loc></url>\n</urlse>"),
            "/maps/good.xml" => Answer::status(200).body("<urlset><url><loc>https://shop.example/</loc></url></urlset>"),
            _ => Answer::status(404),
        }
        });
        let walk = walked(port, Caps::USUAL, false, false);
        let found = judge(&walk, None);
        let files: Vec<(&str, &str, Option<u16>, usize)> = walk
            .sitemaps
            .iter()
            .map(|file| (file.path.as_str(), file.from.as_str(), file.status, file.count))
            .collect();
        assert_eq!(
            files,
            [
                ("/maps/index.xml", "robots.txt", Some(200), 2),
                ("/maps/none.xml", "robots.txt", Some(404), 0),
                ("/maps/broken.xml", "/maps/index.xml", Some(200), 0),
                ("/maps/good.xml", "/maps/index.xml", Some(200), 1),
            ]
        );
        assert_eq!(said(&found), [("robots.sitemap", "/maps/none.xml"), ("sitemap.broken", "/maps/broken.xml")]);
        assert_eq!(
            text_of(&found, "robots.sitemap", "/maps/none.xml"),
            "`/robots.txt` names the sitemap `/maps/none.xml` (line 2), which answers 404."
        );
        let broken = text_of(&found, "sitemap.broken", "/maps/broken.xml");
        assert!(broken.starts_with("The sitemap `/maps/broken.xml` cannot be read (line 3, column 1): The file is not XML a robot can read:"), "{broken}");
    }

    #[test]
    fn a_walk_is_cut_by_pages_by_time_and_by_a_word_from_outside() {
        let port = serve(shop);
        let few = walked(port, Caps { pages: 4, seconds: 60 }, false, false);
        assert_eq!((few.cut, few.pages.len()), (Some(Cut::Pages), 4));
        assert!(few.left > 10, "{} addresses were known and not asked", few.left);
        assert!(
            few.pages.iter().any(|page| page.source == crawl::Source::Sitemap)
                && few.pages.iter().any(|page| page.source == crawl::Source::Link),
            "the links and the sitemap take turns"
        );
        // What only a walk to the end can say is not said of a walk that was cut.
        assert!(!judge(&few, None).iter().any(|finding| finding.kind == "orphan"));

        let no_time = walked(port, Caps { pages: 200, seconds: 0 }, false, false);
        assert_eq!(
            (no_time.cut, no_time.pages.len()),
            (Some(Cut::Time), 1),
            "the first page was asked to know the service is there"
        );
        let stopped = walked(port, Caps::USUAL, false, true);
        assert_eq!((stopped.cut, stopped.pages.len()), (Some(Cut::Stopped), 1));

        // A service that is not there is an error in words, not a walk.
        let dead = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
        let stop = AtomicBool::new(false);
        let failed = crawl::walk(&crawl::Asking {
            site: site_at(dead),
            caps: Caps::USUAL,
            outside: false,
            stop: &stop,
            progress: &|_, _| {},
            today: Day::today(),
        });
        assert_eq!(
            failed.unwrap_err().to_string(),
            format!("Nothing answers at localhost:{dead}. Start the app, then go through the site again.")
        );
    }

    #[test]
    fn another_host_is_never_asked_unless_allowed_and_then_only_whether_it_answers() {
        // Another service of this computer stands in for another site.
        let knocks: &'static Mutex<Vec<String>> = Box::leak(Box::default());
        let other = serve(move |request| {
            knocks.lock().unwrap().push(format!("{} {}", request.method, request.path));
            match request.path.as_str() {
                "/there" => Answer::html("<a href=\"/deeper\">Deeper</a>"),
                "/moved" => Answer::redirect(301, "/there"),
                "/members" => Answer::status(403),
                _ => Answer::status(404),
            }
        });
        let port = serve(move |request| match request.path.as_str() {
            "/" => page(
                "Shop",
                "",
                &links(&[
                    &format!("http://localhost:{other}/there"),
                    &format!("http://localhost:{other}/dead"),
                    &format!("http://localhost:{other}/moved"),
                    &format!("http://localhost:{other}/members"),
                    "/away",
                ]),
            ),
            "/away" => Answer::redirect(302, &format!("http://localhost:{other}/landing")),
            _ => Answer::status(404),
        });

        let closed = walked(port, Caps::USUAL, false, false);
        assert_eq!(*knocks.lock().unwrap(), Vec::<String>::new(), "nothing was asked of the other site");
        assert_eq!(closed.outside.len(), 4);
        assert!(closed.outside.iter().all(|link| !link.asked));
        let away = closed.page("/away").unwrap();
        assert!(
            away.leaves && away.to.as_deref() == Some(&format!("http://localhost:{other}/landing")),
            "a redirect off the site is noted and not followed"
        );
        assert!(!judge(&closed, None).iter().any(|finding| finding.kind == "link.outside"));

        let open = walked(port, Caps::USUAL, true, false);
        let mut asked = knocks.lock().unwrap().clone();
        asked.sort();
        assert_eq!(
            asked,
            ["HEAD /dead", "HEAD /members", "HEAD /moved", "HEAD /there"],
            "each once, without its body, and no further"
        );
        let found = judge(&open, None);
        let outside: Vec<&str> =
            found.iter().filter(|finding| finding.kind == "link.outside").map(|one| one.text.as_str()).collect();
        assert_eq!(
            outside,
            [format!("`http://localhost:{other}/dead`, which `/` links to, answers 404.")],
            "a redirect answers, and a site that wants a reader signed in is not a broken link"
        );
    }

    /// The base of a small site, and the same site after a task.
    fn before(request: &Request) -> Answer {
        match request.path.as_str() {
            "/" => page("Shop", "", &links(&["/tea", "/old", "/was", "/broken"])),
            "/tea" => page("Tea", "", "<p>Green.</p>"),
            "/old" => Answer::redirect(301, "/tea"),
            "/was" => page("Was", "", "<p>Here once.</p>"),
            "/sitemap.xml" => Answer::status(200)
                .body("<urlset><url><loc>https://shop.example/</loc></url><url><loc>https://shop.example/tea</loc></url><url><loc>https://shop.example/was</loc></url></urlset>"),
            _ => Answer::status(404),
        }
    }

    fn after(request: &Request) -> Answer {
        match request.path.as_str() {
            "/" => page("Shop", "", &links(&["/tea", "/old", "/new"])),
            "/old" => Answer::redirect(302, "/tea"),
            "/new" => page("New", "", "<p>Just added.</p>"),
            "/was" => Answer::status(404),
            "/sitemap.xml" => {
                Answer::status(200).body("<urlset><url><loc>https://shop.example/</loc></url><url><loc>https://shop.example/tea</loc></url></urlset>")
            }
            _ => before(request),
        }
    }

    #[test]
    fn against_the_base_what_the_task_added_and_what_it_broke_comes_first() {
        let (task, base) = (serve(after), serve(before));
        let seen: Mutex<Vec<(&'static str, usize)>> = Mutex::default();
        let stop = AtomicBool::new(false);
        let result = run(&Running {
            site: site_at(task),
            base: Some(Target::parse(&format!("localhost:{base}")).unwrap()),
            caps: Caps::USUAL,
            outside: false,
            root: Path::new("/nowhere"),
            stop: &stop,
            progress: &|side, read, _| seen.lock().unwrap().push((side, read)),
            today: Day::today(),
        })
        .unwrap();

        let findings: Vec<(&str, &str, &str, &str)> = result["findings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|one| {
                let word = |name: &str| one[name].as_str().unwrap_or_default();
                (word("kind"), word("subject"), word("level"), word("against"))
            })
            .collect();
        assert_eq!(
            findings,
            [
                ("page.gone", "/was", "error", "new"),
                ("sitemap.lacks", "/new", "warning", "new"),
                ("redirect.became", "/old", "warning", "new"),
            ],
            "neither has a robots.txt, which is no finding"
        );
        let text = |kind: &str| {
            let all = result["findings"].as_array().unwrap();
            all.iter().find(|one| one["kind"] == kind).unwrap()["text"].as_str().unwrap().to_string()
        };
        assert_eq!(
            text("redirect.became"),
            "`/old` redirected with 301 on the base and redirects with 302 now. 301 said “for good”; 302 says “for now”, and robots keep the old address in the index."
        );
        assert_eq!(
            text("page.gone"),
            "`/was` was a page of the base and answers 404 with this task. Nothing redirects it, so every link and every search result that leads there now ends at an error."
        );
        let fixed: Vec<&str> =
            result["fixed"].as_array().unwrap().iter().map(|one| one["kind"].as_str().unwrap()).collect();
        assert_eq!(fixed, ["link.broken"], "the base linked to a page that is not there; the task does not");
        assert_eq!(result["counts"], json!({ "errors": 1, "warnings": 2, "new": 3, "fixed": 1 }));
        assert_eq!(result["base"]["state"], "compared");
        assert_eq!(result["base"]["address"], format!("localhost:{base}"));

        let rows = result["pages"].as_array().unwrap();
        let row = |path: &str| rows.iter().find(|row| row["path"] == path).unwrap();
        assert_eq!(row("/new")["against"], "new");
        assert_eq!(row("/tea")["against"], Value::Null);
        assert_eq!((row("/old")["status"].as_u64(), row("/old")["warnings"].as_u64()), (Some(302), Some(1)));
        assert_eq!(rows[0]["path"], "/new", "an address with something wrong stands first");
        let sides: HashSet<&str> = seen.lock().unwrap().iter().map(|(side, _)| *side).collect();
        assert_eq!(sides, HashSet::from(["task", "base"]), "both walks say how far they are");

        // A base that is not there is said, and the findings stand unmarked.
        let dead = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
        let alone = run(&Running {
            site: site_at(task),
            base: Some(Target::parse(&format!("localhost:{dead}")).unwrap()),
            caps: Caps::USUAL,
            outside: false,
            root: Path::new("/nowhere"),
            stop: &stop,
            progress: &|_, _, _| {},
            today: Day::today(),
        })
        .unwrap();
        assert_eq!(alone["base"]["state"], "silent");
        assert!(alone["findings"].as_array().unwrap().iter().all(|one| one["against"].is_null()));
    }

    #[test]
    fn one_page_under_two_addresses_is_told_with_what_differs_unless_both_name_one_canonical() {
        let port = serve(|request| match request.path.as_str() {
            "/" | "/index.html" => page("Shop", "", &links(&["/index.html", "/Cups", "/cups", "/pots", "/pots/"])),
            "/Cups" | "/cups" => page("Cups", "", "<p>Small cups.</p>"),
            // The two addresses of this one agree on which of them counts.
            "/pots" | "/pots/" => page("Pots", "<link rel=\"canonical\" href=\"/pots\">", "<p>Iron pots.</p>"),
            _ => Answer::status(404),
        });
        let found = judge(&walked(port, Caps::USUAL, false, false), None);
        let twice: Vec<(&str, &str)> = found
            .iter()
            .filter(|finding| finding.kind == "duplicate")
            .map(|finding| {
                (
                    finding.subject.as_str(),
                    finding.text.split("They differ only in ").nth(1).unwrap().split(';').next().unwrap(),
                )
            })
            .collect();
        assert_eq!(twice, [("/ /index.html", "`index.html` at the end"), ("/Cups /cups", "the case of their letters")]);
    }

    #[test]
    fn a_long_list_of_one_kind_is_cut_and_counted() {
        let port = serve(|request| match request.path.as_str() {
            "/" => page(
                "Shop",
                "",
                &(0..MOST_ALIKE + 5).map(|n| format!("<a href=\"/missing-{n}\">x</a>")).collect::<String>(),
            ),
            _ => Answer::status(404),
        });
        // By its number, not its name: on Windows `localhost` is tried at `::1` first, where nothing
        // listens, and each of these many addresses would wait two seconds, past the walk's cap of time.
        let site = Site::of(Target::parse(&format!("127.0.0.1:{port}")).unwrap());
        let found = judge(&walked_through(site, Caps::USUAL, false, false), None);
        let broken: Vec<&Finding> = found.iter().filter(|finding| finding.kind == "link.broken").collect();
        assert_eq!(broken.len(), MOST_ALIKE + 1);
        let last = broken.last().unwrap();
        assert_eq!((last.subject.as_str(), last.level), ("more", Level::Error));
        assert_eq!(last.text, "5 more findings of this kind (`link.broken`) are not listed.");
    }
}
