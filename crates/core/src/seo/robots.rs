//! A site's robots.txt, read by the standard robots read it by.
//!
//! The file says which robots may ask for which addresses. Search robots and
//! the crawlers of AI companies both go by it, so the walk through a site and
//! the table of AI crawlers ask the same reading. The standard is RFC 9309:
//!
//! - the file is a list of groups; a group begins with one or more lines of
//!   `User-agent` and holds the `Allow` and `Disallow` lines that follow;
//! - a robot obeys the groups that name it, all of them together, and only
//!   when none does, the groups for `*`; with neither, nothing is closed;
//! - of the rules that match an address the longest wins, and `Allow` wins
//!   when two are as long; `*` stands for any signs and `$` for the end;
//! - a file that is not there (any 4xx) closes nothing; a server that fails
//!   (5xx, or no answer) closes everything, since nobody knows what it says.
//!
//! What a robot skips without a word is listed here as a problem with its
//! line, so a typing mistake in the file is seen.

use serde::Serialize;

/// The standard asks a robot to read at least this much of the file; this reader reads no more.
pub const MAX_READ: usize = 500 * 1024;
/// How many problems of one file are listed. A page of HTML sent as robots.txt would have thousands.
const MOST_PROBLEMS: usize = 40;

/// One `Allow` or `Disallow` line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Rule {
    pub allow: bool,
    /// The address it is about, as written.
    pub pattern: String,
    pub line: u32,
}

/// The rules for the robots it names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Group {
    /// The names of its `User-agent` lines, in small letters; `*` is every robot.
    pub agents: Vec<String>,
    pub rules: Vec<Rule>,
}

/// A line a robot does not take the way it was probably meant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    pub line: u32,
    pub text: String,
}

/// What became of asking for the file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Standing {
    /// The file was sent and read.
    Read,
    /// There is none: the server answered with a 4xx. Nothing is closed.
    Missing,
    /// The server failed or did not answer. Robots take the whole site for closed.
    Unreachable,
}

/// A robots.txt as robots understand it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Robots {
    pub standing: Standing,
    pub groups: Vec<Group>,
    /// The sitemaps it names, each with its line.
    pub sitemaps: Vec<(String, u32)>,
    pub problems: Vec<Problem>,
}

/// Whether a robot may ask for an address, and the line that says so.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    pub allowed: bool,
    /// The rule that decided. `None` when no rule matched, which allows.
    pub rule: Option<Rule>,
}

/// The signs a robot's name is made of. A `User-agent` line is read up to the first other sign,
/// so `Googlebot/2.1` names Googlebot.
fn token(value: &str) -> &str {
    let end =
        value.find(|sign: char| !(sign.is_ascii_alphabetic() || sign == '_' || sign == '-')).unwrap_or(value.len());
    &value[..end]
}

fn hex(byte: u8) -> Option<u8> {
    (byte as char).to_digit(16).map(|digit| digit as u8)
}

/// An address or a pattern in the one shape both are compared in: what is written as `%41` for a
/// plain letter becomes the letter, the other `%xx` are written in capitals, and a sign outside
/// ASCII is written as its bytes. `literal` says that `*` and `$` are signs of the address itself
/// (in a pattern they are not: there they mean "anything" and "the end").
fn normal(text: &str, literal: bool) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let byte = bytes[at];
        let coded =
            (byte == b'%' && at + 2 < bytes.len()).then(|| hex(bytes[at + 1]).zip(hex(bytes[at + 2]))).flatten();
        match coded {
            Some((high, low)) => {
                let value = high * 16 + low;
                if value.is_ascii_alphanumeric() || matches!(value, b'-' | b'.' | b'_' | b'~') {
                    out.push(value);
                } else {
                    out.extend(format!("%{value:02X}").bytes());
                }
                at += 3;
            }
            None => {
                if !byte.is_ascii() || (literal && matches!(byte, b'*' | b'$')) {
                    out.extend(format!("%{byte:02X}").bytes());
                } else {
                    out.push(byte);
                }
                at += 1;
            }
        }
    }
    out
}

