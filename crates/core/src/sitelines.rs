//! Lines of "Done when" about the site a task serves, each one a line a
//! machine checks.
//!
//! What was looked at by hand once, in the Preview or in Checks, stays true
//! only while somebody looks again. So it is written down beside the project's
//! lint and tests, the way a budget over a set of requests is (`api::budget`):
//! one line a person can read, kept as the check's own text, read back by the
//! core and checked by the core itself on the task's own service.
//!
//! Five things can be written down:
//!
//! - `seo "/pricing": no new errors, canonical and title as the base`: the
//!   findings of one page for a search robot (`seo::check`);
//! - `nojs "/pricing": at least 90 % of the text in the HTML, nothing moved out of the HTML`:
//!   what a robot that runs no scripts gets of that page (`seo::without`);
//! - `indexing: no new errors`: a walk through the whole site (`seo::indexing`);
//! - `geo: GPTBot, ClaudeBot and PerplexityBot are allowed; llms.txt links answer 200`:
//!   what the crawlers of AI companies are told and answered, and llms.txt
//!   (`seo::aisearch`);
//! - `vitals "/" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1`:
//!   how the page loads in a browser (`vitals`).
//!
//! This module is the lines themselves: how each is written and read, and how
//! what a look found is judged against what a line asks. A verdict is words: a
//! line that does not hold says what failed, finding by finding, and that text
//! is the output of the check. Who runs the look is `sitechecks`.

use crate::vitals::numbers::Metric;
use anyhow::{Result, anyhow, bail};
use serde_json::Value;

/// The kinds of check these lines are kept as.
pub const SEO: &str = "seo";
pub const NOJS: &str = "nojs";
pub const INDEXING: &str = "indexing";
pub const GEO: &str = "geo";
pub const VITALS: &str = "vitals";
pub const KINDS: [&str; 5] = [SEO, NOJS, INDEXING, GEO, VITALS];

/// How many findings a verdict lists one by one. The rest are counted.
const MOST_LISTED: usize = 40;
/// How many crawlers one line may name.
const MOST_CRAWLERS: usize = 30;

/// Which findings a line asks to be none of: every one, or only those the task brought.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Which {
    Any,
    New,
}

impl Which {
    fn written(self, what: &str) -> String {
        match self {
            Which::Any => format!("no {what}"),
            Which::New => format!("no new {what}"),
        }
    }

    fn read(word: &str) -> Result<Option<Which>> {
        match word {
            "" => Ok(None),
            "any" => Ok(Some(Which::Any)),
            "new" => Ok(Some(Which::New)),
            other => bail!("Findings are asked about as \"any\" or as \"new\", not as \"{other}\"."),
        }
    }
}

/// What of a page is asked to be the same as on the base.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Same {
    Canonical,
    Title,
    Description,
}

impl Same {
    const ALL: [Same; 3] = [Same::Canonical, Same::Title, Same::Description];

    fn word(self) -> &'static str {
        match self {
            Same::Canonical => "canonical",
            Same::Title => "title",
            Same::Description => "description",
        }
    }

    /// What it is called in a sentence.
    fn name(self) -> &'static str {
        match self {
            Same::Canonical => "canonical address",
            Same::Title => "title",
            Same::Description => "description",
        }
    }

    fn of(word: &str) -> Option<Same> {
        Same::ALL.into_iter().find(|one| one.word() == word)
    }
}

/// The findings of one page for a search robot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageLine {
    pub path: String,
    pub errors: Option<Which>,
    pub warnings: Option<Which>,
    pub same: Vec<Same>,
}

/// What a robot that runs no scripts gets of one page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WithoutLine {
    pub path: String,
    /// At least this share of the text a reader sees is in the HTML, in percent.
    pub share: Option<u8>,
    /// No smaller a share than the base's page has.
    pub not_less: bool,
    /// Nothing the base sends in its HTML is sent only after JavaScript now.
    pub not_moved: bool,
}

/// A walk through the whole site.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexingLine {
    pub errors: Option<Which>,
    pub warnings: Option<Which>,
}

/// What an AI search makes of the site.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GeoLine {
    /// The page the lines about one page are of. "/" for the first page.
    pub path: String,
    /// The crawlers that must be let in, by the names they go by in robots.txt.
    pub allowed: Vec<String>,
    pub llms_there: bool,
    pub llms_links: bool,
    pub errors: Option<Which>,
    pub warnings: Option<Which>,
}

/// One thing asked of a number of a load.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SpeedAsk {
    /// Not worse than the base's by more than so many percent.
    Against { metric: Metric, percent: f64 },
    /// At most this much: milliseconds, but for the shifts, which have no unit.
    AtMost { metric: Metric, value: f64 },
}

/// How a page loads in a browser, under one profile.
#[derive(Debug, Clone, PartialEq)]
pub struct SpeedLine {
    pub path: String,
    /// "mobile" or "desktop".
    pub profile: String,
    pub asks: Vec<SpeedAsk>,
}

/// A line of "Done when" about the site a task serves.
#[derive(Debug, Clone, PartialEq)]
pub enum Line {
    Page(PageLine),
    Without(WithoutLine),
    Indexing(IndexingLine),
    Geo(GeoLine),
    Speed(SpeedLine),
}

/// Names as they stand in a sentence: "GPTBot, ClaudeBot and PerplexityBot".
fn in_a_row(names: &[&str]) -> String {
    match names.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => names.concat(),
    }
}

/// The names of a row written by `in_a_row`, one by one.
fn out_of_a_row(row: &str) -> Vec<&str> {
    row.split(", ").flat_map(|part| part.split(" and ")).map(str::trim).collect()
}

/// A number as a person writes it: no zeros after the last digit that says something.
fn number(value: f64) -> String {
    let written = format!("{value:.3}");
    // Nothing is nothing, whichever side of it the arithmetic came from.
    match written.trim_end_matches('0').trim_end_matches('.') {
        "-0" | "" => "0".to_string(),
        said => said.to_string(),
    }
}

/// What a number of a load is called for short.
pub fn metric_name(metric: Metric) -> &'static str {
    match metric {
        Metric::Lcp => "LCP",
        Metric::Cls => "CLS",
        Metric::Tbt => "TBT",
        Metric::Fcp => "FCP",
        Metric::Ttfb => "TTFB",
    }
}

fn metric_of(name: &str) -> Option<Metric> {
    Metric::ALL.into_iter().find(|metric| metric_name(*metric).eq_ignore_ascii_case(name.trim()))
}

/// A number of a load in words: "1.9 s", "450 ms", "0.07".
pub fn metric_words(metric: Metric, value: f64) -> String {
    match metric {
        Metric::Cls => number((value * 1000.0).round() / 1000.0),
        _ if value >= 1000.0 => format!("{} s", number((value / 10.0).round() / 100.0)),
        _ => format!("{} ms", number(value.round())),
    }
}

/// Reads "2.5 s", "450 ms" or, for the shifts, "0.1".
fn read_amount(metric: Metric, said: &str) -> Option<f64> {
    let said = said.trim();
    let plain = |text: &str| text.trim().parse::<f64>().ok().filter(|value| value.is_finite() && *value >= 0.0);
    match metric {
        Metric::Cls => plain(said),
        _ => match (said.strip_suffix("ms"), said.strip_suffix('s')) {
            (Some(ms), _) => plain(ms),
            (None, Some(seconds)) => plain(seconds).map(|seconds| seconds * 1000.0),
            _ => None,
        },
    }
}

fn counts_written(asked: &mut Vec<String>, errors: Option<Which>, warnings: Option<Which>) {
    asked.extend(errors.map(|which| which.written("errors")));
    asked.extend(warnings.map(|which| which.written("warnings")));
}

/// Reads "no errors", "no new warnings" into the two things that are asked of findings.
fn read_count(part: &str, errors: &mut Option<Which>, warnings: &mut Option<Which>) -> bool {
    let (into, which) = match part {
        "no errors" => (errors, Which::Any),
        "no new errors" => (errors, Which::New),
        "no warnings" => (warnings, Which::Any),
        "no new warnings" => (warnings, Which::New),
        _ => return false,
    };
    *into = Some(which);
    true
}

/// The page a line is about, taken off its front: `"/pricing": the rest`.
fn quoted_path(rest: &str) -> Option<(&str, &str)> {
    rest.strip_prefix('"')?.rsplit_once("\": ")
}

