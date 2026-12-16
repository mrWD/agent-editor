//! What the user chose for typing in the editor: which key takes a suggestion,
//! how files are indented, after how many characters a line stands that
//! shows where a line of code gets too long, whether a file opens with
//! its imports folded, whether the first lines of the blocks around the
//! top of the screen are pinned above the code, and how many of them, and
//! whether abbreviations are offered among the suggestions.
//!
//! All are kept in the settings table and hold for every project. The
//! interface reads them with the other settings and applies them to the files
//! that are open; the core itself only keeps them and says no to values that
//! make no sense.
//!
//! Indentation is one choice for all files and a list of rules that override
//! it for the file endings they name. What is set here is what a new or empty
//! file gets. A file that is indented already keeps its own indentation, so
//! one file is never mixed: that is decided in the interface, which has the
//! text of the file.

use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The key that takes the suggestion picked in the list of completions.
pub(crate) const ACCEPT_WITH: &str = "editor.acceptWith";
/// The indentation, as JSON. Absent: the indentation the editor comes with.
pub(crate) const INDENT: &str = "editor.indent";

/// After how many characters the line for the longest line stands, or "off" for no line.
/// Absent: where the editor comes with it.
pub(crate) const RULER: &str = "editor.ruler";
/// Where that line stands until another place is chosen.
const RULER_AS_IT_COMES: u64 = 100;
/// The places it can stand at. Shorter than this no line of code is kept; longer and it is off every screen.
const RULER_FIRST: u64 = 20;
const RULER_LAST: u64 = 400;

/// "on" when a file opens with the imports at its head folded into one line. Absent: they are open.
pub(crate) const FOLD_IMPORTS: &str = "editor.foldImports";

/// "off" when no line is pinned above the code. Absent: lines are pinned.
pub(crate) const PINNED: &str = "editor.pinned";
/// How many lines are pinned at most. Absent: as many as the editor comes with.
pub(crate) const PINNED_MOST: &str = "editor.pinnedMost";
/// How many lines are pinned at most until another number is chosen.
const PINNED_AS_IT_COMES: u64 = 5;
/// The most that can be asked for. More than this and the pinned lines are the screen.
const PINNED_LAST: u64 = 10;

/// "off" when abbreviations (`!`, `ul>li*3`, `def`) are not offered among the suggestions. Absent: they are.
pub(crate) const ABBREVIATIONS: &str = "editor.abbreviations";

/// The widest indentation that can be set. Wider than this no code is written.
const WIDEST: u64 = 8;
/// How many rules there can be, and how many endings one rule can name. Far more than anyone needs.
const MOST_RULES: usize = 50;
const MOST_ENDINGS: usize = 40;

/// Which key takes a suggestion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AcceptWith {
    /// Tab takes it; Enter starts a new line even while the list is open.
    #[default]
    Tab,
    /// Enter takes it; Tab indents.
    Enter,
    /// Either key takes it.
    Either,
}

impl AcceptWith {
    /// Reads what the interface sent, and says in words what is wrong with it.
    pub(crate) fn read(value: &Value) -> Result<Self> {
        match value.as_str() {
            Some("tab") => Ok(Self::Tab),
            Some("enter") => Ok(Self::Enter),
            Some("either") => Ok(Self::Either),
            _ => bail!("A suggestion is accepted with \"tab\", \"enter\" or \"either\""),
        }
    }

    /// The word the setting is kept and sent as.
    pub(crate) fn word(self) -> &'static str {
        match self {
            Self::Tab => "tab",
            Self::Enter => "enter",
            Self::Either => "either",
        }
    }

    /// Reads what was kept. Anything else than the three words is the key the editor comes with.
    pub(crate) fn kept(text: Option<&str>) -> Self {
        text.and_then(|text| Self::read(&Value::from(text)).ok()).unwrap_or_default()
    }
}

/// Reads where the interface wants the line for the longest line: a number of characters, or
/// nothing for no line. Says in words what is wrong with anything else.
pub(crate) fn read_ruler(value: &Value) -> Result<Option<u64>> {
    if value.is_null() {
        return Ok(None);
    }
    value.as_u64().filter(|at| (RULER_FIRST..=RULER_LAST).contains(at)).map(Some).ok_or_else(|| {
        anyhow!(
            "The line for the longest line stands after a whole number of characters from {RULER_FIRST} to \
             {RULER_LAST}, or is left out"
        )
    })
}

/// The line for the longest line as it is kept: the number, or "off".
pub(crate) fn ruler_word(at: Option<u64>) -> String {
    at.map_or_else(|| "off".to_string(), |at| at.to_string())
}

