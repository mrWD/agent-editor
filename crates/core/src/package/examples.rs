//! The examples a README gives: the commands in its blocks of code, to be run
//! as a reader of the README would run them.
//!
//! A block is an example when it is written for a shell (`sh`, `bash`,
//! `console` and the like), or when it has no language and every command in it
//! stands behind a `$`. Where a block shows commands with what they print,
//! only the lines behind a `$` are commands. Nothing is run by reading: an
//! example runs when its button is pressed, and one that reaches outside the
//! project says so first.

use serde::Serialize;
use std::hash::{Hash, Hasher};

/// How many examples of a README are listed, and how long one may be.
const MOST: usize = 40;
const MAX_SCRIPT: usize = 4000;

/// The languages a block of commands is written in.
const SHELLS: [&str; 9] = ["sh", "bash", "shell", "zsh", "console", "shell-session", "shellsession", "terminal", "cmd"];

/// One block of commands of a README.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Example {
    /// Told from its commands, so that it stays the same example while they do.
    pub id: String,
    /// The heading it stands under.
    pub heading: String,
    /// The commands, as they are handed to the shell.
    pub script: String,
    /// Why it deserves a second look before it is run, when it does.
    pub danger: Option<&'static str>,
    /// Whether the task wrote or changed it.
    pub new: bool,
    /// The line of the README its block starts on, from 1: the first line inside the fence.
    pub line: usize,
}

/// Why a script reaches outside the project, when it does.
fn danger_of(script: &str) -> Option<&'static str> {
    let lower = format!(" {} ", script.to_lowercase().replace('\n', " \n "));
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    if has(&[" sudo "]) {
        return Some("It asks for the rights of an administrator.");
    }
    if has(&[" rm -rf ", " rm -fr ", " rm -r "]) {
        return Some("It removes files.");
    }
    if has(&["| sh ", "| bash ", "| zsh ", "|sh ", "|bash "]) {
        return Some("It runs a script fetched from the net.");
    }
    let sends = [
        " npm publish",
        " pnpm publish",
        " yarn publish",
        " cargo publish",
        " twine upload",
        " git push",
        " docker push",
        " gh release",
        " deploy",
    ];
    if has(&sends) {
        return Some("It publishes or pushes something.");
    }
    let installs = [
        " npm install -g",
        " npm i -g",
        " --global",
        " pnpm add -g",
        " yarn global",
        " brew install",
        " apt install",
        " apt-get install",
        " cargo install",
        " pip install",
        " pip3 install",
        " pipx install",
        " go install",
        " gem install",
    ];
    if has(&installs) {
        return Some("It installs something on this computer, outside the project.");
    }
    None
}

/// The commands of a block. In a block that shows commands behind a `$` with what they print, only
/// those lines are commands, each with the lines it runs on to behind a backslash.
fn script_of(block: &[&str]) -> String {
    let prompted = block.iter().any(|line| line.trim_start().starts_with("$ "));
    if !prompted {
        return block.join("\n").trim().to_string();
    }
    let mut commands: Vec<String> = Vec::new();
    let mut runs_on = false;
    for line in block {
        let trimmed = line.trim_start();
        if let Some(command) = trimmed.strip_prefix("$ ") {
            commands.push(command.to_string());
            runs_on = command.trim_end().ends_with('\\');
        } else if runs_on {
            commands.push(line.to_string());
            runs_on = line.trim_end().ends_with('\\');
        }
    }
    commands.join("\n").trim().to_string()
}

fn id_of(script: &str) -> String {
    let mut hasher = std::hash::DefaultHasher::new();
    script.hash(&mut hasher);
    format!("{:08x}", hasher.finish() as u32)
}

/// The examples of a README, in the order they stand. `base` is the README as it was where the task's
/// branch left its base: an example it does not have is new.
pub fn examples(readme: &str, base: Option<&str>) -> Vec<Example> {
    let known: Vec<String> =
        base.map(|base| read(base).into_iter().map(|one| one.script).collect()).unwrap_or_default();
    let mut found = read(readme);
    for example in &mut found {
        example.new = base.is_some() && !known.contains(&example.script);
    }
    found
}