fn sound_path(path: &str) -> Result<()> {
    if path.contains('"') || crate::preview::page_path(path).is_err() {
        bail!(
            "\"{}\" is not a page of the site. A page is written from the site's own top, such as /pricing.",
            path.chars().take(80).collect::<String>()
        );
    }
    Ok(())
}

impl SpeedAsk {
    fn written(&self) -> String {
        match self {
            SpeedAsk::Against { metric, percent } => format!(
                "{} not {} than the base by more than {} %",
                metric_name(*metric),
                if *metric == Metric::Cls { "worse" } else { "slower" },
                number(*percent)
            ),
            SpeedAsk::AtMost { metric, value } => {
                format!("{} ≤ {}", metric_name(*metric), metric_words(*metric, *value))
            }
        }
    }

    fn read(part: &str) -> Option<SpeedAsk> {
        let part = part.trim();
        for sign in [" ≤ ", " <= "] {
            if let Some((name, amount)) = part.split_once(sign) {
                let metric = metric_of(name)?;
                return Some(SpeedAsk::AtMost { metric, value: read_amount(metric, amount)? });
            }
        }
        let (name, rest) = part.split_once(" not ")?;
        let metric = metric_of(name)?;
        let rest = rest.strip_prefix("slower").or_else(|| rest.strip_prefix("worse"))?;
        let percent =
            rest.strip_prefix(" than the base by more than ")?.strip_suffix('%')?.trim().parse::<f64>().ok()?;
        Some(SpeedAsk::Against { metric, percent })
    }

    pub fn metric(&self) -> Metric {
        match self {
            SpeedAsk::Against { metric, .. } | SpeedAsk::AtMost { metric, .. } => *metric,
        }
    }
}

impl Line {
    /// The kind of check the line is kept as.
    pub fn kind(&self) -> &'static str {
        match self {
            Line::Page(_) => SEO,
            Line::Without(_) => NOJS,
            Line::Indexing(_) => INDEXING,
            Line::Geo(_) => GEO,
            Line::Speed(_) => VITALS,
        }
    }

    /// The line as the one line it is kept as.
    pub fn written(&self) -> String {
        let mut asked: Vec<String> = Vec::new();
        match self {
            Line::Page(line) => {
                counts_written(&mut asked, line.errors, line.warnings);
                if !line.same.is_empty() {
                    let names: Vec<&str> = line.same.iter().map(|one| one.word()).collect();
                    asked.push(format!("{} as the base", in_a_row(&names)));
                }
                format!("seo \"{}\": {}", line.path, asked.join(", "))
            }
            Line::Without(line) => {
                asked.extend(line.share.map(|share| format!("at least {share} % of the text in the HTML")));
                if line.not_less {
                    asked.push("no less of the text in the HTML than on the base".into());
                }
                if line.not_moved {
                    asked.push("nothing moved out of the HTML".into());
                }
                format!("nojs \"{}\": {}", line.path, asked.join(", "))
            }
            Line::Indexing(line) => {
                counts_written(&mut asked, line.errors, line.warnings);
                format!("indexing: {}", asked.join(", "))
            }
            Line::Geo(line) => {
                if !line.allowed.is_empty() {
                    let names: Vec<&str> = line.allowed.iter().map(String::as_str).collect();
                    asked.push(format!("{} {} allowed", in_a_row(&names), if names.len() == 1 { "is" } else { "are" }));
                }
                if line.llms_there {
                    asked.push("llms.txt is there".into());
                }
                if line.llms_links {
                    asked.push("llms.txt links answer 200".into());
                }
                counts_written(&mut asked, line.errors, line.warnings);
                match line.path.as_str() {
                    "/" => format!("geo: {}", asked.join("; ")),
                    path => format!("geo \"{path}\": {}", asked.join("; ")),
                }
            }
            Line::Speed(line) => {
                asked.extend(line.asks.iter().map(SpeedAsk::written));
                format!("vitals \"{}\" {}: {}", line.path, line.profile, asked.join(", "))
            }
        }
    }

    /// Reads the line back. An error says which kind of line it took it for and what it could not read.
    pub fn read(text: &str) -> Result<Line> {
        let text = text.trim();
        let unread = |what: &str| anyhow!("This is not a line about {what} that can be checked: {text}");
        let line = if let Some(rest) = text.strip_prefix("seo ") {
            let (path, asked) = quoted_path(rest).ok_or_else(|| unread("the SEO of a page"))?;
            let (mut errors, mut warnings, mut same, mut names) = (None, None, Vec::new(), Vec::new());
            for part in asked.split(", ") {
                if read_count(part, &mut errors, &mut warnings) {
                    continue;
                }
                // "canonical, title and description as the base" comes apart at its commas too.
                let (row, last) = match part.strip_suffix(" as the base") {
                    Some(row) => (row, true),
                    None => (part, false),
                };
                names.extend(out_of_a_row(row));
                if last {
                    for name in names.drain(..) {
                        same.push(Same::of(name).ok_or_else(|| unread("the SEO of a page"))?);
                    }
                }
            }
            if !names.is_empty() {
                return Err(unread("the SEO of a page"));
            }
            same.sort();
            same.dedup();
            Line::Page(PageLine { path: path.to_string(), errors, warnings, same })
        } else if let Some(rest) = text.strip_prefix("nojs ") {
            let (path, asked) = quoted_path(rest).ok_or_else(|| unread("a page without JavaScript"))?;
            let mut line = WithoutLine { path: path.to_string(), share: None, not_less: false, not_moved: false };
            for part in asked.split(", ") {
                match part {
                    "no less of the text in the HTML than on the base" => line.not_less = true,
                    "nothing moved out of the HTML" => line.not_moved = true,
                    other => {
                        let share = other
                            .strip_prefix("at least ")
                            .and_then(|rest| rest.strip_suffix("% of the text in the HTML"))
                            .and_then(|share| share.trim().parse::<u8>().ok())
                            .ok_or_else(|| unread("a page without JavaScript"))?;
                        line.share = Some(share);
                    }
                }
            }
            Line::Without(line)
        } else if let Some(asked) = text.strip_prefix("indexing: ") {
            let (mut errors, mut warnings) = (None, None);
            for part in asked.split(", ") {
                if !read_count(part, &mut errors, &mut warnings) {
                    return Err(unread("the indexing of the site"));
                }
            }
            Line::Indexing(IndexingLine { errors, warnings })
        } else if let Some(rest) = text.strip_prefix("geo") {
            let (path, asked) = match rest.strip_prefix(": ") {
                Some(asked) => ("/", asked),
                None => rest.strip_prefix(' ').and_then(quoted_path).ok_or_else(|| unread("AI search"))?,
            };
            let mut line = GeoLine {
                path: path.to_string(),
                allowed: Vec::new(),
                llms_there: false,
                llms_links: false,
                errors: None,
                warnings: None,
            };
            for part in asked.split("; ") {
                if read_count(part, &mut line.errors, &mut line.warnings) {
                    continue;
                }
                match part {
                    "llms.txt is there" => line.llms_there = true,
                    "llms.txt links answer 200" => line.llms_links = true,
                    other => {
                        let names = other
                            .strip_suffix(" are allowed")
                            .or_else(|| other.strip_suffix(" is allowed"))
                            .ok_or_else(|| unread("AI search"))?;
                        line.allowed.extend(out_of_a_row(names).into_iter().map(str::to_string));
                    }
                }
            }
            Line::Geo(line)
        } else if let Some(rest) = text.strip_prefix("vitals \"") {
            let found = ["mobile", "desktop"].into_iter().find_map(|profile| {
                rest.rsplit_once(&format!("\" {profile}: ")).map(|(path, asked)| (path, profile, asked))
            });
            let (path, profile, asked) = found.ok_or_else(|| unread("the speed of a page"))?;
            let asks: Option<Vec<SpeedAsk>> = asked.split(", ").map(SpeedAsk::read).collect();
            Line::Speed(SpeedLine {
                path: path.to_string(),
                profile: profile.to_string(),
                asks: asks.ok_or_else(|| unread("the speed of a page"))?,
            })
        } else {
            bail!("This is not a line about the site of a task: {text}");
        };
        line.sound()?;
        Ok(line)
    }

    /// Whether a text sets out to be one of these lines, read or not: it begins as one does.
    pub fn begins_as_one(text: &str) -> bool {
        let text = text.trim();
        ["seo \"", "nojs \"", "indexing: ", "geo: ", "geo \"", "vitals \""].iter().any(|start| text.starts_with(start))
    }

    /// A line asks at least one thing, of a page that is one.
    pub fn sound(&self) -> Result<()> {
        let nothing = || anyhow!("A line of “Done when” asks at least one thing");
        match self {
            Line::Page(line) => {
                sound_path(&line.path)?;
                if line.errors.is_none() && line.warnings.is_none() && line.same.is_empty() {
                    return Err(nothing());
                }
            }
            Line::Without(line) => {
                sound_path(&line.path)?;
                if line.share.is_none() && !line.not_less && !line.not_moved {
                    return Err(nothing());
                }
                if line.share.is_some_and(|share| share == 0 || share > 100) {
                    bail!("The share of the text that must be in the HTML is between 1 and 100 percent");
                }
            }
            Line::Indexing(line) => {
                if line.errors.is_none() && line.warnings.is_none() {
                    return Err(nothing());
                }
            }
            Line::Geo(line) => {
                sound_path(&line.path)?;
                let asks_nothing = line.allowed.is_empty() && !line.llms_there && !line.llms_links;
                if asks_nothing && line.errors.is_none() && line.warnings.is_none() {
                    return Err(nothing());
                }
                let plain = |name: &String| {
                    !name.is_empty()
                        && name.len() <= 60
                        && name.chars().all(|sign| sign.is_ascii_alphanumeric() || "-_.".contains(sign))
                };
                if line.allowed.len() > MOST_CRAWLERS || !line.allowed.iter().all(plain) {
                    bail!(
                        "A crawler is named as robots.txt names it, such as GPTBot, and a line names {MOST_CRAWLERS} at most"
                    );
                }
            }
            Line::Speed(line) => {
                sound_path(&line.path)?;
                crate::vitals::Profile::of(&line.profile)?;
                if line.asks.is_empty() {
                    return Err(nothing());
                }
                for ask in &line.asks {
                    match ask {
                        SpeedAsk::Against { percent, .. } if !(0.0..=1000.0).contains(percent) => {
                            bail!("How much worse than the base a page may be is between 0 and 1000 percent")
                        }
                        SpeedAsk::AtMost { value, .. } if !value.is_finite() || *value < 0.0 => {
                            bail!("A number of a load is at most a number that is not below zero")
                        }
                        _ => {}
                    }
                }
            }
        }
        Ok(())
    }

    /// What the check is called in the list. One line for one title: asked for again, a line
    /// takes the place of the one that was there.
    pub fn title(&self) -> String {
        match self {
            Line::Page(line) => format!("SEO of \"{}\"", line.path),
            Line::Without(line) => format!("\"{}\" without JavaScript", line.path),
            Line::Indexing(_) => "Indexing of the site".to_string(),
            // Not "AI search" alone: that is what the block of Checks is called, one row below.
            Line::Geo(line) if line.path == "/" => "AI search of the site".to_string(),
            Line::Geo(line) => format!("AI search of the site, with \"{}\"", line.path),
            Line::Speed(line) => format!("Speed of \"{}\" on {}", line.path, line.profile),
        }
    }

    /// Reads what the interface asks to be kept. Each kind has its own fields:
    /// `{ kind: "seo", path, errors?, warnings?, same? }`, `{ kind: "nojs", path, share?, notLess?, notMoved? }`,
    /// `{ kind: "indexing", errors?, warnings? }`, `{ kind: "geo", path?, allowed?, llmsThere?, llmsLinks?,
    /// errors?, warnings? }`, `{ kind: "vitals", path, profile, against?: [{ metric, percent }],
    /// atMost?: [{ metric, value }] }`. `errors` and `warnings` are "any" or "new".
    pub fn asked(params: &Value) -> Result<Line> {
        let word = |name: &str| params.get(name).and_then(Value::as_str).unwrap_or_default().trim();
        let flag = |name: &str| params.get(name).and_then(Value::as_bool).unwrap_or(false);
        let list = |name: &str| params.get(name).and_then(Value::as_array).cloned().unwrap_or_default();
        let (errors, warnings) = (Which::read(word("errors"))?, Which::read(word("warnings"))?);
        let path = match word("path") {
            "" => "/".to_string(),
            path => path.split('#').next().unwrap_or("/").to_string(),
        };
        let line = match word("kind") {
            SEO => {
                let mut same = Vec::new();
                for name in list("same") {
                    let name = name.as_str().unwrap_or_default();
                    same.push(Same::of(name).ok_or_else(|| {
                        anyhow!("A page is held to the base by its canonical, its title or its description, not by \"{name}\".")
                    })?);
                }
                same.sort();
                same.dedup();
                Line::Page(PageLine { path, errors, warnings, same })
            }
            NOJS => Line::Without(WithoutLine {
                path,
                share: params.get("share").and_then(Value::as_u64).map(|share| share.min(255) as u8),
                not_less: flag("notLess"),
                not_moved: flag("notMoved"),
            }),
            INDEXING => Line::Indexing(IndexingLine { errors, warnings }),
            GEO => Line::Geo(GeoLine {
                path,
                allowed: list("allowed").iter().filter_map(Value::as_str).map(|name| name.trim().to_string()).collect(),
                llms_there: flag("llmsThere"),
                llms_links: flag("llmsLinks"),
                errors,
                warnings,
            }),
            VITALS => {
                let metric = |one: &Value| {
                    let name = one["metric"].as_str().unwrap_or_default();
                    metric_of(name).ok_or_else(|| anyhow!("\"{name}\" is not a number a load is measured by."))
                };
                let mut asks = Vec::new();
                for one in list("against") {
                    let percent = one["percent"].as_f64().ok_or_else(|| anyhow!("Say by how many percent."))?;
                    asks.push(SpeedAsk::Against { metric: metric(&one)?, percent });
                }
                for one in list("atMost") {
                    let value = one["value"].as_f64().ok_or_else(|| anyhow!("Say at most how much."))?;
                    asks.push(SpeedAsk::AtMost { metric: metric(&one)?, value });
                }
                Line::Speed(SpeedLine { path, profile: word("profile").to_string(), asks })
            }
            other => bail!("\"{other}\" is not a kind of line about the site of a task."),
        };
        line.sound()?;
        Ok(line)
    }
}

