//! The lines of "Done when" about the site of a task, at work.
//!
//! `sitelines` is the lines themselves. This is everything around them:
//!
//! - **the look** a line asks for (`run`): the core makes it itself, on the
//!   task's own service, as it sends a budget's set of requests itself. A page
//!   is read with the base beside it, a walk is made through the site, the
//!   crawlers of AI companies are asked for at the door, a page is loaded in
//!   a browser. What the look found is kept where the panel of its kind keeps
//!   what a press found, so the proof of a verdict is on the screen: the list
//!   of findings, the table, the numbers;
//! - **the project's set** (`SiteSet`): the pages to check, the thresholds, and
//!   which kinds of line every task of the project gets without anybody adding
//!   them. The lines of the set are written from it each time they are asked
//!   for, so a new task has them from its first moment, and a threshold
//!   changed in the set is changed in every task;
//! - **who gets them**: every task, or only a task that changes the frontend.
//!   A machine tells that by the files: a task changes the frontend when a file
//!   that differs from the commit its branch left the base at, committed or
//!   not, is one of the kinds a page is made of (`FRONTEND`, which the project
//!   may replace with a list of its own);
//! - **the summary** for the description of a merge request (`summary`): how
//!   the site stood on the base and how it stands with the task.

use crate::checks::CheckDef;
use crate::gitops;
use crate::seo::aisearch;
use crate::seo::fetch::{Robot, Site};
use crate::seo::indexing::{self, Running};
use crate::seo::sitemap::Day;
use crate::seo::{self, Known};
use crate::sitelines::{
    GeoLine, IndexingLine, Line, PageLine, Same, SpeedAsk, SpeedLine, Which, WithoutLine, metric_name, metric_words,
};
use crate::tasks::Manager;
use crate::vitals::numbers::Metric;
use crate::vitals::{self, Profile};
use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::runtime::Handle;

/// How many pages a project's set may name. Each is read, and may be loaded in a browser, for every task.
const MOST_ROUTES: usize = 20;
/// How many patterns say what the frontend is, and how long one may be.
const MOST_PATTERNS: usize = 80;
const MAX_PATTERN: usize = 200;
/// How many of the files that make a task one of the frontend are named.
const MOST_NAMED: usize = 3;
/// How many pages a summary tells one by one. The Preview looks at every page it shows, and a
/// description of a merge request is read by people.
const MOST_PAGES_SAID: usize = 8;

/// The files a page is made of, when the project does not say: what a browser is sent, what is
/// built into that, and the files robots and crawlers read. A name with no slash in it is the
/// name of a file in any folder; `!` in front takes files out again.
pub const FRONTEND: [&str; 44] = [
    "*.html",
    "*.htm",
    "*.css",
    "*.scss",
    "*.sass",
    "*.less",
    "*.js",
    "*.jsx",
    "*.mjs",
    "*.ts",
    "*.tsx",
    "*.vue",
    "*.svelte",
    "*.astro",
    "*.mdx",
    "*.md",
    "*.liquid",
    "*.njk",
    "*.hbs",
    "*.ejs",
    "*.erb",
    "*.twig",
    "*.php",
    "*.svg",
    "*.png",
    "*.jpg",
    "*.jpeg",
    "*.webp",
    "*.avif",
    "*.gif",
    "*.woff",
    "*.woff2",
    "robots.txt",
    "llms.txt",
    "llms-full.txt",
    "sitemap*.xml",
    "public/**",
    "static/**",
    "!*.test.*",
    "!*.spec.*",
    "!*.d.ts",
    "!README.md",
    "!CHANGELOG.md",
    "!docs/**",
];

/// Whether `text` is what `pattern` stands for. `*` is any run of signs inside one name, `**` any
/// run of signs and folders, `?` one sign.
fn glob(pattern: &[char], text: &[char]) -> bool {
    match pattern.split_first() {
        None => text.is_empty(),
        Some(('*', rest)) if rest.first() == Some(&'*') => {
            let rest = &rest[1..];
            // "**/" stands for no folder at all too: `public/**/a.css` is `public/a.css` as well.
            let without_slash = rest.strip_prefix(&['/'][..]).unwrap_or(rest);
            (0..=text.len()).any(|at| glob(rest, &text[at..]) || glob(without_slash, &text[at..]))
        }
        Some(('*', rest)) => {
            (0..=text.len()).take_while(|at| *at == 0 || text[at - 1] != '/').any(|at| glob(rest, &text[at..]))
        }
        Some(('?', rest)) => text.first().is_some_and(|sign| *sign != '/') && glob(rest, &text[1..]),
        Some((sign, rest)) => text.first() == Some(sign) && glob(rest, &text[1..]),
    }
}