/// Whether a pattern matches an address from its beginning. Both are in the shape `normal` gives.
fn matches(pattern: &[u8], path: &[u8]) -> bool {
    let (pattern, to_the_end) = match pattern.split_last() {
        Some((b'$', rest)) => (rest, true),
        _ => (pattern, false),
    };
    // The places in the address the pattern read so far can have reached.
    let mut reached = vec![0usize];
    for sign in pattern {
        if *sign == b'*' {
            let first = reached[0];
            reached = (first..=path.len()).collect();
        } else {
            reached = reached.into_iter().filter(|at| path.get(*at) == Some(sign)).map(|at| at + 1).collect();
            if reached.is_empty() {
                return false;
            }
        }
    }
    !to_the_end || reached.contains(&path.len())
}

impl Robots {
    /// The reading of a site that has no robots.txt: nothing is closed.
    pub fn missing() -> Robots {
        Robots { standing: Standing::Missing, groups: Vec::new(), sitemaps: Vec::new(), problems: Vec::new() }
    }

    /// The reading of a site whose server failed over the file: everything is closed.
    pub fn unreachable() -> Robots {
        Robots { standing: Standing::Unreachable, ..Robots::missing() }
    }

    /// Reads the text of a robots.txt.
    pub fn parse(text: &str) -> Robots {
        let mut robots = Robots { standing: Standing::Read, ..Robots::missing() };
        let mut problems = Vec::new();
        let mut more = 0usize;
        let mut problem = |line: u32, text: String| match problems.len() < MOST_PROBLEMS {
            true => problems.push(Problem { line, text }),
            false => more += 1,
        };
        let long = text.len() > MAX_READ;
        let read =
            if long { &text[..(0..=MAX_READ).rev().find(|at| text.is_char_boundary(*at)).unwrap_or(0)] } else { text };
        // Whether the group that is open has taken a rule: a name after that begins the next group.
        let mut ruled = true;
        // A file written by some editors begins with a mark no reader shows; it is not part of the first line.
        for (index, raw) in read.trim_start_matches('\u{feff}').lines().enumerate() {
            let number = index as u32 + 1;
            let line = raw.split('#').next().unwrap_or_default().trim();
            if line.is_empty() {
                continue;
            }
            let Some((key, value)) = line.split_once(':') else {
                problem(number, format!("`{line}` has no colon, so it is not a line of robots.txt. Robots skip it."));
                continue;
            };
            let (key, value) = (key.trim().to_ascii_lowercase(), value.trim());
            match key.as_str() {
                "user-agent" => {
                    let name = if value.starts_with('*') { "*" } else { token(value) };
                    if name.is_empty() {
                        problem(number, format!("`{line}` names no robot. Robots skip it."));
                        continue;
                    }
                    if ruled {
                        robots.groups.push(Group { agents: Vec::new(), rules: Vec::new() });
                        ruled = false;
                    }
                    let group = robots.groups.last_mut().expect("a group was just opened");
                    if !group.agents.contains(&name.to_ascii_lowercase()) {
                        group.agents.push(name.to_ascii_lowercase());
                    }
                }
                "allow" | "disallow" => {
                    let said = if key == "allow" { "Allow" } else { "Disallow" };
                    let Some(group) = robots.groups.last_mut() else {
                        problem(
                            number,
                            format!("`{said}: {value}` stands before any `User-agent` line, so it is for no robot."),
                        );
                        continue;
                    };
                    ruled = true;
                    // An empty rule closes nothing and opens nothing: it is how "everything is allowed" was once written.
                    if value.is_empty() {
                        continue;
                    }
                    if !value.starts_with('/') && !value.starts_with('*') {
                        problem(
                            number,
                            format!(
                                "`{said}: {value}` does not begin with `/`. An address is matched from its first `/`, so this rule matches nothing."
                            ),
                        );
                    }
                    group.rules.push(Rule { allow: key == "allow", pattern: value.to_string(), line: number });
                }
                "sitemap" => match value.is_empty() {
                    true => problem(number, "`Sitemap:` names no address.".into()),
                    false => robots.sitemaps.push((value.to_string(), number)),
                },
                // Lines some robots take and the standard does not have. They close nothing.
                "crawl-delay" | "host" | "clean-param" | "request-rate" | "visit-time" | "noindex" => problem(
                    number,
                    format!(
                        "`{}` is not part of the standard: Google ignores it, and other robots may or may not obey it.",
                        raw.split(['#', ':']).next().unwrap_or_default().trim()
                    ),
                ),
                _ => problem(
                    number,
                    format!(
                        "`{}` is not a line robots know (`User-agent`, `Allow`, `Disallow`, `Sitemap`). They skip it.",
                        raw.split(['#', ':']).next().unwrap_or_default().trim()
                    ),
                ),
            }
        }
        if long {
            problem(0, "The file is longer than 500 KB. Robots may stop reading there, and so does this check.".into());
        }
        if more > 0 {
            problems.push(Problem { line: 0, text: format!("{more} more lines are not lines of robots.txt.") });
        }
        robots.problems = problems;
        robots
    }

