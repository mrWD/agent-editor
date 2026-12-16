//! A walk through the site a task serves.
//!
//! A search robot does not see one page, it sees a site: it reads robots.txt,
//! takes the sitemap, and follows the links from page to page. This is that
//! walk, done on the task's own service on this computer: from the first page
//! and from the sitemap, every address once, with no script run, the way most
//! robots read.
//!
//! The walk gathers and does not judge: what each address answered, where a
//! redirect sent the reader, what each page names as its canonical address,
//! what it tells robots, which pages it links to. What is wrong with all of
//! that is said in `indexing`; the table of AI crawlers and the draft of
//! llms.txt read the same gathering.
//!
//! It is held in on every side. It asks one service only, the task's, under
//! whatever name the pages use for it; an address on another host is noted
//! and never asked, unless the user allowed that, and then only whether it
//! answers, for a few of them. It stops after a number of pages and after a
//! time, both said by whoever starts it, and says so when it did; and it can
//! be stopped from outside between two requests.

use super::dom::Dom;
use super::fetch::{Answer, Asked, Asker, Caller, MAX_PAGE, Robot, Site, Whose};
use super::findings::canonical_of;
use super::page::Facts;
use super::robots::{MAX_READ, Robots, Standing};
use super::sitemap::{self, Day, Kind, MAX_BYTES};
use anyhow::{Result, bail};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use url::Url;

/// How long one address may take to answer, when the time the walk has left allows that much.
const PATIENCE: Duration = Duration::from_secs(15);
/// How many redirects robots.txt and a sitemap are followed through. The standard asks for five.
const MOST_HOPS: usize = 5;
/// How many files of sitemaps are read: an index may name thousands.
const MOST_SITEMAPS: usize = 20;
/// How many addresses of sitemaps are kept. Past it the rest are counted.
const MOST_LISTED: usize = 100_000;
/// How much of robots.txt is kept to be shown.
const MAX_SHOWN: usize = 64 * 1024;
/// How many links to other sites are kept, and how many of them are asked when that is allowed.
const MOST_OUTSIDE_KEPT: usize = 500;
pub const MOST_OUTSIDE_ASKED: usize = 30;
/// How long the links to other sites may take together.
const OUTSIDE_PATIENCE: Duration = Duration::from_secs(30);
/// How many of the pages that link to an address are kept by name.
const MOST_FROM: usize = 5;
/// An address nobody wrote, to see what the service says to one that does not exist.
const NO_SUCH_PAGE: &str = "/ae-no-such-page-7c1d9e42";
/// What a page that is not found says of itself in its title or its main heading. In small letters.
const NOT_FOUND_WORDS: [&str; 10] = [
    "404",
    "not found",
    "no such page",
    "page doesn't exist",
    "page does not exist",
    "page doesn’t exist",
    "nothing here",
    "страница не найдена",
    "не найдено",
    "seite nicht gefunden",
];

/// How far a walk may go.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Caps {
    /// How many addresses of pages are asked.
    pub pages: usize,
    /// How long it may take, in seconds.
    pub seconds: u64,
}

impl Caps {
    /// What a walk is held to when nobody says otherwise.
    pub const USUAL: Caps = Caps { pages: 200, seconds: 60 };
    /// The widest a walk can be asked to go.
    pub const WIDEST: Caps = Caps { pages: 5000, seconds: 1800 };
}

/// What ended a walk before it had asked every address it knew.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Cut {
    Pages,
    Time,
    Stopped,
}

/// Everything a walk is given.
pub struct Asking<'a> {
    pub site: Site,
    pub caps: Caps,
    /// Whether links to other sites may be asked whether they answer.
    pub outside: bool,
    /// Set from outside to end the walk after the request it is at.
    pub stop: &'a AtomicBool,
    /// Told after each page: how many were read, and how many more addresses are known.
    pub progress: &'a (dyn Fn(usize, usize) + Sync),
    /// The day `lastmod` is held against.
    pub today: Day,
}

