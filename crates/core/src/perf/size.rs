//! How much a build weighs: the files it wrote, as they are and as a server
//! would send them packed, and what differs between two builds.
//!
//! A build names its files after what is in them (`index-B3xK9aQz.js`), so the
//! same file has another name after every change. Two builds are compared by
//! the names without that part (`index-*.js`), and the files that share such
//! a name are weighed together.

use flate2::Compression;
use flate2::write::GzEncoder;
use serde::Serialize;
use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;
use std::time::UNIX_EPOCH;

/// How many files of a build are weighed. A build with more is said to be cut short.
const MOST_FILES: usize = 4000;
/// The largest file that is packed to see how it packs. A larger one counts as it is.
const MAX_PACKED: u64 = 30 * 1024 * 1024;
/// How many of the differences between two builds are listed, the largest first.
const MOST_CHANGES: usize = 12;

/// The kinds of files a build is made of, in the order they are shown.
pub const KINDS: [&str; 6] = ["js", "css", "html", "images", "fonts", "other"];

/// The kind of a file by its ending. `None` for a source map, which no reader of a page loads.
fn kind_of(name: &str) -> Option<&'static str> {
    let ending = name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    Some(match ending.as_str() {
        "map" => return None,
        "js" | "mjs" | "cjs" => "js",
        "css" => "css",
        "html" | "htm" => "html",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "svg" | "ico" => "images",
        "woff" | "woff2" | "ttf" | "otf" | "eot" => "fonts",
        _ => "other",
    })
}

/// Whether a file is packed already: packing it again makes it no smaller, and a server does not try.
fn is_packed(name: &str) -> bool {
    let ending = name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    let packed =
        ["png", "jpg", "jpeg", "gif", "webp", "avif", "woff", "woff2", "gz", "br", "zip", "mp4", "webm", "mp3"];
    packed.contains(&ending.as_str())
}

fn packed_size(bytes: &[u8]) -> u64 {
    let mut packer = GzEncoder::new(Vec::new(), Compression::default());
    let done = packer.write_all(bytes).and_then(|()| packer.finish());
    done.map_or(bytes.len() as u64, |packed| packed.len() as u64)
}

/// Whether a part of a name is a mark written in the sixteen digits: `3f2a1b9c`, `0a1b2c3d4e5f6a7b`.
fn is_hex_mark(part: &str) -> bool {
    part.len() >= 8
        && part.chars().all(|letter| letter.is_ascii_hexdigit())
        && part.chars().any(|letter| letter.is_ascii_digit())
}

/// Whether the last part of a name, after its last dash, is the mark of the kind Vite, Rollup and
/// esbuild write: eight letters and digits nobody would have typed as a word (`DiwrgTda`, `B3xK9aQz`).
/// A word in small letters, or one with only its first letter large, is taken for a word.
fn is_short_mark(part: &str) -> bool {
    let plain = part.chars().all(|letter| letter.is_ascii_alphanumeric() || letter == '_');
    let digit = part.chars().any(|letter| letter.is_ascii_digit());
    let large_inside = part.chars().skip(1).any(|letter| letter.is_ascii_uppercase());
    part.len() == 8 && plain && (digit || large_inside)
}

/// Whether a folder is named after the id of a build: long, and a mix nobody would have typed.
fn is_build_id(part: &str) -> bool {
    let plain = part.chars().all(|letter| letter.is_ascii_alphanumeric() || letter == '_' || letter == '-');
    let digit = part.chars().any(|letter| letter.is_ascii_digit());
    let large = part.chars().any(|letter| letter.is_ascii_uppercase());
    let small = part.chars().any(|letter| letter.is_ascii_lowercase());
    is_hex_mark(part) || (part.len() >= 16 && plain && digit && large && small)
}