// ----- judging what a look found against what a line asks -----

fn many(count: usize, one: &str, more: &str) -> String {
    format!("{count} {}", if count == 1 { one } else { more })
}

/// What a finding says, without the marks that are for a screen.
fn plain(text: &str) -> String {
    text.replace('`', "")
}

/// A finding as a line of the output. One written in a file of the task begins with the file and
/// the line, which is how the Checks view finds the place to open.
fn finding_line(finding: &Value) -> String {
    let level = finding["level"].as_str().unwrap_or("warning");
    let against = match finding["against"].as_str() {
        Some("new") => ", new with this task",
        Some("before") => ", as on the base",
        _ => "",
    };
    let text = plain(finding["text"].as_str().unwrap_or_default());
    match (finding["place"]["file"].as_str(), finding["place"]["line"].as_u64()) {
        (Some(file), Some(line)) if !file.is_empty() => format!("{file}:{line}: {level}{against}: {text}"),
        _ => format!("{level}{against}: {text}"),
    }
}

fn levelled<'a>(findings: &'a Value, level: &str) -> Vec<&'a Value> {
    findings.as_array().into_iter().flatten().filter(|one| one["level"] == level).collect()
}

fn brought<'a>(findings: &[&'a Value]) -> Vec<&'a Value> {
    findings.iter().copied().filter(|one| one["against"] == "new").collect()
}

/// Lists findings, the ones the task brought first, and counts those past the most that are listed.
fn list_findings(lines: &mut Vec<String>, findings: &Value) {
    let mut all: Vec<&Value> = findings.as_array().into_iter().flatten().collect();
    all.sort_by_key(|one| (one["against"] != "new", one["level"] != "error"));
    lines.extend(all.iter().take(MOST_LISTED).map(|one| finding_line(one)));
    if all.len() > MOST_LISTED {
        lines.push(format!("and {} more", all.len() - MOST_LISTED));
    }
}

/// Why nothing can be said of what is new: the words of the look itself, and what to do.
fn no_base(base: &Value) -> String {
    let said = match (base["state"].as_str(), base["note"].as_str()) {
        (_, Some(note)) => note.to_string(),
        (Some("none") | None, _) => "No base is known for this task.".to_string(),
        (Some(state), _) => format!("The base could not be compared with ({state})."),
    };
    format!(
        "What is new with this task cannot be told. {said} Start the base branch on this computer (Run starts one beside the task) or give its address in the SEO panel of the Preview, then run this again."
    )
}