    /// The rules a robot obeys, by the name it looks for itself under: those of every group that
    /// names it, else those of every group for all robots. The second part says which it was:
    /// the robot's own name, `*`, or `None` when no group is for it.
    pub fn rules_for(&self, robot: &str) -> (Vec<&Rule>, Option<&'static str>) {
        let name = robot.to_ascii_lowercase();
        let of = |wanted: &str| -> Vec<&Rule> {
            let named = self.groups.iter().filter(|group| group.agents.iter().any(|agent| agent == wanted));
            named.flat_map(|group| group.rules.iter()).collect()
        };
        let names = |wanted: &str| self.groups.iter().any(|group| group.agents.iter().any(|agent| agent == wanted));
        if names(&name) {
            (of(&name), Some("own"))
        } else if names("*") {
            (of("*"), Some("*"))
        } else {
            (Vec::new(), None)
        }
    }

    /// Whether a robot may ask for an address. `path` is the address from the site's own top,
    /// with what follows the question mark: `/tea?size=2`.
    pub fn allows(&self, robot: &str, path: &str) -> Verdict {
        // The file itself may always be asked for, or no robot could learn what it says.
        if self.standing == Standing::Unreachable && path != "/robots.txt" {
            return Verdict { allowed: false, rule: None };
        }
        if path == "/robots.txt" {
            return Verdict { allowed: true, rule: None };
        }
        let asked = normal(path, true);
        let (rules, _) = self.rules_for(robot);
        let mut best: Option<(&Rule, usize)> = None;
        for rule in rules {
            let pattern = normal(&rule.pattern, false);
            if !matches(&pattern, &asked) {
                continue;
            }
            // The longest rule decides; of two as long, the one that allows.
            let wins = match best {
                None => true,
                Some((held, length)) => {
                    pattern.len() > length || (pattern.len() == length && rule.allow && !held.allow)
                }
            };
            if wins {
                best = Some((rule, pattern.len()));
            }
        }
        Verdict { allowed: best.is_none_or(|(rule, _)| rule.allow), rule: best.map(|(rule, _)| rule.clone()) }
    }

    /// What a robot is kept from, as the file writes it: the `Disallow` lines of its rules.
    pub fn closed_for(&self, robot: &str) -> Vec<String> {
        let mut closed: Vec<String> = Vec::new();
        for rule in self.rules_for(robot).0.into_iter().filter(|rule| !rule.allow) {
            if !closed.contains(&rule.pattern) {
                closed.push(rule.pattern.clone());
            }
        }
        closed
    }