/// The name of a file of a build without the mark of its contents: `assets/index-DiwrgTda.js` is
/// `assets/index-*.js`, `main.3f2a1b9c.css` is `main.*.css`. Folders are left as they are, except
/// one that is named after the id of the build.
pub fn plain_name(path: &str) -> String {
    let (folders, file) = path.rsplit_once('/').map_or(("", path), |(folders, file)| (folders, file));
    let folders: Vec<&str> = folders
        .split('/')
        .filter(|part| !part.is_empty())
        .map(|part| if is_build_id(part) { "*" } else { part })
        .collect();
    // What stands before the first dot is the name; what follows are its endings.
    let (name, endings) = file.split_once('.').map_or((file, None), |(name, endings)| (name, Some(endings)));
    let parts: Vec<&str> = name.split('-').collect();
    let last = parts.len() - 1;
    let name: Vec<&str> = parts
        .iter()
        .enumerate()
        .map(|(at, part)| if is_hex_mark(part) || (at == last && at > 0 && is_short_mark(part)) { "*" } else { part })
        .collect();
    let mut plain = name.join("-");
    for ending in endings.into_iter().flat_map(|endings| endings.split('.')) {
        plain.push('.');
        plain.push_str(if is_hex_mark(ending) { "*" } else { ending });
    }
    if folders.is_empty() { plain } else { format!("{}/{plain}", folders.join("/")) }
}

/// What the files of one kind weigh together.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Weight {
    pub files: usize,
    /// As the files lie on the disk.
    pub raw: u64,
    /// As a server sends them: packed with gzip, unless they are packed already.
    pub gzip: u64,
}

impl Weight {
    fn add(&mut self, raw: u64, gzip: u64) {
        self.files += 1;
        self.raw += raw;
        self.gzip += gzip;
    }
}

/// A build, weighed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Measured {
    /// When its newest file was written, in milliseconds.
    pub built_at: u64,
    pub total: Weight,
    pub kinds: BTreeMap<&'static str, Weight>,
    /// What the source maps weigh. They are not part of the total.
    pub maps: u64,
    /// The files by their plain names, each with its kind.
    pub groups: BTreeMap<String, (&'static str, Weight)>,
    /// Whether the build has more files than are weighed.
    pub cut: bool,
}

/// Weighs the files of a folder a build wrote. `None` when the folder is not there or holds no file.
pub fn measure(folder: &Path) -> Option<Measured> {
    let mut found = Measured::default();
    let mut waiting = vec![folder.to_path_buf()];
    let mut seen = 0;
    while let Some(dir) = waiting.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let Ok(file_type) = entry.file_type() else { continue };
            let path = entry.path();
            if file_type.is_dir() {
                waiting.push(path);
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            seen += 1;
            if seen > MOST_FILES {
                found.cut = true;
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            let Ok(inside) = path.strip_prefix(folder) else { continue };
            let name = inside.to_string_lossy().replace('\\', "/");
            let written = meta.modified().ok().and_then(|at| at.duration_since(UNIX_EPOCH).ok());
            found.built_at = found.built_at.max(written.map_or(0, |since| since.as_millis() as u64));
            let raw = meta.len();
            let Some(kind) = kind_of(&name) else {
                found.maps += raw;
                continue;
            };
            let gzip = match is_packed(&name) || raw > MAX_PACKED {
                true => raw,
                false => std::fs::read(&path).map_or(raw, |bytes| packed_size(&bytes)),
            };
            found.total.add(raw, gzip);
            found.kinds.entry(kind).or_default().add(raw, gzip);
            found.groups.entry(plain_name(&name)).or_insert((kind, Weight::default())).1.add(raw, gzip);
        }
    }
    (found.total.files > 0 || found.maps > 0).then_some(found)
}