/// Whether a file of a task is one of the frontend by a list of patterns: it is what one of them
/// stands for, and not what one with `!` in front stands for.
pub fn is_frontend(patterns: &[String], path: &str) -> bool {
    let path = path.replace('\\', "/").to_lowercase();
    let whole: Vec<char> = path.chars().collect();
    let name: Vec<char> = path.rsplit('/').next().unwrap_or_default().chars().collect();
    let stands_for = |pattern: &str| {
        let pattern = pattern.trim().trim_start_matches("./").to_lowercase();
        let signs: Vec<char> = pattern.chars().collect();
        // A pattern that names no folder is about the name of the file, wherever it lies; one
        // that names a folder is that folder at any depth.
        match pattern.contains('/') {
            false => glob(&signs, &name),
            true => {
                let deep: Vec<char> = "**/".chars().chain(signs.iter().copied()).collect();
                glob(&signs, &whole) || glob(&deep, &whole)
            }
        }
    };
    let (out, into): (Vec<&String>, Vec<&String>) =
        patterns.iter().partition(|pattern| pattern.trim().starts_with('!'));
    into.iter().any(|pattern| stands_for(pattern))
        && !out.iter().any(|pattern| stands_for(pattern.trim().trim_start_matches('!')))
}

/// What the user set for the site of a project: what is checked, how strictly, and for whom.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SiteSet {
    /// The pages that are checked one by one, from the site's own top: "/", "/pricing".
    pub routes: Vec<String>,
    /// The kinds of line every task gets.
    pub seo: bool,
    pub nojs: bool,
    pub indexing: bool,
    pub geo: bool,
    pub vitals: bool,
    /// At least this share of a page's text must be in the HTML, in percent. `None`: no less than on the base.
    pub share: Option<u8>,
    /// By how many percent the largest paint of a page may be slower than the base's.
    pub percent: f64,
    /// The most a page may shift by itself, and the latest its largest thing may be drawn, in
    /// milliseconds. `None` for what is not asked.
    pub cls: Option<f64>,
    pub lcp: Option<f64>,
    /// The profiles a page is loaded under: "mobile", "desktop".
    pub profiles: Vec<String>,
    /// The crawlers of AI companies that must be let in, by the names robots.txt knows them by.
    pub crawlers: Vec<String>,
    /// Every task gets the lines. `false`: only a task that changes the frontend.
    pub every_task: bool,
    /// What the frontend is: patterns of the files a page is made of.
    pub frontend: Vec<String>,
}

impl Default for SiteSet {
    fn default() -> SiteSet {
        SiteSet {
            routes: vec!["/".to_string()],
            seo: false,
            nojs: false,
            indexing: false,
            geo: false,
            vitals: false,
            share: None,
            percent: vitals::USUAL_PERCENT,
            // What Google calls a good page.
            cls: Some(Metric::Cls.thresholds().0),
            lcp: None,
            profiles: vec!["mobile".to_string()],
            crawlers: Vec::new(),
            every_task: false,
            frontend: FRONTEND.iter().map(|pattern| pattern.to_string()).collect(),
        }
    }
}

impl SiteSet {
    /// Puts the set in the one shape it is kept in, or says what of it cannot be.
    fn sound(mut self) -> Result<SiteSet> {
        let mut routes: Vec<String> = Vec::new();
        for route in &self.routes {
            let route = route.trim().split('#').next().unwrap_or_default().to_string();
            if route.is_empty() || routes.contains(&route) {
                continue;
            }
            if route.contains('"') || crate::preview::page_path(&route).is_err() {
                bail!(
                    "\"{route}\" is not a page of the site. A page is written from the site's own top, such as /pricing."
                );
            }
            routes.push(route);
        }
        if routes.len() > MOST_ROUTES {
            bail!(
                "A project's set names {MOST_ROUTES} pages at most: each is read, and may be loaded in a browser, for every task."
            );
        }
        self.routes = routes;
        if self.share.is_some_and(|share| share == 0 || share > 100) {
            bail!("The share of the text that must be in the HTML is between 1 and 100 percent.");
        }
        if !(0.0..=1000.0).contains(&self.percent) {
            bail!("How much slower than the base a page may be is between 0 and 1000 percent.");
        }
        let positive = |value: &Option<f64>| value.is_none_or(|value| value.is_finite() && value >= 0.0);
        if !positive(&self.cls) || !positive(&self.lcp) {
            bail!("A number a page is held to is not below zero.");
        }
        self.profiles.retain(|profile| Profile::of(profile).is_ok());
        self.profiles.dedup();
        if self.profiles.is_empty() {
            self.profiles = vec!["mobile".to_string()];
        }
        let known = aisearch::tokens();
        let mut crawlers: Vec<String> = Vec::new();
        for named in &self.crawlers {
            let named = named.trim();
            if named.is_empty() {
                continue;
            }
            let Some(token) = known.iter().find(|token| token.eq_ignore_ascii_case(named)) else {
                bail!("{named} is not a crawler that is looked at. The known ones: {}.", known.join(", "));
            };
            if !crawlers.iter().any(|one| one == token) {
                crawlers.push(token.to_string());
            }
        }
        self.crawlers = crawlers;
        self.frontend = self.frontend.iter().map(|one| one.trim().to_string()).filter(|one| !one.is_empty()).collect();
        if self.frontend.len() > MOST_PATTERNS || self.frontend.iter().any(|one| one.chars().count() > MAX_PATTERN) {
            bail!("What the frontend is takes {MOST_PATTERNS} patterns at most, each of {MAX_PATTERN} signs at most.");
        }
        let needs_pages = self.seo || self.nojs || self.vitals;
        if needs_pages && self.routes.is_empty() {
            bail!("Name at least one page to check, such as /.");
        }
        Ok(self)
    }

