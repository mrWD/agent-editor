//! How the frames of the Preview stand, kept for each project: the order they
//! were placed in, the one pinned first, the ones hidden for a while, and the
//! sets of widths and devices that were saved under a name.
//!
//! What is on screen is the task's (its widths and its devices); how it stands
//! is the project's, so every task of a project shows its frames the same way.
//! A frame is named by a key: `w:<width>` for a browser width, `ios:<udid>` for
//! a simulator, `android:<key>` for an emulator (`android:avd:<name>`) or a
//! device on a cable (`android:<serial>`). Nothing here asks a device anything.

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// How many frames an order, or a set, keeps at most.
const MAX_ITEMS: usize = 64;
/// How many sets a project keeps.
pub const MAX_SETS: usize = 24;
/// The longest name of a set, and of a frame inside one.
const MAX_NAME: usize = 60;
/// The longest key of a frame.
const MAX_KEY: usize = 160;
/// The narrowest and the widest browser width, as the interface allows them.
const WIDTHS: std::ops::RangeInclusive<u32> = 200..=3840;

/// A frame of a set: its key, and the name it had when the set was saved, to be shown before the device is found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Item {
    pub key: String,
    #[serde(default)]
    pub name: String,
}

/// Widths and devices saved under a name, to be shown again together.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Set {
    pub name: String,
    pub items: Vec<Item>,
}

/// How the frames of a project's Preview stand.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Arrangement {
    /// The keys in the order they were placed. A frame that is not in it stands after the ones that are.
    pub order: Vec<String>,
    /// The frame that stands first, whatever the order says.
    pub pinned: Option<String>,
    /// Frames that keep their place and are not drawn.
    pub hidden: Vec<String>,
    /// Whether the frames stand by kind (widths, then Apple, then Android) rather than as placed.
    pub by_kind: bool,
    pub sets: Vec<Set>,
}

/// Whether a text is the key of a frame.
pub fn is_key(text: &str) -> bool {
    if text.len() > MAX_KEY {
        return false;
    }
    let plain =
        |id: &str| !id.is_empty() && id.chars().all(|letter| letter.is_ascii_alphanumeric() || "._:-".contains(letter));
    if let Some(width) = text.strip_prefix("w:") {
        return width.len() <= 4
            && width.chars().all(|digit| digit.is_ascii_digit())
            && width.parse::<u32>().is_ok_and(|width| WIDTHS.contains(&width));
    }
    match text.split_once(':') {
        Some(("ios" | "android", id)) => plain(id),
        _ => false,
    }
}

/// A name as it is kept: on one line, without spaces at its ends, not too long.
fn clean_name(name: &str) -> String {
    let one_line = name.split_whitespace().collect::<Vec<_>>().join(" ");
    one_line.chars().take(MAX_NAME).collect()
}

/// Keys that are keys, each once, in the order they came, at most `MAX_ITEMS`.
fn clean_keys<'a>(keys: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut kept: Vec<String> = Vec::new();
    for key in keys {
        if is_key(key) && !kept.iter().any(|one| one == key) && kept.len() < MAX_ITEMS {
            kept.push(key.to_string());
        }
    }
    kept
}

fn clean_items(items: &[Item]) -> Vec<Item> {
    let mut kept: Vec<Item> = Vec::new();
    for item in items {
        if is_key(&item.key) && !kept.iter().any(|one| one.key == item.key) && kept.len() < MAX_ITEMS {
            kept.push(Item { key: item.key.clone(), name: clean_name(&item.name) });
        }
    }
    kept
}

impl Arrangement {
    /// What was stored, made into an arrangement that can be used: what is not right in it is left out,
    /// one part at a time.
    pub fn read(stored: Option<&str>) -> Arrangement {
        let Some(value) = stored.and_then(|text| serde_json::from_str::<Value>(text).ok()) else {
            return Arrangement::default();
        };
        let texts = |name: &str| -> Vec<String> {
            let list = value.get(name).and_then(Value::as_array);
            list.into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
        };
        let sets = value.get("sets").and_then(Value::as_array).into_iter().flatten();
        let sets = sets
            .filter_map(|set| {
                let name = set.get("name").and_then(Value::as_str)?.to_string();
                let items = set.get("items").and_then(Value::as_array).into_iter().flatten();
                let items = items
                    .filter_map(|one| {
                        let key = one.get("key").and_then(Value::as_str)?.to_string();
                        let name = one.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
                        Some(Item { key, name })
                    })
                    .collect();
                Some(Set { name, items })
            })
            .collect();
        Arrangement {
            order: texts("order"),
            pinned: value.get("pinned").and_then(Value::as_str).map(str::to_string),
            hidden: texts("hidden"),
            by_kind: value.get("byKind").and_then(Value::as_bool).unwrap_or(false),
            sets,
        }
        .cleaned()
    }

