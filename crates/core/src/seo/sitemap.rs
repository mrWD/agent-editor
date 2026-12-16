//! A site's sitemap, read by the protocol robots read it by.
//!
//! A sitemap is the site's own list of the addresses it wants found: a file
//! of XML that is either a list of addresses (`<urlset>`), each with the day
//! it last changed, or a list of other sitemaps (`<sitemapindex>`). The
//! protocol is the one of sitemaps.org: at most 50,000 addresses and 50 MB in
//! one file, every address whole (with `https://` and the host), a day written
//! the way W3C writes one.
//!
//! A file that is not XML, or is XML of some other kind, is no sitemap to a
//! robot: that is told with the line and the column where the reading broke.
//! What is wrong inside a sitemap that can be read is listed line by line.
//! A sitemap packed with gzip is not unpacked here.

use quick_xml::Reader;
use quick_xml::events::Event;
use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

/// The most addresses the protocol allows in one file.
pub const MOST_ADDRESSES: usize = 50_000;
/// The longest file the protocol allows, unpacked.
pub const MAX_BYTES: usize = 50 * 1024 * 1024;
/// The longest address the protocol allows.
const MAX_ADDRESS: usize = 2048;
/// How many problems of one kind are listed for one file; the rest are counted.
const MOST_ALIKE: usize = 20;

/// A day of the calendar, to tell a day that has not come yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Day(i64);

impl Day {
    /// The day `year-month-day` is, counted from the first of January 1970.
    pub fn of(year: i64, month: u32, day: u32) -> Day {
        // The count of days of the civil calendar, by the method of Howard Hinnant.
        let year = if month <= 2 { year - 1 } else { year };
        let era = year.div_euclid(400);
        let of_era = year.rem_euclid(400);
        let month = i64::from(month);
        let of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + i64::from(day) - 1;
        let day_of_era = of_era * 365 + of_era / 4 - of_era / 100 + of_year;
        Day(era * 146_097 + day_of_era - 719_468)
    }

    /// Today, by the clock of this computer, in universal time.
    pub fn today() -> Day {
        let seconds = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs());
        Day((seconds / 86_400) as i64)
    }

    /// The day after this one.
    pub fn next(self) -> Day {
        Day(self.0 + 1)
    }

    /// Reads a day as W3C writes one, which is what `lastmod` takes: `2026`, `2026-05`,
    /// `2026-05-01`, or a day with a time and a zone after `T`. `None` for anything else.
    pub fn read(text: &str) -> Option<Day> {
        let (date, time) = match text.split_once('T') {
            Some((date, time)) => (date, Some(time)),
            None => (text, None),
        };
        let digits = |part: &str, length: usize| -> Option<u32> {
            (part.len() == length && part.bytes().all(|byte| byte.is_ascii_digit()))
                .then(|| part.parse().ok())
                .flatten()
        };
        let mut parts = date.split('-');
        let year = digits(parts.next()?, 4)?;
        let month = parts.next().map(|part| digits(part, 2));
        let day = parts.next().map(|part| digits(part, 2));
        if parts.next().is_some() {
            return None;
        }
        let (month, day) = match (month, day) {
            (None, _) => (1, 1),
            (Some(month), None) => (month?, 1),
            (Some(month), Some(day)) => (month?, day?),
        };
        let long = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        if !(1..=12).contains(&month) || day == 0 || day > long[month as usize - 1] {
            return None;
        }
        if let Some(time) = time {
            // A time stands only after a whole day, and says its zone.
            let zone_at = time.find(['Z', '+', '-'])?;
            let (clock, zone) = time.split_at(zone_at);
            let clock_parts: Vec<&str> = clock.split(':').collect();
            let whole = date.len() == 10 && (2..=3).contains(&clock_parts.len());
            let hours = digits(clock_parts.first()?, 2)?;
            let minutes = digits(clock_parts.get(1)?, 2)?;
            let seconds_right = clock_parts.get(2).is_none_or(|seconds| {
                let (whole, part) = seconds.split_once('.').unwrap_or((seconds, "0"));
                digits(whole, 2).is_some_and(|whole| whole < 61)
                    && !part.is_empty()
                    && part.bytes().all(|byte| byte.is_ascii_digit())
            });
            let zone_right = zone == "Z" || {
                let mut parts = zone[1..].split(':');
                let ok =
                    |part: Option<&str>, most: u32| part.and_then(|part| digits(part, 2)).is_some_and(|n| n <= most);
                ok(parts.next(), 23) && ok(parts.next(), 59) && parts.next().is_none()
            };
            if !whole || hours > 23 || minutes > 59 || !seconds_right || !zone_right {
                return None;
            }
        }
        Some(Day::of(i64::from(year), month, day))
    }
}