    /// The lines the set comes to, in the order the kinds are shown.
    pub fn lines(&self) -> Vec<Line> {
        let mut lines = Vec::new();
        for route in &self.routes {
            if self.seo {
                lines.push(Line::Page(PageLine {
                    path: route.clone(),
                    errors: Some(Which::New),
                    warnings: None,
                    same: vec![Same::Canonical, Same::Title],
                }));
            }
            if self.nojs {
                lines.push(Line::Without(WithoutLine {
                    path: route.clone(),
                    share: self.share,
                    not_less: self.share.is_none(),
                    not_moved: true,
                }));
            }
        }
        if self.indexing {
            lines.push(Line::Indexing(IndexingLine { errors: Some(Which::New), warnings: None }));
        }
        if self.geo {
            lines.push(Line::Geo(GeoLine {
                path: "/".to_string(),
                allowed: self.crawlers.clone(),
                llms_there: false,
                llms_links: false,
                errors: Some(Which::New),
                warnings: None,
            }));
        }
        if self.vitals {
            for route in &self.routes {
                for profile in &self.profiles {
                    let mut asks = vec![SpeedAsk::Against { metric: Metric::Lcp, percent: self.percent }];
                    asks.extend(self.cls.map(|value| SpeedAsk::AtMost { metric: Metric::Cls, value }));
                    asks.extend(self.lcp.map(|value| SpeedAsk::AtMost { metric: Metric::Lcp, value }));
                    lines.push(Line::Speed(SpeedLine { path: route.clone(), profile: profile.clone(), asks }));
                }
            }
        }
        lines
    }
}

fn set_key(project_id: &str) -> String {
    format!("project.{project_id}.checks.site")
}

/// A name that is the same for the same text, short enough for an id.
fn short_hash(text: &str) -> String {
    // FNV-1a: the id of a line must be the same after a restart, which a random one would not be.
    let hash = text
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3));
    format!("{:08x}", hash as u32)
}

/// A line as the check it is kept as. `whose` is "site" for a line of the project's set and
/// "task" for one a task brought with it; `from` says so in words.
pub(crate) fn def_of(line: &Line, whose: &str, from: &str) -> CheckDef {
    let title = line.title();
    CheckDef {
        id: format!("{whose}-{}-{}", line.kind(), short_hash(&title)),
        title,
        command: line.written(),
        kind: line.kind().to_string(),
        from: from.to_string(),
    }
}

/// Where a line of the project's set says it comes from.
pub const FROM_SET: &str = "the project's set";
/// And one a task brought with it, in its first message.
pub const FROM_TASK: &str = "this task";

/// The lines of "Done when" a task's first message lists: those under "Done when:" that read as
/// lines about the site. What "Write a task from this" writes there is such lines.
pub fn lines_in_message(text: &str) -> Vec<Line> {
    let mut found: Vec<Line> = Vec::new();
    let mut inside = false;
    for line in text.lines().map(str::trim) {
        if line.trim_end_matches(':').eq_ignore_ascii_case("done when") {
            inside = true;
            continue;
        }
        let Some(item) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")).filter(|_| inside) else {
            // The list ends at the first line that is not of it.
            inside = inside && line.is_empty();
            continue;
        };
        let item = item.trim_start_matches("[ ]").trim();
        if let Ok(read) = Line::read(item)
            && !found.iter().any(|known| known.title() == read.title())
        {
            found.push(read);
        }
    }
    found
}

