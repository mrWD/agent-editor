//! The usual reasons a page is slow or moves, read off one load of it: its document and the
//! requests it made.
//!
//! Each is a thing the page does that is known to cost time or to move what is on the screen,
//! not a measurement of how much it cost here. The numbers beside them say how heavy the
//! things are; the measured times are what tell whether it matters.

use super::{Kind, Loaded};
use serde::Serialize;
use std::collections::HashSet;

/// A picture in an older format that weighs less than this is left alone: packed anew it would
/// save a few kilobytes at most.
pub const HEAVY_PICTURE: u64 = 20 * 1024;
/// How many things one cause names. The rest are counted.
const MOST_ITEMS: usize = 12;

/// One thing the page does that slows it down or moves it, with what it does it to.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Cause {
    /// Which rule it is, such as "picture.unsized".
    pub kind: &'static str,
    /// What is wrong and why it costs, in a sentence or two. Names in code marks are shown as code.
    pub text: String,
    pub items: Vec<Item>,
    /// How many more there are than are named.
    pub more: usize,
}

/// One picture, font, script or style sheet a cause is about.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Item {
    /// Its address, without the service's own: `/hero.png`. A font is named by its family too.
    pub name: String,
    /// How the element is found in the page, when the cause is about an element.
    pub selector: Option<String>,
    /// What it weighed on the way, when it was asked for in this load.
    pub bytes: Option<u64>,
    /// Whether the base has it too, once the page was set against the base: "new" or "before".
    pub against: Option<&'static str>,
}

impl Item {
    /// What an item is known by on both sides: the task and the base serve at different addresses.
    pub fn key(&self, kind: &str) -> String {
        format!("{kind} {}", self.name)
    }
}

/// An address as it is shown: the page's own service is left out, another site's stays whole.
pub(super) fn shown(url: &str, origin: &str) -> String {
    match url.strip_prefix(origin) {
        Some(rest) if rest.starts_with('/') => rest.to_string(),
        _ => url.to_string(),
    }
}

/// The address of a request as text to compare with: without what follows a "#".
pub(super) fn plain(url: &str) -> &str {
    url.split('#').next().unwrap_or(url)
}

fn many(count: usize, one: &str, more: &str) -> String {
    format!("{count} {}", if count == 1 { one } else { more })
}

/// "812 KB", "1.4 MB" or "640 bytes".
pub fn weight_words(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} bytes"),
        1024..1_048_576 => format!("{} KB", (bytes as f64 / 1024.0).round().max(1.0)),
        _ => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
    }
}

fn cause(kind: &'static str, text: String, mut items: Vec<Item>) -> Cause {
    // The heaviest first: that is where the time is.
    items.sort_by_key(|item| std::cmp::Reverse(item.bytes));
    let more = items.len().saturating_sub(MOST_ITEMS);
    items.truncate(MOST_ITEMS);
    Cause { kind, text, items, more }
}

/// The origin of the page that was loaded: `http://localhost:5173`.
pub(super) fn origin_of(loaded: &Loaded) -> String {
    let after = loaded.url.find("://").map_or(0, |at| at + 3);
    let end = loaded.url[after..].find('/').map_or(loaded.url.len(), |at| after + at);
    loaded.url[..end].to_string()
}

