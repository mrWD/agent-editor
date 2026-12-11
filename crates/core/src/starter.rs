//! What a file that is made by hand starts with, where its place says it.
//!
//! A Java or Kotlin file belongs to a package, and the package follows from
//! the folder the file is in: an empty file there is never what is wanted. So
//! a new one starts with its `package` line and, where the name of the file
//! is the name of a class, with that class.
//!
//! The package is read off what is there, in this order: the files next to
//! the new one, the files of the folders above it, and the way such projects
//! are laid out (`src/main/java/…`, `src/…`). Nothing is guessed beyond that:
//! where the package cannot be told, the file starts without the line.
//!
//! This is for files the user makes in the tree. What an agent writes is the
//! agent's own.

use std::path::Path;

/// How much of a file is read to find its `package` line. The line stands at the top.
const HEAD_BYTES: usize = 8 * 1024;
/// How many files of one folder are looked at before giving up on it.
const FILES_LOOKED_AT: usize = 20;

/// True for a name a package or a class can have.
fn is_name(text: &str) -> bool {
    let mut letters = text.chars();
    letters.next().is_some_and(|first| first.is_alphabetic() || first == '_')
        && letters.all(|letter| letter.is_alphanumeric() || letter == '_')
}

/// True for a whole package: names with dots between them.
fn is_package(text: &str) -> bool {
    !text.is_empty() && text.split('.').all(is_name)
}

/// The package a Java or Kotlin text says it is in.
fn declared(text: &str) -> Option<String> {
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("package ").or_else(|| line.strip_prefix("package\t")) {
            let package = rest.trim().trim_end_matches(';').trim();
            return is_package(package).then(|| package.to_string());
        }
        // Only comments, annotations and empty lines may stand above it.
        let above = line.is_empty()
            || line.starts_with("//")
            || line.starts_with("/*")
            || line.starts_with('*')
            || line.starts_with('@');
        if !above {
            return None;
        }
    }
    None
}

/// The package the Java and Kotlin files of one folder say they are in, when any of them says so.
fn package_in(folder: &Path) -> Option<String> {
    let mut names: Vec<_> = std::fs::read_dir(folder)
        .ok()?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ending| ending == "java" || ending == "kt") && path.is_file())
        .collect();
    names.sort();
    names.into_iter().take(FILES_LOOKED_AT).find_map(|path| {
        use std::io::Read;
        let mut head = Vec::new();
        std::fs::File::open(path).ok()?.take(HEAD_BYTES as u64).read_to_end(&mut head).ok()?;
        declared(&String::from_utf8_lossy(&head))
    })
}

/// The package that follows from the way the folders are laid out: what comes after
/// `src/<anything>/java/` or `src/<anything>/kotlin/`, else what comes after `src/`.
/// An empty package is the one without a name. `None`: the path says nothing.
fn package_by_layout(folders: &[&str]) -> Option<String> {
    let src = folders.iter().rposition(|name| *name == "src")?;
    let after = match folders.get(src + 2) {
        Some(&"java" | &"kotlin") => src + 3,
        _ => src + 1,
    };
    let rest = folders.get(after..).unwrap_or_default();
    rest.iter().all(|name| is_name(name)).then(|| rest.join("."))
}

/// The package of the files of `folder`, a path from `root` with "/" between its parts.
/// An empty package is the one without a name. `None`: it cannot be told.
pub fn package_of(root: &Path, folder: &str) -> Option<String> {
    let folders: Vec<&str> = folder.split('/').filter(|part| !part.is_empty()).collect();
    // The files next to the new one, then those of the folders above: each folder between adds its name.
    for depth in (0..=folders.len()).rev() {
        let above = folders[..depth].iter().fold(root.to_path_buf(), |path, part| path.join(part));
        if let Some(package) = package_in(&above) {
            let below = &folders[depth..];
            if !below.iter().all(|name| is_name(name)) {
                return None;
            }
            return Some(std::iter::once(package.as_str()).chain(below.iter().copied()).collect::<Vec<_>>().join("."));
        }
    }
    package_by_layout(&folders)
}