impl Manager {
    /// The set of a project's site, as it was kept; what a project starts with when it kept none.
    pub fn site_set(&self, project_id: &str) -> SiteSet {
        let kept = self.store().setting(&set_key(project_id)).ok().flatten();
        match kept.and_then(|text| serde_json::from_str::<SiteSet>(&text).ok()) {
            Some(set) => set,
            // The allowance the Speed panel of the Preview keeps for the project is the one it starts with.
            None => SiteSet { percent: vitals::percent_of(self, project_id), ..SiteSet::default() },
        }
    }

    /// Keeps the set of a project's site. Every task of the project has other lines from now on.
    pub fn set_site_set(&self, project_id: &str, given: &Value) -> Result<SiteSet> {
        self.store().project(project_id)?;
        let set: SiteSet = serde_json::from_value(given.clone())
            .map_err(|why| anyhow!("The set of checks could not be read: {why}."))?;
        let set = set.sound()?;
        self.store().set_setting(&set_key(project_id), Some(&serde_json::to_string(&set)?))?;
        for task in self.store().tasks()?.into_iter().filter(|task| task.project_id == project_id) {
            self.broadcast("checks.changed", json!({ "taskId": task.id }));
        }
        Ok(set)
    }

    /// The lines of a project's set as checks.
    pub(crate) fn site_set_defs(&self, project_id: &str) -> Vec<CheckDef> {
        self.site_set(project_id).lines().iter().map(|line| def_of(line, "site", FROM_SET)).collect()
    }

    /// The files of a task that make it one that changes the frontend, the first few of them.
    /// Empty when it changes none. `None` when that cannot be told: the task works without git,
    /// or the branch it started from is not known.
    pub(crate) fn frontend_files(&self, task_id: &str, patterns: &[String]) -> Option<Vec<String>> {
        let task = self.store().task(task_id).ok()?;
        task.branch.as_ref()?;
        let root = Path::new(&task.cwd);
        let base = gitops::resolve_base(root, task.base_branch.as_deref())?;
        let from = gitops::fork_point(root, &base)?;
        let changed = gitops::changed_since(root, &from).ok()?;
        Some(
            changed
                .into_iter()
                .map(|(path, _)| path)
                .filter(|path| is_frontend(patterns, path))
                .take(MOST_NAMED)
                .collect(),
        )
    }
}

// ----- the look a line asks for -----

/// Loads a page in a browser to see it as it stands, when there is a browser and somebody to wait
/// for it. The words say why not.
fn shown(
    manager: &Manager,
    runtime: Option<&Handle>,
    target: &crate::preview::Target,
    path: &str,
) -> Result<seo::Shown> {
    let previews = manager.lent_previews().ok_or_else(|| anyhow!("This core has no browser to load pages in."))?;
    let runtime = runtime.ok_or_else(|| anyhow!("This core has no browser to load pages in."))?;
    runtime.block_on(seo::rendered(previews.tools(), manager.data_dir(), target, path))
}

/// Reads one page of a task for a line: as it stands when a browser can load it, else as its
/// server sends it, with the same page of the base read the same way.
fn page(
    manager: &Manager,
    task_id: &str,
    known: &Known,
    path: &str,
    runtime: Option<&Handle>,
    say: &(dyn Fn(&str) + Sync),
) -> Result<Value> {
    say(&format!(
        "Reading `{path}` at {}, and loading it in a browser to see it as it stands.",
        known.site.target.authority()
    ));
    let (stands, unshown) = match shown(manager, runtime, &known.site.target, path) {
        Ok(stands) => (Some(stands), None),
        Err(why) => (None, Some(why.to_string())),
    };
    let base = known.base_target().map(|target| {
        // The base is loaded only when the task's page was: a page as it stands is not set
        // against a page as it was sent.
        let shown = stands.as_ref().and_then(|_| shown(manager, runtime, &target, path).ok());
        seo::Base { target, shown }
    });
    let mut result = seo::check(seo::Asking {
        site: known.site.clone(),
        path,
        robot: Robot::Browser,
        shown: stands,
        base,
        root: &known.root,
        outside: known.outside,
        // A line is about one page: what it shares with the others looked at is not its to answer for.
        others: &[],
    })?;
    if let Some(refused) = known.base_refused() {
        result["base"] = refused;
    }
    result["site"] = json!(known.site.target.authority());
    result["unshown"] = json!(unshown);
    seo::note_stood(manager, task_id, path, &result, true);
    Ok(result)
}