/// The robots.txt of the site, as it was sent and as robots understand it.
#[derive(Debug, Clone)]
pub struct RobotsFile {
    pub robots: Robots,
    /// What the server answered. `None` when it did not answer.
    pub status: Option<u16>,
    /// The text of the file, up to what is shown.
    pub text: String,
    /// The whole text as it was sent, to tell whether it is a file of the task.
    pub sent: String,
    /// Why the file was not read as rules, when it was sent and is none: a page of HTML, a redirect off the site.
    pub note: Option<String>,
}

/// One file of a sitemap that was asked for.
#[derive(Debug, Clone, Serialize)]
pub struct SitemapFile {
    /// The address from the site's own top, or the whole address when it is on another host.
    pub path: String,
    /// Who named it: "robots.txt", a sitemap index by its address, or "guess" for `/sitemap.xml`.
    pub from: String,
    /// What the server answered. `None` when it was not asked or did not answer.
    pub status: Option<u16>,
    pub kind: Option<Kind>,
    /// How many addresses it lists.
    pub count: usize,
    /// Why it could not be read as a sitemap.
    pub broken: Option<sitemap::Problem>,
    pub problems: Vec<sitemap::Problem>,
    /// The text as it was sent, to tell whether it is a file of the task.
    #[serde(skip)]
    pub sent: String,
}

/// An address a sitemap lists that is the site's own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listed {
    /// From the site's own top: `/tea`.
    pub path: String,
    pub lastmod: Option<String>,
    /// The sitemap that lists it, and the line.
    pub file: String,
    pub line: u32,
}

/// Where an address was first heard of.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// The first page of the site.
    Root,
    Sitemap,
    Link,
    /// A redirect led to it.
    Redirect,
    /// A page names it as its canonical address.
    Canonical,
}

/// What one address of the site answered.
#[derive(Debug, Clone)]
pub struct Page {
    /// From the site's own top, with what follows the question mark: `/tea?size=2`.
    pub path: String,
    pub source: Source,
    /// What the server answered. `0` when it did not answer.
    pub status: u16,
    /// Why there is no answer, when there is none.
    pub silent: Option<String>,
    /// Where a redirect sends the reader: an address of the site from its top, or a whole address elsewhere.
    pub to: Option<String>,
    /// Whether that is off the site.
    pub leaves: bool,
    pub kind: String,
    /// Whether it answered with a page of HTML.
    pub is_page: bool,
    pub title: String,
    /// Its main heading and the headings under it, the first few.
    pub headings: Vec<String>,
    /// The canonical address it names, as `findings::canonical_of` says it. Empty when it names none.
    pub canonical: String,
    /// Whether it tells all robots to keep it out of the index, in a tag or in a header.
    pub noindex: bool,
    /// Whether its title or its main heading says that it is not found.
    pub says_not_found: bool,
    pub words: usize,
    /// A number that is the same for two pages with the same title and text.
    pub print: u64,
    /// The pages of the site it links to, each once.
    pub links: Vec<String>,
    /// The pages that link to it, the first few, and how many there are.
    pub from: Vec<String>,
    pub linked: usize,
    /// The sitemap that lists it, when one does.
    pub listed: Option<usize>,
}

impl Page {
    fn asked(path: &str, source: Source) -> Page {
        Page {
            path: path.to_string(),
            source,
            status: 0,
            silent: None,
            to: None,
            leaves: false,
            kind: String::new(),
            is_page: false,
            title: String::new(),
            headings: Vec::new(),
            canonical: String::new(),
            noindex: false,
            says_not_found: false,
            words: 0,
            print: 0,
            links: Vec::new(),
            from: Vec::new(),
            linked: 0,
            listed: None,
        }
    }

    pub fn is_redirect(&self) -> bool {
        (300..400).contains(&self.status) && self.to.is_some()
    }

    /// Whether it names itself as canonical, or names nothing.
    pub fn is_own_canonical(&self) -> bool {
        self.canonical.is_empty() || same_address(&self.canonical, &self.path)
    }
}

/// Whether two addresses of a site are one page to `Site::same_page`: the closing slash aside.
pub fn same_address(one: &str, other: &str) -> bool {
    one.trim_end_matches('/') == other.trim_end_matches('/')
}

