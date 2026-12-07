//! The apps a task has built for a simulator or an emulator.
//!
//! An app of its own has no address to open on a device: what there is to look
//! at is what the build left behind, a folder whose name ends in `.app` for a
//! simulator and an `.apk` file for an emulator. This finds them by reading
//! folders: the folder of the task, and for iOS also the place where Xcode
//! keeps what it builds for a project when nobody tells it otherwise. Nothing
//! is built here and nothing is run.

use super::Kind;
use anyhow::{Result, bail};
use serde::Serialize;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

/// How deep under the folder of a task a build is looked for. Gradle and Xcode keep theirs six to
/// eight folders down; a project inside a larger repository adds a few.
const MAX_DEPTH: usize = 14;
/// How many folders are read at most. A repository that large is not read to its end.
const MAX_FOLDERS: usize = 30_000;
/// How many builds are listed, the newest first.
const MAX_BUILDS: usize = 12;
/// The most that is read of a small file that says where a build belongs.
const MAX_NOTE: u64 = 256 * 1024;

/// Folders no build of the app itself is in: what the project depends on, and what a build keeps for itself.
const NEVER_IN: [&str; 17] = [
    ".git",
    ".build",
    "node_modules",
    "Pods",
    "Carthage",
    "SourcePackages",
    ".gradle",
    ".cxx",
    ".dart_tool",
    ".idea",
    ".venv",
    "venv",
    "vendor",
    "target",
    "__pycache__",
    "intermediates",
    // Flutter copies the .apk of Gradle here, without the note that says what the app calls itself.
    "flutter-apk",
];
/// Folders that look like one thing from outside, and the ones Xcode keeps for itself beside its
/// products (`Intermediates.noindex`, `ModuleCache.noindex`): an app is never inside them.
const BUNDLES: [&str; 9] =
    [".framework", ".xcarchive", ".dSYM", ".xcodeproj", ".xcworkspace", ".xcassets", ".bundle", ".build", ".noindex"];

/// A built app, as the interface lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Build {
    /// Where it is, in full: what is handed back to have it installed.
    pub path: String,
    /// "Shop.app", "app-debug.apk".
    pub name: String,
    /// The folder it is in, as a person would say it: from the folder of the task, or "Xcode's DerivedData".
    #[serde(rename = "where")]
    pub place: String,
    /// When it was built, in milliseconds.
    pub built_at: u64,
}

fn modified_ms(path: &Path) -> u64 {
    let modified = std::fs::metadata(path).and_then(|meta| meta.modified()).ok();
    modified.and_then(|at| at.duration_since(UNIX_EPOCH).ok()).map_or(0, |since| since.as_millis() as u64)
}

