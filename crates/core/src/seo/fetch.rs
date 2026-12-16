//! The page as the server sends it, and whether the addresses it names answer.
//!
//! A robot asks for a page and reads the answer; most of them run none of its
//! scripts. So the core asks the task's own service for the page itself, the
//! way a robot would: one request, no scripts, under the name of an ordinary
//! browser or, by choice, of a robot (a site may answer robots with another
//! page). Redirects are followed by hand, so each of them can be listed.
//!
//! Only the task's service on this computer is asked for pages. A page names
//! other addresses (its canonical, its picture for social networks, itself in
//! other languages), and whether those answer is part of the check: the ones
//! on the task's own service are asked there, and the ones elsewhere only when
//! the user allowed it, a few of them, with a short wait, and without reading
//! more than is needed. Nothing else is ever asked of another host.

use super::page::{Directives, header_robots};
use crate::preview::Target;
use anyhow::{Result, bail};
use std::io::Read;
use std::time::{Duration, Instant};
use url::Url;

/// How long the task's service may take over its page.
const PAGE_PATIENCE: Duration = Duration::from_secs(15);
/// The longest page that is read; a longer one is read up to here and said to be cut.
pub const MAX_PAGE: u64 = 4 * 1024 * 1024;
/// How many redirects are followed before the page counts as going in circles.
const MOST_HOPS: usize = 5;
/// How long one address a page names may take to answer.
const LINK_PATIENCE: Duration = Duration::from_secs(5);
/// How long all the addresses of one page may take together.
const LINKS_PATIENCE: Duration = Duration::from_secs(20);
/// How many addresses of one page are asked: on the task's own service, and elsewhere.
const MOST_OWN: usize = 12;
const MOST_OUTSIDE: usize = 6;
/// How much of another page is read to look for a link back.
const MAX_LINKED: u64 = 512 * 1024;

/// Under whose name a page is asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Robot {
    Browser,
    Googlebot,
    GptBot,
}

impl Robot {
    /// Every name a page can be asked under, in the order they are offered.
    pub const ALL: [Robot; 3] = [Robot::Browser, Robot::Googlebot, Robot::GptBot];

    pub fn parse(id: &str) -> Result<Robot> {
        match Robot::ALL.into_iter().find(|robot| robot.id() == id) {
            Some(robot) => Ok(robot),
            None => bail!("\"{id}\" is not a reader the page can be asked as: a browser, Googlebot or GPTBot"),
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Robot::Browser => "browser",
            Robot::Googlebot => "googlebot",
            Robot::GptBot => "gptbot",
        }
    }

    /// What it is called in a sentence.
    pub fn name(self) -> &'static str {
        match self {
            Robot::Browser => "a browser",
            Robot::Googlebot => "Googlebot",
            Robot::GptBot => "GPTBot",
        }
    }

    /// What it says of itself to a server, as the real one does.
    pub fn user_agent(self) -> &'static str {
        match self {
            Robot::Browser => {
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            }
            Robot::Googlebot => "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
            Robot::GptBot => {
                "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)"
            }
        }
    }
}

/// One redirect on the way to a page.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Hop {
    pub status: u16,
    /// The address that redirected, from the service's own top: `/old`.
    pub from: String,
    /// Where it sent the reader, as the server said it.
    pub to: String,
}

/// A page as the server sent it.
#[derive(Debug, Clone)]
pub struct Fetched {
    pub robot: Robot,
    /// The page that was asked for, from the service's own top: `/pricing?plan=1`.
    pub path: String,
    /// The page that answered in the end, after the redirects that were followed.
    pub landed: String,
    pub status: u16,
    pub hops: Vec<Hop>,
    /// A redirect that leads off the task's service. It is not followed: the page asked for ends here.
    pub leaves: Option<String>,
    pub headers: Vec<(String, String)>,
    /// What the answer says it is: "text/html".
    pub kind: String,
    pub html: String,
    /// The page was longer than is read.
    pub cut: bool,
}