/// A link to another site, and what it answered when it was asked.
#[derive(Debug, Clone, Serialize)]
pub struct Outside {
    pub url: String,
    /// The page of the site that links to it.
    pub from: String,
    /// What it answered. `None` when it was not asked or did not answer.
    pub status: Option<u16>,
    /// Why there is no answer, when it was asked and gave none.
    pub silent: Option<String>,
    pub asked: bool,
}

/// What a walk gathered.
#[derive(Debug, Clone)]
pub struct Walk {
    /// The site as it was walked: with the host its sitemap names taken for its own, when that was done.
    pub site: Site,
    /// The host the sitemap names its addresses at, when nobody said where the site is published
    /// and that host was taken for the site's own.
    pub taken_for_own: Option<String>,
    pub robots: RobotsFile,
    pub sitemaps: Vec<SitemapFile>,
    pub listed: Vec<Listed>,
    /// How many addresses the sitemaps list that are not the site's own, and the first of them.
    pub listed_elsewhere: usize,
    pub first_elsewhere: Option<String>,
    /// How many more addresses the sitemaps list than were kept.
    pub listed_more: usize,
    pub pages: Vec<Page>,
    /// What the service answered an address that does not exist with. `None` when that was not asked.
    pub no_such_page: Option<u16>,
    pub outside: Vec<Outside>,
    /// How many more links to other sites there are than were kept.
    pub outside_more: usize,
    pub cut: Option<Cut>,
    /// The addresses that are known and were not asked.
    pub left: usize,
    pub took: Duration,
}

impl Walk {
    pub fn page(&self, path: &str) -> Option<&Page> {
        self.pages.iter().find(|page| page.path == path)
    }

    /// The way a redirect leads, as far as the walk went: every address on it, the first one
    /// first. The last is the one that answered otherwise, left the site, was not asked, or was
    /// on the way already (which is a ring; `true` then).
    pub fn way(&self, path: &str) -> (Vec<String>, bool) {
        let mut way = vec![path.to_string()];
        let mut at = path.to_string();
        loop {
            let Some(page) = self.page(&at).filter(|page| page.is_redirect() && !page.leaves) else {
                return (way, false);
            };
            let next = page.to.clone().expect("a redirect says where");
            let ring = way.contains(&next);
            way.push(next.clone());
            if ring {
                return (way, true);
            }
            at = next;
        }
    }
}

struct Walker<'a> {
    asking: &'a Asking<'a>,
    caller: Caller,
    started: Instant,
}

impl Walker<'_> {
    fn left(&self) -> Duration {
        Duration::from_secs(self.asking.caps.seconds).saturating_sub(self.started.elapsed())
    }

    fn stopped(&self) -> bool {
        self.asking.stop.load(Ordering::Relaxed)
    }

    /// Why no more may be asked, when that is so.
    fn over(&self) -> Option<Cut> {
        if self.stopped() {
            Some(Cut::Stopped)
        } else if self.left().is_zero() {
            Some(Cut::Time)
        } else {
            None
        }
    }

    /// How long the next address may take: what one address is given, or what the walk has left.
    fn patience(&self) -> Duration {
        self.left().min(PATIENCE).max(Duration::from_secs(1))
    }

    fn ask(&self, asked: &str, most: u64) -> Result<Answer> {
        self.caller.ask(asked, Robot::Browser.user_agent(), self.patience(), most)
    }
}

/// Asks for a file of the site, through the redirects that stay on it. Gives the answer, and with
/// it the address off the site a redirect led to, when one did: that is not followed.
fn file_of(
    caller: &Caller,
    site: &Site,
    path: &str,
    patience: Duration,
    most: u64,
) -> Result<(Answer, Option<String>)> {
    let mut at = path.to_string();
    for _ in 0..=MOST_HOPS {
        let answer = caller.ask(&at, Robot::Browser.user_agent(), patience, most)?;
        let Some(to) = answer.to().map(str::to_string) else { return Ok((answer, None)) };
        match site.resolve(&site.url_of(&at), &to).map(|url| site.whose(&url)) {
            Some(Whose::Own(next)) => at = next,
            _ => return Ok((answer, Some(to))),
        }
    }
    bail!("it redirects more than {MOST_HOPS} times in a row")
}