fn name_of(path: &Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

fn ends_with(name: &str, end: &str) -> bool {
    name.len() > end.len() && name.to_ascii_lowercase().ends_with(&end.to_ascii_lowercase())
}

/// Whether a folder is an app for iOS: its name ends in `.app` and its `Info.plist` lies right in it.
/// An app for the Mac keeps that file one folder further down, under `Contents`.
fn is_ios_app(folder: &Path) -> bool {
    ends_with(&name_of(folder), ".app") && folder.join("Info.plist").is_file()
}

/// Whether a folder holds what was built for a phone itself, not for a simulator: Xcode calls it
/// `Debug-iphoneos`, Flutter `iphoneos`. A simulator does not take such an app.
fn for_a_phone(folder: &str) -> bool {
    folder.to_ascii_lowercase().ends_with("iphoneos")
}

fn build(path: &Path, place: String) -> Build {
    // Xcode touches the folder when the build is done; a tool that does not still writes the Info.plist.
    let built_at = match path.is_dir() {
        true => modified_ms(path).max(modified_ms(&path.join("Info.plist"))),
        false => modified_ms(path),
    };
    Build { path: path.to_string_lossy().into_owned(), name: name_of(path), place, built_at }
}

/// The folder a build is in, told from the folder of the task: "ios/build/Debug-iphonesimulator".
fn place_in(root: &Path, path: &Path) -> String {
    let parent = path.parent().and_then(|parent| parent.strip_prefix(root).ok());
    let parts: Vec<String> = parent
        .into_iter()
        .flat_map(Path::components)
        .filter_map(|part| match part {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if parts.is_empty() { "the folder of the task".into() } else { parts.join("/") }
}

/// Reads the folder of a task for built apps of one kind.
fn in_folder(kind: Kind, root: &Path, found: &mut Vec<Build>) {
    // Each folder with how deep it is, and whether a folder called `outputs` is above it: that is
    // where Gradle puts what it built, and only there is an .apk taken for one.
    let mut waiting = vec![(root.to_path_buf(), 0usize, false)];
    let mut read = 0;
    while let Some((folder, depth, in_outputs)) = waiting.pop() {
        read += 1;
        if read > MAX_FOLDERS {
            return;
        }
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        for entry in entries.flatten() {
            // What a link points at is not followed: it may lead out of the task, or round in a circle.
            let Ok(file_type) = entry.file_type() else { continue };
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            if file_type.is_file() {
                let wanted = kind == Kind::Android
                    && in_outputs
                    && ends_with(&name, ".apk")
                    // The tests of an app are an .apk too, with nothing in it to start.
                    && !name.to_ascii_lowercase().ends_with("-androidtest.apk");
                if wanted {
                    found.push(build(&path, place_in(root, &path)));
                }
                continue;
            }
            if !file_type.is_dir() || NEVER_IN.contains(&name.as_str()) {
                continue;
            }
            if ends_with(&name, ".app") {
                if kind == Kind::Ios && is_ios_app(&path) {
                    found.push(build(&path, place_in(root, &path)));
                }
                continue;
            }
            let closed = BUNDLES.iter().any(|end| ends_with(&name, end));
            if closed || (kind == Kind::Ios && for_a_phone(&name)) || depth + 1 > MAX_DEPTH {
                continue;
            }
            waiting.push((path, depth + 1, in_outputs || name == "outputs"));
        }
    }
}

/// What stands in a property list of XML under a key, when it is text.
fn plist_text(plist: &str, key: &str) -> Option<String> {
    let after = plist.split_once(&format!("<key>{key}</key>"))?.1.trim_start();
    let text = after.strip_prefix("<string>")?.split_once("</string>")?.0;
    // `&amp;` last: otherwise "&amp;lt;" would become "<".
    let plain = text.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'");
    Some(plain.replace("&amp;", "&"))
}

fn read_note(file: &Path) -> Option<String> {
    let small = std::fs::metadata(file).ok().is_some_and(|meta| meta.len() <= MAX_NOTE);
    small.then(|| std::fs::read_to_string(file).ok()).flatten()
}

/// Reads the place where Xcode keeps what it builds for the apps it built for a project of this task.
///
/// Each project has a folder of its own there, and an `info.plist` in it names the project or the
/// workspace it was built from. Only the ones that lie in the folder of the task are this task's.
fn in_derived_data(derived: &Path, root: &Path, found: &mut Vec<Build>) {
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let Ok(projects) = std::fs::read_dir(derived) else { return };
    for project in projects.flatten() {
        let folder = project.path();
        let built_from = read_note(&folder.join("info.plist")).and_then(|note| plist_text(&note, "WorkspacePath"));
        let Some(built_from) = built_from.map(PathBuf::from) else { continue };
        let built_from = built_from.canonicalize().unwrap_or(built_from);
        if !built_from.starts_with(&root) {
            continue;
        }
        let Ok(kinds) = std::fs::read_dir(folder.join("Build").join("Products")) else { continue };
        for kind in kinds.flatten() {
            let products = kind.path();
            let name = name_of(&products);
            if for_a_phone(&name) {
                continue;
            }
            let Ok(apps) = std::fs::read_dir(&products) else { continue };
            for app in apps.flatten().map(|app| app.path()).filter(|app| is_ios_app(app)) {
                found.push(build(&app, format!("Xcode's DerivedData, {name}")));
            }
        }
    }
}

/// The apps a task has built for a device of this kind, the newest first.
///
/// `derived` is where Xcode keeps its builds, when that is looked into as well.
pub(super) fn find(kind: Kind, root: &Path, derived: Option<&Path>) -> Vec<Build> {
    let mut found = Vec::new();
    in_folder(kind, root, &mut found);
    if let (Kind::Ios, Some(derived)) = (kind, derived) {
        in_derived_data(derived, root, &mut found);
    }
    found.sort_by(|a, b| b.built_at.cmp(&a.built_at).then_with(|| a.path.cmp(&b.path)));
    found.dedup_by(|a, b| a.path == b.path);
    found.truncate(MAX_BUILDS);
    found
}

/// The build a path names, as it was listed or as a person typed it: in full, from the home folder
/// (`~/…`) or from the folder of the task. An error says what a build of this kind looks like.
pub(super) fn named(kind: Kind, root: &Path, given: &str) -> Result<PathBuf> {
    let given = given.trim();
    if given.is_empty() {
        bail!(match kind {
            Kind::Ios => "Pick an app that was built for the simulator, or give the path of one.",
            Kind::Android => "Pick an .apk, or give the path of one.",
        });
    }
    let path = match given.strip_prefix("~/").zip(dirs::home_dir()) {
        Some((rest, home)) => home.join(rest),
        None => root.join(given),
    };
    match kind {
        Kind::Ios if is_ios_app(&path) => Ok(path),
        Kind::Ios => bail!(
            "{given} is not an app built for the simulator: that is a folder whose name ends in .app, with an Info.plist right in it."
        ),
        Kind::Android if ends_with(&name_of(&path), ".apk") && path.is_file() => Ok(path),
        Kind::Android => bail!("{given} is not an .apk file."),
    }
}

/// Whether text can be what an app calls itself: a bundle identifier or the name of a package.
pub(super) fn is_app_id(text: &str) -> bool {
    let plain = text.chars().all(|letter| letter.is_ascii_alphanumeric() || "._-".contains(letter));
    !text.is_empty() && text.len() <= 255 && plain
}

/// What the app in an .apk calls itself, by the note Gradle writes beside what it builds
/// (`output-metadata.json`). `None` when no such note is there: the file itself is not read.
pub(super) fn package_of(apk: &Path) -> Option<String> {
    let note = read_note(&apk.parent()?.join("output-metadata.json"))?;
    let note: serde_json::Value = serde_json::from_str(&note).ok()?;
    let package = note.get("applicationId")?.as_str()?;
    is_app_id(package).then(|| package.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of its own for one test, gone when the test is over.
    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("ae-builds-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }

        fn write(&self, file: &str, text: &str) -> PathBuf {
            let path = self.0.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            path
        }

        /// An app as Xcode leaves it: a folder with an Info.plist in it.
        fn app(&self, folder: &str) -> PathBuf {
            self.write(&format!("{folder}/Info.plist"), "bplist00");
            self.0.join(folder)
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn told(found: &[Build]) -> Vec<(&str, &str)> {
        let mut told: Vec<_> = found.iter().map(|build| (build.name.as_str(), build.place.as_str())).collect();
        told.sort();
        told
    }

    #[test]
    fn an_app_for_the_simulator_is_found_where_xcode_react_native_and_flutter_leave_it() {
        let task = Folder::new("ios");
        task.app("build/Build/Products/Debug-iphonesimulator/Shop.app");
        task.app("ios/build/Build/Products/Release-iphonesimulator/Shop.app");
        task.app("build/ios/iphonesimulator/Runner.app");
        // Built for a phone itself: a simulator does not take it.
        task.app("build/Build/Products/Debug-iphoneos/Shop.app");
        task.app("build/ios/iphoneos/Runner.app");
        // An app for the Mac keeps its Info.plist under Contents.
        task.write("build/Debug/Desk.app/Contents/Info.plist", "");
        // What the project depends on, and what is inside another bundle, is not the app.
        task.app("node_modules/react-native/template/Hello.app");
        task.app("ios/Pods/Thing/Demo.app");
        task.app("build/Shop.xcarchive/Products/Applications/Shop.app");
        task.app("build/Build/Intermediates.noindex/Shop.build/Debug-iphonesimulator/Shop.app");
        task.app("build/Build/Products/Debug-iphonesimulator/Shop.app/PlugIns/Widget.app");
        task.write("ios/Shop/Info.plist", "");

        let found = find(Kind::Ios, &task.0, None);
        assert_eq!(
            told(&found),
            vec![
                ("Runner.app", "build/ios/iphonesimulator"),
                ("Shop.app", "build/Build/Products/Debug-iphonesimulator"),
                ("Shop.app", "ios/build/Build/Products/Release-iphonesimulator"),
            ]
        );
        assert!(found.iter().all(|build| build.built_at > 0 && Path::new(&build.path).is_absolute()));
        assert!(find(Kind::Android, &task.0, None).is_empty(), "an app for iOS is nothing to an emulator");
    }

    #[test]
    fn an_apk_is_found_where_gradle_puts_what_it_built_and_nowhere_else() {
        let task = Folder::new("android");
        task.write("android/app/build/outputs/apk/debug/app-debug.apk", "PK");
        task.write("app/build/outputs/apk/release/app-release.apk", "PK");
        // The tests of the app, Flutter's copy, a step on the way, and an .apk somebody keeps in the project.
        task.write("android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk", "PK");
        task.write("build/app/outputs/flutter-apk/app-debug.apk", "PK");
        task.write("android/app/build/intermediates/apk/debug/app-debug.apk", "PK");
        task.write("fixtures/old.apk", "PK");
        task.write("node_modules/x/build/outputs/apk/debug/x.apk", "PK");

        let found = find(Kind::Android, &task.0, None);
        assert_eq!(
            told(&found),
            vec![
                ("app-debug.apk", "android/app/build/outputs/apk/debug"),
                ("app-release.apk", "app/build/outputs/apk/release"),
            ]
        );
        assert!(find(Kind::Ios, &task.0, None).is_empty());
    }

    #[test]
    fn the_newest_build_comes_first() {
        let task = Folder::new("newest");
        let old = task.write("a/build/outputs/apk/debug/old.apk", "PK");
        let new = task.write("b/build/outputs/apk/debug/new.apk", "PK");
        let at = |seconds: u64| UNIX_EPOCH + std::time::Duration::from_secs(seconds);
        std::fs::File::options().write(true).open(&old).unwrap().set_modified(at(1_700_000_000)).unwrap();
        std::fs::File::options().write(true).open(&new).unwrap().set_modified(at(1_800_000_000)).unwrap();
        let found = find(Kind::Android, &task.0, None);
        assert_eq!(found.iter().map(|build| build.name.as_str()).collect::<Vec<_>>(), vec!["new.apk", "old.apk"]);
        assert_eq!(found[0].built_at, 1_800_000_000_000);
    }

    #[test]
    fn what_xcode_built_elsewhere_is_this_tasks_only_when_it_was_built_from_its_folder() {
        let task = Folder::new("derived-task");
        let other = Folder::new("derived-other");
        let derived = Folder::new("derived");
        let plist = |from: &Path| {
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n\t<key>LastAccessedDate</key>\n\t<date>2026-12-07T10:00:00Z</date>\n\t<key>WorkspacePath</key>\n\t<string>{}</string>\n</dict>\n</plist>\n",
                from.display()
            )
        };
        derived.write("Shop-abc/info.plist", &plist(&task.0.join("ios/Shop.xcworkspace")));
        derived.app("Shop-abc/Build/Products/Debug-iphonesimulator/Shop.app");
        derived.app("Shop-abc/Build/Products/Debug-iphoneos/Shop.app");
        // The same app built from another folder: another task's, or the project itself.
        derived.write("Shop-def/info.plist", &plist(&other.0.join("ios/Shop.xcworkspace")));
        derived.app("Shop-def/Build/Products/Debug-iphonesimulator/Shop.app");
        // A folder that says nothing of where it was built from.
        derived.app("Stray-123/Build/Products/Debug-iphonesimulator/Stray.app");

        let found = find(Kind::Ios, &task.0, Some(&derived.0));
        assert_eq!(told(&found), vec![("Shop.app", "Xcode's DerivedData, Debug-iphonesimulator")]);
        assert!(found[0].path.contains("Shop-abc"));
        assert!(find(Kind::Ios, &task.0, None).is_empty(), "it is looked into only when it was asked for");
    }

    #[test]
    fn a_key_of_a_property_list_is_read_as_text() {
        let plist = "<dict><key>A</key><integer>1</integer><key>WorkspacePath</key>\n  <string>/a/R&amp;D &lt;x&gt;/App.xcodeproj</string></dict>";
        assert_eq!(plist_text(plist, "WorkspacePath").as_deref(), Some("/a/R&D <x>/App.xcodeproj"));
        assert_eq!(plist_text(plist, "A"), None, "a number is not text");
        assert_eq!(plist_text(plist, "Missing"), None);
        assert_eq!(plist_text("bplist00\u{1}", "WorkspacePath"), None);
    }

    #[test]
    fn a_path_that_was_typed_is_taken_only_when_it_is_a_build() {
        let task = Folder::new("named");
        let app = task.app("out/Shop.app");
        let apk = task.write("out/shop.apk", "PK");
        task.write("out/notes.txt", "");
        assert_eq!(named(Kind::Ios, &task.0, "out/Shop.app").unwrap(), app);
        assert_eq!(named(Kind::Ios, &task.0, &format!("  {}  ", app.display())).unwrap(), app, "in full as well");
        assert_eq!(named(Kind::Android, &task.0, "out/shop.apk").unwrap(), apk);
        let refused = |kind, given: &str| named(kind, &task.0, given).unwrap_err().to_string();
        assert_eq!(refused(Kind::Android, "out/Shop.app"), "out/Shop.app is not an .apk file.");
        assert_eq!(refused(Kind::Android, "out/gone.apk"), "out/gone.apk is not an .apk file.");
        assert!(refused(Kind::Ios, "out/shop.apk").starts_with("out/shop.apk is not an app built for the simulator"));
        assert!(refused(Kind::Ios, "out").starts_with("out is not an app built for the simulator"));
        assert_eq!(refused(Kind::Android, " "), "Pick an .apk, or give the path of one.");
    }

    #[test]
    fn what_an_apk_calls_itself_is_read_from_the_note_gradle_leaves_beside_it() {
        let task = Folder::new("package");
        let apk = task.write("app/build/outputs/apk/debug/app-debug.apk", "PK");
        assert_eq!(package_of(&apk), None, "without the note nothing is known");
        let note = "app/build/outputs/apk/debug/output-metadata.json";
        task.write(note, r#"{ "version": 3, "applicationId": "com.example.shop.debug", "elements": [] }"#);
        assert_eq!(package_of(&apk).as_deref(), Some("com.example.shop.debug"));
        // What goes into a command on the device is a name and nothing else.
        task.write(note, r#"{ "applicationId": "com.example; reboot" }"#);
        assert_eq!(package_of(&apk), None);
        task.write(note, "not json");
        assert_eq!(package_of(&apk), None);
        assert!(is_app_id("com.example.Shop-2_x") && !is_app_id("") && !is_app_id("a b") && !is_app_id("$(x)"));
    }
}