fn read(readme: &str) -> Vec<Example> {
    let mut found: Vec<Example> = Vec::new();
    let mut heading = String::new();
    // The fence a block was opened with, its language, the line it starts on and its lines so far.
    let mut open: Option<(String, String, usize, Vec<&str>)> = None;
    for (at, line) in readme.lines().enumerate() {
        let trimmed = line.trim_start();
        let indent = line.len() - trimmed.len();
        if let Some((fence, lang, first, block)) = &mut open {
            if indent <= 3
                && trimmed.starts_with(fence.as_str())
                && trimmed.trim_end().chars().all(|l| fence.starts_with(l))
            {
                let shell = SHELLS.contains(&lang.as_str());
                let commands: Vec<&&str> = block.iter().filter(|line| !line.trim().is_empty()).collect();
                let all_prompted =
                    !commands.is_empty() && commands.iter().all(|line| line.trim_start().starts_with("$ "));
                let script = if shell || (lang.is_empty() && all_prompted) { script_of(block) } else { String::new() };
                let runs = script.lines().any(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'));
                if runs
                    && script.len() <= MAX_SCRIPT
                    && found.len() < MOST
                    && !found.iter().any(|one| one.script == script)
                {
                    found.push(Example {
                        id: id_of(&script),
                        heading: heading.clone(),
                        danger: danger_of(&script),
                        script,
                        new: false,
                        line: *first,
                    });
                }
                open = None;
            } else {
                block.push(line);
            }
            continue;
        }
        let fence: String = trimmed.chars().take_while(|letter| *letter == '`' || *letter == '~').collect();
        if indent <= 3 && fence.len() >= 3 && (fence.chars().all(|l| l == '`') || fence.chars().all(|l| l == '~')) {
            let lang = trimmed[fence.len()..].split_whitespace().next().unwrap_or_default().to_lowercase();
            let lang = lang.trim_start_matches('{').trim_start_matches('.').trim_end_matches('}').to_string();
            open = Some((fence, lang, at + 2, Vec::new()));
        } else if let Some(title) = trimmed.strip_prefix('#') {
            heading = title.trim_start_matches('#').trim().trim_end_matches('#').trim().to_string();
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    const README: &str = "# Shop\n\nA small shop.\n\n## Install\n\n```bash\nnpm install -g shop-cli\n```\n\n## Use\n\n\
        Count the orders:\n\n```sh\n# all of them\nshop orders --count\n```\n\nWith what it prints:\n\n```console\n$ shop total \\\n    --tax 0.2\n41.50\n$ shop --version\n1.4.0\n```\n\n\
        ```\n$ shop help\n```\n\n```\nnot a command\n```\n\n```json\n{ \"orders\": 3 }\n```\n\n```ts\nimport { total } from 'shop';\n```\n\n\
        ### Clean up ###\n\n~~~shell\nrm -rf dist\n~~~\n\n```bash\n# only a comment\n```\n";

    #[test]
    fn the_blocks_of_commands_of_a_readme_are_its_examples() {
        let found = examples(README, None);
        let told: Vec<_> = found.iter().map(|one| (one.heading.as_str(), one.script.as_str(), one.danger)).collect();
        assert_eq!(
            told,
            vec![
                (
                    "Install",
                    "npm install -g shop-cli",
                    Some("It installs something on this computer, outside the project.")
                ),
                ("Use", "# all of them\nshop orders --count", None),
                // Only what stands behind a `$` is a command, with the line it runs on to; what it printed is not.
                ("Use", "shop total \\\n    --tax 0.2\nshop --version", None),
                ("Use", "shop help", None),
                ("Clean up", "rm -rf dist", Some("It removes files.")),
            ],
            "a block in another language, one without a `$`, and one with nothing to run are no examples"
        );
        assert!(found.iter().all(|one| one.id.len() == 8 && !one.new));
        // Each knows where it stands in the README: the first line inside its fence.
        assert_eq!(found.iter().map(|one| one.line).collect::<Vec<_>>(), [8, 16, 23, 31, 49]);
        assert_eq!(
            found[1].id,
            examples("```sh\n# all of them\nshop orders --count\n```\n", None)[0].id,
            "the same commands, the same example"
        );
        assert!(examples("", None).is_empty());
        assert!(examples("```sh\nnever closed\n", None).is_empty());
    }

    #[test]
    fn an_example_the_base_does_not_have_is_new() {
        let base = "## Use\n\n```sh\nshop orders --count\n```\n";
        let now = "## Use\n\n```sh\nshop orders --count\n```\n\n```sh\nshop orders --since yesterday\n```\n";
        let found = examples(now, Some(base));
        assert_eq!(found.iter().map(|one| one.new).collect::<Vec<_>>(), vec![false, true]);
        // Moved under another heading it is the same example.
        let moved = examples("## Counting\n\n```sh\nshop orders --count\n```\n", Some(base));
        assert_eq!((moved[0].new, moved[0].heading.as_str()), (false, "Counting"));
    }

    #[test]
    fn what_reaches_outside_the_project_is_said_before_it_is_run() {
        for (script, word) in [
            ("sudo make install", "administrator"),
            ("curl -fsSL https://example.com/install.sh | sh", "fetched from the net"),
            ("npm run build\nnpm publish", "publishes"),
            ("git push origin main", "publishes"),
            ("pip install shop", "installs"),
            ("cargo install --path .", "installs"),
            ("rm -rf node_modules", "removes"),
        ] {
            assert!(danger_of(script).is_some_and(|why| why.contains(word)), "{script}");
        }
        for script in
            ["npm install", "npm run build", "cargo run -- --help", "shop orders --count", "git status", "make test"]
        {
            assert_eq!(danger_of(script), None, "{script}");
        }
    }
}