impl Fetched {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(known, _)| known.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }

    /// What the answer tells robots in its `X-Robots-Tag` headers.
    pub fn robots(&self) -> Vec<Directives> {
        self.headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case("x-robots-tag"))
            .map(|(_, value)| header_robots(value))
            .collect()
    }

    /// Whether what came is a page of HTML that was served as found.
    pub fn is_page(&self) -> bool {
        (200..300).contains(&self.status) && matches!(self.kind.as_str(), "text/html" | "application/xhtml+xml")
    }
}

/// Whether an address is on this computer at this port: the task's own service under any of its names.
fn is_here(url: &Url, port: u16) -> bool {
    let host = url.host_str().unwrap_or_default().trim_matches(['[', ']']);
    url.scheme() == "http"
        && matches!(host, "localhost" | "127.0.0.1" | "::1")
        && url.port_or_known_default() == Some(port)
}

/// The part of an address a service is asked for: its path and what follows the question mark.
pub fn asked_of(url: &Url) -> String {
    match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_string(),
    }
}

fn agent(patience: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(patience))
        .http_status_as_error(false)
        // A redirect is an answer to look at; the ones of the page itself are followed by hand.
        .max_redirects(0)
        .max_redirects_will_error(false)
        .build()
        .into()
}

fn headers_of(response: &ureq::http::Response<ureq::Body>) -> Vec<(String, String)> {
    response
        .headers()
        .iter()
        .map(|(name, value)| (name.as_str().to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned()))
        .collect()
}

/// What an answer says it is, without what follows the semicolon: "text/html".
fn kind_of(headers: &[(String, String)]) -> String {
    headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-type"))
        .map(|(_, kind)| kind.split(';').next().unwrap_or_default().trim().to_ascii_lowercase())
        .unwrap_or_default()
}

/// One answer of a service to one question, with no redirect followed.
#[derive(Debug, Clone)]
pub struct Answer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    /// What the answer says it is: "text/html".
    pub kind: String,
    pub bytes: Vec<u8>,
    /// The answer was longer than was read.
    pub cut: bool,
}

impl Answer {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(known, _)| known.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }

    /// Where the answer sends the reader, when it is a redirect that says where.
    pub fn to(&self) -> Option<&str> {
        self.header("location").filter(|_| (300..400).contains(&self.status))
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }

    /// What the answer tells robots in its `X-Robots-Tag` headers.
    pub fn robots(&self) -> Vec<Directives> {
        self.headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case("x-robots-tag"))
            .map(|(_, value)| header_robots(value))
            .collect()
    }

    /// Whether what came is a page of HTML that was served as found.
    pub fn is_page(&self) -> bool {
        (200..300).contains(&self.status) && matches!(self.kind.as_str(), "text/html" | "application/xhtml+xml")
    }
}

/// Asks one service of this computer for its addresses, one at a time, each under the name that
/// is given, and follows nothing: a walk through a site wants every redirect as an answer of its
/// own, and the table of AI crawlers wants the same address asked under many names. It keeps its
/// connection, as a robot that reads a whole site does.
pub struct Caller {
    agent: ureq::Agent,
    target: Target,
}

impl Caller {
    pub fn new(target: Target) -> Caller {
        Caller { agent: agent(PAGE_PATIENCE), target }
    }

    pub fn target(&self) -> &Target {
        &self.target
    }