/// The host of an address that is not on this computer.
fn far_host(text: &str) -> Option<String> {
    let url = Url::parse(text.trim()).ok()?;
    let host = url.host_str()?.trim_start_matches("www.").to_ascii_lowercase();
    (matches!(url.scheme(), "http" | "https") && host.contains('.')).then_some(host)
}

/// The one host a list of addresses is at, when they are all at one and it is not this computer.
fn one_host<'a>(addresses: impl Iterator<Item = &'a str>) -> Option<String> {
    let mut found: Option<String> = None;
    for address in addresses {
        let host = far_host(address)?;
        match &found {
            Some(known) if *known != host => return None,
            _ => found = Some(host),
        }
    }
    found
}

/// A site keeps its sitemap under the address it is published at, which is not the address its
/// service has on this computer. When nobody said where the site is published and the addresses
/// all name one host, that host is taken for the site's own, and the walk says so.
fn take_for_own<'a>(site: &mut Site, taken: &mut Option<String>, addresses: impl Iterator<Item = &'a str>) {
    if site.published.is_some() {
        return;
    }
    if let Some(host) = one_host(addresses)
        && let Ok(published) = Site::published_at(&host)
    {
        site.published = Some(published);
        *taken = Some(host);
    }
}

/// Unpacks a file that was sent packed with gzip, as a sitemap may be. Anything else is given back as it is.
fn unpacked(bytes: Vec<u8>) -> Vec<u8> {
    if !bytes.starts_with(&[0x1f, 0x8b]) {
        return bytes;
    }
    let mut plain = Vec::new();
    match flate2::read::GzDecoder::new(bytes.as_slice()).take(MAX_BYTES as u64 + 1).read_to_end(&mut plain) {
        Ok(_) => plain,
        Err(_) => bytes,
    }
}

/// Reads the robots.txt of a site.
pub fn robots_of(caller: &Caller, site: &Site, patience: Duration) -> RobotsFile {
    let none = |note: String| RobotsFile {
        robots: Robots::unreachable(),
        status: None,
        text: String::new(),
        sent: String::new(),
        note: Some(note),
    };
    let (answer, leaves) = match file_of(caller, site, "/robots.txt", patience, MAX_READ as u64) {
        Ok(found) => found,
        Err(why) => return none(format!("The service gave no answer for it: {why}.")),
    };
    let sent = answer.text();
    let (robots, note) = match answer.status {
        // A site that answers every address with its page sends that page here too. No robot reads rules in it.
        200..=299 if answer.is_page() || sent.trim_start().starts_with('<') => (
            Robots::missing(),
            Some("The server answers with a page of HTML, not with a robots.txt. Robots find no rules in it, so nothing is closed.".to_string()),
        ),
        200..=299 => (Robots::parse(&sent), None),
        // A robot follows it there. This check asks no other host, so it has no rules to read.
        300..=399 => (
            Robots::missing(),
            Some(format!("It redirects to `{}`, off this service, which is not followed here.", leaves.unwrap_or_default())),
        ),
        400..=499 => (Robots::missing(), None),
        _ => (Robots::unreachable(), None),
    };
    let text = if robots.standing == Standing::Read { sent.chars().take(MAX_SHOWN).collect() } else { String::new() };
    RobotsFile { robots, status: Some(answer.status), text, sent, note }
}

/// The sitemaps of a site and the addresses they list.
struct Maps {
    files: Vec<SitemapFile>,
    listed: Vec<Listed>,
    elsewhere: usize,
    first_elsewhere: Option<String>,
    more: usize,
}