/// What a new file at `path` (from `root`, with "/" between its parts) starts with, or `None`
/// for a file that starts empty.
pub fn text_for(root: &Path, path: &str) -> Option<String> {
    let (folder, file) = path.rsplit_once('/').unwrap_or(("", path));
    let (name, ending) = file.rsplit_once('.')?;
    let package = || package_of(root, folder).filter(|package| !package.is_empty());
    match ending {
        "java" => {
            let line = package().map(|package| format!("package {package};\n"));
            match name {
                // The description of a module is not a class and has no package.
                "module-info" => None,
                "package-info" => line,
                name if is_name(name) => {
                    let class = format!("public class {name} {{\n}}\n");
                    Some(line.map_or(class.clone(), |line| format!("{line}\n{class}")))
                }
                _ => line,
            }
        }
        "kt" => {
            let line = package().map(|package| format!("package {package}\n"));
            // A file named like a class holds that class; `utils.kt` holds functions, and starts with its package alone.
            if is_name(name) && name.chars().next().is_some_and(char::is_uppercase) {
                let class = format!("class {name}\n");
                Some(line.map_or(class.clone(), |line| format!("{line}\n{class}")))
            } else {
                line
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn project(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-starter-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for (path, text) in files {
            let file = dir.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_package_line_is_read_from_under_comments_and_nowhere_else() {
        assert_eq!(declared("package com.shop.wallets;\n\nclass A {}"), Some("com.shop.wallets".into()));
        assert_eq!(
            declared("// A licence.\n/*\n * More.\n */\n@file:JvmName(\"A\")\n\npackage com.shop\n"),
            Some("com.shop".into())
        );
        assert_eq!(declared("import java.util.List;\npackage com.shop;\n"), None, "after code it is not the line");
        assert_eq!(declared("class A {}\n"), None);
        assert_eq!(declared("package 1bad;\n"), None);
    }

    #[test]
    fn a_new_file_takes_the_package_of_the_files_next_to_it() {
        let root =
            project("beside", &[("odd/place/Wallet.java", "package com.shop.wallets;\n\npublic class Wallet {\n}\n")]);
        assert_eq!(
            text_for(&root, "odd/place/Operation.java").unwrap(),
            "package com.shop.wallets;\n\npublic class Operation {\n}\n"
        );
        // A folder under it adds its name; one that is no name says nothing can be told.
        assert_eq!(
            text_for(&root, "odd/place/history/Entry.kt").unwrap(),
            "package com.shop.wallets.history\n\nclass Entry\n"
        );
        assert_eq!(text_for(&root, "odd/place/my-notes/Entry.java").unwrap(), "public class Entry {\n}\n");
    }

    #[test]
    fn without_files_to_read_the_package_follows_from_the_layout() {
        let root = project("layout", &[("README.md", "")]);
        assert_eq!(
            text_for(&root, "app/src/main/java/com/shop/Wallet.java").unwrap(),
            "package com.shop;\n\npublic class Wallet {\n}\n"
        );
        assert_eq!(
            text_for(&root, "src/test/kotlin/com/shop/WalletTest.kt").unwrap(),
            "package com.shop\n\nclass WalletTest\n"
        );
        assert_eq!(text_for(&root, "src/commonMain/kotlin/shop/utils.kt").unwrap(), "package shop\n");
        assert_eq!(text_for(&root, "src/com/shop/Main.java").unwrap(), "package com.shop;\n\npublic class Main {\n}\n");
        // At the top of the sources there is no package to name, and outside of any `src` none can be told.
        assert_eq!(text_for(&root, "src/main/java/Main.java").unwrap(), "public class Main {\n}\n");
        assert_eq!(text_for(&root, "tools/Gen.java").unwrap(), "public class Gen {\n}\n");
        assert_eq!(text_for(&root, "tools/helpers.kt"), None);
    }

    #[test]
    fn names_that_are_no_class_start_with_the_package_alone_or_with_nothing() {
        let root = project("names", &[("README.md", "")]);
        assert_eq!(text_for(&root, "src/main/java/com/shop/package-info.java").unwrap(), "package com.shop;\n");
        assert_eq!(text_for(&root, "src/main/java/module-info.java"), None);
        assert_eq!(text_for(&root, "src/main/java/com/shop/my-file.java").unwrap(), "package com.shop;\n");
        for other in
            ["src/main/java/com/shop/notes.md", "src/main/java/com/shop/build.gradle.kts", "Makefile", "app/main.py"]
        {
            assert_eq!(text_for(&root, other), None, "{other}");
        }
    }
}