    /// Asks for `asked`, an address from the service's own top (`/tea?size=2`), and reads at most
    /// `most` bytes of the answer. An error is a service that did not answer, in words.
    pub fn ask(&self, asked: &str, user_agent: &str, patience: Duration, most: u64) -> Result<Answer> {
        // Whatever stands here is asked of this service: an address that does not begin at its top is none of its.
        if !asked.starts_with('/') {
            bail!("`{asked}` is not an address of {}.", self.target.authority());
        }
        let url = format!("{}{asked}", self.target.origin());
        let request = self
            .agent
            .get(&url)
            .config()
            .timeout_global(Some(patience))
            .build()
            .header("User-Agent", user_agent)
            .header("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8");
        let mut response = match request.call() {
            Ok(response) => response,
            Err(ureq::Error::Timeout(_)) => bail!("no answer in {} seconds", patience.as_secs().max(1)),
            Err(ureq::Error::Io(_) | ureq::Error::ConnectionFailed) => bail!("nothing answers there"),
            Err(error) => bail!("{error}"),
        };
        let status = response.status().as_u16();
        let headers = headers_of(&response);
        let mut bytes = Vec::new();
        // A body that breaks off is read as far as it came: what was said before it still counts.
        let _ = response.body_mut().as_reader().take(most + 1).read_to_end(&mut bytes);
        let cut = bytes.len() as u64 > most;
        bytes.truncate(most as usize);
        Ok(Answer { status, kind: kind_of(&headers), headers, bytes, cut })
    }
}

/// Asks the task's service for a page under the name of `robot`, and follows the redirects that
/// stay on the service. `path` is the page as the Preview has it: `/pricing?plan=1#top`.
pub fn page(target: &Target, path: &str, robot: Robot) -> Result<Fetched> {
    let path = crate::preview::page_path(path)?;
    // What stands after "#" never reaches a server.
    let asked = path.split('#').next().unwrap_or("/").to_string();
    let mut url = Url::parse(&format!("{}{asked}", target.origin()))?;
    let agent = agent(PAGE_PATIENCE);
    let mut hops = Vec::new();
    loop {
        let request = agent
            .get(url.as_str())
            .header("User-Agent", robot.user_agent())
            .header("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8");
        let mut response = match request.call() {
            Ok(response) => response,
            Err(ureq::Error::Timeout(_)) => {
                bail!("{} did not send {asked} in {} seconds.", target.authority(), PAGE_PATIENCE.as_secs())
            }
            Err(ureq::Error::Io(_) | ureq::Error::ConnectionFailed) => {
                bail!("Nothing answers at {}. Start the app, then check again.", target.authority())
            }
            Err(error) => bail!("{} could not be asked for {asked}: {error}", target.authority()),
        };
        let status = response.status().as_u16();
        let headers = headers_of(&response);
        let location = headers.iter().find(|(name, _)| name.eq_ignore_ascii_case("location")).map(|(_, to)| to.clone());
        let mut leaves = None;
        if let (300..400, Some(to)) = (status, location) {
            hops.push(Hop { status, from: asked_of(&url), to: to.clone() });
            match url.join(&to) {
                Ok(next) if is_here(&next, target.port) && hops.len() <= MOST_HOPS => {
                    // The service is asked under the name the user gave it, whatever name the redirect has for it.
                    url = Url::parse(&format!("{}{}", target.origin(), asked_of(&next)))?;
                    continue;
                }
                Ok(next) if is_here(&next, target.port) => {
                    bail!("{asked} redirects more than {MOST_HOPS} times in a row; a robot gives up on such a page.")
                }
                // It leads somewhere else, and nothing of another host is read as this page.
                _ => leaves = Some(to),
            }
        }
        let mut bytes = Vec::new();
        response.body_mut().as_reader().take(MAX_PAGE + 1).read_to_end(&mut bytes)?;
        let cut = bytes.len() as u64 > MAX_PAGE;
        bytes.truncate(MAX_PAGE as usize);
        let kind = kind_of(&headers);
        return Ok(Fetched {
            robot,
            path: asked,
            landed: asked_of(&url),
            status,
            hops,
            leaves,
            headers,
            kind,
            html: String::from_utf8_lossy(&bytes).into_owned(),
            cut,
        });
    }
}