fn sitemaps_of(walker: &Walker, site: &mut Site, taken: &mut Option<String>, robots: &Robots) -> Maps {
    let mut maps = Maps { files: Vec::new(), listed: Vec::new(), elsewhere: 0, first_elsewhere: None, more: 0 };
    take_for_own(site, taken, robots.sitemaps.iter().map(|(address, _)| address.as_str()));
    // (the address as written, who named it)
    let mut queue: VecDeque<(String, String)> =
        robots.sitemaps.iter().map(|(address, _)| (address.clone(), "robots.txt".to_string())).collect();
    let guessed = queue.is_empty();
    if guessed {
        queue.push_back(("/sitemap.xml".to_string(), "guess".to_string()));
    }
    let mut seen: HashSet<String> = HashSet::new();
    let top = site.url_of("/");
    while let Some((address, from)) = queue.pop_front() {
        if maps.files.len() >= MOST_SITEMAPS || walker.over().is_some() {
            break;
        }
        let mut file = SitemapFile {
            path: address.clone(),
            from: from.clone(),
            status: None,
            kind: None,
            count: 0,
            broken: None,
            problems: Vec::new(),
            sent: String::new(),
        };
        let path = match site.resolve(&top, &address).map(|url| site.whose(&url)) {
            Some(Whose::Own(path)) => path,
            _ => {
                // On another host, or no address at all: it is named and not asked.
                maps.files.push(file);
                continue;
            }
        };
        file.path = path.clone();
        if !seen.insert(path.clone()) {
            continue;
        }
        let answer = match file_of(&walker.caller, site, &path, walker.patience(), MAX_BYTES as u64) {
            Ok((answer, None)) => answer,
            Ok((answer, Some(_))) => {
                file.status = Some(answer.status);
                maps.files.push(file);
                continue;
            }
            Err(_) => {
                maps.files.push(file);
                continue;
            }
        };
        file.status = Some(answer.status);
        if answer.status != 200 {
            // Nobody named `/sitemap.xml`: that there is none there is no finding about a file.
            if !guessed {
                maps.files.push(file);
            }
            continue;
        }
        let is_page = answer.is_page();
        let text = String::from_utf8_lossy(&unpacked(answer.bytes)).into_owned();
        match sitemap::parse(&text, walker.asking.today) {
            // A site that answers every address with its page answers the guessed one too: it has no sitemap.
            Err(_) if guessed && is_page => continue,
            Err(broken) => file.broken = Some(broken),
            Ok(read) => {
                file.kind = Some(read.kind);
                file.count = read.all;
                file.problems = read.problems;
                take_for_own(site, taken, read.entries.iter().map(|entry| entry.loc.as_str()));
                for entry in read.entries {
                    match read.kind {
                        Kind::Index => queue.push_back((entry.loc, path.clone())),
                        Kind::Urls => match site.resolve(&top, &entry.loc).map(|url| site.whose(&url)) {
                            Some(Whose::Own(own)) if maps.listed.len() < MOST_LISTED => {
                                maps.listed.push(Listed {
                                    path: own,
                                    lastmod: entry.lastmod,
                                    file: path.clone(),
                                    line: entry.line,
                                });
                            }
                            Some(Whose::Own(_)) => maps.more += 1,
                            _ => {
                                maps.elsewhere += 1;
                                maps.first_elsewhere.get_or_insert(entry.loc);
                            }
                        },
                    }
                }
            }
        }
        file.sent = text;
        maps.files.push(file);
    }
    maps
}

/// The robots.txt and the addresses of the sitemaps of a site, read alone: for what needs to
/// know the routes of a site and does not walk it.
pub fn files_of(site: &Site, today: Day, patience: Duration) -> (Site, RobotsFile, Vec<Listed>) {
    let stop = AtomicBool::new(false);
    let asking = Asking {
        site: site.clone(),
        caps: Caps { pages: 0, seconds: patience.as_secs() },
        outside: false,
        stop: &stop,
        progress: &|_, _| {},
        today,
    };
    let walker = Walker { asking: &asking, caller: Caller::new(site.target.clone()), started: Instant::now() };
    let mut site = site.clone();
    let robots = robots_of(&walker.caller, &site, walker.patience());
    let maps = sitemaps_of(&walker, &mut site, &mut None, &robots.robots);
    (site, robots, maps.listed)
}

fn says_not_found(title: &str, main_heading: Option<&str>) -> bool {
    let said = |text: &str| {
        let lower = text.to_lowercase();
        NOT_FOUND_WORDS.iter().any(|word| lower.contains(word))
    };
    said(title) || main_heading.is_some_and(said)
}