/// One address of a sitemap, or one sitemap of an index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub loc: String,
    /// The day it last changed, as written.
    pub lastmod: Option<String>,
    /// The line its `<loc>` stands on.
    pub line: u32,
}

/// Something wrong in a sitemap, with where it stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    /// Which rule it is, such as "lastmod.future".
    pub kind: &'static str,
    pub line: u32,
    /// `0` when only the line is known.
    pub column: u32,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// A list of addresses.
    Urls,
    /// A list of other sitemaps.
    Index,
}

/// A sitemap that could be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sitemap {
    pub kind: Kind,
    /// Its addresses, up to as many as the protocol allows.
    pub entries: Vec<Entry>,
    /// How many it has, with those past what the protocol allows.
    pub all: usize,
    pub problems: Vec<Problem>,
}

/// The line and the column of a place in a text, both counted from 1.
fn where_is(text: &str, at: u64) -> (u32, u32) {
    let before = &text.as_bytes()[..(at as usize).min(text.len())];
    let line = before.iter().filter(|byte| **byte == b'\n').count() as u32 + 1;
    let start = before.iter().rposition(|byte| *byte == b'\n').map_or(0, |found| found + 1);
    (line, String::from_utf8_lossy(&before[start..]).chars().count() as u32 + 1)
}

/// An entry of a sitemap while it is being read: its address with the line that is on, the day
/// it gives, and the line it began on.
struct Reading {
    loc: Option<(String, u32)>,
    lastmod: Option<String>,
    begun: u32,
}

/// Counts lines as the reading goes forward, so that a long file is gone through once and not
/// once for each of its addresses.
struct Lines<'a> {
    text: &'a [u8],
    at: usize,
    line: u32,
}

impl Lines<'_> {
    /// The line a place stands on. Places are asked in the order they stand in the file.
    fn of(&mut self, at: u64) -> u32 {
        let to = (at as usize).min(self.text.len());
        if to > self.at {
            self.line += self.text[self.at..to].iter().filter(|byte| **byte == b'\n').count() as u32;
            self.at = to;
        }
        self.line
    }
}

fn broken(text: &str, at: u64, said: String) -> Problem {
    let (line, column) = where_is(text, at);
    Problem { kind: "xml", line, column, text: said }
}