/// Reads what was kept. Nothing, or anything that is no place for the line, is where the editor comes with it.
pub(crate) fn kept_ruler(text: Option<&str>) -> Option<u64> {
    match text {
        Some("off") => None,
        Some(text) => Some(
            text.parse::<u64>().ok().filter(|at| (RULER_FIRST..=RULER_LAST).contains(at)).unwrap_or(RULER_AS_IT_COMES),
        ),
        None => Some(RULER_AS_IT_COMES),
    }
}

/// Reads a switch of the editor the interface sent: on or off, and nothing else.
pub(crate) fn read_switch(name: &str, value: &Value) -> Result<bool> {
    value.as_bool().ok_or_else(|| anyhow!("{name} is on or off"))
}

/// A switch that is off until it is turned on, as it is kept: "on", or nothing at all.
pub(crate) fn off_unless_kept(text: Option<&str>) -> bool {
    text == Some("on")
}

/// A switch that is on until it is turned off, as it is kept: "off", or nothing at all.
pub(crate) fn on_unless_kept(text: Option<&str>) -> bool {
    text != Some("off")
}

/// Reads how many lines the interface wants pinned at most, and says in words what is wrong with anything else.
pub(crate) fn read_pinned_most(value: &Value) -> Result<u64> {
    value
        .as_u64()
        .filter(|most| (1..=PINNED_LAST).contains(most))
        .ok_or_else(|| anyhow!("The number of pinned lines is a whole number from 1 to {PINNED_LAST}"))
}

/// Reads what was kept. Nothing, or anything that is no such number, is what the editor comes with.
pub(crate) fn kept_pinned_most(text: Option<&str>) -> u64 {
    text.and_then(|text| text.parse::<u64>().ok())
        .filter(|most| (1..=PINNED_LAST).contains(most))
        .unwrap_or(PINNED_AS_IT_COMES)
}

/// The indentation of the files a rule names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndentRule {
    /// File endings without the dot ("ts"), or whole file names ("Makefile"). Compared without regard to case.
    pub extensions: Vec<String>,
    /// How many columns one step of indentation takes: the number of spaces, or how wide a tab is shown.
    pub size: u8,
    /// True for tabs, false for spaces.
    pub tabs: bool,
}

/// The indentation of all files, and the rules that override it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Indent {
    pub size: u8,
    pub tabs: bool,
    #[serde(default)]
    pub rules: Vec<IndentRule>,
}

impl Default for Indent {
    /// What the editor comes with: four spaces, two for what the web is written in, tabs where the language asks for them.
    fn default() -> Self {
        let rule = |extensions: &[&str], size: u8, tabs: bool| IndentRule {
            extensions: extensions.iter().map(|ending| ending.to_string()).collect(),
            size,
            tabs,
        };
        Self {
            size: 4,
            tabs: false,
            rules: vec![
                rule(
                    &[
                        "js", "jsx", "ts", "tsx", "mjs", "cjs", "json", "html", "css", "scss", "vue", "svelte", "yaml",
                        "yml", "md",
                    ],
                    2,
                    false,
                ),
                rule(&["go", "Makefile"], 4, true),
            ],
        }
    }
}

/// A width of indentation the interface sent.
fn size_of(value: Option<&Value>) -> Result<u8> {
    let size = value
        .and_then(Value::as_u64)
        .filter(|size| (1..=WIDEST).contains(size))
        .ok_or_else(|| anyhow!("The width of an indentation is a whole number from 1 to {WIDEST}"))?;
    Ok(size as u8)
}

/// Whether the interface asked for tabs. Left out means spaces.
fn tabs_of(value: Option<&Value>) -> Result<bool> {
    match value {
        None | Some(Value::Null) => Ok(false),
        Some(value) => value.as_bool().ok_or_else(|| anyhow!("Indentation is with tabs or with spaces")),
    }
}

/// A file ending as it is kept: without the dot or the star people write before it.
fn ending_of(value: &Value) -> Result<String> {
    let written = value.as_str().ok_or_else(|| anyhow!("Every file ending is a piece of text"))?.trim();
    let ending = written.trim_start_matches('*').trim_start_matches('.');
    if ending.is_empty() {
        bail!("A rule names at least one file ending, such as \"ts\"");
    }
    if ending.chars().count() > 32 || ending.contains(['/', '\\', '*']) || ending.chars().any(char::is_whitespace) {
        bail!("\"{written}\" cannot be a file ending: write it as \"ts\", or a whole file name as \"Makefile\"");
    }
    Ok(ending.to_string())
}