/// Reads what a page says, into the record of its address.
fn read_page(page: &mut Page, answer: &Answer, site: &Site, outside: &mut Vec<(String, String)>) {
    let html = answer.text();
    let dom = Dom::parse(&html, false);
    let facts = Facts::read(&dom, false);
    let url = site.url_of(&page.path);
    page.title = facts.title().map(|title| title.text.clone()).unwrap_or_default();
    let mains = facts.headings.iter().filter(|heading| heading.level == 1);
    let under = facts.headings.iter().filter(|heading| heading.level == 2);
    page.headings = mains
        .chain(under)
        .filter(|heading| !heading.text.is_empty())
        .take(8)
        .map(|heading| heading.text.clone())
        .collect();
    page.canonical = canonical_of(&facts, &url, site);
    let by_header = answer.robots().iter().any(|said| said.who == "robots" && said.noindex);
    page.noindex = facts.told().0 || by_header;
    let main = facts.headings.iter().find(|heading| heading.level == 1).map(|heading| heading.text.as_str());
    page.says_not_found = says_not_found(&page.title, main);
    page.words = facts.words().len();
    let mut hasher = DefaultHasher::new();
    page.title.hash(&mut hasher);
    for block in &facts.blocks {
        block.text.hash(&mut hasher);
    }
    page.print = hasher.finish();
    for link in facts.links.iter().filter(|link| link.leads()) {
        let Some(to) = site.resolve(&url, link.href.as_deref().unwrap_or_default()) else { continue };
        match site.whose(&to) {
            Whose::Own(path) => {
                if !page.links.contains(&path) {
                    page.links.push(path);
                }
            }
            Whose::Other(other) => outside.push((other.to_string(), page.path.clone())),
        }
    }
}