    fn cleaned(self) -> Arrangement {
        let mut sets: Vec<Set> = Vec::new();
        for set in self.sets {
            let name = clean_name(&set.name);
            let items = clean_items(&set.items);
            // A set without a name or without frames shows nothing; of two of one name the later one stands.
            if name.is_empty() || items.is_empty() {
                continue;
            }
            sets.retain(|one| !one.name.eq_ignore_ascii_case(&name));
            sets.push(Set { name, items });
        }
        sets.truncate(MAX_SETS);
        Arrangement {
            order: clean_keys(self.order.iter().map(String::as_str)),
            pinned: self.pinned.filter(|key| is_key(key)),
            hidden: clean_keys(self.hidden.iter().map(String::as_str)),
            by_kind: self.by_kind,
            sets,
        }
    }

    /// The arrangement with what the interface changed: any of `order`, `pinned` (a key, or null to
    /// unpin), `hidden` and `byKind`. A part that is given wrong is refused, not left out.
    pub fn arranged(&self, change: &Value) -> Result<Arrangement> {
        let keys = |name: &str| -> Result<Option<Vec<String>>> {
            let Some(given) = change.get(name) else { return Ok(None) };
            let Some(list) = given.as_array() else { bail!("{name} is a list of the keys of frames") };
            let texts: Vec<&str> = list.iter().filter_map(Value::as_str).collect();
            if texts.len() != list.len() || texts.iter().any(|key| !is_key(key)) {
                bail!("{name} holds something that is not the key of a frame");
            }
            Ok(Some(clean_keys(texts)))
        };
        let mut next = self.clone();
        if let Some(order) = keys("order")? {
            next.order = order;
        }
        if let Some(hidden) = keys("hidden")? {
            next.hidden = hidden;
        }
        match change.get("pinned") {
            None => {}
            Some(Value::Null) => next.pinned = None,
            Some(Value::String(key)) if is_key(key) => next.pinned = Some(key.clone()),
            Some(_) => bail!("pinned is the key of a frame, or null"),
        }
        match change.get("byKind") {
            None => {}
            Some(Value::Bool(by_kind)) => next.by_kind = *by_kind,
            Some(_) => bail!("byKind is true or false"),
        }
        Ok(next)
    }

    /// The arrangement with a set saved under a name. A set of that name (in any case) is replaced in
    /// its place; a new one comes last.
    pub fn with_set(&self, name: &str, items: &[Item]) -> Result<Arrangement> {
        let name = clean_name(name);
        if name.is_empty() {
            bail!("Give the set a name.");
        }
        let items = clean_items(items);
        if items.is_empty() {
            bail!("There is nothing on the screen to save as a set.");
        }
        let mut next = self.clone();
        let set = Set { name: name.clone(), items };
        let full = next.sets.len() >= MAX_SETS;
        match next.sets.iter_mut().find(|one| one.name.eq_ignore_ascii_case(&name)) {
            Some(same) => *same = set,
            None if full => bail!("A project keeps {MAX_SETS} sets. Remove one to save another."),
            None => next.sets.push(set),
        }
        Ok(next)
    }

    /// The arrangement without the set of that name (in any case).
    pub fn without_set(&self, name: &str) -> Arrangement {
        let name = clean_name(name);
        let mut next = self.clone();
        next.sets.retain(|one| !one.name.eq_ignore_ascii_case(&name));
        next
    }
}