/// Holds findings against "no errors" and "no new warnings". `what` names where they were found.
fn judge_counts(
    failures: &mut Vec<String>,
    held: &mut Vec<String>,
    asked: (Option<Which>, Option<Which>),
    findings: &Value,
    base: &Value,
    what: &str,
) {
    let compared = matches!(base["state"].as_str(), Some("compared" | "absent"));
    if (asked.0 == Some(Which::New) || asked.1 == Some(Which::New)) && !compared {
        failures.push(no_base(base));
    }
    for (which, level, one, more) in
        [(asked.0, "error", "error", "errors"), (asked.1, "warning", "warning", "warnings")]
    {
        let all = levelled(findings, level);
        match which {
            None => {}
            Some(Which::Any) if all.is_empty() => held.push(format!("no {more}")),
            Some(Which::Any) => failures.push(format!("{} {what}", many(all.len(), one, more))),
            Some(Which::New) if !compared => {}
            Some(Which::New) => match brought(&all).len() {
                0 => held.push(format!("no new {more}")),
                new => failures.push(format!("{} {what}", many(new, &format!("new {one}"), &format!("new {more}")))),
            },
        }
    }
}

fn verdict(mut lines: Vec<String>, failures: Vec<String>, held: Vec<String>) -> (bool, String) {
    lines.push(String::new());
    match failures.is_empty() {
        true => lines.push(format!("PASSED: {}.", held.join("; "))),
        false => lines.extend(failures.iter().map(|failure| format!("FAILED: {failure}"))),
    }
    (failures.is_empty(), lines.join("\n"))
}

/// How the base is named at the head of a verdict.
fn base_words(base: &Value) -> String {
    match (base["state"].as_str(), base["address"].as_str()) {
        (Some("compared"), Some(at)) => format!(", and set against the base at {at}"),
        (Some("absent"), Some(at)) => format!(". The base at {at} has no such page, so all of it is new"),
        _ => ". No base was compared with".to_string(),
    }
}

/// How the page was read, in words.
fn read_words(result: &Value) -> String {
    match (result["read"].as_str(), result["unshown"].as_str()) {
        (Some("shown"), _) => "as it stands after its scripts ran".to_string(),
        (_, Some(why)) => format!("as its server sends it, without JavaScript ({why})"),
        _ => "as its server sends it, without JavaScript".to_string(),
    }
}

/// Judges the findings of one page (what `seo::check` gave) against a line.
pub fn judge_page(line: &PageLine, result: &Value) -> (bool, String) {
    let base = &result["base"];
    let mut lines = vec![format!(
        "`{}` at {} was read {}{}.",
        line.path,
        result["site"].as_str().unwrap_or("the task's service"),
        read_words(result),
        base_words(base)
    )];
    if let Some(problem) = result["problem"].as_str() {
        lines.push(format!("The server did not send the page: {problem}"));
    }
    lines.push(String::new());
    list_findings(&mut lines, &result["findings"]);
    if result["findings"].as_array().is_none_or(Vec::is_empty) {
        lines.push("Nothing was found wrong with the page.".into());
    }
    for fixed in result["fixed"].as_array().into_iter().flatten() {
        lines.push(format!("fixed by this task: {}", plain(fixed["text"].as_str().unwrap_or_default())));
    }

    let (mut failures, mut held) = (Vec::new(), Vec::new());
    let what = format!("on `{}`", line.path);
    judge_counts(&mut failures, &mut held, (line.errors, line.warnings), &result["findings"], base, &what);
    if !line.same.is_empty() {
        if base["state"] != "compared" {
            // Said once, however many things were asked to be the same.
            if !failures.iter().any(|failure| failure.starts_with("What is new")) {
                failures.push(no_base(base));
            }
        } else {
            let mut same = Vec::new();
            for one in &line.same {
                let (mine, theirs) =
                    (result[one.word()].as_str().unwrap_or_default(), base[one.word()].as_str().unwrap_or_default());
                let said = |text: &str| if text.is_empty() { "none".to_string() } else { format!("“{text}”") };
                match mine == theirs {
                    true => same.push(one.name()),
                    false => failures.push(format!(
                        "The {} of `{}` is not the base's: {} on the base, {} with this task",
                        one.name(),
                        line.path,
                        said(theirs),
                        said(mine)
                    )),
                }
            }
            if !same.is_empty() {
                let is = if same.len() == 1 { "is that" } else { "are those" };
                held.push(format!("the {} {is} of the base", in_a_row(&same)));
            }
        }
    }
    verdict(lines, failures, held)
}