/// Reads a sitemap. `today` is the day `lastmod` is held against. An error is a file no robot
/// can read as a sitemap, with where the reading broke.
pub fn parse(text: &str, today: Day) -> Result<Sitemap, Problem> {
    let text = text.trim_start_matches('\u{feff}');
    let mut reader = Reader::from_str(text);
    let mut kind: Option<Kind> = None;
    // The names of the elements that are open, outermost first.
    let mut open: Vec<String> = Vec::new();
    let mut entries: Vec<Entry> = Vec::new();
    let mut all = 0usize;
    let mut problems: Vec<Problem> = Vec::new();
    // The entry being read, and the text of the element it is in.
    let mut entry: Option<Reading> = None;
    let mut said = String::new();
    let mut ended = false;
    let mut lines = Lines { text: text.as_bytes(), at: 0, line: 1 };

    loop {
        let started_at = reader.buffer_position();
        let event = match reader.read_event() {
            Ok(event) => event,
            Err(why) => {
                return Err(broken(
                    text,
                    reader.error_position(),
                    format!("The file is not XML a robot can read: {why}."),
                ));
            }
        };
        match event {
            Event::Eof => break,
            Event::Start(start) | Event::Empty(start) if ended => {
                let name = start.local_name().as_ref().to_string();
                return Err(broken(
                    text,
                    started_at,
                    format!("`<{name}>` stands after the end of the sitemap. A file of XML has one outermost element."),
                ));
            }
            Event::Start(start) => {
                let name = start.local_name().as_ref().to_ascii_lowercase();
                if open.is_empty() {
                    kind = match name.as_str() {
                        "urlset" => Some(Kind::Urls),
                        "sitemapindex" => Some(Kind::Index),
                        _ => {
                            return Err(broken(
                                text,
                                started_at,
                                format!(
                                    "The file is XML, but not a sitemap: its outermost element is `<{name}>`, not `<urlset>` or `<sitemapindex>`."
                                ),
                            ));
                        }
                    };
                }
                let item = if kind == Some(Kind::Index) { "sitemap" } else { "url" };
                if open.len() == 1 && name == item {
                    entry = Some(Reading { loc: None, lastmod: None, begun: lines.of(started_at) });
                }
                said.clear();
                open.push(name);
            }
            Event::Empty(start) if open.is_empty() => {
                let name = start.local_name().as_ref().to_ascii_lowercase();
                if !matches!(name.as_str(), "urlset" | "sitemapindex") {
                    return Err(broken(
                        text,
                        started_at,
                        format!(
                            "The file is XML, but not a sitemap: its outermost element is `<{name}>`, not `<urlset>` or `<sitemapindex>`."
                        ),
                    ));
                }
                kind = Some(if name == "urlset" { Kind::Urls } else { Kind::Index });
                ended = true;
            }
            Event::Empty(_) => {}
            Event::Text(part) => said.push_str(&part.xml10_content()),
            Event::CData(part) => said.push_str(&part.xml10_content()),
            Event::GeneralRef(named) => {
                let sign = match named.resolve_char_ref() {
                    Ok(Some(sign)) => Some(sign),
                    Ok(None) => match named.xml10_content().as_ref() {
                        "amp" => Some('&'),
                        "lt" => Some('<'),
                        "gt" => Some('>'),
                        "quot" => Some('"'),
                        "apos" => Some('\''),
                        _ => None,
                    },
                    Err(_) => None,
                };
                match sign {
                    Some(sign) => said.push(sign),
                    None => {
                        return Err(broken(
                            text,
                            started_at,
                            format!(
                                "`&{};` is not a sign XML knows. In an address, `&` is written `&amp;`.",
                                named.xml10_content()
                            ),
                        ));
                    }
                }
            }
            Event::End(_) => {
                let name = open.pop().unwrap_or_default();
                let value = said.trim().to_string();
                said.clear();
                let line = lines.of(started_at);
                match (open.len(), name.as_str(), entry.as_mut()) {
                    (2, "loc", Some(reading)) => reading.loc = Some((value, line)),
                    (2, "lastmod", Some(reading)) => reading.lastmod = Some(value),
                    (1, _, Some(_)) => {
                        let Reading { loc, lastmod, begun } = entry.take().expect("an entry is open");
                        all += 1;
                        match loc.filter(|(loc, _)| !loc.is_empty()) {
                            Some((loc, line)) if entries.len() < MOST_ADDRESSES => {
                                entries.push(Entry { loc, lastmod, line })
                            }
                            Some(_) => {}
                            None => problems.push(Problem {
                                kind: "loc.missing",
                                line: begun,
                                column: 0,
                                text: format!("A `<{name}>` has no address (`<loc>`). Robots skip it."),
                            }),
                        }
                    }
                    (0, _, _) => ended = true,
                    _ => {}
                }
            }
            // The declaration, comments and what stands for the makers of the file say nothing of the addresses.
            Event::Decl(_) | Event::Comment(_) | Event::PI(_) | Event::DocType(_) => {}
        }
    }
    if let Some(name) = open.last() {
        return Err(broken(
            text,
            text.len() as u64,
            format!("The file ends inside `<{name}>`: it was cut short, or a closing tag is missing."),
        ));
    }
    let Some(kind) = kind else {
        return Err(Problem {
            kind: "xml",
            line: 1,
            column: 1,
            text: "The file is empty: it has no `<urlset>` and no `<sitemapindex>`.".into(),
        });
    };

    if text.len() > MAX_BYTES {
        let text = format!(
            "The file is {} MB long. The protocol allows 50 MB in one sitemap; robots may drop the rest.",
            text.len() / (1024 * 1024)
        );
        problems.push(Problem { kind: "size", line: 0, column: 0, text });
    }
    if all > MOST_ADDRESSES {
        let text = format!(
            "The file lists {all} addresses. The protocol allows 50,000 in one sitemap; a robot may drop the file or the rest of it. Split it, and list the parts in a sitemap index."
        );
        problems.push(Problem { kind: "count", line: 0, column: 0, text });
    }
    judge_entries(&entries, today, &mut problems);
    Ok(Sitemap { kind, entries, all, problems })
}