/// Whose an address is, to a page of the task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Whose {
    /// The task's own site: the page at this path of the task's service.
    Own(String),
    /// Somebody else's, or the site's own published address when nobody said it is.
    Other(Url),
}

/// The site a task serves: where its service runs here, and where the site is published.
#[derive(Debug, Clone)]
pub struct Site {
    pub target: Target,
    /// The ports of the Preview's own relay: a page shown through it takes that address for its own.
    pub relays: Vec<u16>,
    /// The address the site is published at, when the user gave it: `https://shop.example`.
    pub published: Option<Url>,
}

impl Site {
    /// The site of a service alone: nothing is known of where it is published.
    pub fn of(target: Target) -> Site {
        Site { target, relays: Vec::new(), published: None }
    }

    /// Reads the address a site is published at, as people write it: `shop.example`, `https://shop.example/`.
    pub fn published_at(text: &str) -> Result<Url> {
        let text = text.trim();
        let with_scheme = if text.contains("://") { text.to_string() } else { format!("https://{text}") };
        match Url::parse(&with_scheme) {
            Ok(url)
                if matches!(url.scheme(), "http" | "https")
                    && url.host_str().is_some_and(|host| host.contains('.')) =>
            {
                Ok(url)
            }
            _ => {
                bail!("\"{text}\" is not the address of a site. Give one such as shop.example or https://shop.example")
            }
        }
    }

    /// The whole address of a page of the task's service.
    pub fn url_of(&self, path: &str) -> Url {
        let path = if path.starts_with('/') { path } else { "/" };
        Url::parse(&format!("{}{path}", self.target.origin()))
            .unwrap_or_else(|_| Url::parse(&self.target.origin()).expect("the address of a service is one"))
    }

    /// An address as a page of `page` writes it, made whole. `None` for what is not an address of the web.
    pub fn resolve(&self, page: &Url, href: &str) -> Option<Url> {
        page.join(href.trim()).ok().filter(|url| matches!(url.scheme(), "http" | "https"))
    }

    pub fn whose(&self, url: &Url) -> Whose {
        let here = is_here(url, self.target.port) || self.relays.iter().any(|port| is_here(url, *port));
        let published = self.published.as_ref().is_some_and(|site| {
            let plain = |host: Option<&str>| host.unwrap_or_default().trim_start_matches("www.").to_ascii_lowercase();
            plain(site.host_str()) == plain(url.host_str())
        });
        match here || published {
            true => Whose::Own(asked_of(url)),
            false => Whose::Other(url.clone()),
        }
    }

    /// Whether two addresses name the same page of this site, whichever of the site's names each uses.
    pub fn same_page(&self, one: &Url, other: &Url) -> bool {
        let plain = |url: &Url| asked_of(url).trim_end_matches('/').to_string();
        match (self.whose(one), self.whose(other)) {
            (Whose::Own(a), Whose::Own(b)) => a.trim_end_matches('/') == b.trim_end_matches('/'),
            (Whose::Other(a), Whose::Other(b)) => a.host_str() == b.host_str() && plain(&a) == plain(&b),
            _ => false,
        }
    }
}

/// What an address a page names came back with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asked {
    /// It answered: with this status and, for a redirect, where to.
    Answer { status: u16, to: Option<String>, body: Option<String> },
    /// Nothing came back.
    Silent(String),
    /// It was not asked: it is on another host and those are not asked, or enough were asked already.
    NotAsked,
}

/// Asks the addresses a page names, within what is allowed: see the top of this file.
pub struct Asker {
    site: Site,
    /// Whether other hosts may be asked at all.
    outside: bool,
    agent: ureq::Agent,
    until: Instant,
    own_left: usize,
    outside_left: usize,
    /// The addresses on other hosts that were not asked, each once.
    pub not_asked: Vec<String>,
}