/// The one place there is for a look that loads pages in a browser. "Run all" starts every line
/// at once, and a browser for each would slow the pages of all of them, the measured one most.
static BROWSER_TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Waits for the turn to load pages in a browser. `None` when the check was stopped while it waited.
fn browser_turn(stop: &AtomicBool, say: &(dyn Fn(&str) + Sync)) -> Option<std::sync::MutexGuard<'static, ()>> {
    let mut said = false;
    loop {
        match BROWSER_TURN.try_lock() {
            Ok(turn) => return Some(turn),
            // A look that broke while it had the turn has left it all the same.
            Err(std::sync::TryLockError::Poisoned(broken)) => return Some(broken.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => {}
        }
        if stop.load(Ordering::Relaxed) {
            return None;
        }
        if !said {
            said = true;
            say("Waiting for its turn: one line at a time loads pages in a browser, so that none slows another's.");
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

fn look(
    manager: &Manager,
    task_id: &str,
    line: &Line,
    stop: &AtomicBool,
    runtime: Option<&Handle>,
    say: &(dyn Fn(&str) + Sync),
) -> Result<(bool, String)> {
    let known = seo::known(manager, task_id)?;
    let at = known.site.target.authority();
    let _turn = match line {
        Line::Page(_) | Line::Without(_) | Line::Speed(_) => Some(
            browser_turn(stop, say).ok_or_else(|| anyhow!("The check was stopped while it waited for its turn."))?,
        ),
        Line::Indexing(_) | Line::Geo(_) => None,
    };
    match line {
        Line::Page(asked) => {
            let result = page(manager, task_id, &known, &asked.path, runtime, say)?;
            Ok(crate::sitelines::judge_page(asked, &result))
        }
        Line::Without(asked) => {
            let result = page(manager, task_id, &known, &asked.path, runtime, say)?;
            Ok(crate::sitelines::judge_without(asked, &result))
        }
        Line::Indexing(asked) => {
            say(&format!("Going through the site at {at} the way a search robot goes."));
            let progress = |side: &'static str, read: usize, more: usize| {
                let whose = if side == "base" { "the base" } else { "the site" };
                say(&format!("Going through {whose}: {read} addresses read, {more} more known."));
            };
            let mut result = indexing::run(&Running {
                site: known.site.clone(),
                base: known.base_target(),
                caps: indexing::caps_of(manager, &known.project_id),
                outside: known.walk_outside,
                root: &known.root,
                stop,
                progress: &progress,
                today: Day::today(),
            })?;
            if let Some(refused) = known.base_refused() {
                result["base"] = refused;
            }
            // A walk that was stopped saw part of the site: it is no verdict, and not what the panel should show.
            if !stop.load(Ordering::Relaxed) {
                indexing::keep(manager, task_id, &result);
            }
            Ok(crate::sitelines::judge_indexing(asked, &result))
        }
        Line::Geo(asked) => {
            say(&format!("Asking {at} for its pages under the names of the crawlers of AI companies."));
            let base = known.base.as_ref().map(|base| match base {
                Ok(target) => {
                    Ok(Site { target: target.clone(), relays: Vec::new(), published: known.site.published.clone() })
                }
                Err(why) => Err(anyhow!("{why}")),
            });
            let asking = aisearch::Asking {
                site: known.site.clone(),
                path: &asked.path,
                // Nobody shows the page to a check, so its text after JavaScript is not looked at
                // here: that is what a line about the page without JavaScript is for.
                shown: None,
                outside: known.walk_outside,
                today: Day::today(),
                root: Some(&known.root),
            };
            let result = aisearch::check(&asking, base)?;
            if !stop.load(Ordering::Relaxed) {
                aisearch::keep(manager, task_id, &result);
            }
            Ok(crate::sitelines::judge_geo(asked, &result))
        }
        Line::Speed(asked) => {
            let nobody = || anyhow!("This core has no browser to load pages in.");
            let previews = manager.lent_previews().ok_or_else(nobody)?;
            let runtime = runtime.ok_or_else(nobody)?;
            let ask = vitals::Ask {
                path: asked.path.clone(),
                profile: Profile::of(&asked.profile)?,
                loads: vitals::USUAL_LOADS,
                compare: true,
            };
            say(&format!(
                "Loading `{}` at {at} {} times in a browser, in turns with the base when one runs. One page is measured at a time on this computer, so this waits for its turn; then it takes half a minute to two minutes.",
                asked.path,
                vitals::USUAL_LOADS
            ));
            let measured = vitals::measure_in_turn(manager, previews.tools(), task_id, &known.site.target, &ask, stop);
            let result = runtime.block_on(measured)?;
            Ok(crate::sitelines::judge_speed(asked, &result))
        }
    }
}

/// Makes the look a line asks for and judges it. Gives whether the line holds, and what there is
/// to read. A look that could not be made at all is a line that does not hold, and says why.
/// `say` is told what is being done while it goes; `runtime` is where a browser is waited for.
pub(crate) fn run(
    manager: &Manager,
    task_id: &str,
    line: &Line,
    stop: &AtomicBool,
    runtime: Option<&Handle>,
    say: &(dyn Fn(&str) + Sync),
) -> (bool, String) {
    match look(manager, task_id, line, stop, runtime, say) {
        Ok(judged) => judged,
        Err(why) => (false, format!("{} could not be checked.\n\nFAILED: {why:#}", line.title())),
    }
}

// ----- the summary for a merge request -----

fn counted(errors: u64, warnings: u64) -> String {
    let one = |count: u64, one: &str, more: &str| match count {
        0 => format!("no {more}"),
        1 => format!("1 {one}"),
        many => format!("{many} {more}"),
    };
    format!("{}, {}", one(errors, "error", "errors"), one(warnings, "warning", "warnings"))
}

/// "was → is" when there is a was, and what is now with why there is no was when there is none.
fn was_is(was: Option<String>, is: String) -> String {
    match was {
        Some(was) => format!("{was} → {is}"),
        None => format!("{is} (the base was not compared with)"),
    }
}

fn counts_of(said: &Value) -> Option<String> {
    Some(counted(said["errors"].as_u64()?, said["warnings"].as_u64()?))
}

/// How the site of a task stood on the base and how it stands with the task, as a part of the
/// description of its merge request: "SEO / AI search / Vitals: was → is". Written from what
/// was last found for the task, by a line of "Done when" or by a press in the Preview or in
/// Checks. `None` when nothing was looked at. `last_commit` is when the newest commit of the
/// branch was made: what was looked at before it says so.
pub fn summary(manager: &Manager, task_id: &str, last_commit: Option<u64>) -> Option<String> {
    let mut lines: Vec<String> = Vec::new();
    let old = |at: &Value| match (at.as_u64(), last_commit) {
        (Some(at), Some(commit)) if at < commit => ", checked before the last commit",
        _ => "",
    };

    let pages = seo::stood(manager, task_id);
    let mut paths: Vec<&String> = pages.as_object().map(|pages| pages.keys().collect()).unwrap_or_default();
    // The pages a line of "Done when" is about come first, then those the task changed something
    // on, then the ones looked at last; the rest are counted.
    let changed = |said: &Value| {
        let base = &said["base"];
        !base.is_null() && (base["errors"] != said["errors"] || base["warnings"] != said["warnings"])
            || (!said["baseShare"].is_null() && said["baseShare"] != said["share"])
    };
    paths.sort_by_key(|path| {
        let said = &pages[path.as_str()];
        (said["line"] != true, !changed(said), std::cmp::Reverse(said["at"].as_u64().unwrap_or(0)), path.to_string())
    });
    let more = paths.len().saturating_sub(MOST_PAGES_SAID);
    paths.truncate(MOST_PAGES_SAID);
    paths.sort();
    for path in paths {
        let said = &pages[path];
        let Some(now) = counts_of(said) else { continue };
        lines.push(format!("- SEO of `{path}`: {}{}", was_is(counts_of(&said["base"]), now), old(&said["at"])));
        if let Some(share) = said["share"].as_u64() {
            let was = said["baseShare"].as_u64().map(|share| format!("{share} %"));
            lines.push(format!(
                "- Text of `{path}` that is in the HTML without JavaScript: {}{}",
                was_is(was, format!("{share} %")),
                old(&said["at"])
            ));
        }
    }
    if more > 0 {
        lines.push(format!(
            "- {more} more {} looked at in the Preview and not told here",
            if more == 1 { "page was" } else { "pages were" }
        ));
    }
    if let Some(walk) = indexing::kept(manager, task_id)
        && let Some(now) = counts_of(&walk["counts"])
    {
        let pages = walk["pages"].as_array().map_or(0, Vec::len);
        let compared = walk["base"]["state"] == "compared";
        lines.push(format!(
            "- Indexing of the site, {pages} {}: {}{}",
            if pages == 1 { "address" } else { "addresses" },
            was_is(counts_of(&walk["base"]["counts"]).filter(|_| compared), now),
            old(&walk["at"])
        ));
    }
    if let Some(looked) = aisearch::kept_result(manager, task_id)
        && let Some(now) = counts_of(&looked["counts"])
    {
        let compared = looked["base"]["state"] == "compared";
        let mut line = format!(
            "- AI search: {}{}",
            was_is(counts_of(&looked["base"]["counts"]).filter(|_| compared), now),
            old(&looked["at"])
        );
        // The crawlers that stand otherwise than on the base are what a reviewer asks about first.
        let turned: Vec<String> = looked["crawlers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["against"] == "new")
            .filter_map(|row| {
                let now = if row["whole"] == true || row["closedCount"].as_u64().unwrap_or(0) > 0 {
                    "kept out by robots.txt"
                } else if row["level"] == "error" {
                    "turned away by the server"
                } else {
                    "let in"
                };
                Some(format!("{} is {now} now", row["token"].as_str()?))
            })
            .take(MOST_NAMED)
            .collect();
        if !turned.is_empty() {
            line.push_str(&format!("; {}", turned.join(", ")));
        }
        lines.push(line);
    }
    let speed = vitals::last(manager, task_id);
    for profile in ["mobile", "desktop"] {
        let result = &speed[profile];
        let mut numbers: Vec<String> = Vec::new();
        let mut compared = false;
        for metric in [Metric::Lcp, Metric::Cls, Metric::Tbt] {
            let said = &result["metrics"][metric.id()];
            let Some(now) = said["median"].as_f64() else { continue };
            let was = said["base"]["median"].as_f64();
            compared |= was.is_some();
            numbers.push(match was {
                Some(was) => {
                    format!("{} {} → {}", metric_name(metric), metric_words(metric, was), metric_words(metric, now))
                }
                None => format!("{} {}", metric_name(metric), metric_words(metric, now)),
            });
        }
        if numbers.is_empty() {
            continue;
        }
        lines.push(format!(
            "- Vitals of `{}` on {profile}: {}{}{}",
            result["path"].as_str().unwrap_or("/"),
            numbers.join(", "),
            if compared { "" } else { " (the base was not compared with)" },
            old(&result["at"])
        ));
    }
    if lines.is_empty() {
        return None;
    }
    let mut text = vec![
        "**SEO / AI search / Vitals: was → is**".to_string(),
        String::new(),
        "Looked at on this branch's own service on the author's computer, with the base branch running beside it. The speed is that of a load in a laboratory, not of real visitors.".to_string(),
        String::new(),
    ];
    text.extend(lines);
    Some(text.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patterns(list: &[&str]) -> Vec<String> {
        list.iter().map(|one| one.to_string()).collect()
    }

    #[test]
    fn a_file_is_of_the_frontend_by_its_name_or_by_its_folder() {
        let usual = patterns(&FRONTEND);
        for path in [
            "index.html",
            "src/pages/Pricing.tsx",
            "app/styles/site.SCSS",
            "public/robots.txt",
            "public/downloads/menu.pdf",
            "web/static/fonts/a.bin",
            "sitemap-pages.xml",
            "content/tea/green.md",
            "templates\\shop\\cart.twig",
        ] {
            assert!(is_frontend(&usual, path), "{path}");
        }
        for path in [
            "src/main.rs",
            "server/handlers.py",
            "src/pages/Pricing.test.tsx",
            "e2e/cart.spec.ts",
            "types/shop.d.ts",
            "README.md",
            "docs/plan.md",
            "Cargo.lock",
            "migrations/0004_orders.sql",
        ] {
            assert!(!is_frontend(&usual, path), "{path}");
        }
        // A project that says what its frontend is: only that counts.
        let own = patterns(&["web/**", "!web/**/*.snap", "theme/*.liquid"]);
        assert!(is_frontend(&own, "web/src/App.tsx") && is_frontend(&own, "web/index.html"));
        assert!(!is_frontend(&own, "web/src/__snapshots__/App.snap"));
        assert!(is_frontend(&own, "theme/cart.liquid") && !is_frontend(&own, "theme/parts/cart.liquid"));
        assert!(!is_frontend(&own, "src/App.tsx"));
        assert!(!is_frontend(&[], "index.html"));
    }

    #[test]
    fn a_set_comes_to_the_lines_of_each_page_and_of_the_site() {
        let set = SiteSet {
            routes: vec!["/".into(), "/pricing".into()],
            seo: true,
            nojs: true,
            indexing: true,
            geo: true,
            vitals: true,
            crawlers: vec!["gptbot".into(), "ClaudeBot".into(), " ".into()],
            profiles: vec!["mobile".into(), "desktop".into(), "watch".into()],
            ..SiteSet::default()
        }
        .sound()
        .unwrap();
        let written: Vec<String> = set.lines().iter().map(Line::written).collect();
        assert_eq!(
            written,
            [
                "seo \"/\": no new errors, canonical and title as the base",
                "nojs \"/\": no less of the text in the HTML than on the base, nothing moved out of the HTML",
                "seo \"/pricing\": no new errors, canonical and title as the base",
                "nojs \"/pricing\": no less of the text in the HTML than on the base, nothing moved out of the HTML",
                "indexing: no new errors",
                "geo: GPTBot and ClaudeBot are allowed; no new errors",
                "vitals \"/\" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1",
                "vitals \"/\" desktop: LCP not slower than the base by more than 10 %, CLS ≤ 0.1",
                "vitals \"/pricing\" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1",
                "vitals \"/pricing\" desktop: LCP not slower than the base by more than 10 %, CLS ≤ 0.1",
            ]
        );
        // Every line of a set reads back as the line it is, and each has an id that stays.
        for line in set.lines() {
            assert_eq!(Line::read(&line.written()).unwrap(), line);
        }
        let first = def_of(&set.lines()[0], "site", FROM_SET);
        assert_eq!(first.id, def_of(&set.lines()[0], "site", FROM_SET).id);
        assert!(first.id.starts_with("site-seo-") && first.kind == "seo" && first.from == "the project's set");

        // The thresholds are the set's own.
        let strict = SiteSet {
            nojs: true,
            vitals: true,
            share: Some(90),
            percent: 5.0,
            cls: None,
            lcp: Some(2500.0),
            ..SiteSet::default()
        };
        let written: Vec<String> = strict.sound().unwrap().lines().iter().map(Line::written).collect();
        assert_eq!(
            written,
            [
                "nojs \"/\": at least 90 % of the text in the HTML, nothing moved out of the HTML",
                "vitals \"/\" mobile: LCP not slower than the base by more than 5 %, LCP ≤ 2.5 s",
            ]
        );
        // A set that asks nothing comes to no line.
        assert!(SiteSet::default().lines().is_empty());
    }

    #[test]
    fn a_set_that_cannot_be_kept_says_why() {
        let wrong = |set: SiteSet| set.sound().unwrap_err().to_string();
        assert!(
            wrong(SiteSet { routes: vec!["pricing".into()], ..SiteSet::default() })
                .contains("is not a page of the site")
        );
        assert!(wrong(SiteSet { share: Some(0), ..SiteSet::default() }).contains("between 1 and 100"));
        assert!(wrong(SiteSet { percent: -1.0, ..SiteSet::default() }).contains("between 0 and 1000"));
        assert!(wrong(SiteSet { crawlers: vec!["TeaBot".into()], ..SiteSet::default() }).contains("GPTBot"));
        assert!(wrong(SiteSet { seo: true, routes: vec![], ..SiteSet::default() }).contains("at least one page"));
        let many = SiteSet { routes: (0..30).map(|at| format!("/p{at}")).collect(), ..SiteSet::default() };
        assert!(wrong(many).contains("20 pages at most"));
        // Pages said twice, or with what follows "#", are one page.
        let twice = SiteSet { routes: vec!["/a".into(), " /a#top ".into(), "".into()], ..SiteSet::default() };
        assert_eq!(twice.sound().unwrap().routes, ["/a"]);
    }

    #[test]
    fn the_lines_a_first_message_lists_under_done_when_are_read() {
        let text = "Fix what search robots find wrong on /pricing.\n\n- [error] The page has no title.\n\nDone when:\n- seo \"/pricing\": no errors\n- [ ] vitals \"/\" mobile: CLS ≤ 0.1\n- the page looks and works as it did\n- seo \"/pricing\": no warnings\n\nAfterwards:\n- indexing: no errors\n";
        let written: Vec<String> = lines_in_message(text).iter().map(Line::written).collect();
        // The second line about one page is the same line asked again: the first stands. What
        // comes after the list is no part of it.
        assert_eq!(written, ["seo \"/pricing\": no errors", "vitals \"/\" mobile: CLS ≤ 0.1"]);
        assert!(
            lines_in_message("- seo \"/\": no errors").is_empty(),
            "a list that is not under “Done when” is not read"
        );
    }

    #[test]
    fn counts_are_said_as_a_person_says_them() {
        assert_eq!(counted(0, 1), "no errors, 1 warning");
        assert_eq!(counted(2, 0), "2 errors, no warnings");
        assert_eq!(was_is(Some("1 error".into()), "no errors".into()), "1 error → no errors");
        assert_eq!(was_is(None, "no errors".into()), "no errors (the base was not compared with)");
    }
}