/// What is wrong with the addresses and the days of a sitemap, one by one, each kind up to a count.
fn judge_entries(entries: &[Entry], today: Day, problems: &mut Vec<Problem>) {
    let mut counts: [(&'static str, usize); 4] =
        [("loc.form", 0), ("loc.long", 0), ("lastmod.form", 0), ("lastmod.future", 0)];
    let mut add = |kind: &'static str, line: u32, text: String, problems: &mut Vec<Problem>| {
        let count = &mut counts.iter_mut().find(|(known, _)| *known == kind).expect("a kind that is counted").1;
        *count += 1;
        if *count <= MOST_ALIKE {
            problems.push(Problem { kind, line, column: 0, text });
        }
    };
    for entry in entries {
        let whole = url::Url::parse(&entry.loc)
            .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some());
        if !whole {
            let text = format!(
                "`{}` is not a whole address. A sitemap names each address with `https://` and the host; robots skip one that is not.",
                short(&entry.loc)
            );
            add("loc.form", entry.line, text, problems);
        } else if entry.loc.len() > MAX_ADDRESS {
            let text = format!("An address is {} characters long. The protocol allows 2,048.", entry.loc.len());
            add("loc.long", entry.line, text, problems);
        }
        let Some(lastmod) = entry.lastmod.as_deref().filter(|lastmod| !lastmod.is_empty()) else { continue };
        match Day::read(lastmod) {
            None => {
                let text = format!(
                    "`<lastmod>{}</lastmod>` of `{}` is not a day robots can read. It is written as `2026-05-01` or `2026-05-01T12:30:00+00:00`.",
                    short(lastmod),
                    short(&entry.loc)
                );
                add("lastmod.form", entry.line, text, problems);
            }
            // A day of slack: the site may be written in a time zone where it is tomorrow already.
            Some(day) if day > today.next() => {
                let text = format!(
                    "`{}` is said to have last changed on {lastmod}, a day that has not come yet. Robots stop trusting the days of a sitemap that says such things.",
                    short(&entry.loc)
                );
                add("lastmod.future", entry.line, text, problems);
            }
            Some(_) => {}
        }
    }
    for (kind, count) in counts.into_iter().filter(|(_, count)| *count > MOST_ALIKE) {
        let what = match kind {
            "loc.form" => "addresses are not whole",
            "loc.long" => "addresses are too long",
            "lastmod.form" => "days cannot be read",
            _ => "days have not come yet",
        };
        problems.push(Problem { kind, line: 0, column: 0, text: format!("{} more {what}.", count - MOST_ALIKE) });
    }
}