impl Measured {
    /// What the interface is told of one build.
    pub fn told(&self) -> serde_json::Value {
        let kinds: Vec<_> = KINDS
            .iter()
            .filter_map(|kind| self.kinds.get(kind).map(|weight| (kind, weight)))
            .map(|(kind, weight)| serde_json::json!({ "kind": kind, "files": weight.files, "raw": weight.raw, "gzip": weight.gzip }))
            .collect();
        serde_json::json!({
            "builtAt": self.built_at, "files": self.total.files, "raw": self.total.raw, "gzip": self.total.gzip,
            "kinds": kinds, "maps": self.maps, "cut": self.cut
        })
    }
}

/// One difference between two builds: files of a plain name, as they weigh packed in each.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Change {
    pub name: String,
    pub kind: &'static str,
    /// Packed bytes in the base. `None` for what the task added.
    pub base: Option<u64>,
    /// Packed bytes in the task. `None` for what the task removed.
    pub task: Option<u64>,
}

impl Change {
    fn by(&self) -> u64 {
        self.task.unwrap_or(0).abs_diff(self.base.unwrap_or(0))
    }
}

/// What differs between the build of the base and the build of the task, the largest difference first.
/// Returns the differences that are listed and how many more there are.
pub fn compare(base: &Measured, task: &Measured) -> (Vec<Change>, usize) {
    let mut changes: Vec<Change> = Vec::new();
    for (name, (kind, weight)) in &task.groups {
        let before = base.groups.get(name).map(|(_, weight)| weight.gzip);
        if before != Some(weight.gzip) {
            changes.push(Change { name: name.clone(), kind, base: before, task: Some(weight.gzip) });
        }
    }
    for (name, (kind, weight)) in &base.groups {
        if !task.groups.contains_key(name) {
            changes.push(Change { name: name.clone(), kind, base: Some(weight.gzip), task: None });
        }
    }
    changes.sort_by(|a, b| b.by().cmp(&a.by()).then_with(|| a.name.cmp(&b.name)));
    let more = changes.len().saturating_sub(MOST_CHANGES);
    changes.truncate(MOST_CHANGES);
    (changes, more)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("ae-size-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn write(&self, file: &str, bytes: &[u8]) {
            let path = self.0.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes).unwrap();
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_mark_a_build_gives_a_file_is_taken_out_of_its_name() {
        for (name, plain) in [
            ("assets/index-DiwrgTda.js", "assets/index-*.js"),
            ("assets/index-B3xK9aQz.css", "assets/index-*.css"),
            ("static/js/main.3f2a1b9c.js", "static/js/main.*.js"),
            ("static/js/main.3f2a1b9c.js.LICENSE.txt", "static/js/main.*.js.LICENSE.txt"),
            ("static/chunks/1234-0a1b2c3d4e5f6a7b.js", "static/chunks/1234-*.js"),
            ("static/chunks/app/page-3a4b5c6d7e8f9a0b.js", "static/chunks/app/page-*.js"),
            ("static/kq3ZzX9aB1cD2eF3gH4iJ/_buildManifest.js", "static/*/_buildManifest.js"),
            ("chunk-ABCD1234.js", "chunk-*.js"),
            ("logo.a1b2c3d4.svg", "logo.*.svg"),
            // Names somebody typed stay as they are.
            ("index.html", "index.html"),
            ("assets/analytics-dashboard.js", "assets/analytics-dashboard.js"),
            ("vendor/components.min.js", "vendor/components.min.js"),
            ("fonts/Inter-Regular.woff2", "fonts/Inter-Regular.woff2"),
            ("feedback.js", "feedback.js"),
            ("assets/DashboardPage-DiwrgTda.js", "assets/DashboardPage-*.js"),
            ("assets/my-settings.js", "assets/my-settings.js"),
            ("assets/Page-Settings.js", "assets/Page-Settings.js"),
            ("deadbeef.js", "deadbeef.js"),
            ("v2/app.js", "v2/app.js"),
        ] {
            assert_eq!(plain_name(name), plain, "{name}");
        }
    }

    #[test]
    fn a_build_is_weighed_by_kind_as_it_is_and_as_it_is_sent() {
        let build = Folder::new("measure");
        assert_eq!(measure(&build.0), None, "an empty folder is no build");
        assert_eq!(measure(&build.0.join("gone")), None);
        // Text that packs well, and a picture that is packed already.
        build.write("index.html", b"<!doctype html><html><body><div id=\"app\"></div></body></html>");
        build.write("assets/index-DiwrgTda.js", "export const total = (list) => list.length;\n".repeat(400).as_bytes());
        build.write("assets/index-DiwrgTda.js.map", &[b'm'; 5000]);
        build.write("assets/index-B3xK9aQz.css", ".card { padding: 12px; }\n".repeat(100).as_bytes());
        build.write("assets/logo-A1b2C3d4.png", &[7u8; 900]);
        build.write("robots.txt", b"User-agent: *\n");

        let found = measure(&build.0).unwrap();
        assert_eq!(found.total.files, 5, "the map is no part of what a reader loads");
        assert_eq!(found.maps, 5000);
        assert!(found.built_at > 0 && !found.cut);
        let js = found.kinds["js"];
        assert_eq!((js.files, js.raw), (1, 44 * 400));
        assert!(js.gzip < js.raw / 20, "repeated text packs to a fraction: {js:?}");
        assert_eq!(found.kinds["images"], Weight { files: 1, raw: 900, gzip: 900 }, "a picture is not packed twice");
        assert_eq!(found.kinds["other"].files, 1);
        assert_eq!(found.total.raw, found.kinds.values().map(|weight| weight.raw).sum::<u64>());
        assert_eq!(
            found.groups.keys().map(String::as_str).collect::<Vec<_>>(),
            vec!["assets/index-*.css", "assets/index-*.js", "assets/logo-*.png", "index.html", "robots.txt"]
        );
        let told = found.told();
        assert_eq!(told["files"], 5);
        let kinds: Vec<&str> =
            told["kinds"].as_array().unwrap().iter().map(|kind| kind["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, vec!["js", "css", "html", "images", "other"], "in the order they are shown");
    }

    #[test]
    fn two_builds_are_compared_by_plain_names_and_the_largest_difference_comes_first() {
        let weighed = |files: &[(&str, &'static str, u64)]| {
            let mut build = Measured::default();
            for (name, kind, gzip) in files {
                build.groups.entry(plain_name(name)).or_insert((kind, Weight::default())).1.add(gzip * 3, *gzip);
            }
            build
        };
        let base = weighed(&[
            ("assets/index-AAAA1111.js", "js", 40_000),
            ("assets/index-BBBB2222.css", "css", 5_000),
            ("assets/chunk-CCCC3333.js", "js", 9_000),
            ("assets/old-DDDD4444.js", "js", 2_000),
            ("index.html", "html", 400),
        ]);
        let task = weighed(&[
            ("assets/index-EEEE5555.js", "js", 52_000),
            ("assets/index-FFFF6666.css", "css", 5_000),
            // Two chunks where there was one: weighed together under the one name.
            ("assets/chunk-GGGG7777.js", "js", 6_000),
            ("assets/chunk-HHHH8888.js", "js", 4_500),
            ("assets/charts-IIII9999.js", "js", 30_000),
            ("index.html", "html", 410),
        ]);
        let (changes, more) = compare(&base, &task);
        let told: Vec<_> = changes.iter().map(|change| (change.name.as_str(), change.base, change.task)).collect();
        assert_eq!(
            told,
            vec![
                ("assets/charts-*.js", None, Some(30_000)),
                ("assets/index-*.js", Some(40_000), Some(52_000)),
                ("assets/old-*.js", Some(2_000), None),
                ("assets/chunk-*.js", Some(9_000), Some(10_500)),
                ("index.html", Some(400), Some(410)),
            ],
            "the style sheet weighs the same under another name, and is no difference"
        );
        assert_eq!(more, 0);
        assert_eq!(compare(&base, &base), (Vec::new(), 0));
    }
}