    /// Whether a robot is kept from the whole site: from its first page, and with no `Allow` that
    /// opens a part of it again.
    pub fn closes_all(&self, robot: &str) -> bool {
        if self.standing == Standing::Unreachable {
            return true;
        }
        let (rules, _) = self.rules_for(robot);
        !self.allows(robot, "/").allowed && !rules.iter().any(|rule| rule.allow)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The example of the standard itself (RFC 9309, 5.1).
    const SIMPLE: &str = "User-Agent: *
Disallow: *.gif$
Disallow: /example/
Allow: /publications/

User-Agent: foobot
Disallow:/
Allow:/example/page.html
Allow:/example/allowed.gif

User-Agent: barbot
User-Agent: bazbot
Disallow: /example/page.html

User-Agent: quxbot

EOF
";

    fn allowed(robots: &Robots, robot: &str, path: &str) -> bool {
        robots.allows(robot, path).allowed
    }

    #[test]
    fn the_simple_example_of_the_standard_is_read_as_the_standard_says() {
        let robots = Robots::parse(SIMPLE);
        let groups: Vec<(Vec<&str>, usize)> = robots
            .groups
            .iter()
            .map(|group| (group.agents.iter().map(String::as_str).collect(), group.rules.len()))
            .collect();
        assert_eq!(
            groups,
            [(vec!["*"], 3), (vec!["foobot"], 3), (vec!["barbot", "bazbot"], 1), (vec!["quxbot"], 0)],
            "two names in a row share one group"
        );
        assert_eq!(
            robots.problems,
            [Problem {
                line: 17,
                text: "`EOF` has no colon, so it is not a line of robots.txt. Robots skip it.".into()
            }]
        );

        // foobot: everything is closed but the two addresses that are opened by name.
        assert!(!allowed(&robots, "foobot", "/"));
        assert!(allowed(&robots, "foobot", "/example/page.html"));
        assert!(allowed(&robots, "foobot", "/example/allowed.gif"));
        assert!(!allowed(&robots, "foobot", "/example/other.gif"));
        // barbot and bazbot: one page.
        for robot in ["barbot", "BazBot"] {
            assert!(!allowed(&robots, robot, "/example/page.html"), "{robot}");
            assert!(allowed(&robots, robot, "/example/allowed.gif"), "{robot}: the group for all is not theirs");
        }
        // quxbot has a group with no rules: nothing is closed to it, not even what is closed to all.
        assert!(allowed(&robots, "quxbot", "/example/page.html"));
        assert_eq!(robots.rules_for("quxbot").1, Some("own"));
        // Any other robot goes by the group for all.
        assert_eq!(robots.rules_for("otherbot").1, Some("*"));
        assert!(!allowed(&robots, "otherbot", "/pictures/tea.gif"));
        assert!(allowed(&robots, "otherbot", "/pictures/tea.gif?size=2"), "`$` is the end of the address");
        assert!(!allowed(&robots, "otherbot", "/example/page.html"));
        assert!(allowed(&robots, "otherbot", "/publications/2026"));
        assert!(allowed(&robots, "otherbot", "/anything/else"));
        assert_eq!(robots.closed_for("otherbot"), ["*.gif$", "/example/"]);
    }

    #[test]
    fn the_longest_rule_wins_and_allow_wins_a_tie() {
        // RFC 9309, 5.2.
        let robots =
            Robots::parse("User-Agent: foobot\nAllow: /example/page/\nDisallow: /example/page/disallowed.gif\n");
        assert!(!allowed(&robots, "foobot", "/example/page/disallowed.gif"));
        assert!(allowed(&robots, "foobot", "/example/page/other.gif"));
        let rule = robots.allows("foobot", "/example/page/disallowed.gif").rule.unwrap();
        assert_eq!((rule.line, rule.allow), (3, false), "the line that decided is told");

        let tie = Robots::parse("User-agent: *\nDisallow: /tea\nAllow: /tea\n");
        assert!(allowed(&tie, "anybot", "/tea"), "two rules as long: the one that allows");
        let tie = Robots::parse("User-agent: *\nAllow: /tea\nDisallow: /tea\n");
        assert!(allowed(&tie, "anybot", "/tea"), "whatever order they stand in");
        // A star is one sign of the rule's length, as the octets of the line are counted.
        let stars = Robots::parse("User-agent: *\nAllow: /t*/cups\nDisallow: /tea/green\n");
        assert!(!allowed(&stars, "anybot", "/tea/green/cups"), "`/tea/green` is longer than `/t*/cups`");
        let stars = Robots::parse("User-agent: *\nAllow: /tea/*/cups\nDisallow: /tea/green\n");
        assert!(allowed(&stars, "anybot", "/tea/green/cups"));
    }

    #[test]
    fn the_special_signs_of_a_rule_are_those_of_the_standard() {
        // The table of RFC 9309, 2.2.3.
        let robots = Robots::parse(
            "User-agent: *\nDisallow: /this/path/exactly$\nDisallow: /that/*/exactly\nDisallow: /path/file-with-a-%2A.html\nDisallow: /path/foo-%24\n# Disallow: /commented\n",
        );
        assert!(!allowed(&robots, "bot", "/this/path/exactly"));
        assert!(allowed(&robots, "bot", "/this/path/exactly/and/more"));
        assert!(!allowed(&robots, "bot", "/that/any/thing/exactly"));
        assert!(!allowed(&robots, "bot", "/that/x/exactly/and/more"), "without `$` a rule matches what begins so");
        assert!(allowed(&robots, "bot", "/that/exactly"));
        assert!(!allowed(&robots, "bot", "/path/file-with-a-*.html"), "a star of the address itself is written %2A");
        assert!(allowed(&robots, "bot", "/path/file-with-a-b.html"));
        assert!(!allowed(&robots, "bot", "/path/foo-$"));
        assert!(allowed(&robots, "bot", "/commented"));
    }

    #[test]
    fn an_address_is_compared_whatever_way_its_signs_are_written() {
        // The examples of RFC 9309, 2.2.2.
        let robots = Robots::parse(
            "User-agent: *\nDisallow: /foo/bar?baz=quz\nDisallow: /foo/bar/ツ\nDisallow: /foo/bar/%62%61%7A\nDisallow: /a%2fb\n",
        );
        assert!(!allowed(&robots, "bot", "/foo/bar?baz=quz"));
        assert!(!allowed(&robots, "bot", "/foo/bar/%E3%83%84"), "a sign outside ASCII is compared as its bytes");
        assert!(!allowed(&robots, "bot", "/foo/bar/ツ"));
        assert!(!allowed(&robots, "bot", "/foo/bar/baz"), "a plain letter written as %62 is the letter");
        assert!(!allowed(&robots, "bot", "/a%2Fb"), "the letters of %2f may be large or small");
        assert!(allowed(&robots, "bot", "/a/b"), "but a slash written as %2F is not a slash");
        assert!(allowed(&robots, "bot", "/Foo/bar/baz"), "an address is compared letter for letter");
    }

    #[test]
    fn a_robot_obeys_all_the_groups_that_name_it_and_only_then_the_groups_for_all() {
        let robots = Robots::parse(
            "user-agent: GoogleBot/2.1\ndisallow: /a\n\nUser-agent: *\nDisallow: /shared\n\nUSER-AGENT: googlebot\nDisallow: /b\n\nUser-agent: *\nDisallow: /every\n",
        );
        assert!(!allowed(&robots, "Googlebot", "/a") && !allowed(&robots, "Googlebot", "/b"));
        assert!(allowed(&robots, "Googlebot", "/shared"), "a robot that is named does not go by the group for all");
        assert!(!allowed(&robots, "Bingbot", "/shared") && !allowed(&robots, "Bingbot", "/every"));
        assert!(allowed(&robots, "Googlebot-News", "/a"), "a longer name is another robot");
        assert_eq!(robots.closed_for("googlebot"), ["/a", "/b"]);
        assert!(allowed(&robots, "Bingbot", "/robots.txt"), "the file itself may always be asked for");

        // With no group for a robot and none for all, nothing is closed.
        let narrow = Robots::parse("User-agent: foobot\nDisallow: /\n");
        assert!(allowed(&narrow, "barbot", "/anything"));
        assert_eq!(narrow.rules_for("barbot"), (Vec::new(), None));
        assert!(narrow.closes_all("foobot") && !narrow.closes_all("barbot"));
        // A site closed but for one corner is not closed whole.
        let corner = Robots::parse("User-agent: *\nDisallow: /\nAllow: /public/\n");
        assert!(!corner.closes_all("anybot") && !allowed(&corner, "anybot", "/"));
    }

    #[test]
    fn a_file_that_is_not_there_closes_nothing_and_a_server_that_fails_closes_everything() {
        let missing = Robots::missing();
        assert!(allowed(&missing, "Googlebot", "/anything") && !missing.closes_all("Googlebot"));
        let failed = Robots::unreachable();
        assert!(!allowed(&failed, "Googlebot", "/") && failed.closes_all("Googlebot"));
        assert!(allowed(&failed, "Googlebot", "/robots.txt"));
        let empty = Robots::parse("");
        assert!(allowed(&empty, "Googlebot", "/") && empty.problems.is_empty());
    }

    #[test]
    fn what_robots_skip_is_listed_with_its_line() {
        let robots = Robots::parse(
            "\u{feff}Disallow: /early\nUser-agent: *\nDisalow: /typo\nDisallow: private\nCrawl-delay: 10\nDisallow:\nSitemap: https://shop.example/sitemap.xml # the map\nSitemap:\nUser-agent:\nnonsense\n",
        );
        let said: Vec<(u32, &str)> =
            robots.problems.iter().map(|problem| (problem.line, problem.text.as_str())).collect();
        assert_eq!(
            said,
            [
                (1, "`Disallow: /early` stands before any `User-agent` line, so it is for no robot."),
                (
                    3,
                    "`Disalow` is not a line robots know (`User-agent`, `Allow`, `Disallow`, `Sitemap`). They skip it."
                ),
                (
                    4,
                    "`Disallow: private` does not begin with `/`. An address is matched from its first `/`, so this rule matches nothing."
                ),
                (
                    5,
                    "`Crawl-delay` is not part of the standard: Google ignores it, and other robots may or may not obey it."
                ),
                (8, "`Sitemap:` names no address."),
                (9, "`User-agent:` names no robot. Robots skip it."),
                (10, "`nonsense` has no colon, so it is not a line of robots.txt. Robots skip it."),
            ]
        );
        assert_eq!(robots.sitemaps, [("https://shop.example/sitemap.xml".to_string(), 7)]);
        assert!(
            allowed(&robots, "bot", "/early")
                && allowed(&robots, "bot", "/typo")
                && allowed(&robots, "bot", "/private")
        );
        // A line that is not of the standard between a name and its rules does not part them.
        let apart = Robots::parse("User-agent: a\nSitemap: /map.xml\nCrawl-delay: 2\nUser-agent: b\nDisallow: /x\n");
        assert!(!allowed(&apart, "a", "/x") && !allowed(&apart, "b", "/x"));

        // A page of HTML sent as robots.txt is a long list of such lines: it is cut, and counted.
        let page = "<div>\n".repeat(60);
        let robots = Robots::parse(&page);
        assert_eq!(robots.problems.len(), MOST_PROBLEMS + 1);
        assert_eq!(robots.problems.last().unwrap().text, "20 more lines are not lines of robots.txt.");
    }
}