fn short(text: &str) -> String {
    let cut: String = text.chars().take(120).collect();
    if cut.len() < text.len() { format!("{cut}…") } else { cut }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TODAY: (i64, u32, u32) = (2026, 12, 16);

    fn read(text: &str) -> Result<Sitemap, Problem> {
        parse(text, Day::of(TODAY.0, TODAY.1, TODAY.2))
    }

    fn kinds(sitemap: &Sitemap) -> Vec<(&'static str, u32)> {
        sitemap.problems.iter().map(|problem| (problem.kind, problem.line)).collect()
    }

    #[test]
    fn the_example_of_the_protocol_is_read() {
        // The sample of sitemaps.org, with its escaped address.
        let sitemap = read(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
   <url>
      <loc>http://www.example.com/</loc>
      <lastmod>2005-01-01</lastmod>
      <changefreq>monthly</changefreq>
      <priority>0.8</priority>
   </url>
   <url>
      <loc>http://www.example.com/catalog?item=12&amp;desc=vacation_hawaii</loc>
      <changefreq>weekly</changefreq>
   </url>
   <url>
      <loc><![CDATA[http://www.example.com/catalog?item=73&desc=vacation_new_zealand]]></loc>
      <lastmod>2004-12-23T18:00:15+00:00</lastmod>
   </url>
</urlset>"#,
        )
        .unwrap();
        assert_eq!(sitemap.kind, Kind::Urls);
        let entries: Vec<_> =
            sitemap.entries.iter().map(|entry| (entry.loc.as_str(), entry.lastmod.as_deref(), entry.line)).collect();
        assert_eq!(
            entries,
            [
                ("http://www.example.com/", Some("2005-01-01"), 4),
                ("http://www.example.com/catalog?item=12&desc=vacation_hawaii", None, 10),
                (
                    "http://www.example.com/catalog?item=73&desc=vacation_new_zealand",
                    Some("2004-12-23T18:00:15+00:00"),
                    14
                ),
            ]
        );
        assert_eq!((sitemap.all, sitemap.problems.len()), (3, 0));
    }

    #[test]
    fn an_index_lists_other_sitemaps() {
        let sitemap = read(
            "<sitemapindex xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n<sitemap><loc>https://shop.example/sitemap-tea.xml</loc><lastmod>2026-05-01</lastmod></sitemap>\n<sitemap>\n<loc>\n https://shop.example/sitemap-cups.xml\n</loc></sitemap>\n</sitemapindex>",
        )
        .unwrap();
        assert_eq!(sitemap.kind, Kind::Index);
        let locs: Vec<_> = sitemap.entries.iter().map(|entry| entry.loc.as_str()).collect();
        assert_eq!(locs, ["https://shop.example/sitemap-tea.xml", "https://shop.example/sitemap-cups.xml"]);
        // An element with a prefix is the same element.
        let prefixed = read("<s:urlset xmlns:s=\"http://www.sitemaps.org/schemas/sitemap/0.9\"><s:url><s:loc>https://shop.example/</s:loc></s:url></s:urlset>").unwrap();
        assert_eq!(prefixed.entries.len(), 1);
        assert_eq!(read("<urlset/>").unwrap().entries.len(), 0);
    }

    #[test]
    fn a_file_that_is_no_sitemap_is_told_with_where_the_reading_broke() {
        let said = |text: &str| {
            let problem = read(text).unwrap_err();
            (problem.line, problem.column, problem.text)
        };
        // A closing tag with another name than the one that is open.
        let (line, _, text) = said("<urlset>\n<url>\n<loc>https://shop.example/</loc>\n</urls>\n</urlset>");
        assert_eq!(line, 4, "{text}");
        assert!(text.starts_with("The file is not XML a robot can read:"), "{text}");
        // An `&` of an address that was not written as `&amp;`.
        let (line, column, text) = said("<urlset><url>\n<loc>https://shop.example/tea?a=1&b=2</loc></url></urlset>");
        assert_eq!(line, 2, "{text}");
        assert!(column > 1 && text.contains("not XML a robot can read") || text.contains("&amp;"), "{text}");
        // Cut short.
        let (line, _, text) = said("<urlset>\n<url><loc>https://shop.example/</loc></url>\n");
        assert_eq!(
            (line, text.as_str()),
            (3, "The file ends inside `<urlset>`: it was cut short, or a closing tag is missing.")
        );
        // A page of HTML, as a site that answers every address with its shell sends.
        let (line, column, text) = said("<!doctype html>\n<html><head><title>Shop</title></head></html>");
        assert_eq!((line, column), (2, 1));
        assert_eq!(
            text,
            "The file is XML, but not a sitemap: its outermost element is `<html>`, not `<urlset>` or `<sitemapindex>`."
        );
        assert_eq!(said("").2, "The file is empty: it has no `<urlset>` and no `<sitemapindex>`.");
        let (line, _, text) = said("<urlset></urlset>\n<urlset></urlset>");
        assert_eq!(
            (line, text.as_str()),
            (2, "`<urlset>` stands after the end of the sitemap. A file of XML has one outermost element.")
        );
    }

    #[test]
    fn what_is_wrong_inside_a_sitemap_is_listed_by_line() {
        let sitemap = read(
            "<urlset>\n<url><loc>/tea</loc></url>\n<url><lastmod>2026-01-01</lastmod></url>\n<url><loc>https://shop.example/a</loc><lastmod>2027-01-01</lastmod></url>\n<url><loc>https://shop.example/b</loc><lastmod>01.05.2026</lastmod></url>\n<url><loc>https://shop.example/c</loc><lastmod>2026-12-17</lastmod></url>\n<url><loc>https://shop.example/d</loc><lastmod>2026-12-18T00:30:00+09:00</lastmod></url>\n</urlset>",
        )
        .unwrap();
        assert_eq!(
            kinds(&sitemap),
            [("loc.missing", 3), ("loc.form", 2), ("lastmod.future", 4), ("lastmod.form", 5), ("lastmod.future", 7)],
            "tomorrow is not the future: the site may be written where it is tomorrow already"
        );
        assert_eq!(sitemap.all, 6);
        assert_eq!(sitemap.entries.len(), 5, "the one without an address is not kept");
        assert_eq!(
            sitemap.problems[2].text,
            "`https://shop.example/a` is said to have last changed on 2027-01-01, a day that has not come yet. Robots stop trusting the days of a sitemap that says such things."
        );
    }

    #[test]
    fn more_addresses_than_the_protocol_allows_are_counted_and_not_kept() {
        let mut text = String::from("<urlset>");
        for n in 0..MOST_ADDRESSES + 2 {
            text.push_str(&format!("<url><loc>https://shop.example/{n}</loc></url>\n"));
        }
        text.push_str("</urlset>");
        let sitemap = read(&text).unwrap();
        assert_eq!((sitemap.all, sitemap.entries.len()), (50_002, 50_000));
        assert_eq!(kinds(&sitemap), [("count", 0)]);
        assert!(
            sitemap.problems[0]
                .text
                .starts_with("The file lists 50002 addresses. The protocol allows 50,000 in one sitemap")
        );

        // A long list of the same mistake is cut and counted.
        let mut text = String::from("<urlset>");
        for n in 0..MOST_ALIKE + 3 {
            text.push_str(&format!("<url><loc>/{n}</loc></url>"));
        }
        text.push_str("</urlset>");
        let sitemap = read(&text).unwrap();
        assert_eq!(sitemap.problems.len(), MOST_ALIKE + 1);
        assert_eq!(sitemap.problems.last().unwrap().text, "3 more addresses are not whole.");
    }

    #[test]
    fn a_day_is_read_the_way_w3c_writes_one() {
        let day = |text: &str| Day::read(text);
        assert_eq!(day("1970-01-01"), Some(Day(0)));
        assert_eq!(day("2026-12-16"), Some(Day::of(2026, 12, 16)));
        assert_eq!(day("2026"), Some(Day::of(2026, 1, 1)));
        assert_eq!(day("2026-05"), Some(Day::of(2026, 5, 1)));
        assert_eq!(day("2024-02-29T23:59:59.25Z"), Some(Day::of(2024, 2, 29)));
        assert_eq!(day("2026-05-01T12:30+02:00"), Some(Day::of(2026, 5, 1)));
        assert!(Day::of(2026, 12, 17) > Day::of(2026, 12, 16) && Day::of(2026, 12, 16).next() == Day::of(2026, 12, 17));
        assert_eq!(Day::of(2000, 3, 1).0 - Day::of(2000, 2, 28).0, 2, "2000 had a 29th of February");
        for wrong in [
            "",
            "yesterday",
            "26-05-01",
            "2026-13-01",
            "2026-05-32",
            "2026-5-1",
            "2026-05-01T12:30",
            "2026-05T12:30Z",
            "2026-05-01T25:00Z",
            "2026-05-01 12:30",
            "2026-05-01-02",
        ] {
            assert_eq!(day(wrong), None, "{wrong:?}");
        }
        assert!(Day::today() > Day::of(2026, 1, 1));
    }
}