/// What one load shows of the usual causes, in the order they are shown: what moves the page,
/// what holds up its first paint, then what weighs on the network.
pub fn of(loaded: &Loaded) -> Vec<Cause> {
    let origin = origin_of(loaded);
    let bytes_of = |url: &str| {
        loaded.requests.iter().find(|request| plain(&request.url) == plain(url)).map(|request| request.bytes)
    };
    let mut found = Vec::new();

    // Pictures the page keeps no room for.
    let unsized_: Vec<Item> = loaded
        .pictures
        .iter()
        .filter(|picture| !picture.room && !picture.apart)
        .map(|picture| Item {
            name: shown(&picture.url, &origin),
            selector: Some(picture.selector.clone()),
            bytes: bytes_of(&picture.url),
            against: None,
        })
        .collect();
    if !unsized_.is_empty() {
        let text = format!(
            "{} no `width` and `height`, so the page keeps no room for {} and what stands below moves when {}.",
            if unsized_.len() == 1 { "A picture has".to_string() } else { format!("{} pictures have", unsized_.len()) },
            if unsized_.len() == 1 { "it" } else { "them" },
            if unsized_.len() == 1 { "it comes" } else { "they come" },
        );
        found.push(cause("picture.unsized", text, unsized_));
    }

    // What the browser waited for before it drew anything.
    let waited = |kind: Kind| -> Vec<Item> {
        let mut seen = HashSet::new();
        loaded
            .blocking
            .iter()
            .filter_map(|url| loaded.requests.iter().find(|request| plain(&request.url) == plain(url)))
            .filter(|request| request.kind == kind && seen.insert(plain(&request.url)))
            .map(|request| Item {
                name: shown(&request.url, &origin),
                selector: None,
                bytes: Some(request.bytes),
                against: None,
            })
            .collect()
    };
    let scripts = waited(Kind::Script);
    if !scripts.is_empty() {
        let weight: u64 = scripts.iter().filter_map(|item| item.bytes).sum();
        let text = format!(
            "Nothing is drawn until {} ({}) {} come and run. With `defer` or `async` the page is drawn first.",
            many(scripts.len(), "script", "scripts"),
            weight_words(weight),
            if scripts.len() == 1 { "has" } else { "have" },
        );
        found.push(cause("blocking.script", text, scripts));
    }
    let styles = waited(Kind::Style);
    if !styles.is_empty() {
        let weight: u64 = styles.iter().filter_map(|item| item.bytes).sum();
        let text = format!(
            "Nothing is drawn until {} ({}) {} come. What the first screen does not need can be loaded after it.",
            many(styles.len(), "style sheet", "style sheets"),
            weight_words(weight),
            if styles.len() == 1 { "has" } else { "have" },
        );
        found.push(cause("blocking.style", text, styles));
    }

    // Fonts that hide the text until they have come.
    let mut hidden: Vec<Item> = Vec::new();
    for face in loaded.fonts.iter().filter(|face| matches!(face.display.as_str(), "" | "auto")) {
        // Only a font this page really asked for: one that is declared and never used costs nothing.
        let asked = loaded.requests.iter().find(|request| {
            request.kind == Kind::Font && face.urls.iter().any(|url| plain(url) == plain(&request.url))
        });
        if let Some(request) = asked {
            let name = format!("{} ({})", face.family, shown(&request.url, &origin));
            if !hidden.iter().any(|item| item.name == name) {
                hidden.push(Item { name, selector: None, bytes: Some(request.bytes), against: None });
            }
        }
    }
    if !hidden.is_empty() {
        let text = format!(
            "{} no `font-display`, so the text set in {} is not shown until the font has come. With `font-display: swap` it is shown at once in another font.",
            if hidden.len() == 1 { "A font has".to_string() } else { format!("{} fonts have", hidden.len()) },
            if hidden.len() == 1 { "it" } else { "them" },
        );
        found.push(cause("font.display", text, hidden));
    }

    // Pictures nobody sees yet, loaded with the page.
    let eager: Vec<Item> = loaded
        .pictures
        .iter()
        .filter(|picture| picture.top >= loaded.viewport.height && loaded.viewport.height > 0.0 && !picture.lazy)
        .filter_map(|picture| {
            // Only one that was really asked for: a picture written into the page costs no request.
            let bytes = bytes_of(&picture.url)?;
            Some(Item {
                name: shown(&picture.url, &origin),
                selector: Some(picture.selector.clone()),
                bytes: Some(bytes),
                against: None,
            })
        })
        .collect();
    if !eager.is_empty() {
        let weight: u64 = eager.iter().filter_map(|item| item.bytes).sum();
        let text = format!(
            "{} below the first screen {} loaded with the page ({}). With `loading=\"lazy\"` {} for until somebody scrolls there.",
            many(eager.len(), "picture", "pictures"),
            if eager.len() == 1 { "is" } else { "are" },
            weight_words(weight),
            if eager.len() == 1 { "it is not asked" } else { "they are not asked" },
        );
        found.push(cause("picture.eager", text, eager));
    }

    // Heavy pictures in the formats of twenty years ago.
    let mut seen = HashSet::new();
    let old: Vec<Item> = loaded
        .requests
        .iter()
        .filter(|request| request.kind == Kind::Picture && request.bytes >= HEAVY_PICTURE)
        .filter(|request| {
            let mime = request.mime.to_ascii_lowercase();
            matches!(mime.as_str(), "image/jpeg" | "image/jpg" | "image/png" | "image/gif" | "image/bmp")
        })
        .filter(|request| seen.insert(plain(&request.url)))
        .map(|request| {
            let selector = loaded.pictures.iter().find(|picture| plain(&picture.url) == plain(&request.url));
            Item {
                name: shown(&request.url, &origin),
                selector: selector.map(|picture| picture.selector.clone()),
                bytes: Some(request.bytes),
                against: None,
            }
        })
        .collect();
    if !old.is_empty() {
        let weight: u64 = old.iter().filter_map(|item| item.bytes).sum();
        let text = format!(
            "{} of {} or more {} a JPEG, a PNG or a GIF ({} together). The same picture as WebP or AVIF weighs less.",
            many(old.len(), "picture", "pictures"),
            weight_words(HEAVY_PICTURE),
            if old.len() == 1 { "is" } else { "are" },
            weight_words(weight),
        );
        found.push(cause("picture.format", text, old));
    }
    found
}

