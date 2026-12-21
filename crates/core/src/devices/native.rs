//! The Mirror in an app of its own on a device: no page, so no script of ours.
//!
//! A tap on the picture of the device that leads is told to the core as a place. Before it is
//! passed on, the device is asked what is there: `idb ui describe-point` on a simulator, the
//! layout `uiautomator dump` writes on an emulator. That gives the element's id for tests
//! (`accessibilityIdentifier` on iOS, the resource id on Android: what `testID` of React Native and
//! `Semantics(identifier:)` of Flutter set) and its label. Every device that follows is then asked
//! for that same element, by id, and taps it or sets its text: never the same place, because the
//! screens differ.
//!
//! A device that follows waits a while for the element, and says that it is not there when it does
//! not come: the interface marks it "out of step" then, rather than having it guess.
//!
//! On a simulator this goes through `idb` (`ui wait`, `ui tap`, `ui set-value`, matched by
//! `AXUniqueId`); on an emulator through `adb` alone: the layout is read again until the element
//! is in it, and its middle is tapped.

use super::{Devices, Kind, NEEDS_IDB, QUICK, Session, android_text, failure, place};
use crate::tools::Ran;
use anyhow::{Result, anyhow, bail};
use quick_xml::events::Event;
use serde::Serialize;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// How long a device that follows waits for the element before it says it is not there.
const WAIT: Duration = Duration::from_secs(5);
/// How soon an emulator's layout is read again while the element is waited for.
const LOOK_AGAIN: Duration = Duration::from_millis(400);
/// The longest id, label or text an element is told by.
const MAX_WORDS: usize = 300;
/// Where `uiautomator` writes the layout so that it comes back at once, without a file on the device.
const LAYOUT: [&str; 4] = ["exec-out", "uiautomator", "dump", "/dev/tty"];

/// An element of an app, as the device it was tapped on describes it, so another device can find the same one.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(super) struct Element {
    /// What the app named it for tests: the accessibility identifier on iOS, the resource id on
    /// Android without the package before it ("com.shop:id/pay" is "pay").
    pub id: String,
    /// What it says to a screen reader, or else its text.
    pub label: String,
    /// "button", "field", "switch" or "element": how it is spoken of.
    pub kind: String,
}

impl Element {
    /// Reads an element the interface hands back. `None` when there is nothing to find it by.
    pub fn read(raw: Option<&Value>) -> Option<Element> {
        let raw = raw?;
        let text = |name: &str| {
            let said = raw.get(name).and_then(Value::as_str).unwrap_or_default().trim();
            said.chars().take(MAX_WORDS).collect::<String>()
        };
        let kind = match text("kind").as_str() {
            kind @ ("button" | "field" | "switch") => kind.to_string(),
            _ => "element".into(),
        };
        let element = Element { id: text("id"), label: text("label"), kind };
        (!element.id.is_empty() || !element.label.is_empty()).then_some(element)
    }

    /// "no such button": what a device says when the element is not on its screen.
    fn missing(&self) -> String {
        format!("no such {}", self.kind)
    }
}

/// What a device that follows is asked to do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Action {
    Tap(Element),
    /// Text set in the field, whole: the field that was tapped last on the device that leads, when known.
    Text(Option<Element>, String),
}

impl Action {
    pub fn read(params: &Value) -> Result<Action> {
        let action = params.get("action").ok_or_else(|| anyhow!("Missing parameter: action"))?;
        let target = Element::read(action.get("target"));
        match action.get("kind").and_then(Value::as_str) {
            Some("tap") => Ok(Action::Tap(target.ok_or_else(|| anyhow!("The element has nothing to find it by"))?)),
            Some("text") => {
                let text = action.get("text").and_then(Value::as_str).unwrap_or_default();
                if text.is_empty() || text.chars().count() > super::MAX_TYPED {
                    bail!("The text is empty or too long to repeat");
                }
                Ok(Action::Text(target, text.to_string()))
            }
            _ => bail!("Missing parameter: action.kind (tap or text)"),
        }
    }
}