/// Walks the site. An error is a service that does not answer at all: there is nothing to walk.
pub fn walk(asking: &Asking) -> Result<Walk> {
    let mut site = asking.site.clone();
    let mut taken = None;
    let walker = Walker { asking, caller: Caller::new(site.target.clone()), started: Instant::now() };

    // The first page first: a service that is not there is said at once, and in words.
    let first = Page::asked("/", Source::Root);
    let root = match walker.ask("/", MAX_PAGE) {
        Ok(answer) => answer,
        Err(why) if why.to_string() == "nothing answers there" => {
            bail!("Nothing answers at {}. Start the app, then go through the site again.", site.target.authority())
        }
        Err(why) => bail!("{} did not send its first page: {why}.", site.target.authority()),
    };

    let robots = robots_of(&walker.caller, &site, walker.patience());
    let maps = sitemaps_of(&walker, &mut site, &mut taken, &robots.robots);

    let no_such_page = match walker.over() {
        None => walker.ask(NO_SUCH_PAGE, 64 * 1024).ok().map(|answer| answer.status),
        Some(_) => None,
    };

    // Two rows of addresses to ask, taken in turn: what the pages link to, and what the sitemap lists.
    // So a long sitemap does not use up the walk before a single link was followed, nor the other way round.
    let mut known: HashMap<String, usize> = HashMap::new();
    let mut pages: Vec<Page> = Vec::new();
    let mut by_link: VecDeque<usize> = VecDeque::new();
    let mut by_sitemap: VecDeque<usize> = VecDeque::new();
    let mut outside_links: Vec<(String, String)> = Vec::new();
    known.insert("/".to_string(), 0);
    let mut answered: HashMap<usize, Answer> = HashMap::from([(0, root)]);
    pages.push(first);
    by_link.push_back(0);
    let mut listed_at: HashMap<String, usize> = HashMap::new();
    for (index, listed) in maps.listed.iter().enumerate() {
        listed_at.entry(listed.path.clone()).or_insert(index);
        if !known.contains_key(&listed.path) {
            known.insert(listed.path.clone(), pages.len());
            by_sitemap.push_back(pages.len());
            pages.push(Page::asked(&listed.path, Source::Sitemap));
        }
    }

    let mut asked = 0usize;
    let mut done: HashSet<usize> = HashSet::new();
    let mut cut = None;
    let mut turn = false;
    loop {
        turn = !turn;
        let next = match turn {
            true => by_link.pop_front().or_else(|| by_sitemap.pop_front()),
            false => by_sitemap.pop_front().or_else(|| by_link.pop_front()),
        };
        let Some(index) = next else { break };
        if done.contains(&index) {
            continue;
        }
        // The first page was asked before the walk began, to know that the service is there.
        let answer = match answered.remove(&index) {
            Some(answer) => Ok(answer),
            None => {
                if let Some(why) = walker.over() {
                    cut = Some(why);
                    break;
                }
                if asked >= asking.caps.pages {
                    cut = Some(Cut::Pages);
                    break;
                }
                let path = pages[index].path.clone();
                walker.ask(&path, MAX_PAGE)
            }
        };
        asked += 1;
        done.insert(index);
        let mut found: Vec<(String, Source)> = Vec::new();
        match answer {
            Err(why) => pages[index].silent = Some(why.to_string()),
            Ok(answer) => {
                let page = &mut pages[index];
                page.status = answer.status;
                page.kind = answer.kind.clone();
                if let Some(to) = answer.to() {
                    match site.resolve(&site.url_of(&page.path), to).map(|url| site.whose(&url)) {
                        Some(Whose::Own(next)) => {
                            found.push((next.clone(), Source::Redirect));
                            page.to = Some(next);
                        }
                        Some(Whose::Other(other)) => {
                            page.to = Some(other.to_string());
                            page.leaves = true;
                        }
                        None => page.to = Some(to.to_string()),
                    }
                } else if answer.is_page() {
                    page.is_page = true;
                    read_page(page, &answer, &site, &mut outside_links);
                    found.extend(page.links.iter().map(|link| (link.clone(), Source::Link)));
                    // The page a canonical names is looked at too: whether it is canonical itself is half the question.
                    if !page.canonical.is_empty() && page.canonical.starts_with('/') {
                        found.push((page.canonical.clone(), Source::Canonical));
                    }
                }
            }
        }
        for (path, source) in found {
            if let Some(known_at) = known.get(&path) {
                // Where a redirect leads is asked next, so that its way is known whole before the walk ends.
                if source == Source::Redirect && !done.contains(known_at) {
                    by_link.push_front(*known_at);
                }
                continue;
            }
            known.insert(path.clone(), pages.len());
            match source {
                Source::Redirect => by_link.push_front(pages.len()),
                _ => by_link.push_back(pages.len()),
            }
            pages.push(Page::asked(&path, source));
        }
        (asking.progress)(asked, known.len() - done.len());
    }

    // What was known and never asked is not part of what was gathered.
    let left = known.len() - done.len();
    let mut kept: Vec<Page> = Vec::new();
    for (index, page) in pages.into_iter().enumerate() {
        if done.contains(&index) {
            kept.push(page);
        }
    }
    let mut pages = kept;
    for page in &mut pages {
        page.listed = listed_at.get(&page.path).copied();
    }
    // Who links to whom, the other way round.
    let mut from: HashMap<String, Vec<String>> = HashMap::new();
    for page in &pages {
        // A page that links to itself is not thereby linked to.
        for link in page.links.iter().filter(|link| **link != page.path) {
            from.entry(link.clone()).or_default().push(page.path.clone());
        }
    }
    for page in &mut pages {
        if let Some(linking) = from.remove(&page.path) {
            page.linked = linking.len();
            page.from = linking.into_iter().take(MOST_FROM).collect();
        }
    }

    // The links to other sites, each address once; asked only when that was allowed, and only whether they answer.
    let mut seen = HashSet::new();
    outside_links.retain(|(url, _)| seen.insert(url.clone()));
    let outside_more = outside_links.len().saturating_sub(MOST_OUTSIDE_KEPT);
    outside_links.truncate(MOST_OUTSIDE_KEPT);
    let patience = walker.left().min(OUTSIDE_PATIENCE);
    let mut asker = Asker::with(site.clone(), asking.outside, 0, MOST_OUTSIDE_ASKED, patience);
    let outside = outside_links
        .into_iter()
        .map(|(url, from)| {
            let answer = match Url::parse(&url) {
                Ok(parsed) if asking.outside && !walker.stopped() => asker.ask(&parsed, false),
                _ => Asked::NotAsked,
            };
            match answer {
                Asked::Answer { status, .. } => Outside { url, from, status: Some(status), silent: None, asked: true },
                Asked::Silent(why) => Outside { url, from, status: None, silent: Some(why), asked: true },
                Asked::NotAsked => Outside { url, from, status: None, silent: None, asked: false },
            }
        })
        .collect();

    Ok(Walk {
        site,
        taken_for_own: taken,
        robots,
        sitemaps: maps.files,
        listed: maps.listed,
        listed_elsewhere: maps.elsewhere,
        first_elsewhere: maps.first_elsewhere,
        listed_more: maps.more,
        pages,
        no_such_page,
        outside,
        outside_more,
        cut,
        left,
        took: walker.started.elapsed(),
    })
}