impl Asker {
    pub fn new(site: Site, outside: bool) -> Asker {
        Asker {
            site,
            outside,
            agent: agent(LINK_PATIENCE),
            until: Instant::now() + LINKS_PATIENCE,
            own_left: MOST_OWN,
            outside_left: MOST_OUTSIDE,
            not_asked: Vec::new(),
        }
    }

    /// An asker with counts and a wait of its own: a walk through a site has more to ask than one page has.
    pub fn with(site: Site, outside: bool, most_own: usize, most_outside: usize, patience: Duration) -> Asker {
        Asker {
            own_left: most_own,
            outside_left: most_outside,
            until: Instant::now() + patience,
            ..Asker::new(site, outside)
        }
    }

    pub fn site(&self) -> &Site {
        &self.site
    }

    /// Asks whether an address answers. With `read`, what it answers with is read too, as far as
    /// a page's head goes: to look for a link back.
    pub fn ask(&mut self, url: &Url, read: bool) -> Asked {
        let (whole, left) = match self.site.whose(url) {
            Whose::Own(path) => (format!("{}{path}", self.site.target.origin()), &mut self.own_left),
            Whose::Other(other) => {
                if !self.outside {
                    self.skip(&other);
                    return Asked::NotAsked;
                }
                (other.to_string(), &mut self.outside_left)
            }
        };
        if *left == 0 || Instant::now() >= self.until {
            if let Whose::Other(other) = self.site.whose(url) {
                self.skip(&other);
            }
            return Asked::NotAsked;
        }
        *left -= 1;
        // Only the answer's first lines are wanted, so the body is asked for only when it is read.
        // A server that refuses the question without a body is asked the plain way.
        let robot = Robot::Browser.user_agent();
        let first = match read {
            true => self.agent.get(&whole).header("User-Agent", robot).call(),
            false => self.agent.head(&whole).header("User-Agent", robot).call(),
        };
        let answered = match first {
            Ok(response) if !read && matches!(response.status().as_u16(), 405 | 501) => {
                self.agent.get(&whole).header("User-Agent", robot).call()
            }
            other => other,
        };
        match answered {
            Ok(mut response) => {
                let status = response.status().as_u16();
                let to =
                    response.headers().get("location").map(|to| String::from_utf8_lossy(to.as_bytes()).into_owned());
                let body = read.then(|| {
                    let mut bytes = Vec::new();
                    let _ = response.body_mut().as_reader().take(MAX_LINKED).read_to_end(&mut bytes);
                    String::from_utf8_lossy(&bytes).into_owned()
                });
                Asked::Answer { status, to: to.filter(|_| (300..400).contains(&status)), body }
            }
            Err(ureq::Error::Timeout(_)) => Asked::Silent(format!("no answer in {} seconds", LINK_PATIENCE.as_secs())),
            Err(ureq::Error::Io(_) | ureq::Error::ConnectionFailed) => Asked::Silent("nothing answers there".into()),
            Err(error) => Asked::Silent(error.to_string()),
        }
    }