/// How a simulator's element is spoken of, from what `idb` calls its type and role.
fn ios_kind(kind: &str, role: &str) -> &'static str {
    match (kind, role) {
        ("TextField" | "SecureTextField" | "SearchField" | "TextView", _) | (_, "AXTextField" | "AXTextArea") => {
            "field"
        }
        ("Switch" | "Toggle", _) | (_, "AXSwitch" | "AXCheckBox") => "switch",
        ("Button" | "Link" | "Cell" | "Tab", _) | (_, "AXButton" | "AXLink") => "button",
        _ => "element",
    }
}

/// Reads what `idb ui describe-point --json` says of the element under a point.
fn element_of_simulator(said: &str) -> Option<Element> {
    let said: Value = serde_json::from_str(said.trim()).ok()?;
    // Some versions print a list of one.
    let said = match said {
        Value::Array(list) => list.into_iter().next()?,
        other => other,
    };
    let text = |name: &str| {
        let value = said.get(name).and_then(Value::as_str).unwrap_or_default().trim();
        value.chars().take(MAX_WORDS).collect::<String>()
    };
    let kind = ios_kind(&text("type"), &text("role")).to_string();
    let element = Element { id: text("AXUniqueId"), label: text("AXLabel"), kind };
    (!element.id.is_empty() || !element.label.is_empty()).then_some(element)
}

/// One element of the layout `uiautomator dump` writes.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Node {
    id: String,
    label: String,
    kind: &'static str,
    /// Left, top, right and bottom, in the pixels of the screen.
    bounds: (i64, i64, i64, i64),
}

impl Node {
    fn contains(&self, x: i64, y: i64) -> bool {
        let (left, top, right, bottom) = self.bounds;
        (left..right).contains(&x) && (top..bottom).contains(&y)
    }

    fn area(&self) -> i64 {
        let (left, top, right, bottom) = self.bounds;
        (right - left).max(0) * (bottom - top).max(0)
    }

    fn middle(&self) -> (i64, i64) {
        let (left, top, right, bottom) = self.bounds;
        ((left + right) / 2, (top + bottom) / 2)
    }

    fn element(&self) -> Element {
        Element { id: self.id.clone(), label: self.label.clone(), kind: self.kind.to_string() }
    }
}

/// "[0,63][1080,210]": where a node stands.
fn bounds_of(text: &str) -> Option<(i64, i64, i64, i64)> {
    let numbers: Vec<i64> = text
        .split(|c: char| !c.is_ascii_digit() && c != '-')
        .filter(|part| !part.is_empty())
        .map(str::parse)
        .collect::<Result<_, _>>()
        .ok()?;
    match numbers[..] {
        [left, top, right, bottom] => Some((left, top, right, bottom)),
        _ => None,
    }
}

/// An Android resource id without its package: "com.shop:id/pay" is "pay". React Native and Flutter give it bare.
fn bare_id(id: &str) -> &str {
    id.split_once(":id/").map_or(id, |(_, name)| name)
}

/// How an emulator's element is spoken of, from its class.
fn android_kind(class: &str) -> &'static str {
    let short = class.rsplit('.').next().unwrap_or(class);
    match short {
        "EditText" | "AutoCompleteTextView" | "TextInputEditText" => "field",
        "Switch" | "SwitchCompat" | "CheckBox" | "ToggleButton" | "RadioButton" => "switch",
        "Button" | "ImageButton" | "MaterialButton" => "button",
        _ => "element",
    }
}