/// Judges what a robot without scripts gets of one page (the `without` of `seo::check`) against a line.
pub fn judge_without(line: &WithoutLine, result: &Value) -> (bool, String) {
    let (base, without) = (&result["base"], &result["without"]);
    let site = result["site"].as_str().unwrap_or("the task's service");
    if without.is_null() {
        let why = result["unshown"].as_str().unwrap_or("The page could not be loaded in a browser.");
        let text = format!(
            "`{}` at {site} was read as its server sends it only, so the page a reader sees could not be set against it.\n\nFAILED: {why}",
            line.path
        );
        return (false, text);
    }
    let share = without["share"].as_u64();
    let mut lines = vec![format!(
        "`{}` at {site} was read as its server sends it, and loaded in a browser to see what a reader sees{}.",
        line.path,
        base_words(base)
    )];
    lines.push(match share {
        Some(share) => format!(
            "{share} % of the text a reader sees is in the HTML the server sends: {} of {} words.",
            without["sent"].as_u64().unwrap_or(0),
            without["words"].as_u64().unwrap_or(0)
        ),
        None => "The page shows no text at all.".to_string(),
    });
    let base_share = base["share"].as_u64();
    if let Some(theirs) = base_share {
        lines.push(format!("On the base: {theirs} %."));
    }
    lines.push(String::new());
    list_findings(&mut lines, &without["lacks"]);
    let moved: Vec<&str> = base["moved"]["texts"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let moved_more = base["moved"]["more"].as_u64().unwrap_or(0) as usize;
    lines.extend(moved.iter().map(|text| format!("moved out of the HTML with this task: “{text}”")));

    let (mut failures, mut held) = (Vec::new(), Vec::new());
    if let Some(least) = line.share {
        match share {
            Some(share) if share >= u64::from(least) => held.push(format!("{share} % of the text is in the HTML")),
            Some(share) => failures.push(format!(
                "{share} % of the text of `{}` is in the HTML, and at least {least} % was asked. The rest exists only after JavaScript, and a robot that runs none never reads it",
                line.path
            )),
            None => failures.push(format!("`{}` shows no text, so no share of it is in the HTML", line.path)),
        }
    }
    if line.not_less {
        match (share, base_share) {
            (Some(mine), Some(theirs)) if mine >= theirs => held.push("no less of the text than on the base".into()),
            (Some(mine), Some(theirs)) => failures.push(format!(
                "Less of the text of `{}` is in the HTML than on the base: {theirs} % on the base, {mine} % with this task",
                line.path
            )),
            (None, Some(_)) => failures.push(format!("`{}` shows no text with this task", line.path)),
            (_, None) => failures.push(no_base(base)),
        }
    }
    if line.not_moved {
        if base["moved"].is_null() {
            if !failures.iter().any(|failure| failure.starts_with("What is new")) {
                failures.push(no_base(base));
            }
        } else if moved.is_empty() {
            held.push("nothing moved out of the HTML".into());
        } else {
            failures.push(format!(
                "{} the base sends in its HTML {} only after JavaScript now",
                many(moved.len() + moved_more, "stretch of text", "stretches of text"),
                if moved.len() + moved_more == 1 { "comes" } else { "come" }
            ));
        }
    }
    verdict(lines, failures, held)
}

/// A table in plain text: every column as wide as its widest word.
fn table(rows: &[Vec<String>]) -> Vec<String> {
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    let wide: Vec<usize> = (0..columns)
        .map(|at| rows.iter().filter_map(|row| row.get(at)).map(|cell| cell.chars().count()).max().unwrap_or(0))
        .collect();
    rows.iter()
        .map(|row| {
            let cells: Vec<String> = row
                .iter()
                .enumerate()
                .map(|(at, cell)| format!("{cell}{}", " ".repeat(wide[at] - cell.chars().count())))
                .collect();
            cells.join("  ").trim_end().to_string()
        })
        .collect()
}

/// Judges a walk through the site (what `seo::indexing::run` gave) against a line.
pub fn judge_indexing(line: &IndexingLine, result: &Value) -> (bool, String) {
    let base = &result["base"];
    let pages = result["pages"].as_array().map_or(0, Vec::len);
    let mut lines = vec![format!(
        "The site at {} was gone through the way a search robot goes, {}{}.",
        result["site"].as_str().unwrap_or("the task's service"),
        many(pages, "address", "addresses"),
        base_words(base)
    )];
    if !result["cut"].is_null() {
        lines.push(format!(
            "The walk was cut short, with {} more known: what was not reached was not looked at. The Indexing panel of Checks says how far a walk goes.",
            many(result["left"].as_u64().unwrap_or(0) as usize, "address", "addresses")
        ));
    }
    // The addresses with something wrong, as the table of the panel has them.
    let wrong: Vec<&Value> = result["pages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["errors"].as_u64().unwrap_or(0) + row["warnings"].as_u64().unwrap_or(0) > 0)
        .collect();
    if !wrong.is_empty() {
        let mut rows = vec![vec!["Address".to_string(), "Answer".into(), "Errors".into(), "Warnings".into()]];
        for row in wrong.iter().take(MOST_LISTED) {
            let answer = match row["status"].as_u64() {
                Some(0) | None => "none".to_string(),
                Some(status) => status.to_string(),
            };
            rows.push(vec![
                row["path"].as_str().unwrap_or_default().to_string(),
                answer,
                row["errors"].as_u64().unwrap_or(0).to_string(),
                row["warnings"].as_u64().unwrap_or(0).to_string(),
            ]);
        }
        lines.push(String::new());
        lines.extend(table(&rows));
    }
    lines.push(String::new());
    list_findings(&mut lines, &result["findings"]);
    if result["findings"].as_array().is_none_or(Vec::is_empty) {
        lines.push("Nothing was found wrong with the site.".into());
    }
    for fixed in result["fixed"].as_array().into_iter().flatten() {
        lines.push(format!("fixed by this task: {}", plain(fixed["text"].as_str().unwrap_or_default())));
    }
    let (mut failures, mut held) = (Vec::new(), Vec::new());
    judge_counts(&mut failures, &mut held, (line.errors, line.warnings), &result["findings"], base, "on the site");
    verdict(lines, failures, held)
}

/// Whether a crawler is let in: robots.txt keeps it from nothing, and the server does not turn it away.
fn let_in(row: &Value) -> bool {
    row["whole"] != true && row["closedCount"].as_u64().unwrap_or(0) == 0 && row["level"] != "error"
}

/// Judges how an AI search stands to the site (what `seo::aisearch::check` gave) against a line.
pub fn judge_geo(line: &GeoLine, result: &Value) -> (bool, String) {
    let base = &result["base"];
    let rows: Vec<&Value> = result["crawlers"].as_array().into_iter().flatten().collect();
    let mut lines = vec![format!(
        "The site at {} was looked at as the crawlers of AI companies meet it, with its page `{}`{}.",
        result["site"].as_str().unwrap_or("the task's service"),
        result["path"].as_str().unwrap_or("/"),
        base_words(base)
    )];
    lines.push(String::new());
    // Every crawler the line names, and every other one that does not stand as it should.
    for row in &rows {
        let token = row["token"].as_str().unwrap_or_default();
        let named = line.allowed.iter().any(|name| name.eq_ignore_ascii_case(token));
        if !named && matches!(row["level"].as_str(), Some("good") | None) {
            continue;
        }
        let fresh = match (row["against"].as_str(), row["was"].as_str()) {
            (Some("new"), Some(was)) => format!(" New with this task; on the base: {}", plain(was)),
            _ => String::new(),
        };
        lines.push(format!(
            "{token} ({}): {}{fresh}",
            row["by"].as_str().unwrap_or_default(),
            plain(row["text"].as_str().unwrap_or_default())
        ));
    }
    let said: Vec<&Value> = ["llms", "page"]
        .into_iter()
        .flat_map(|part| result[part].as_array().into_iter().flatten())
        .filter(|one| matches!(one["level"].as_str(), Some("error" | "warning")))
        .collect();
    lines.extend(said.iter().take(MOST_LISTED).map(|one| finding_line(one)));
    for fixed in result["fixed"].as_array().into_iter().flatten() {
        lines.push(format!("better with this task: {}", plain(fixed["text"].as_str().unwrap_or_default())));
    }

    let (mut failures, mut held) = (Vec::new(), Vec::new());
    let mut allowed = Vec::new();
    for name in &line.allowed {
        match rows.iter().find(|row| row["token"].as_str().is_some_and(|token| token.eq_ignore_ascii_case(name))) {
            None => failures.push(format!(
                "{name} is not among the crawlers that are looked at. The AI search block of Checks lists them by the names robots.txt knows them by"
            )),
            Some(row) if let_in(row) => allowed.push(name.as_str()),
            Some(row) => {
                failures.push(format!("{name} is not let in. {}", plain(row["text"].as_str().unwrap_or_default())))
            }
        }
    }
    if !allowed.is_empty() {
        held.push(format!("{} {} let in", in_a_row(&allowed), if allowed.len() == 1 { "is" } else { "are" }));
    }
    let file = result["files"].as_array().into_iter().flatten().find(|file| file["path"] == "/llms.txt");
    let there = file.is_some_and(|file| file["state"] == "there");
    if (line.llms_there || line.llms_links) && !there {
        let how = match file.and_then(|file| file["state"].as_str()) {
            Some("notfile") => "a page of HTML is sent in its place",
            Some("silent") => "the server gave no answer for it",
            _ => "the server has no such file",
        };
        failures.push(format!("There is no `/llms.txt`: {how}"));
    } else if line.llms_there {
        held.push("llms.txt is there".into());
    }
    if line.llms_links && there {
        let dead: Vec<&Value> =
            result["llms"].as_array().into_iter().flatten().filter(|one| one["kind"] == "llms.link").collect();
        match dead.len() {
            0 => held.push("the links of llms.txt answer 200".into()),
            count => failures.push(format!(
                "{} of `/llms.txt` {} not answer 200",
                many(count, "link", "links"),
                if count == 1 { "does" } else { "do" }
            )),
        }
        if let Some(skipped) = result["notAsked"].as_u64().filter(|skipped| *skipped > 0) {
            lines.push(format!(
                "{} of llms.txt to other sites {} not asked: other hosts are asked only when the project allows it.",
                many(skipped as usize, "link", "links"),
                if skipped == 1 { "was" } else { "were" }
            ));
        }
    }
    // The crawlers and the lines are counted together, as the block counts them.
    let all: Vec<Value> = rows
        .iter()
        .map(|row| (*row).clone())
        .chain(["llms", "page"].into_iter().flat_map(|part| result[part].as_array().cloned().unwrap_or_default()))
        .collect();
    judge_counts(&mut failures, &mut held, (line.errors, line.warnings), &Value::Array(all), base, "for an AI search");
    verdict(lines, failures, held)
}

/// By how much the task differs from the base, in words: "+11.8 %".
fn change_words(against: &Value) -> String {
    match (against["change"].as_f64(), against["verdict"].as_str()) {
        (_, Some("same")) => "the same".to_string(),
        (Some(change), _) => format!("{}{} %", if change > 0.0 { "+" } else { "" }, number(change)),
        (None, Some(verdict)) => verdict.to_string(),
        _ => String::new(),
    }
}

/// Judges a measurement of a page (what `vitals::measure` gave) against a line.
pub fn judge_speed(line: &SpeedLine, result: &Value) -> (bool, String) {
    let base = &result["base"];
    let compared = base["state"] == "compared";
    let mut lines = vec![format!(
        "`{}` at {} was loaded {} in {}, as {}{}.",
        line.path,
        result["address"].as_str().unwrap_or("the task's service"),
        many(result["loads"].as_u64().unwrap_or(0) as usize, "time", "times"),
        result["browser"].as_str().unwrap_or("the browser"),
        result["profile"]["name"].as_str().unwrap_or(&line.profile).to_lowercase(),
        match (compared, base["address"].as_str()) {
            (true, Some(at)) => format!(", in turns with the base at {at}"),
            _ => String::new(),
        }
    )];
    if let Some(says) = result["profile"]["says"].as_str() {
        lines.push(says.to_string());
    }
    if let Some(broke) = result["broke"].as_str() {
        lines.push(broke.to_string());
    }
    lines.push(String::new());
    let mut rows = vec![vec!["Number".to_string(), "Task".into(), "Base".into(), "Change".into(), "Loads".into()]];
    for metric in Metric::ALL {
        let said = &result["metrics"][metric.id()];
        let Some(median) = said["median"].as_f64() else { continue };
        let span = match (said["min"].as_f64(), said["max"].as_f64()) {
            (Some(min), Some(max)) => format!(
                "{} to {}{}",
                metric_words(metric, min),
                metric_words(metric, max),
                if said["steady"] == false { ", they disagree" } else { "" }
            ),
            _ => String::new(),
        };
        rows.push(vec![
            metric_name(metric).to_string(),
            metric_words(metric, median),
            said["base"]["median"].as_f64().map_or("-".to_string(), |theirs| metric_words(metric, theirs)),
            if said["against"].is_null() { "-".to_string() } else { change_words(&said["against"]) },
            span,
        ]);
    }
    lines.extend(table(&rows));
    for cause in result["causes"].as_array().into_iter().flatten() {
        if let Some(text) = cause["text"].as_str() {
            lines.push(format!("cause: {}", plain(text)));
        }
    }
    for note in result["notes"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        lines.push(plain(note));
    }

    let (mut failures, mut held) = (Vec::new(), Vec::new());
    let mut no_base_said = false;
    for ask in &line.asks {
        let metric = ask.metric();
        let name = metric_name(metric);
        let said = &result["metrics"][metric.id()];
        let Some(median) = said["median"].as_f64() else {
            failures.push(format!(
                "{name} could not be measured: the browser named none for this page. A page that draws nothing has no first paint, and one that never answers has no first byte"
            ));
            continue;
        };
        match ask {
            SpeedAsk::AtMost { value, .. } => match median <= *value {
                true => held.push(format!("{name} is {}", metric_words(metric, median))),
                false => failures.push(format!(
                    "{name} of `{}` is {}, and at most {} was asked",
                    line.path,
                    metric_words(metric, median),
                    metric_words(metric, *value)
                )),
            },
            SpeedAsk::Against { percent, .. } => {
                let against = &said["against"];
                if against.is_null() {
                    if !no_base_said {
                        no_base_said = true;
                        let why = match (base["state"].as_str(), base["note"].as_str()) {
                            (_, Some(note)) => note.to_string(),
                            _ => "No base is known for this task.".to_string(),
                        };
                        failures.push(format!(
                            "The page of the base was not loaded, so nothing can be said against it. {why} Start the base branch on this computer (Run starts one beside the task) or give its address in the Speed panel of the Preview, then run this again"
                        ));
                    }
                    continue;
                }
                // The same arithmetic as the panel's (`numbers::against`), with the line's own percent.
                let worse = against["verdict"] == "worse";
                let over = worse && against["change"].as_f64().is_none_or(|change| change > *percent);
                let theirs = said["base"]["median"].as_f64().map(|theirs| metric_words(metric, theirs));
                let doubt = match against["doubt"].as_str() {
                    Some("unsteady") => ". The loads disagree among themselves, so run it again before trusting it",
                    Some("overlap") => {
                        ". Some loads of the task were no worse than some of the base, so run it again before trusting it"
                    }
                    _ => "",
                };
                match over {
                    false => held.push(format!(
                        "{name} is {} against {} on the base ({})",
                        metric_words(metric, median),
                        theirs.unwrap_or_default(),
                        change_words(against)
                    )),
                    true => failures.push(format!(
                        "{name} of `{}` is worse than the base by more than {} %: {} on the base, {} with this task ({}){doubt}",
                        line.path,
                        number(*percent),
                        theirs.unwrap_or_default(),
                        metric_words(metric, median),
                        change_words(against)
                    )),
                }
            }
        }
    }
    verdict(lines, failures, held)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn written_and_back(text: &str) -> Line {
        let line = Line::read(text).unwrap_or_else(|why| panic!("{text}: {why}"));
        assert_eq!(line.written(), text);
        line
    }

    #[test]
    fn each_kind_of_line_is_kept_as_a_line_a_person_can_read_and_is_read_back() {
        // The three lines the issue gives as examples, word for word.
        let page = written_and_back("seo \"/pricing\": no new errors, canonical and title as the base");
        assert_eq!(
            page,
            Line::Page(PageLine {
                path: "/pricing".into(),
                errors: Some(Which::New),
                warnings: None,
                same: vec![Same::Canonical, Same::Title]
            })
        );
        assert_eq!((page.kind(), page.title()), ("seo", "SEO of \"/pricing\"".to_string()));
        let geo = written_and_back("geo: GPTBot, ClaudeBot and PerplexityBot are allowed; llms.txt links answer 200");
        let Line::Geo(asked) = &geo else { panic!("{geo:?}") };
        assert_eq!(asked.allowed, ["GPTBot", "ClaudeBot", "PerplexityBot"]);
        assert!(asked.llms_links && !asked.llms_there && asked.path == "/");
        assert_eq!(geo.title(), "AI search of the site");
        let speed = written_and_back("vitals \"/\" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1");
        assert_eq!(
            speed,
            Line::Speed(SpeedLine {
                path: "/".into(),
                profile: "mobile".into(),
                asks: vec![
                    SpeedAsk::Against { metric: Metric::Lcp, percent: 10.0 },
                    SpeedAsk::AtMost { metric: Metric::Cls, value: 0.1 }
                ]
            })
        );
        assert_eq!(speed.title(), "Speed of \"/\" on mobile");

        // Every other shape each kind takes.
        for text in [
            "seo \"/\": no errors, no warnings",
            "seo \"/tea?kind=green\": no new warnings, canonical, title and description as the base",
            "seo \"/tea\": title as the base",
            "nojs \"/pricing\": at least 90 % of the text in the HTML, nothing moved out of the HTML",
            "nojs \"/\": no less of the text in the HTML than on the base",
            "indexing: no new errors",
            "indexing: no errors, no new warnings",
            "geo: GPTBot is allowed",
            "geo \"/tea\": llms.txt is there; no new errors; no warnings",
            "vitals \"/tea\" desktop: LCP ≤ 2.5 s, TBT ≤ 200 ms, CLS not worse than the base by more than 7.5 %",
            // As the interface writes it into the text of a task (`sitelines.test.ts` there has the same lines).
            "vitals \"/tea\" desktop: CLS not worse than the base by more than 7.5 %, LCP ≤ 2.5 s, TBT ≤ 200 ms",
            "geo \"/tea\": no errors; no warnings",
            "nojs \"/pricing\": at least 90 % of the text in the HTML",
        ] {
            written_and_back(text);
        }
        assert_eq!(written_and_back("nojs \"/a\": nothing moved out of the HTML").title(), "\"/a\" without JavaScript");
        assert_eq!(written_and_back("geo \"/tea\": no errors").title(), "AI search of the site, with \"/tea\"");
        // What a person types by hand is read too, and written the one way.
        let typed = Line::read("  vitals \"/\" desktop: lcp <= 2500 ms, CLS not worse than the base by more than 5%  ");
        assert_eq!(
            typed.unwrap().written(),
            "vitals \"/\" desktop: LCP ≤ 2.5 s, CLS not worse than the base by more than 5 %"
        );
        assert_eq!(
            Line::read("seo \"/\": title and canonical as the base").unwrap().written(),
            "seo \"/\": canonical and title as the base"
        );
    }

    #[test]
    fn what_is_no_such_line_is_refused_in_words() {
        for (text, why) in [
            ("npm test", "not a line about the site"),
            ("seo \"/\": something else", "the SEO of a page"),
            ("seo \"/\": canonical", "the SEO of a page"),
            ("seo \"pricing\": no errors", "is not a page of the site"),
            ("seo \"//other.example\": no errors", "is not a page of the site"),
            ("nojs \"/\": at least 0 % of the text in the HTML", "between 1 and 100"),
            ("nojs \"/\": at least many % of the text in the HTML", "a page without JavaScript"),
            ("indexing: no broken links", "the indexing of the site"),
            ("geo: everything is fine", "AI search"),
            ("geo: Bot one is allowed", "as robots.txt names it"),
            ("vitals \"/\" tablet: CLS ≤ 0.1", "the speed of a page"),
            ("vitals \"/\" mobile: SPEED ≤ 1 s", "the speed of a page"),
            ("vitals \"/\" mobile: LCP not slower than the base by more than 5000 %", "between 0 and 1000"),
        ] {
            let said = Line::read(text).unwrap_err().to_string();
            assert!(said.contains(why), "{text}: {said}");
        }
        assert!(Line::begins_as_one("seo \"/\": whatever") && !Line::begins_as_one("seotool --check"));
    }

    #[test]
    fn what_the_interface_asks_for_becomes_a_line() {
        let asked = |params: Value| Line::asked(&params).map(|line| line.written());
        assert_eq!(
            asked(json!({ "kind": "seo", "path": "/pricing#plans", "errors": "new", "same": ["title", "canonical"] }))
                .unwrap(),
            "seo \"/pricing\": no new errors, canonical and title as the base"
        );
        assert_eq!(
            asked(json!({ "kind": "nojs", "path": "/", "share": 80, "notMoved": true })).unwrap(),
            "nojs \"/\": at least 80 % of the text in the HTML, nothing moved out of the HTML"
        );
        assert_eq!(asked(json!({ "kind": "indexing", "errors": "new" })).unwrap(), "indexing: no new errors");
        assert_eq!(
            asked(json!({ "kind": "geo", "allowed": ["GPTBot", "ClaudeBot"], "llmsLinks": true })).unwrap(),
            "geo: GPTBot and ClaudeBot are allowed; llms.txt links answer 200"
        );
        assert_eq!(
            asked(json!({
                "kind": "vitals", "path": "/", "profile": "mobile",
                "against": [{ "metric": "lcp", "percent": 10 }], "atMost": [{ "metric": "cls", "value": 0.1 }]
            }))
            .unwrap(),
            "vitals \"/\" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1"
        );
        assert!(asked(json!({ "kind": "seo", "path": "/" })).unwrap_err().to_string().contains("at least one thing"));
        assert!(asked(json!({ "kind": "seo", "path": "/", "same": ["h1"] })).is_err());
        assert!(asked(json!({ "kind": "speed" })).unwrap_err().to_string().contains("not a kind of line"));
    }

    fn finding(level: &str, against: Option<&str>, text: &str) -> Value {
        json!({ "kind": "x", "level": level, "text": text, "against": against, "place": null })
    }

    fn page_result(findings: Value, base: Value) -> Value {
        json!({
            "site": "127.0.0.1:5173", "read": "sent", "title": "Green tea", "canonical": "/tea", "description": "",
            "findings": findings, "fixed": [], "base": base, "without": null,
        })
    }

    fn page_line(text: &str) -> PageLine {
        match Line::read(text).unwrap() {
            Line::Page(line) => line,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_page_holds_when_the_task_brought_no_error_and_fails_with_each_finding_said() {
        let base =
            json!({ "state": "compared", "address": "127.0.0.1:5174", "title": "Green tea", "canonical": "/tea" });
        let line = page_line("seo \"/tea\": no new errors, canonical and title as the base");
        let old = finding("error", Some("before"), "The page has no `<h1>`.");
        let (held, text) = judge_page(&line, &page_result(json!([old.clone()]), base.clone()));
        assert!(held, "{text}");
        assert_eq!(
            text.lines().collect::<Vec<_>>(),
            [
                "`/tea` at 127.0.0.1:5173 was read as its server sends it, without JavaScript, and set against the base at 127.0.0.1:5174.",
                "",
                "error, as on the base: The page has no <h1>.",
                "",
                "PASSED: no new errors; the canonical address and title are those of the base."
            ]
        );

        // A finding written in a file of the task begins with the file and the line.
        let mut fresh = finding("error", Some("new"), "The page has no `<title>`.");
        fresh["place"] = json!({ "file": "public/tea.html", "line": 3, "column": null, "nearby": false });
        let mut result = page_result(json!([old, fresh, finding("warning", Some("new"), "No description.")]), base);
        result["title"] = json!("");
        let (held, text) = judge_page(&line, &result);
        assert!(!held);
        assert!(text.contains("\npublic/tea.html:3: error, new with this task: The page has no <title>.\n"), "{text}");
        let failed: Vec<&str> = text.lines().filter(|line| line.starts_with("FAILED")).collect();
        assert_eq!(
            failed,
            [
                "FAILED: 1 new error on `/tea`",
                "FAILED: The title of `/tea` is not the base's: “Green tea” on the base, none with this task"
            ]
        );
        // Every error counts when the line says so, and a warning only when it is asked about.
        let all = page_line("seo \"/tea\": no errors");
        let (held, text) = judge_page(&all, &result);
        assert!(!held && text.contains("FAILED: 2 errors on `/tea`"), "{text}");
    }

    #[test]
    fn what_is_new_cannot_be_told_without_a_base_and_the_line_says_what_to_do() {
        let line = page_line("seo \"/tea\": no new errors, title as the base");
        let (held, text) = judge_page(&line, &page_result(json!([]), json!({ "state": "none" })));
        assert!(!held);
        let failed: Vec<&str> = text.lines().filter(|line| line.starts_with("FAILED")).collect();
        assert_eq!(failed.len(), 1, "said once: {text}");
        assert!(failed[0].contains("No base is known for this task. Start the base branch"), "{text}");
        // A base that has no such page: everything is new, and that can be told.
        let absent = json!({ "state": "absent", "address": "127.0.0.1:5174" });
        let brought = finding("error", Some("new"), "No title.");
        let (held, text) =
            judge_page(&page_line("seo \"/tea\": no new errors"), &page_result(json!([brought]), absent));
        assert!(!held && text.contains("has no such page, so all of it is new"), "{text}");
        // Asked about every error, no base is needed.
        assert!(
            judge_page(&page_line("seo \"/tea\": no errors"), &page_result(json!([]), json!({ "state": "none" }))).0
        );
    }

    #[test]
    fn a_page_without_javascript_is_held_to_its_share_of_text_and_to_the_base() {
        let Line::Without(line) = Line::read(
            "nojs \"/tea\": at least 90 % of the text in the HTML, no less of the text in the HTML than on the base, nothing moved out of the HTML",
        )
        .unwrap() else {
            panic!()
        };
        let mut result = page_result(
            json!([]),
            json!({ "state": "compared", "address": "127.0.0.1:5174", "share": 100,
            "moved": { "texts": [], "more": 0, "baseWords": 40, "taskWords": 40 } }),
        );
        result["read"] = json!("shown");
        result["without"] = json!({ "share": 100, "words": 40, "sent": 40, "lacks": [] });
        let (held, text) = judge_without(&line, &result);
        assert!(held, "{text}");
        assert!(text.contains("100 % of the text a reader sees is in the HTML the server sends: 40 of 40 words."));
        assert!(text.ends_with(
            "PASSED: 100 % of the text is in the HTML; no less of the text than on the base; nothing moved out of the HTML."
        ));

        result["without"] = json!({ "share": 20, "words": 40, "sent": 8,
            "lacks": [finding("error", None, "The heading “Green tea” exists only after JavaScript.")] });
        result["base"]["moved"]["texts"] = json!(["Loose leaf, picked in spring."]);
        let (held, text) = judge_without(&line, &result);
        assert!(!held);
        assert!(text.contains("\nerror: The heading “Green tea” exists only after JavaScript.\n"), "{text}");
        assert!(text.contains("moved out of the HTML with this task: “Loose leaf, picked in spring.”"), "{text}");
        let failed: Vec<&str> = text.lines().filter(|line| line.starts_with("FAILED")).collect();
        assert_eq!(failed.len(), 3, "{text}");
        assert!(
            failed[0].starts_with("FAILED: 20 % of the text of `/tea` is in the HTML, and at least 90 % was asked.")
        );
        assert!(failed[1].contains("100 % on the base, 20 % with this task"));
        assert!(
            failed[2]
                .starts_with("FAILED: 1 stretch of text the base sends in its HTML comes only after JavaScript now")
        );

        // Without a browser there is no page as a reader sees it, and the line says what is needed.
        result["without"] = Value::Null;
        result["unshown"] = json!("Loading a page needs Chrome.");
        let (held, text) = judge_without(&line, &result);
        assert!(!held && text.ends_with("FAILED: Loading a page needs Chrome."), "{text}");
    }

    #[test]
    fn a_walk_fails_with_the_table_of_addresses_and_the_findings() {
        let result = json!({
            "site": "127.0.0.1:5173", "cut": null, "left": 0,
            "pages": [
                { "path": "/gone", "status": 404, "errors": 1, "warnings": 0 },
                { "path": "/", "status": 200, "errors": 0, "warnings": 0 },
                { "path": "/Tea", "status": 302, "errors": 0, "warnings": 1 }
            ],
            "findings": [
                finding("warning", Some("before"), "`/Tea` redirects “for now”."),
                finding("error", Some("new"), "`/gone` answers 404, and `/` links to it.")
            ],
            "fixed": [finding("error", None, "`/old` answered 500.")],
            "base": { "state": "compared", "address": "127.0.0.1:5174" },
        });
        let (held, text) = judge_indexing(&IndexingLine { errors: Some(Which::New), warnings: None }, &result);
        assert!(!held);
        assert_eq!(
            text.lines().collect::<Vec<_>>(),
            [
                "The site at 127.0.0.1:5173 was gone through the way a search robot goes, 3 addresses, and set against the base at 127.0.0.1:5174.",
                "",
                "Address  Answer  Errors  Warnings",
                "/gone    404     1       0",
                "/Tea     302     0       1",
                "",
                "error, new with this task: /gone answers 404, and / links to it.",
                "warning, as on the base: /Tea redirects “for now”.",
                "fixed by this task: /old answered 500.",
                "",
                "FAILED: 1 new error on the site"
            ]
        );
        let (held, text) = judge_indexing(&IndexingLine { errors: None, warnings: Some(Which::New) }, &result);
        assert!(held && text.ends_with("PASSED: no new warnings."), "{text}");
    }

    fn crawler(token: &str, level: &str, whole: bool, text: &str) -> Value {
        json!({ "token": token, "by": "its maker", "level": level, "whole": whole, "closedCount": 0, "text": text,
                "against": null, "was": null })
    }

    #[test]
    fn an_ai_search_line_names_each_crawler_that_is_kept_out_and_each_dead_link() {
        let Line::Geo(line) =
            Line::read("geo: GPTBot, ClaudeBot and PerplexityBot are allowed; llms.txt links answer 200").unwrap()
        else {
            panic!()
        };
        let mut result = json!({
            "site": "127.0.0.1:5173", "path": "/", "notAsked": 0,
            "crawlers": [
                crawler("GPTBot", "good", false, "Let in by `/robots.txt`."),
                crawler("ClaudeBot", "good", false, "Let in by `/robots.txt`."),
                crawler("PerplexityBot", "good", false, "Let in by `/robots.txt`."),
                crawler("CCBot", "note", true, "Closed: `/robots.txt` keeps it from the whole site.")
            ],
            "files": [{ "path": "/llms.txt", "state": "there" }],
            "llms": [], "page": [], "fixed": [],
            "base": { "state": "none" },
        });
        let (held, text) = judge_geo(&line, &result);
        assert!(held, "{text}");
        assert!(text.contains("\nCCBot (its maker): Closed: /robots.txt keeps it from the whole site.\n"), "{text}");
        assert!(
            text.ends_with("PASSED: GPTBot, ClaudeBot and PerplexityBot are let in; the links of llms.txt answer 200."),
            "{text}"
        );

        result["crawlers"][0] = crawler("GPTBot", "note", true, "Closed: `/robots.txt` keeps it from the whole site.");
        result["crawlers"][1] =
            crawler("ClaudeBot", "error", false, "`/robots.txt` lets it in, and at `/` it is answered 403.");
        result["llms"] = json!([{ "kind": "llms.link", "level": "error", "text": "`/menu.md` answers 404." }]);
        let (held, text) = judge_geo(&line, &result);
        assert!(!held);
        let failed: Vec<&str> = text.lines().filter(|line| line.starts_with("FAILED")).collect();
        assert_eq!(
            failed,
            [
                "FAILED: GPTBot is not let in. Closed: /robots.txt keeps it from the whole site.",
                "FAILED: ClaudeBot is not let in. /robots.txt lets it in, and at / it is answered 403.",
                "FAILED: 1 link of `/llms.txt` does not answer 200"
            ]
        );
        assert!(text.contains("\nerror: /menu.md answers 404.\n"), "{text}");

        // A file that is not there fails the line about its links, in words; a name nobody knows too.
        result["files"] = json!([{ "path": "/llms.txt", "state": "absent" }]);
        let (_, text) = judge_geo(&line, &result);
        assert!(text.contains("FAILED: There is no `/llms.txt`: the server has no such file"), "{text}");
        let Line::Geo(unknown) = Line::read("geo: TeaBot is allowed").unwrap() else { panic!() };
        let (held, text) = judge_geo(&unknown, &result);
        assert!(!held && text.contains("TeaBot is not among the crawlers that are looked at"), "{text}");
    }

    fn measured(lcp: (f64, Option<f64>, Value), cls: f64) -> Value {
        json!({
            "address": "127.0.0.1:5173", "loads": 5, "browser": "Chrome",
            "profile": { "id": "mobile", "name": "Mobile", "says": "A phone: a small screen and a slow network." },
            "metrics": {
                "lcp": { "median": lcp.0, "min": lcp.0 - 50.0, "max": lcp.0 + 50.0, "steady": true,
                         "base": lcp.1.map(|median| json!({ "median": median })), "against": lcp.2 },
                "cls": { "median": cls, "min": cls, "max": cls, "steady": true, "base": null, "against": null },
                "tbt": null,
            },
            "causes": [], "notes": [],
            "base": if lcp.1.is_some() { json!({ "state": "compared", "address": "127.0.0.1:5174" }) } else { json!({ "state": "none" }) },
        })
    }

    #[test]
    fn a_measurement_is_held_to_the_base_by_the_lines_own_percent_and_to_a_number() {
        let Line::Speed(line) =
            Line::read("vitals \"/\" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1").unwrap()
        else {
            panic!()
        };
        let slower = json!({ "change": 7.5, "verdict": "worse", "over": false, "doubt": null });
        let (held, text) = judge_speed(&line, &measured((2150.0, Some(2000.0), slower), 0.04));
        assert!(held, "{text}");
        assert_eq!(
            text.lines().collect::<Vec<_>>(),
            [
                "`/` at 127.0.0.1:5173 was loaded 5 times in Chrome, as mobile, in turns with the base at 127.0.0.1:5174.",
                "A phone: a small screen and a slow network.",
                "",
                "Number  Task    Base  Change  Loads",
                "LCP     2.15 s  2 s   +7.5 %  2.1 s to 2.2 s",
                "CLS     0.04    -     -       0.04 to 0.04",
                "",
                "PASSED: LCP is 2.15 s against 2 s on the base (+7.5 %); CLS is 0.04."
            ]
        );

        // The project allows 20 %, so the measurement itself did not mark it; the line asks for 10.
        let worse = json!({ "change": 15.0, "verdict": "worse", "over": false, "doubt": "overlap" });
        let (held, text) = judge_speed(&line, &measured((2300.0, Some(2000.0), worse), 0.3));
        assert!(!held);
        let failed: Vec<&str> = text.lines().filter(|line| line.starts_with("FAILED")).collect();
        assert_eq!(
            failed,
            [
                "FAILED: LCP of `/` is worse than the base by more than 10 %: 2 s on the base, 2.3 s with this task (+15 %). Some loads of the task were no worse than some of the base, so run it again before trusting it",
                "FAILED: CLS of `/` is 0.3, and at most 0.1 was asked"
            ]
        );
        // A difference too small to be called one is the same, whatever its percentage.
        let same = json!({ "change": 30.0, "verdict": "same", "over": false, "doubt": null });
        assert!(judge_speed(&line, &measured((13.0, Some(10.0), same), 0.0)).0);

        // No base, and a number the browser named none of.
        let (held, text) = judge_speed(&line, &measured((2000.0, None, Value::Null), 0.0));
        assert!(!held && text.contains("FAILED: The page of the base was not loaded"), "{text}");
        let Line::Speed(blocking) = Line::read("vitals \"/\" mobile: TBT ≤ 200 ms").unwrap() else { panic!() };
        let (held, text) = judge_speed(&blocking, &measured((2000.0, None, Value::Null), 0.0));
        assert!(!held && text.contains("FAILED: TBT could not be measured"), "{text}");
    }
}
