//! The abbreviations a project brings with it: files in the project, so a
//! team shares them.
//!
//! Two folders are looked at, at the top of the task's folder: `.vscode`,
//! where VS Code keeps the snippets of a project (`*.code-snippets`), and
//! `.agent-editor`, for files of the same form that are this editor's own.
//!
//! The core only finds the files and hands over their text. What is written
//! in them is read by the interface, which also says where a file is
//! broken: it has the reader for the gaps of a snippet, and there is one
//! reader that way. A file that cannot be handed over at all (too large,
//! not text) is named with the reason, so it is not just missing.

use crate::files;
use serde_json::{Value, json};
use std::path::Path;

/// The folders with the snippets of a project, in the order they are read.
pub const FOLDERS: [&str; 2] = [".vscode", ".agent-editor"];
/// What the name of a file of snippets ends with.
pub const ENDING: &str = ".code-snippets";
/// How many files are read, and how large one can be. A file of snippets is written by hand.
const MOST_FILES: usize = 30;
const LARGEST: u64 = 512 * 1024;

/// The files of snippets of the project in `root`, each with its text, or with why it was not read.
/// A project without any answers with an empty list. Blocks: call it from `spawn_blocking`.
pub fn of_project(root: &Path) -> Vec<Value> {
    let mut found = Vec::new();
    for folder in FOLDERS {
        // No such folder is the common case, and nothing to say.
        let Ok(entries) = files::list(root, folder) else { continue };
        for entry in entries {
            if entry.is_dir || !entry.name.to_lowercase().ends_with(ENDING) {
                continue;
            }
            if found.len() == MOST_FILES {
                found.push(json!({
                    "path": entry.path,
                    "problem": format!("Only the first {MOST_FILES} files of snippets are read")
                }));
                return found;
            }
            let size = files::resolve(root, &entry.path).and_then(|path| Ok(std::fs::metadata(path)?.len()));
            found.push(match size {
                Ok(size) if size > LARGEST => json!({
                    "path": entry.path,
                    "problem": format!("This file is larger than {} KB and was not read", LARGEST / 1024)
                }),
                _ => match files::read_text(root, &entry.path) {
                    Ok(file) => json!({ "path": file.path, "text": file.text }),
                    Err(error) => json!({ "path": entry.path, "problem": error.to_string() }),
                },
            });
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// An empty folder of the test's own, away from what another run left.
    fn project(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-snippets-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_files_of_snippets_of_both_folders_are_handed_over_and_a_file_that_cannot_be_is_named() {
        let project = project("both");
        let root = project.as_path();
        assert!(of_project(root).is_empty(), "a project without snippets has none");

        std::fs::create_dir_all(root.join(".vscode")).unwrap();
        std::fs::create_dir_all(root.join(".agent-editor")).unwrap();
        std::fs::create_dir_all(root.join(".vscode/more.code-snippets")).unwrap();
        std::fs::write(root.join(".vscode/team.code-snippets"), "{ \"Log\": { \"prefix\": \"lg\", \"body\": \"x\" } }")
            .unwrap();
        std::fs::write(root.join(".vscode/settings.json"), "{}").unwrap();
        std::fs::write(root.join(".vscode/picture.code-snippets"), [0xff, 0xfe, 0x00]).unwrap();
        std::fs::write(root.join(".agent-editor/Ours.CODE-SNIPPETS"), "{}").unwrap();
        std::fs::write(root.join(".agent-editor/large.code-snippets"), vec![b' '; (LARGEST + 1) as usize]).unwrap();
        std::fs::write(root.join("root.code-snippets"), "{}").unwrap();

        let found = of_project(root);
        let paths: Vec<&str> = found.iter().map(|file| file["path"].as_str().unwrap()).collect();
        assert_eq!(
            paths,
            [
                ".vscode/picture.code-snippets",
                ".vscode/team.code-snippets",
                ".agent-editor/large.code-snippets",
                ".agent-editor/Ours.CODE-SNIPPETS"
            ],
            "only files of snippets, of the two folders, by name"
        );
        assert_eq!(found[0]["problem"], "This is not a text file");
        assert_eq!(found[1]["text"], "{ \"Log\": { \"prefix\": \"lg\", \"body\": \"x\" } }");
        assert_eq!(found[2]["problem"], "This file is larger than 512 KB and was not read");
        assert_eq!(found[3]["text"], "{}");
        let _ = std::fs::remove_dir_all(&project);
    }

    #[test]
    fn no_more_files_are_read_than_a_project_can_need() {
        let project = project("many");
        std::fs::create_dir_all(project.join(".vscode")).unwrap();
        for at in 0..MOST_FILES + 3 {
            std::fs::write(project.join(format!(".vscode/{at:02}.code-snippets")), "{}").unwrap();
        }
        let found = of_project(&project);
        assert_eq!(found.len(), MOST_FILES + 1);
        assert_eq!(found[MOST_FILES]["problem"], "Only the first 30 files of snippets are read");
        let _ = std::fs::remove_dir_all(&project);
    }
}