/// Reads the layout `uiautomator dump` wrote. What comes before and after it ("UI hierchary dumped to …") is left out.
fn nodes_of(said: &str) -> Vec<Node> {
    let Some(start) = said.find("<hierarchy") else { return Vec::new() };
    let end = said.rfind("</hierarchy>").map_or(said.len(), |at| at + "</hierarchy>".len());
    let mut reader = quick_xml::Reader::from_str(&said[start..end]);
    let mut nodes = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(tag) | Event::Empty(tag)) if tag.local_name().as_ref() == "node" => {
                let mut read = std::collections::HashMap::new();
                for attribute in tag.attributes().flatten() {
                    let name = attribute.key.as_ref().to_string();
                    let value = attribute
                        .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                        .map(|value| value.into_owned())
                        .unwrap_or_default();
                    read.insert(name, value);
                }
                let get = |name: &str| read.get(name).map(|value| value.trim()).unwrap_or_default();
                let Some(bounds) = bounds_of(get("bounds")) else { continue };
                let label = if get("content-desc").is_empty() { get("text") } else { get("content-desc") };
                nodes.push(Node {
                    id: bare_id(get("resource-id")).chars().take(MAX_WORDS).collect(),
                    label: label.chars().take(MAX_WORDS).collect(),
                    kind: android_kind(get("class")),
                    bounds,
                });
            }
            Ok(Event::Eof) | Err(_) => break,
            Ok(_) => {}
        }
    }
    nodes
}

/// The element under a point: the smallest one there that can be found again, by an id or a label.
fn node_at(nodes: &[Node], x: i64, y: i64) -> Option<&Node> {
    nodes
        .iter()
        .filter(|node| node.contains(x, y) && (!node.id.is_empty() || !node.label.is_empty()))
        .min_by_key(|node| node.area())
}

/// Where the element is on a layout: by its id when it has one, else by its label.
fn found<'a>(nodes: &'a [Node], element: &Element) -> Option<&'a Node> {
    if !element.id.is_empty() {
        return nodes.iter().find(|node| node.id == element.id && node.area() > 0);
    }
    nodes.iter().find(|node| node.label == element.label && node.area() > 0)
}

/// What a device's tool said when the element did not come: "no such button" when it said as much,
/// else its own words.
fn not_there(element: &Element, said: &str) -> String {
    let lower = said.to_lowercase();
    let missing = ["no element", "not found", "no match", "timed out", "timeout", "did not appear", "could not find"];
    if said.is_empty() || missing.iter().any(|word| lower.contains(word)) {
        element.missing()
    } else {
        said.chars().take(200).collect()
    }
}

impl Devices {
    /// What is under a tap on the picture of a device, asked before the tap is passed on: the element
    /// a device that follows is to find. `None` when the device would not say, or nothing there has
    /// an id or a label.
    pub(super) async fn element_at(&self, at: (&str, &str), session: &Session, x: f64, y: f64) -> Option<Element> {
        let size = session.size?;
        match session.kind {
            Kind::Ios => {
                self.idb()?;
                let scale = self.points_of(at, session, size).await;
                let (x, y) = place(size, x, y);
                let point = [x, y].map(|pixel| (f64::from(pixel) / scale).round().to_string());
                let rest = ["--json".to_string(), point[0].clone(), point[1].clone()];
                let ran = self.ask_idb(&session.id, ["ui", "describe-point"], &rest).await.ok().filter(Ran::ok)?;
                element_of_simulator(&ran.text())
            }
            Kind::Android => {
                let (x, y) = place(size, x, y);
                let ran = self.ask_adb(&session.id, LAYOUT, QUICK).await.ok().filter(Ran::ok)?;
                node_at(&nodes_of(&ran.text()), i64::from(x), i64::from(y)).map(Node::element)
            }
        }
    }

    /// Repeats on the device of a slot what was done on the device that leads. Gives `{ ok: true }`, or
    /// `{ ok: false, why }` with why in a few words: "no such button".
    pub(super) async fn repeat(&self, (task_id, slot): (&str, &str), action: Action) -> Result<Value> {
        let session = self.session(task_id, slot)?;
        let done = match session.kind {
            Kind::Ios => self.repeat_on_simulator(&session, &action).await?,
            Kind::Android => self.repeat_on_emulator(&session, &action).await?,
        };
        Ok(match done {
            None => json!({ "ok": true }),
            Some(why) => json!({ "ok": false, "why": why }),
        })
    }