/// Marks what the task's page has as new with the task or as it was before, and gives what the
/// base has and the task has not: the same causes, with only the things the task mended.
pub fn set_against(task: &mut [Cause], base: &[Cause]) -> Vec<Cause> {
    let keys = |causes: &[Cause]| -> HashSet<String> {
        causes.iter().flat_map(|cause| cause.items.iter().map(|item| item.key(cause.kind))).collect()
    };
    let (theirs, mine) = (keys(base), keys(task));
    for cause in task.iter_mut() {
        for item in &mut cause.items {
            item.against = Some(if theirs.contains(&item.key(cause.kind)) { "before" } else { "new" });
        }
    }
    base.iter()
        .filter_map(|cause| {
            let gone: Vec<Item> =
                cause.items.iter().filter(|item| !mine.contains(&item.key(cause.kind))).cloned().collect();
            (!gone.is_empty()).then(|| Cause { kind: cause.kind, text: cause.text.clone(), items: gone, more: 0 })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::{Face, Picture, Request, Size};
    use super::*;

    fn request(path: &str, kind: Kind, mime: &str, bytes: u64) -> Request {
        Request {
            url: format!("http://localhost:5173{path}"),
            kind,
            mime: mime.into(),
            bytes,
            status: 200,
            failed: false,
            ..Request::default()
        }
    }

    fn picture(path: &str, selector: &str, top: f64) -> Picture {
        Picture {
            url: format!("http://localhost:5173{path}"),
            selector: selector.into(),
            room: true,
            apart: false,
            lazy: false,
            top,
            width: 480.0,
            height: 300.0,
        }
    }

    fn page() -> Loaded {
        Loaded {
            url: "http://localhost:5173/tea?from=home".into(),
            viewport: Size { width: 412.0, height: 823.0 },
            ..Loaded::default()
        }
    }

    fn kinds(found: &[Cause]) -> Vec<&'static str> {
        found.iter().map(|cause| cause.kind).collect()
    }

    #[test]
    fn a_page_that_does_none_of_it_has_no_causes() {
        let mut loaded = page();
        loaded.requests = vec![request("/tea", Kind::Document, "text/html", 1200)];
        loaded.pictures = vec![picture("/hero.webp", "#hero", 90.0)];
        assert!(of(&loaded).is_empty());
    }

    #[test]
    fn a_picture_the_page_keeps_no_room_for_is_named_unless_it_lies_over_the_page() {
        let mut loaded = page();
        loaded.requests = vec![request("/hero.webp", Kind::Picture, "image/webp", 90_000)];
        loaded.pictures = vec![
            Picture { room: false, ..picture("/hero.webp", "#hero", 90.0) },
            // Laid over the page, it pushes nothing aside when it comes.
            Picture { room: false, apart: true, ..picture("/badge.svg", "#badge", 10.0) },
            picture("/sized.webp", "#sized", 400.0),
        ];
        let found = of(&loaded);
        assert_eq!(kinds(&found), ["picture.unsized"]);
        assert!(found[0].text.starts_with("A picture has no `width` and `height`, so the page keeps no room for it"));
        assert_eq!(found[0].items.len(), 1);
        let item = &found[0].items[0];
        assert_eq!(
            (item.name.as_str(), item.selector.as_deref(), item.bytes),
            ("/hero.webp", Some("#hero"), Some(90_000))
        );

        loaded.pictures.push(Picture { room: false, ..picture("/second.webp", "#second", 500.0) });
        assert!(of(&loaded)[0].text.starts_with("2 pictures have no `width` and `height`"));
    }

    #[test]
    fn what_the_browser_waited_for_before_drawing_is_told_by_kind_with_its_weight() {
        let mut loaded = page();
        loaded.requests = vec![
            request("/site.css", Kind::Style, "text/css", 4096),
            request("/head.js", Kind::Script, "text/javascript", 30_174),
            request("/late.js", Kind::Script, "text/javascript", 9000),
        ];
        // The browser names the address as it asked for it, which may carry a "#" the request has not.
        loaded.blocking = vec![
            "http://localhost:5173/site.css".into(),
            "http://localhost:5173/head.js#v2".into(),
            "http://localhost:5173/gone.js".into(),
        ];
        let found = of(&loaded);
        assert_eq!(kinds(&found), ["blocking.script", "blocking.style"]);
        assert_eq!(
            found[0].text,
            "Nothing is drawn until 1 script (29 KB) has come and run. With `defer` or `async` the page is drawn first."
        );
        assert_eq!(found[0].items[0].name, "/head.js");
        assert!(found[1].text.starts_with("Nothing is drawn until 1 style sheet (4 KB) has come."));
    }

    #[test]
    fn a_font_without_font_display_is_named_only_when_the_page_asked_for_it() {
        let mut loaded = page();
        let face = |family: &str, display: &str, file: &str| Face {
            family: family.into(),
            display: display.into(),
            urls: vec![format!("http://localhost:5173/fonts/{file}")],
        };
        loaded.fonts = vec![
            face("Shop", "", "shop.woff2"),
            face("Shop Bold", "auto", "shop-bold.woff2"),
            face("Swapped", "swap", "swapped.woff2"),
            // Declared and never used on this page: it was not asked for, and costs nothing.
            face("Unused", "", "unused.woff2"),
        ];
        loaded.requests = vec![
            request("/fonts/shop.woff2", Kind::Font, "font/woff2", 22_000),
            request("/fonts/shop-bold.woff2", Kind::Font, "font/woff2", 24_000),
            request("/fonts/swapped.woff2", Kind::Font, "font/woff2", 21_000),
        ];
        let found = of(&loaded);
        assert_eq!(kinds(&found), ["font.display"]);
        assert!(found[0].text.starts_with("2 fonts have no `font-display`, so the text set in them is not shown"));
        let names: Vec<&str> = found[0].items.iter().map(|item| item.name.as_str()).collect();
        assert_eq!(names, ["Shop Bold (/fonts/shop-bold.woff2)", "Shop (/fonts/shop.woff2)"], "the heaviest first");
    }

    #[test]
    fn a_picture_below_the_first_screen_is_named_when_it_was_loaded_with_the_page() {
        let mut loaded = page();
        loaded.requests = vec![
            request("/far.webp", Kind::Picture, "image/webp", 14_812),
            request("/lazy.webp", Kind::Picture, "image/webp", 14_000),
            request("/near.webp", Kind::Picture, "image/webp", 14_000),
        ];
        loaded.pictures = vec![
            picture("/far.webp", "#far", 2164.0),
            Picture { lazy: true, ..picture("/lazy.webp", "#lazy", 2400.0) },
            // On the first screen: it has to come with the page.
            picture("/near.webp", "#near", 822.0),
            // Written into the page itself: no request was made for it.
            Picture { url: "data:image/png;base64,iVBOR".into(), ..picture("", "#inline", 3000.0) },
        ];
        let found = of(&loaded);
        assert_eq!(kinds(&found), ["picture.eager"]);
        assert_eq!(
            found[0].text,
            "1 picture below the first screen is loaded with the page (14 KB). With `loading=\"lazy\"` it is not asked for until somebody scrolls there."
        );
        assert_eq!(found[0].items[0].selector.as_deref(), Some("#far"));
    }

    #[test]
    fn a_heavy_picture_in_an_old_format_is_named_and_a_light_one_is_left_alone() {
        let mut loaded = page();
        loaded.requests = vec![
            request("/hero.png", Kind::Picture, "image/png", 812_000),
            request("/photo.jpg", Kind::Picture, "IMAGE/JPEG", 120_000),
            request("/icon.png", Kind::Picture, "image/png", 900),
            request("/new.avif", Kind::Picture, "image/avif", 300_000),
            request("/logo.svg", Kind::Picture, "image/svg+xml", 40_000),
            // Asked for twice: named once.
            request("/hero.png", Kind::Picture, "image/png", 812_000),
        ];
        loaded.pictures = vec![picture("/hero.png", "#hero", 90.0)];
        let found = of(&loaded);
        assert_eq!(kinds(&found), ["picture.format"]);
        assert_eq!(
            found[0].text,
            "2 pictures of 20 KB or more are a JPEG, a PNG or a GIF (910 KB together). The same picture as WebP or AVIF weighs less."
        );
        // The one that stands in the page as an element can be shown there; a background cannot.
        assert_eq!(found[0].items[0].selector.as_deref(), Some("#hero"));
        assert_eq!((found[0].items[1].name.as_str(), found[0].items[1].selector.clone()), ("/photo.jpg", None));
    }

    #[test]
    fn something_from_another_site_keeps_its_whole_address() {
        let mut loaded = page();
        let mut far = request("/x", Kind::Script, "text/javascript", 50_000);
        far.url = "https://cdn.example.com/lib.js".into();
        loaded.requests = vec![far];
        loaded.blocking = vec!["https://cdn.example.com/lib.js".into()];
        assert_eq!(of(&loaded)[0].items[0].name, "https://cdn.example.com/lib.js");
    }

    #[test]
    fn more_things_than_are_named_are_counted() {
        let mut loaded = page();
        loaded.pictures = (0..15)
            .map(|n| Picture { room: false, ..picture(&format!("/p{n}.webp"), &format!("#p{n}"), 10.0) })
            .collect();
        let found = of(&loaded);
        assert_eq!((found[0].items.len(), found[0].more), (12, 3));
    }

    #[test]
    fn against_the_base_each_thing_is_new_or_as_before_and_what_the_task_mended_is_listed() {
        let side = |port: u16, unsized_: &[&str], blocking: &[&str]| {
            let mut loaded = page();
            loaded.url = format!("http://localhost:{port}/tea");
            loaded.pictures = unsized_
                .iter()
                .map(|path| Picture {
                    url: format!("http://localhost:{port}{path}"),
                    room: false,
                    ..picture(path, &format!("#{}", &path[1..path.len() - 5]), 10.0)
                })
                .collect();
            loaded.requests = blocking
                .iter()
                .map(|path| Request {
                    url: format!("http://localhost:{port}{path}"),
                    ..request(path, Kind::Script, "text/javascript", 9000)
                })
                .collect();
            loaded.blocking = blocking.iter().map(|path| format!("http://localhost:{port}{path}")).collect();
            of(&loaded)
        };
        // The base runs on another port: the same picture there is the same picture.
        let base = side(4000, &["/hero.webp"], &["/old.js"]);
        let mut task = side(5173, &["/hero.webp", "/banner.webp"], &[]);
        let fixed = set_against(&mut task, &base);

        let marks: Vec<(&str, Option<&str>)> =
            task[0].items.iter().map(|item| (item.name.as_str(), item.against)).collect();
        assert_eq!(marks, [("/hero.webp", Some("before")), ("/banner.webp", Some("new"))]);
        assert_eq!(kinds(&fixed), ["blocking.script"]);
        assert_eq!(fixed[0].items[0].name, "/old.js");
    }

    #[test]
    fn a_weight_is_said_in_the_unit_that_fits_it() {
        assert_eq!(weight_words(640), "640 bytes");
        assert_eq!(weight_words(1024), "1 KB");
        assert_eq!(weight_words(831_488), "812 KB");
        assert_eq!(weight_words(1_468_006), "1.4 MB");
    }
}