/// Reads the frames of a set as the interface sends them: `[{ key, name }]`.
pub fn read_items(given: Option<&Value>) -> Result<Vec<Item>> {
    let Some(list) = given.and_then(Value::as_array) else { bail!("Missing parameter: items") };
    list.iter()
        .map(|one| {
            let key = one.get("key").and_then(Value::as_str).filter(|key| is_key(key));
            let Some(key) = key else { bail!("items holds something that is not the key of a frame") };
            let name = one.get("name").and_then(Value::as_str).unwrap_or_default();
            Ok(Item { key: key.to_string(), name: name.to_string() })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(key: &str, name: &str) -> Item {
        Item { key: key.into(), name: name.into() }
    }

    #[test]
    fn a_key_names_a_width_a_simulator_an_emulator_or_a_device_on_a_cable() {
        for key in [
            "w:320",
            "w:3840",
            "ios:3E7E567C-C688-4AF4-849C-46A71BA4C0E6",
            "android:avd:Pixel_9_API_35",
            "android:1eaed69e",
            "android:192.168.1.5:5555",
        ] {
            assert!(is_key(key), "{key}");
        }
        for key in ["w:199", "w:3841", "w:0320x", "w:", "ios:", "ios:a b", "android:x;reboot", "mac:1", "320", ""] {
            assert!(!is_key(key), "{key}");
        }
        assert!(!is_key(&format!("ios:{}", "A".repeat(200))));
    }

    #[test]
    fn what_was_stored_is_read_without_what_is_not_right_in_it() {
        let stored = json!({
            "order": ["ios:AAAA", "w:320", "w:5", "ios:AAAA", "android:avd:Pixel_9"],
            "pinned": "not a key",
            "hidden": ["w:1600", 7],
            "byKind": true,
            "sets": [
                { "name": "  Small\n screens ", "items": [{ "key": "w:320", "name": "Phone 320" }, { "key": "bad" }] },
                { "name": "", "items": [{ "key": "w:768" }] },
                { "name": "Nothing", "items": [] },
                { "name": "small SCREENS", "items": [{ "key": "w:375" }] }
            ]
        });
        let read = Arrangement::read(Some(&stored.to_string()));
        assert_eq!(read.order, ["ios:AAAA", "w:320", "android:avd:Pixel_9"]);
        assert_eq!(read.pinned, None);
        assert_eq!(read.hidden, ["w:1600"]);
        assert!(read.by_kind);
        // A set without a name or without frames is left out; of two of one name the later one stands, under its own name.
        assert_eq!(read.sets, [Set { name: "small SCREENS".into(), items: vec![item("w:375", "")] }]);
        let named = Arrangement::read(Some(
            &json!({ "sets": [{ "name": "  Small\n screens ", "items": [{ "key": "w:320", "name": "Phone 320" }, { "key": "bad" }] }] })
                .to_string(),
        ));
        assert_eq!(named.sets, [Set { name: "Small screens".into(), items: vec![item("w:320", "Phone 320")] }]);
        assert_eq!(Arrangement::read(Some("not json")), Arrangement::default());
        assert_eq!(Arrangement::read(None), Arrangement::default());
    }

    #[test]
    fn the_order_the_pin_and_what_is_hidden_change_by_themselves() {
        let now = Arrangement {
            order: vec!["w:320".into(), "ios:AAAA".into()],
            pinned: Some("ios:AAAA".into()),
            ..Arrangement::default()
        };
        let moved = now.arranged(&json!({ "order": ["ios:AAAA", "w:320", "w:320", "w:768"] })).unwrap();
        assert_eq!(moved.order, ["ios:AAAA", "w:320", "w:768"], "each key once");
        assert_eq!(moved.pinned.as_deref(), Some("ios:AAAA"), "what was not given stays");
        let unpinned = moved.arranged(&json!({ "pinned": null, "hidden": ["w:768"], "byKind": true })).unwrap();
        assert_eq!(
            (unpinned.pinned, unpinned.hidden.clone(), unpinned.by_kind),
            (None, vec!["w:768".to_string()], true)
        );
        assert_eq!(unpinned.order, moved.order);
        assert!(now.arranged(&json!({ "order": "w:320" })).is_err());
        assert!(now.arranged(&json!({ "order": ["w:320", "nope"] })).is_err());
        assert!(now.arranged(&json!({ "pinned": 3 })).is_err());
        assert!(now.arranged(&json!({ "byKind": "yes" })).is_err());
        let long: Vec<String> = (200..400).map(|width| format!("w:{width}")).collect();
        assert_eq!(now.arranged(&json!({ "order": long })).unwrap().order.len(), MAX_ITEMS);
    }

    #[test]
    fn a_set_is_saved_under_its_name_replaced_by_one_of_the_same_name_and_removed() {
        let none = Arrangement::default();
        let small =
            none.with_set(" Small screens ", &[item("w:320", "Phone 320"), item("ios:AAAA", "iPhone 16")]).unwrap();
        let both = small.with_set("Desktop widths", &[item("w:1024", ""), item("w:1440", "")]).unwrap();
        assert_eq!(
            both.sets.iter().map(|set| set.name.as_str()).collect::<Vec<_>>(),
            ["Small screens", "Desktop widths"]
        );
        // The same name in another case replaces it, in its place.
        let again = both.with_set("SMALL SCREENS", &[item("w:375", "Phone 375")]).unwrap();
        assert_eq!(again.sets[0], Set { name: "SMALL SCREENS".into(), items: vec![item("w:375", "Phone 375")] });
        assert_eq!(again.sets.len(), 2);
        assert_eq!(again.without_set("small screens").sets.len(), 1);
        assert_eq!(again.without_set("Nothing of that name"), again);
        assert!(none.with_set("  ", &[item("w:320", "")]).is_err());
        assert!(none.with_set("Empty", &[item("bad", "")]).is_err());
        let mut full = Arrangement::default();
        for n in 0..MAX_SETS {
            full = full.with_set(&format!("Set {n}"), &[item("w:320", "")]).unwrap();
        }
        assert!(full.with_set("One more", &[item("w:320", "")]).is_err());
        assert!(full.with_set("Set 3", &[item("w:768", "")]).is_ok(), "one that is there is still replaced");
    }

    #[test]
    fn the_frames_of_a_set_are_read_whole_or_not_at_all() {
        let read = read_items(Some(&json!([{ "key": "w:320", "name": "Phone 320" }, { "key": "ios:AAAA" }]))).unwrap();
        assert_eq!(read, [item("w:320", "Phone 320"), item("ios:AAAA", "")]);
        assert!(read_items(Some(&json!([{ "key": "w:320" }, { "key": "x" }]))).is_err());
        assert!(read_items(Some(&json!({}))).is_err());
        assert!(read_items(None).is_err());
    }
}