    /// `None` when it was done, else why not.
    async fn repeat_on_simulator(&self, session: &Session, action: &Action) -> Result<Option<String>> {
        if self.idb().is_none() {
            bail!(NEEDS_IDB);
        }
        let id = session.id.as_str();
        let target = match action {
            Action::Tap(element) => Some(element),
            Action::Text(element, _) => element.as_ref(),
        };
        let Some(element) = target else {
            // Text with no field to set it in: typed where the cursor is, in one go.
            let Action::Text(_, text) = action else { unreachable!() };
            let ran = self.ask_idb(id, ["ui", "text"], &["--".to_string(), text.clone()]).await;
            return Ok(failure(&ran));
        };
        let (key, value) =
            if element.id.is_empty() { ("AXLabel", &element.label) } else { ("AXUniqueId", &element.id) };
        let matched = ["--match-key".to_string(), key.to_string()];
        let mut wait = matched.to_vec();
        wait.extend(["--timeout".to_string(), WAIT.as_secs().to_string(), "--".to_string(), value.clone()]);
        let waited = self.ask_idb(id, ["ui", "wait"], &wait).await;
        if let Some(said) = failure(&waited) {
            return Ok(Some(not_there(element, if said == "it did not answer in time" { "" } else { &said })));
        }
        let ran = match action {
            Action::Tap(_) => {
                let mut rest = matched.to_vec();
                rest.extend(["--".to_string(), value.clone()]);
                self.ask_idb(id, ["ui", "tap"], &rest).await
            }
            Action::Text(_, text) => {
                let mut rest = matched.to_vec();
                rest.extend(["--".to_string(), value.clone(), text.clone()]);
                self.ask_idb(id, ["ui", "set-value"], &rest).await
            }
        };
        Ok(failure(&ran))
    }