    fn skip(&mut self, url: &Url) {
        let shown = url.to_string();
        if !self.not_asked.contains(&shown) {
            self.not_asked.push(shown);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::seo::testing::{Answer, serve};

    fn target(port: u16) -> Target {
        Target::parse(&format!("localhost:{port}")).unwrap()
    }

    #[test]
    fn a_page_is_asked_for_under_the_name_of_the_reader_and_comes_with_its_headers() {
        let port = serve(|request| {
            // A site that sends robots another page than people.
            let robot = request.header("user-agent").unwrap_or_default().contains("Googlebot");
            match request.path.as_str() {
                "/tea?size=2" if robot => Answer::html("<title>For robots</title>").with("X-Robots-Tag", "noindex"),
                "/tea?size=2" => Answer::html("<title>For people</title>").with("X-Robots-Tag", "googlebot: nofollow"),
                _ => Answer::status(404),
            }
        });
        let person = page(&target(port), "/tea?size=2#reviews", Robot::Browser).unwrap();
        assert_eq!((person.status, person.kind.as_str()), (200, "text/html"));
        assert_eq!(person.path, "/tea?size=2", "what follows # is not sent");
        assert!(person.html.contains("For people") && person.is_page() && !person.cut);
        assert_eq!(person.robots()[0].who, "googlebot");
        let robot = page(&target(port), "/tea?size=2", Robot::Googlebot).unwrap();
        assert!(robot.html.contains("For robots"));
        assert!(robot.robots()[0].noindex);
        let missing = page(&target(port), "/coffee", Robot::GptBot).unwrap();
        assert_eq!(missing.status, 404);
        assert!(!missing.is_page());
        assert!(
            page(&target(port), "//elsewhere.example/", Robot::Browser).is_err(),
            "only a page of the app is asked for"
        );
    }

    #[test]
    fn redirects_on_the_service_are_followed_and_listed_and_one_that_leaves_is_not_followed() {
        let port = serve(|request| match request.path.as_str() {
            "/old" => Answer::redirect(301, "/newer"),
            // The same service under its other name: still the service.
            "/newer" => Answer::redirect(302, &format!("http://127.0.0.1:{}/new", request.port)),
            "/new" => Answer::html("<h1>New</h1>"),
            "/away" => Answer::redirect(302, "https://elsewhere.example/landing"),
            "/round" => Answer::redirect(302, "/round"),
            _ => Answer::status(404),
        });
        let moved = page(&target(port), "/old", Robot::Browser).unwrap();
        assert_eq!((moved.status, moved.landed.as_str()), (200, "/new"));
        let hops: Vec<_> = moved.hops.iter().map(|hop| (hop.status, hop.from.as_str())).collect();
        assert_eq!(hops, [(301, "/old"), (302, "/newer")]);
        assert!(moved.html.contains("New") && moved.leaves.is_none());

        let away = page(&target(port), "/away", Robot::Browser).unwrap();
        assert_eq!(away.status, 302);
        assert_eq!(away.leaves.as_deref(), Some("https://elsewhere.example/landing"));
        assert!(!away.is_page());

        let round = page(&target(port), "/round", Robot::Browser).unwrap_err().to_string();
        assert!(round.contains("redirects more than 5 times"), "{round}");
    }

    #[test]
    fn a_service_that_is_not_there_is_said_in_words() {
        // A port that was free a moment ago: nothing listens on it.
        let port = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
        let said = page(&target(port), "/", Robot::Browser).unwrap_err().to_string();
        assert_eq!(said, format!("Nothing answers at localhost:{port}. Start the app, then check again."));
    }

    #[test]
    fn an_address_is_the_sites_own_under_any_of_its_names() {
        let mut site = Site::of(target(3000));
        site.relays = vec![5999];
        let page = site.url_of("/tea/green?size=2");
        let whose = |site: &Site, href: &str| site.whose(&site.resolve(&page, href).unwrap());
        assert_eq!(whose(&site, "cups"), Whose::Own("/tea/cups".into()));
        assert_eq!(whose(&site, "/about?x=1#team"), Whose::Own("/about?x=1".into()));
        assert_eq!(whose(&site, "http://127.0.0.1:3000/a"), Whose::Own("/a".into()));
        assert_eq!(
            whose(&site, "http://127.0.0.1:5999/a"),
            Whose::Own("/a".into()),
            "the address of the relay is the page's own"
        );
        assert!(matches!(whose(&site, "http://localhost:3001/a"), Whose::Other(_)), "another port is another service");
        assert!(matches!(whose(&site, "https://shop.example/a"), Whose::Other(_)));
        assert!(site.resolve(&page, "mailto:tea@shop.example").is_none());

        // Once the user said where the site is published, that address is the site's own too.
        site.published = Some(Site::published_at("shop.example").unwrap());
        assert_eq!(whose(&site, "https://shop.example/a?b=1"), Whose::Own("/a?b=1".into()));
        assert_eq!(whose(&site, "http://www.shop.example/a"), Whose::Own("/a".into()));
        assert!(matches!(whose(&site, "https://cdn.shop.example/a.png"), Whose::Other(_)));
        let same =
            |a: &str, b: &str| site.same_page(&site.resolve(&page, a).unwrap(), &site.resolve(&page, b).unwrap());
        assert!(same("https://shop.example/tea/", "/tea"));
        assert!(!same("https://shop.example/tea", "/tea?size=2"));
        assert!(!same("https://other.example/tea", "/tea"));

        assert_eq!(Site::published_at(" https://shop.example/ ").unwrap().as_str(), "https://shop.example/");
        for wrong in ["", "localhost", "ftp://shop.example", "two words"] {
            assert!(Site::published_at(wrong).is_err(), "{wrong:?}");
        }
    }

    #[test]
    fn other_hosts_are_asked_only_when_allowed_and_only_a_few_of_them() {
        let own = serve(|request| match request.path.as_str() {
            "/tea" => Answer::html("<title>Tea</title>"),
            "/moved" => Answer::redirect(301, "/tea"),
            _ => Answer::status(404),
        });
        // Another service of this computer stands in for another host: it is not the task's.
        let other = serve(|request| match (request.method.as_str(), request.path.as_str()) {
            ("HEAD", "/no-head.png") => Answer::status(405),
            (_, "/no-head.png" | "/tea.png") => Answer::status(200),
            _ => Answer::status(404),
        });
        let url = |port: u16, path: &str| Url::parse(&format!("http://localhost:{port}{path}")).unwrap();

        let mut closed = Asker::new(Site::of(target(own)), false);
        assert_eq!(closed.ask(&url(own, "/tea"), false), Asked::Answer { status: 200, to: None, body: None });
        assert_eq!(
            closed.ask(&url(own, "/moved"), false),
            Asked::Answer { status: 301, to: Some("/tea".into()), body: None }
        );
        assert_eq!(closed.ask(&url(own, "/gone"), false), Asked::Answer { status: 404, to: None, body: None });
        let Asked::Answer { body: Some(body), .. } = closed.ask(&url(own, "/tea"), true) else { panic!("not read") };
        assert_eq!(body, "<title>Tea</title>");
        assert_eq!(closed.ask(&url(other, "/tea.png"), false), Asked::NotAsked);
        assert_eq!(closed.ask(&url(other, "/tea.png"), false), Asked::NotAsked);
        assert_eq!(closed.not_asked, [format!("http://localhost:{other}/tea.png")], "said once");

        let mut open = Asker::new(Site::of(target(own)), true);
        assert_eq!(open.ask(&url(other, "/tea.png"), false), Asked::Answer { status: 200, to: None, body: None });
        assert_eq!(
            open.ask(&url(other, "/no-head.png"), false),
            Asked::Answer { status: 200, to: None, body: None },
            "a server that refuses HEAD is asked with GET"
        );
        for _ in 0..MOST_OUTSIDE - 2 {
            assert!(matches!(open.ask(&url(other, "/missing"), false), Asked::Answer { status: 404, .. }));
        }
        assert_eq!(open.ask(&url(other, "/one-too-many"), false), Asked::NotAsked);
        assert_eq!(open.not_asked, [format!("http://localhost:{other}/one-too-many")]);
        // The task's own service has a count of its own.
        assert!(matches!(open.ask(&url(own, "/tea"), false), Asked::Answer { status: 200, .. }));

        let dead = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
        assert_eq!(open.ask(&url(dead, "/"), false), Asked::NotAsked, "the count for other hosts is used up");
        let mut fresh = Asker::new(Site::of(target(own)), true);
        assert_eq!(fresh.ask(&url(dead, "/"), false), Asked::Silent("nothing answers there".into()));
    }
}