impl Indent {
    /// Reads the indentation the interface sent, and says in words what is wrong with it.
    pub(crate) fn read(value: &Value) -> Result<Self> {
        if !value.is_object() {
            bail!("Indentation is a width, tabs or spaces, and a list of rules");
        }
        let mut rules: Vec<IndentRule> = Vec::new();
        let listed = match value.get("rules") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(listed)) => listed.as_slice(),
            Some(_) => bail!("The rules of indentation are a list"),
        };
        if listed.len() > MOST_RULES {
            bail!("There can be {MOST_RULES} rules of indentation at most");
        }
        for one in listed {
            let endings = one.get("extensions").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
            if endings.len() > MOST_ENDINGS {
                bail!("One rule names {MOST_ENDINGS} file endings at most");
            }
            let mut extensions: Vec<String> = Vec::new();
            for ending in endings {
                let ending = ending_of(ending)?;
                let same = |known: &String| known.eq_ignore_ascii_case(&ending);
                if rules.iter().any(|rule| rule.extensions.iter().any(same)) {
                    bail!("\"{ending}\" is in two rules. A file ending can have one indentation only");
                }
                // Written twice in one rule: once is enough.
                if !extensions.iter().any(same) {
                    extensions.push(ending);
                }
            }
            if extensions.is_empty() {
                bail!("A rule names at least one file ending, such as \"ts\"");
            }
            rules.push(IndentRule { extensions, size: size_of(one.get("size"))?, tabs: tabs_of(one.get("tabs"))? });
        }
        Ok(Self { size: size_of(value.get("size"))?, tabs: tabs_of(value.get("tabs"))?, rules })
    }

    /// Reads what was kept. Nothing kept, or something this version cannot read, is what the editor comes with.
    pub(crate) fn kept(text: Option<&str>) -> Self {
        text.and_then(|text| serde_json::from_str::<Value>(text).ok())
            .and_then(|value| Self::read(&value).ok())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_line_for_the_longest_line_stands_after_100_characters_until_moved_or_taken_away() {
        assert_eq!(kept_ruler(None), Some(100));
        assert_eq!(kept_ruler(Some("80")), Some(80));
        assert_eq!(kept_ruler(Some("off")), None);
        assert_eq!(kept_ruler(Some("wide")), Some(100), "what is no place for it is where the editor comes with it");
        assert_eq!(kept_ruler(Some("5")), Some(100));
        assert_eq!(read_ruler(&json!(120)).unwrap(), Some(120));
        assert_eq!(read_ruler(&json!(20)).unwrap(), Some(20));
        assert_eq!(read_ruler(&json!(400)).unwrap(), Some(400));
        assert_eq!(read_ruler(&Value::Null).unwrap(), None);
        for wrong in [json!(19), json!(401), json!(80.5), json!(-80), json!("80"), json!(true)] {
            let why = read_ruler(&wrong).unwrap_err().to_string();
            assert!(why.contains("a whole number of characters from 20 to 400"), "{wrong}: {why}");
        }
        assert_eq!(kept_ruler(Some(&ruler_word(Some(88)))), Some(88));
        assert_eq!(kept_ruler(Some(&ruler_word(None))), None);
    }

    #[test]
    fn a_file_opens_with_its_imports_open_until_the_switch_is_turned_on() {
        assert!(!off_unless_kept(None));
        assert!(off_unless_kept(Some("on")));
        assert!(!off_unless_kept(Some("yes")), "a word nobody knows is the switch as it comes");
        assert!(read_switch("foldImports", &json!(true)).unwrap());
        assert!(!read_switch("foldImports", &json!(false)).unwrap());
        for wrong in [json!("on"), json!(1), Value::Null] {
            assert_eq!(read_switch("foldImports", &wrong).unwrap_err().to_string(), "foldImports is on or off");
        }
    }

    #[test]
    fn five_lines_are_pinned_above_the_code_until_turned_off_or_another_number_is_chosen() {
        assert!(on_unless_kept(None));
        assert!(!on_unless_kept(Some("off")));
        assert!(on_unless_kept(Some("no")), "a word nobody knows is the switch as it comes");
        assert_eq!(kept_pinned_most(None), 5);
        assert_eq!(kept_pinned_most(Some("3")), 3);
        assert_eq!(kept_pinned_most(Some("0")), 5, "what is no such number is what the editor comes with");
        assert_eq!(kept_pinned_most(Some("many")), 5);
        assert_eq!(read_pinned_most(&json!(1)).unwrap(), 1);
        assert_eq!(read_pinned_most(&json!(10)).unwrap(), 10);
        for wrong in [json!(0), json!(11), json!(2.5), json!(-3), json!("3"), Value::Null] {
            let why = read_pinned_most(&wrong).unwrap_err().to_string();
            assert_eq!(why, "The number of pinned lines is a whole number from 1 to 10", "{wrong}");
        }
    }

    #[test]
    fn tab_takes_a_suggestion_until_another_key_is_chosen() {
        assert_eq!(AcceptWith::kept(None), AcceptWith::Tab);
        assert_eq!(AcceptWith::kept(Some("enter")), AcceptWith::Enter);
        assert_eq!(AcceptWith::kept(Some("either")), AcceptWith::Either);
        assert_eq!(AcceptWith::kept(Some("space")), AcceptWith::Tab, "a word nobody knows is the default");
        assert_eq!(AcceptWith::read(&json!("tab")).unwrap().word(), "tab");
        assert!(
            AcceptWith::read(&json!("Space")).unwrap_err().to_string().contains("\"tab\", \"enter\" or \"either\"")
        );
        assert!(AcceptWith::read(&json!(true)).is_err());
    }

    #[test]
    fn the_editor_comes_with_four_spaces_two_for_the_web_and_tabs_for_go() {
        let indent = Indent::kept(None);
        assert_eq!((indent.size, indent.tabs), (4, false));
        let rule_of = |ending: &str| indent.rules.iter().find(|rule| rule.extensions.iter().any(|one| one == ending));
        for ending in ["js", "tsx", "json", "html", "scss", "yml", "md"] {
            let rule = rule_of(ending).unwrap_or_else(|| panic!("{ending} has a rule"));
            assert_eq!((rule.size, rule.tabs), (2, false), "{ending}");
        }
        for ending in ["go", "Makefile"] {
            assert!(rule_of(ending).unwrap_or_else(|| panic!("{ending} has a rule")).tabs, "{ending}");
        }
        assert!(rule_of("py").is_none() && rule_of("java").is_none());
        // What it comes with reads back as itself.
        assert_eq!(Indent::read(&json!(indent)).unwrap(), indent);
    }

    #[test]
    fn an_indentation_is_read_and_its_endings_are_tidied() {
        let read = Indent::read(&json!({
            "size": 4,
            "rules": [
                { "extensions": [" .ts ", "*.tsx", "ts"], "size": 2 },
                { "extensions": ["java"], "size": 4, "tabs": true }
            ]
        }))
        .unwrap();
        assert_eq!((read.size, read.tabs), (4, false));
        assert_eq!(read.rules[0], IndentRule { extensions: vec!["ts".into(), "tsx".into()], size: 2, tabs: false });
        assert_eq!(read.rules[1], IndentRule { extensions: vec!["java".into()], size: 4, tabs: true });
        // No rules at all is a choice too, and is kept as it is.
        let bare = Indent::read(&json!({ "size": 3, "tabs": true })).unwrap();
        assert_eq!(bare, Indent { size: 3, tabs: true, rules: vec![] });
        assert_eq!(Indent::kept(Some(&serde_json::to_string(&bare).unwrap())), bare);
        assert_eq!(Indent::kept(Some("not json")), Indent::default());
    }

    #[test]
    fn what_is_wrong_with_an_indentation_is_said() {
        let wrong = |value: Value| Indent::read(&value).unwrap_err().to_string();
        assert!(wrong(json!("four")).contains("a width, tabs or spaces"));
        assert!(wrong(json!({ "size": 0 })).contains("from 1 to 8"));
        assert!(wrong(json!({ "size": 9 })).contains("from 1 to 8"));
        assert!(wrong(json!({ "size": 2.5 })).contains("from 1 to 8"));
        assert!(wrong(json!({ "size": 4, "tabs": "yes" })).contains("tabs or with spaces"));
        assert!(wrong(json!({ "size": 4, "rules": {} })).contains("are a list"));
        assert!(wrong(json!({ "size": 4, "rules": [{ "extensions": [], "size": 2 }] })).contains("at least one"));
        assert!(wrong(json!({ "size": 4, "rules": [{ "extensions": ["."], "size": 2 }] })).contains("at least one"));
        assert!(wrong(json!({ "size": 4, "rules": [{ "extensions": ["a b"], "size": 2 }] })).contains("cannot be"));
        assert!(wrong(json!({ "size": 4, "rules": [{ "extensions": ["src/x"], "size": 2 }] })).contains("cannot be"));
        assert!(wrong(json!({ "size": 4, "rules": [{ "extensions": ["ts"] }] })).contains("from 1 to 8"));
        let twice = wrong(json!({
            "size": 4,
            "rules": [{ "extensions": ["ts"], "size": 2 }, { "extensions": ["TS"], "size": 4 }]
        }));
        assert!(twice.contains("\"TS\" is in two rules"), "{twice}");
    }
}