    async fn repeat_on_emulator(&self, session: &Session, action: &Action) -> Result<Option<String>> {
        let id = session.id.as_str();
        // Checked before anything is touched: an emulator takes plain Latin letters only.
        let typed = match action {
            Action::Text(_, text) => Some(android_text(text)?),
            Action::Tap(_) => None,
        };
        let target = match action {
            Action::Tap(element) => Some(element),
            Action::Text(element, _) => element.as_ref(),
        };
        if let Some(element) = target {
            let limit = self.tools.limit(WAIT);
            let until = Instant::now() + limit;
            let middle = loop {
                let ran = self.ask_adb(id, LAYOUT, QUICK).await;
                if let Ok(read) = &ran
                    && read.ok()
                    && let Some(node) = found(&nodes_of(&read.text()), element)
                {
                    break node.middle();
                }
                if Instant::now() >= until {
                    let said = failure(&ran).unwrap_or_default();
                    return Ok(Some(not_there(element, &said)));
                }
                tokio::time::sleep(LOOK_AGAIN.min(limit / 4)).await;
            };
            let [x, y] = [middle.0, middle.1].map(|at| at.to_string());
            if let Some(said) = failure(&self.ask_adb(id, ["shell", "input", "tap", &x, &y], QUICK).await) {
                return Ok(Some(said));
            }
        }
        let Some(typed) = typed else { return Ok(None) };
        Ok(failure(&self.ask_adb(id, ["shell", "input", "text", &typed], QUICK).await))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_idb_says_is_under_a_point_is_read_as_an_element() {
        let said = r#"{"AXFrame":"{{16, 120}, {358, 44}}","AXUniqueId":"pay","frame":{"y":120,"x":16,"width":358,"height":44},
            "role_description":"button","AXLabel":"Pay now","content_required":false,"type":"Button","title":null,
            "help":null,"custom_actions":[],"AXValue":null,"enabled":true,"role":"AXButton","subrole":null}"#;
        assert_eq!(
            element_of_simulator(said),
            Some(Element { id: "pay".into(), label: "Pay now".into(), kind: "button".into() })
        );
        let field = r#"[{"AXUniqueId":"","AXLabel":"Email","type":"TextField","role":"AXTextField"}]"#;
        assert_eq!(
            element_of_simulator(field),
            Some(Element { id: String::new(), label: "Email".into(), kind: "field".into() })
        );
        // Nothing to find it by again: no element.
        assert_eq!(element_of_simulator(r#"{"AXUniqueId":null,"AXLabel":"","type":"Other"}"#), None);
        assert_eq!(element_of_simulator("idb: error"), None);
    }

    const LAYOUT_SAID: &str = r#"<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.shop" content-desc="" bounds="[0,0][1080,2400]">
<node index="0" text="Pay now" resource-id="com.shop:id/pay" class="android.widget.Button" package="com.shop" content-desc="" bounds="[40,1000][1040,1150]" />
<node index="1" text="" resource-id="email" class="android.widget.EditText" package="com.shop" content-desc="Email &amp; login" bounds="[40,600][1040,740]" />
<node index="2" text="Hello" resource-id="" class="android.widget.TextView" package="com.shop" content-desc="" bounds="[40,200][600,260]" />
</node></hierarchy>UI hierchary dumped to: /dev/tty"#;

    #[test]
    fn the_layout_of_an_emulator_is_read_with_where_each_element_stands() {
        let nodes = nodes_of(LAYOUT_SAID);
        assert_eq!(nodes.len(), 4);
        assert_eq!(nodes[1].id, "pay", "the package is left out of the id");
        assert_eq!(nodes[1].kind, "button");
        assert_eq!(nodes[1].middle(), (540, 1075));
        assert_eq!(nodes[2].label, "Email & login");
        assert_eq!(nodes[2].kind, "field");
        assert!(nodes_of("ERROR: could not get idle state.").is_empty());
        assert_eq!(bounds_of("[0,63][1080,210]"), Some((0, 63, 1080, 210)));
        assert_eq!(bounds_of("[0,63]"), None);
    }

    #[test]
    fn the_element_under_a_tap_is_the_smallest_one_that_can_be_found_again() {
        let nodes = nodes_of(LAYOUT_SAID);
        assert_eq!(node_at(&nodes, 500, 1100).map(Node::element).map(|one| one.id), Some("pay".to_string()));
        // Text with nothing else to it is found by that text.
        assert_eq!(node_at(&nodes, 100, 230).map(|node| node.label.as_str()), Some("Hello"));
        // The screen around everything has neither an id nor a label.
        assert_eq!(node_at(&nodes, 1000, 2300), None);
    }

    #[test]
    fn a_device_that_follows_finds_the_element_by_its_id_and_else_by_its_label() {
        let nodes = nodes_of(LAYOUT_SAID);
        let by_id = Element { id: "pay".into(), label: "Something else".into(), kind: "button".into() };
        assert_eq!(found(&nodes, &by_id).map(Node::middle), Some((540, 1075)));
        let by_label = Element { id: String::new(), label: "Email & login".into(), kind: "field".into() };
        assert_eq!(found(&nodes, &by_label).map(Node::middle), Some((540, 670)));
        // An id that is not there is not made up for by a label that is.
        let gone = Element { id: "checkout".into(), label: "Pay now".into(), kind: "button".into() };
        assert_eq!(found(&nodes, &gone), None);
        assert_eq!(not_there(&gone, "No element matches AXUniqueId=checkout within 5s"), "no such button");
        assert_eq!(not_there(&gone, ""), "no such button");
        assert_eq!(not_there(&gone, "idb_companion is not running"), "idb_companion is not running");
    }

    #[test]
    fn an_action_is_read_whole_or_not_at_all() {
        let tap = Action::read(&json!({ "action": { "kind": "tap", "target": { "id": "pay", "kind": "button" } } }));
        assert_eq!(
            tap.unwrap(),
            Action::Tap(Element { id: "pay".into(), label: String::new(), kind: "button".into() })
        );
        let text = Action::read(&json!({ "action": { "kind": "text", "target": null, "text": "hi" } })).unwrap();
        assert_eq!(text, Action::Text(None, "hi".into()));
        assert!(Action::read(&json!({ "action": { "kind": "tap", "target": { "kind": "button" } } })).is_err());
        assert!(Action::read(&json!({ "action": { "kind": "text", "text": "" } })).is_err());
        assert!(Action::read(&json!({ "action": { "kind": "swipe" } })).is_err());
        let odd = Element::read(Some(&json!({ "id": "x", "kind": "<script>" }))).unwrap();
        assert_eq!(odd.kind, "element");
    }
}