/// The address a page is asked at, from an address a person or a file gave: `/tea` of
/// `https://shop.example/tea`, when that is an address of the site.
pub fn own_path(site: &Site, address: &str) -> Option<String> {
    match site.resolve(&site.url_of("/"), address).map(|url| site.whose(&url)) {
        Some(Whose::Own(path)) => Some(path),
        _ => None,
    }
}

/// The address of a page without what follows the question mark, in small letters and without its
/// closing slash: two addresses that are the same so far are one page written two ways.
pub fn plain_address(path: &str) -> String {
    let before = path.split('?').next().unwrap_or_default();
    let plain = before.trim_end_matches('/').to_lowercase();
    let plain = plain.strip_suffix("/index.html").or_else(|| plain.strip_suffix("/index.htm")).unwrap_or(&plain);
    if plain.is_empty() { "/".to_string() } else { plain.to_string() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn a_sitemap_packed_with_gzip_is_unpacked_and_anything_else_is_left_as_it_is() {
        let plain = "<urlset><url><loc>https://shop.example/</loc></url></urlset>";
        let mut packer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        packer.write_all(plain.as_bytes()).unwrap();
        let packed = packer.finish().unwrap();
        assert_ne!(packed, plain.as_bytes());
        assert_eq!(unpacked(packed.clone()), plain.as_bytes());
        assert_eq!(unpacked(plain.as_bytes().to_vec()), plain.as_bytes());
        // A file that only begins like gzip is given back as it came: the reader of XML then says it is none.
        let cut = packed[..10].to_vec();
        assert_eq!(unpacked(cut.clone()), cut);
    }

    #[test]
    fn the_host_a_sitemap_names_is_taken_for_the_sites_own_only_when_it_names_one() {
        let site = || Site::of(crate::preview::Target::parse("localhost:3000").unwrap());
        let taken_from = |addresses: &[&str]| {
            let (mut site, mut taken) = (site(), None);
            take_for_own(&mut site, &mut taken, addresses.iter().copied());
            (taken, site.published.map(|url| url.to_string()))
        };
        assert_eq!(
            taken_from(&["https://shop.example/", "https://www.shop.example/tea"]),
            (Some("shop.example".to_string()), Some("https://shop.example/".to_string()))
        );
        assert_eq!(
            taken_from(&["https://shop.example/", "https://other.example/"]),
            (None, None),
            "two hosts: neither"
        );
        assert_eq!(taken_from(&["/tea", "https://shop.example/"]), (None, None), "an address with no host names none");
        assert_eq!(
            taken_from(&["http://localhost:3000/tea"]),
            (None, None),
            "this computer is not where a site is published"
        );
        assert_eq!(taken_from(&[]), (None, None));
        // Once somebody said where the site is published, nothing is taken from the sitemap.
        let mut told = site();
        told.published = Some(Site::published_at("tea.example").unwrap());
        let mut taken = None;
        take_for_own(&mut told, &mut taken, ["https://shop.example/"].into_iter());
        assert_eq!(
            (taken, told.published.unwrap().host_str().map(str::to_string)),
            (None, Some("tea.example".to_string()))
        );

        assert_eq!(plain_address("/Tea/?size=2"), "/tea");
        assert_eq!(plain_address("/tea/index.html"), "/tea");
        assert_eq!(plain_address("/"), "/");
        assert!(same_address("/tea/", "/tea") && !same_address("/tea", "/Tea"));
    }
}
