//! A template of an email with values put in.
//!
//! A template says where whoever sends the message fills something in: a
//! name, a link, a line that is there for some readers only. Shown as it is
//! written, those places stand in the message as marks. Here they are filled,
//! each with the value the user gave for it, so that the message can be looked
//! at the way a reader gets it.
//!
//! Nothing of the project is run for this, and no template language is asked.
//! The marks are read by their look, which the common languages share:
//! `{{ name }}`, `{% if %}`, `{% for %}`, `{% block %}`, `{% trans %}`,
//! `{% extends %}` and `{% include %}` of Jinja, Django, Twig, Liquid and
//! Nunjucks; `{{#if}}`, `{{#each}}` and the sections of Handlebars and
//! Mustache; `<%= name %>`, `${name}` and `*|NAME|*`. A condition is not
//! worked out: the user says which way it goes. What is not understood stays
//! out of the way and is listed.

use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// How deep layouts and included files are followed.
const DEEPEST: usize = 6;
/// How many places of a message are asked about, and how many things that were not understood are listed.
const MOST_ASKS: usize = 200;
const MOST_LEFT: usize = 40;
/// How many times a part that is repeated is shown at most.
const MOST_TIMES: usize = 20;

/// Something of a message the user can give a value for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Ask {
    /// What the value is kept under: the name as the template says it.
    pub key: String,
    /// "text" for a place a value stands in, "yes" for a condition, "times" for a part that is
    /// repeated, "block" for an empty block of a layout.
    pub kind: &'static str,
    /// The mark as the template has it, the first time it stands there.
    pub written: String,
    pub value: Option<String>,
}

/// A message with its values put in.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Filled {
    pub html: String,
    pub asks: Vec<Ask>,
    /// The file of the layout the template is put into, when it names one and it was found.
    pub layout: Option<String>,
    /// What was not understood, as it is written. It is not in the page.
    pub left: Vec<String>,
    /// Whether the page is still a part of a message, with no layout around it.
    pub part: bool,
}

/// Finds a file a template names, by the name it gives: its path in the project, and its text.
pub type Find<'a> = &'a dyn Fn(&str) -> Option<(String, String)>;

// ---------- the marks of a template ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Piece<'a> {
    Text(&'a str),
    /// `{% … %}`: what stands inside, and the whole of it.
    Tag(&'a str, &'a str),
    /// `{{ … }}` and `{{{ … }}}`, which Handlebars uses for its sections as well.
    Brace {
        said: &'a str,
        whole: &'a str,
        raw: bool,
    },
    /// `<%= … %>`, `${…}`, `*|…|*`: a place for a value and nothing more.
    Place {
        said: &'a str,
        whole: &'a str,
    },
    /// `<% … %>`: a line of a programming language.
    Code(&'a str),
    Comment,
}

/// A mark that asks for the blank space before it, or after it, to be taken away: `{%- … -%}`.
fn tight(said: &str) -> (bool, bool) {
    (said.starts_with(['-', '~']), said.ends_with(['-', '~']))
}

/// The text of a template cut into what is written out and the marks between. A mark that is never
/// closed, or is too long to be one, is text.
fn pieces(text: &str) -> Vec<(Piece<'_>, bool, bool)> {
    // "{#" opens a comment only in the languages that also write "{% %}". In a style sheet it is
    // the start of a rule: "@media screen{#header{…}}".
    let jinja = text.contains("{%") && text.contains("%}");
    let mut found = Vec::new();
    let mut from = 0;
    let mut at = 0;
    while let Some(next) = text[at..].find(['{', '<', '$', '*']).map(|n| at + n) {
        let rest = &text[next..];
        let pairs = [("{#", "#}"), ("{%", "%}"), ("{{{", "}}}"), ("{{", "}}"), ("<%", "%>"), ("${", "}"), ("*|", "|*")];
        let mark = pairs.into_iter().find(|(open, _)| rest.starts_with(open) && (*open != "{#" || jinja));
        let Some((open, close)) = mark else {
            at = next + 1;
            continue;
        };
        let inside = next + open.len();
        let Some(end) = text[inside..].find(close).map(|n| inside + n) else {
            at = inside;
            continue;
        };
        let said = &text[inside..end];
        let whole = &text[next..end + close.len()];
        let short = |most: usize| !said.trim().is_empty() && said.len() <= most;
        let piece = match open {
            "{#" => Some(Piece::Comment),
            "{%" => short(400).then_some(Piece::Tag(said, whole)),
            "{{{" => (short(300) && !said.contains('{')).then_some(Piece::Brace { said, whole, raw: true }),
            "{{" => (short(300) && !said.contains("{{") && !said.contains("{%")).then_some(Piece::Brace {
                said,
                whole,
                raw: false,
            }),
            "<%" if said.starts_with('#') => Some(Piece::Comment),
            "<%" => match said.strip_prefix('=') {
                Some(said) => short(300).then_some(Piece::Place { said, whole }),
                None => short(2000).then_some(Piece::Code(whole)),
            },
            "${" => (short(80) && !said.contains(['\n', '{'])).then_some(Piece::Place { said, whole }),
            _ => (short(80) && !said.contains(char::is_whitespace)).then_some(Piece::Place { said, whole }),
        };
        let Some(piece) = piece else {
            at = inside;
            continue;
        };
        if next > from {
            found.push((Piece::Text(&text[from..next]), false, false));
        }
        let (before, after) = match piece {
            Piece::Tag(..) | Piece::Brace { .. } => tight(said),
            _ => (false, false),
        };
        found.push((piece, before, after));
        from = end + close.len();
        at = from;
    }
    if from < text.len() {
        found.push((Piece::Text(&text[from..]), false, false));
    }
    found
}

// ---------- what the marks mean ----------

#[derive(Debug, Clone, PartialEq, Eq)]
struct Arm {
    key: String,
    /// Shown when the condition does not hold.
    not: bool,
    written: String,
    body: Vec<Node>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Node {
    Text(String),
    /// Text the template itself gives: the words of `{% trans "…" %}`.
    Known(String),
    Out {
        key: String,
        written: String,
        default: Option<String>,
        raw: bool,
    },
    If {
        arms: Vec<Arm>,
        otherwise: Vec<Node>,
    },
    Each {
        key: String,
        written: String,
        body: Vec<Node>,
        empty: Vec<Node>,
    },
    Block {
        name: String,
        written: String,
        body: Vec<Node>,
    },
    /// `{{ super() }}`: what the layout has in the block.
    Parent,
    Include {
        name: String,
        written: String,
    },
    Extends {
        name: String,
        written: String,
    },
}

enum Kind {
    Root,
    /// The arms that are finished, and the one being read: `None` once it is the "else".
    If {
        arms: Vec<Arm>,
        head: Option<(String, bool, String)>,
    },
    /// `body` is set once the part for "nothing to go through" has begun.
    Each {
        key: String,
        written: String,
        body: Option<Vec<Node>>,
    },
    Block {
        name: String,
        written: String,
    },
    /// The words of a translation. From `cut` on they are the plural, which is not shown.
    Trans {
        cut: Option<usize>,
    },
    /// A comment or a macro: nothing of it is in the page.
    Drop,
}

struct Open {
    kind: Kind,
    nodes: Vec<Node>,
}

struct Tree {
    open: Vec<Open>,
    left: Vec<String>,
    any: bool,
    trim_next: bool,
}

/// Blank space of every kind as one space.
fn squeezed(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The text between the quotes a piece begins with, and what follows the closing quote.
fn quoted(text: &str) -> Option<(&str, &str)> {
    let text = text.trim_start();
    let quote = text.chars().next().filter(|first| matches!(first, '"' | '\''))?;
    let end = text[1..].find(quote)? + 1;
    Some((&text[1..end], &text[end + 1..]))
}

/// The text of a piece that is one quoted text and nothing else.
fn only_quoted(text: &str) -> Option<&str> {
    quoted(text).filter(|(_, rest)| rest.trim().is_empty()).map(|(inside, _)| inside)
}

/// A condition as it is kept: without its "not", which is said beside it.
fn condition(said: &str) -> (String, bool) {
    let said = squeezed(said);
    for not in ["not ", "!"] {
        // Only the plain case: "not a and b" is kept whole, and the user answers for all of it.
        if let Some(rest) = said.strip_prefix(not).map(str::trim).filter(|rest| !rest.is_empty() && !rest.contains(' '))
        {
            return (rest.to_string(), true);
        }
    }
    (said, false)
}

/// The parts of `a | b | c`, cut at the bars that stand outside quotes and brackets.
fn at_bars(said: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut from, mut depth, mut quote) = (0, 0usize, None);
    let bytes = said.as_bytes();
    for (at, sign) in said.char_indices() {
        match (quote, sign) {
            (Some(open), _) if sign == open => quote = None,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(sign),
            (None, '(' | '[') => depth += 1,
            (None, ')' | ']') => depth = depth.saturating_sub(1),
            (None, '|') if depth == 0 => {
                let double = bytes.get(at + 1) == Some(&b'|') || (at > 0 && bytes[at - 1] == b'|');
                if !double {
                    parts.push(&said[from..at]);
                    from = at + 1;
                }
            }
            _ => {}
        }
    }
    parts.push(&said[from..]);
    parts
}

/// A place a value stands in, as `{{ … }}` says it: its name, a default it gives, and whether the
/// value goes in as it is.
fn out_of(said: &str, whole: &str, raw: bool) -> Node {
    let parts = at_bars(said);
    let head = parts[0].trim();
    let (mut raw, mut default) = (raw, None);
    for filter in &parts[1..] {
        let filter = filter.trim();
        let name: String = filter.chars().take_while(|sign| sign.is_alphanumeric() || *sign == '_').collect();
        match name.as_str() {
            "safe" | "raw" => raw = true,
            "default" | "default_if_none" | "d" => {
                let given = filter[name.len()..].trim_start_matches(['(', ':', ' ']);
                default = quoted(given).map(|(inside, _)| inside.to_string());
            }
            _ => {}
        }
    }
    // Words the template gives itself: "Hello"|upper, _("Hello"), gettext('Hello').
    let words = only_quoted(head).or_else(|| {
        ["gettext", "__", "_"].iter().find_map(|name| {
            let inside = head.strip_prefix(name)?.trim().strip_prefix('(')?.strip_suffix(')')?;
            only_quoted(inside)
        })
    });
    match words {
        Some(words) => Node::Known(words.to_string()),
        None => Node::Out { key: squeezed(head), written: whole.to_string(), default, raw },
    }
}

fn first_word(said: &str) -> (&str, &str) {
    said.split_once(char::is_whitespace).map_or((said, ""), |(name, rest)| (name, rest.trim()))
}

impl Tree {
    fn push(&mut self, node: Node) {
        if let Some(top) = self.open.last_mut() {
            top.nodes.push(node);
        }
    }

    fn begin(&mut self, kind: Kind) {
        self.open.push(Open { kind, nodes: Vec::new() });
    }

    fn note(&mut self, written: &str) {
        note(&mut self.left, written);
    }

    /// Ends what was opened last and gives what came of it to what it stands in.
    fn fold(&mut self) {
        if self.open.len() < 2 {
            return;
        }
        let Some(Open { kind, mut nodes }) = self.open.pop() else { return };
        let made = match kind {
            Kind::Root | Kind::Drop => Vec::new(),
            Kind::If { mut arms, head } => {
                let otherwise = match head {
                    Some((key, not, written)) => {
                        arms.push(Arm { key, not, written, body: nodes });
                        Vec::new()
                    }
                    None => nodes,
                };
                vec![Node::If { arms, otherwise }]
            }
            Kind::Each { key, written, body } => match body {
                Some(body) => vec![Node::Each { key, written, body, empty: nodes }],
                None => vec![Node::Each { key, written, body: nodes, empty: Vec::new() }],
            },
            Kind::Block { name, written } => vec![Node::Block { name, written, body: nodes }],
            Kind::Trans { cut } => {
                nodes.truncate(cut.unwrap_or(nodes.len()));
                nodes
            }
        };
        if let Some(top) = self.open.last_mut() {
            top.nodes.extend(made);
        }
    }

    /// Ends the nearest thing of a kind, and with it whatever was opened inside it and never ended.
    /// An ending with nothing to end is passed over.
    fn close(&mut self, is: fn(&Kind) -> bool) {
        if let Some(at) = self.open.iter().rposition(|open| is(&open.kind)) {
            while self.open.len() > at.max(1) {
                self.fold();
            }
        }
    }

    /// "else" and "elif": the next arm of a condition, or the part of a loop for nothing to go through.
    fn turn(&mut self, next: Option<(String, bool, String)>) {
        let Some(Open { kind, nodes }) = self.open.last_mut() else { return };
        match kind {
            Kind::If { arms, head } => {
                if let Some((key, not, written)) = head.take() {
                    arms.push(Arm { key, not, written, body: std::mem::take(nodes) });
                }
                *head = next;
            }
            Kind::Each { body, .. } if next.is_none() && body.is_none() => *body = Some(std::mem::take(nodes)),
            _ => {}
        }
    }

    /// `{% … %}`.
    fn tag(&mut self, said: &str, whole: &str) {
        let said = said.trim().trim_matches(['-', '+', '~']).trim();
        let (name, rest) = first_word(said);
        let head = |(key, not): (String, bool)| Some((key, not, whole.to_string()));
        match name {
            "if" => self.begin(Kind::If { arms: Vec::new(), head: head(condition(rest)) }),
            "unless" => self.begin(Kind::If { arms: Vec::new(), head: head((squeezed(rest), true)) }),
            "elif" | "elsif" | "elseif" => self.turn(head(condition(rest))),
            "else" | "empty" => self.turn(None),
            "endif" | "endunless" => self.close(|kind| matches!(kind, Kind::If { .. })),
            "for" => {
                let over = rest.split_once(" in ").map_or(rest, |(_, over)| over);
                self.begin(Kind::Each { key: squeezed(over), written: whole.to_string(), body: None });
            }
            "endfor" => self.close(|kind| matches!(kind, Kind::Each { .. })),
            "block" => {
                self.begin(Kind::Block { name: first_word(rest).0.to_string(), written: whole.to_string() });
            }
            "endblock" => self.close(|kind| matches!(kind, Kind::Block { .. })),
            "extends" | "layout" | "include" | "render" => match quoted(rest) {
                Some((file, _)) if matches!(name, "extends" | "layout") => {
                    self.push(Node::Extends { name: file.to_string(), written: whole.to_string() });
                }
                Some((file, _)) => self.push(Node::Include { name: file.to_string(), written: whole.to_string() }),
                // Named by a variable: which file it is, is known only when the message is sent.
                None => self.note(whole),
            },
            "trans" | "translate" => match quoted(rest) {
                Some((words, _)) => self.push(Node::Known(words.to_string())),
                None => self.begin(Kind::Trans { cut: None }),
            },
            "blocktrans" | "blocktranslate" => self.begin(Kind::Trans { cut: None }),
            "plural" | "pluralize" => {
                if let Some(Open { kind: Kind::Trans { cut }, nodes }) = self.open.last_mut() {
                    cut.get_or_insert(nodes.len());
                }
            }
            "endtrans" | "endblocktrans" | "endblocktranslate" => {
                self.close(|kind| matches!(kind, Kind::Trans { .. }));
            }
            "comment" | "macro" => self.begin(Kind::Drop),
            "endcomment" | "endmacro" => self.close(|kind| matches!(kind, Kind::Drop)),
            "static" => match quoted(rest) {
                Some((file, _)) => self.push(Node::Known(format!("/{}", file.trim_start_matches('/')))),
                None => self.note(whole),
            },
            "url" => self.push(Node::Known("#".into())),
            // These say how the template is read, and put nothing into the message themselves.
            "load" | "set" | "assign" | "csrf_token" | "with" | "spaceless" | "autoescape" | "filter" | "import"
            | "from" | "raw" | "verbatim" | "do" | "localize" | "language" | "apply" | "cache" | "liquid" => {}
            ending if ending.starts_with("end") => {}
            _ => self.note(whole),
        }
    }

    /// `{{ … }}`: a place for a value, or one of the marks Handlebars and Mustache write in braces.
    fn brace(&mut self, said: &str, whole: &str, raw: bool) {
        let said = said.trim().trim_matches(['-', '~']).trim();
        let head = |(key, not): (String, bool)| Some((key, not, whole.to_string()));
        if let Some(rest) = said.strip_prefix('#') {
            let (name, over) = first_word(rest.trim());
            match name {
                "if" => self.begin(Kind::If { arms: Vec::new(), head: head(condition(over)) }),
                "unless" => self.begin(Kind::If { arms: Vec::new(), head: head((squeezed(over), true)) }),
                "each" => {
                    let over = over.split_once(" as ").map_or(over, |(over, _)| over);
                    self.begin(Kind::Each { key: squeezed(over), written: whole.to_string(), body: None });
                }
                // It only says what the names inside are counted from.
                "with" => {}
                // A section of Mustache: shown when there is something under the name.
                _ => self.begin(Kind::If { arms: Vec::new(), head: head((name.to_string(), false)) }),
            }
        } else if let Some(rest) = said.strip_prefix('^') {
            self.begin(Kind::If { arms: Vec::new(), head: head((squeezed(rest), true)) });
        } else if let Some(rest) = said.strip_prefix('/') {
            if rest.trim() != "with" {
                self.close(|kind| matches!(kind, Kind::If { .. } | Kind::Each { .. }));
            }
        } else if said.starts_with('!') {
            // A comment.
        } else if said.starts_with('>') {
            self.note(whole);
        } else if said == "else" {
            self.turn(None);
        } else if let Some(rest) = said.strip_prefix("else if ") {
            self.turn(head(condition(rest)));
        } else if matches!(said, "super()" | "block.super" | "parent()") {
            self.push(Node::Parent);
        } else if said.is_empty() {
            self.push(Node::Text(whole.to_string()));
        } else {
            self.push(out_of(said, whole, raw));
        }
    }
}

fn note(left: &mut Vec<String>, written: &str) {
    let short: String = squeezed(written).chars().take(120).collect();
    if left.len() < MOST_LEFT && !left.contains(&short) {
        left.push(short);
    }
}

/// A template as what it is made of, what was not understood in it, and whether it has a mark at all.
fn parse(text: &str) -> (Vec<Node>, Vec<String>, bool) {
    let mut tree = Tree {
        open: vec![Open { kind: Kind::Root, nodes: Vec::new() }],
        left: Vec::new(),
        any: false,
        trim_next: false,
    };
    for (piece, before, after) in pieces(text) {
        if before && let Some(Node::Text(last)) = tree.open.last_mut().and_then(|top| top.nodes.last_mut()) {
            last.truncate(last.trim_end().len());
        }
        match piece {
            Piece::Text(text) => {
                let text = if tree.trim_next { text.trim_start() } else { text };
                tree.push(Node::Text(text.to_string()));
            }
            Piece::Tag(said, whole) => tree.tag(said, whole),
            Piece::Brace { said, whole, raw } => tree.brace(said, whole, raw),
            Piece::Place { said, whole } => {
                tree.push(Node::Out { key: squeezed(said), written: whole.to_string(), default: None, raw: false });
            }
            Piece::Code(whole) => tree.note(whole),
            Piece::Comment => {}
        }
        tree.any |= !matches!(piece, Piece::Text(_));
        tree.trim_next = after;
    }
    while tree.open.len() > 1 {
        tree.fold();
    }
    let nodes = tree.open.pop().map(|root| root.nodes).unwrap_or_default();
    (nodes, tree.left, tree.any)
}

// ---------- a template inside its layout ----------

/// Every part of a template made anew by `change`, the parts inside a part first.
fn remade(nodes: Vec<Node>, change: &mut dyn FnMut(Node) -> Vec<Node>) -> Vec<Node> {
    let mut made = Vec::with_capacity(nodes.len());
    for node in nodes {
        let node = match node {
            Node::If { arms, otherwise } => Node::If {
                arms: arms.into_iter().map(|arm| Arm { body: remade(arm.body, change), ..arm }).collect(),
                otherwise: remade(otherwise, change),
            },
            Node::Each { key, written, body, empty } => {
                Node::Each { key, written, body: remade(body, change), empty: remade(empty, change) }
            }
            Node::Block { name, written, body } => Node::Block { name, written, body: remade(body, change) },
            other => other,
        };
        made.extend(change(node));
    }
    made
}

/// The blocks of a template by name, the first of a name when it is there twice.
fn blocks_of(nodes: &[Node], found: &mut BTreeMap<String, Vec<Node>>) {
    for node in nodes {
        match node {
            Node::Block { name, body, .. } => {
                found.entry(name.clone()).or_insert_with(|| body.clone());
                blocks_of(body, found);
            }
            Node::If { arms, otherwise } => {
                arms.iter().for_each(|arm| blocks_of(&arm.body, found));
                blocks_of(otherwise, found);
            }
            Node::Each { body, empty, .. } => {
                blocks_of(body, found);
                blocks_of(empty, found);
            }
            _ => {}
        }
    }
}

/// A template with the files it includes put in, and itself put into the layout it names.
fn whole(nodes: Vec<Node>, find: Find, depth: usize, layout: &mut Option<String>, left: &mut Vec<String>) -> Vec<Node> {
    let nodes = remade(nodes, &mut |node| match node {
        Node::Include { name, written } => match (depth < DEEPEST).then(|| find(&name)).flatten() {
            Some((_, text)) => {
                let (inside, more, _) = parse(&text);
                more.iter().for_each(|one| note(left, one));
                whole(inside, find, depth + 1, &mut None, left)
            }
            None => {
                note(left, &format!("{written} (the file was not found)"));
                Vec::new()
            }
        },
        other => vec![other],
    });
    let named = nodes.iter().find_map(|node| match node {
        Node::Extends { name, written } => Some((name.clone(), written.clone())),
        _ => None,
    });
    let Some((name, written)) = named else { return nodes };
    let Some((path, text)) = (depth < DEEPEST).then(|| find(&name)).flatten() else {
        note(left, &format!("{written} (the file was not found)"));
        return nodes.into_iter().filter(|node| !matches!(node, Node::Extends { .. })).collect();
    };
    let (around, more, _) = parse(&text);
    more.iter().for_each(|one| note(left, one));
    let around = whole(around, find, depth + 1, &mut None, left);
    layout.get_or_insert(path);
    let mut own = BTreeMap::new();
    blocks_of(&nodes, &mut own);
    // What a template that has a layout says outside its blocks is not in the message.
    remade(around, &mut |node| match node {
        Node::Block { name, written, body } => match own.get(&name) {
            Some(mine) => {
                let body = remade(mine.clone(), &mut |inner| match inner {
                    Node::Parent => body.clone(),
                    other => vec![other],
                });
                vec![Node::Block { name, written, body }]
            }
            None => vec![Node::Block { name, written, body }],
        },
        other => vec![other],
    })
}

// ---------- the values ----------

fn is_blank(nodes: &[Node]) -> bool {
    nodes.iter().all(|node| matches!(node, Node::Text(text) if text.trim().is_empty()))
}

fn block_key(name: &str) -> String {
    format!("block {name}")
}

/// What the user can give a value for, each once, in the order the message has them. The arms of a
/// condition that are not shown are asked about as well, so that the list stays as it is when an
/// answer changes.
fn asks_of(nodes: &[Node], values: &BTreeMap<String, String>, asks: &mut Vec<Ask>, seen: &mut BTreeSet<String>) {
    let mut ask = |key: &str, kind: &'static str, written: &str, asks: &mut Vec<Ask>| {
        if asks.len() < MOST_ASKS && !key.is_empty() && seen.insert(key.to_string()) {
            asks.push(Ask {
                key: key.to_string(),
                kind,
                written: written.to_string(),
                value: values.get(key).cloned(),
            });
        }
    };
    for node in nodes {
        match node {
            Node::Out { key, written, .. } => ask(key, "text", written, asks),
            Node::If { arms, .. } => arms.iter().for_each(|arm| ask(&arm.key, "yes", &arm.written, asks)),
            Node::Each { key, written, .. } => ask(key, "times", written, asks),
            Node::Block { name, written, body } if is_blank(body) => ask(&block_key(name), "block", written, asks),
            _ => {}
        }
    }
    for node in nodes {
        match node {
            Node::If { arms, otherwise } => {
                arms.iter().for_each(|arm| asks_of(&arm.body, values, asks, seen));
                asks_of(otherwise, values, asks, seen);
            }
            Node::Each { body, empty, .. } => {
                asks_of(body, values, asks, seen);
                asks_of(empty, values, asks, seen);
            }
            Node::Block { body, .. } => asks_of(body, values, asks, seen),
            _ => {}
        }
    }
}

/// Whether a condition holds. One the user said nothing about does.
fn holds(value: Option<&String>) -> bool {
    value
        .is_none_or(|value| !matches!(value.trim().to_lowercase().as_str(), "" | "no" | "false" | "0" | "off" | "none"))
}

fn escaped(text: &str, page: &mut String) {
    for sign in text.chars() {
        match sign {
            '&' => page.push_str("&amp;"),
            '<' => page.push_str("&lt;"),
            '>' => page.push_str("&gt;"),
            '"' => page.push_str("&quot;"),
            '\'' => page.push_str("&#39;"),
            other => page.push(other),
        }
    }
}

fn shown(nodes: &[Node], values: &BTreeMap<String, String>, page: &mut String) {
    for node in nodes {
        match node {
            Node::Text(text) | Node::Known(text) => page.push_str(text),
            Node::Out { key, written, default, raw } => match (values.get(key), default) {
                (Some(value), _) if *raw => page.push_str(value),
                (Some(value), _) => escaped(value, page),
                (None, Some(default)) => page.push_str(default),
                // No value was given: it stays as it is written, so that it is seen to be open.
                (None, None) => page.push_str(written),
            },
            Node::If { arms, otherwise } => match arms.iter().find(|arm| holds(values.get(&arm.key)) != arm.not) {
                Some(arm) => shown(&arm.body, values, page),
                None => shown(otherwise, values, page),
            },
            Node::Each { key, body, empty, .. } => {
                let asked = values.get(key).and_then(|value| value.trim().parse::<usize>().ok());
                match asked.unwrap_or(1).min(MOST_TIMES) {
                    0 => shown(empty, values, page),
                    times => (0..times).for_each(|_| shown(body, values, page)),
                }
            }
            Node::Block { name, body, .. } => match values.get(&block_key(name)).filter(|_| is_blank(body)) {
                Some(value) => page.push_str(value),
                None => shown(body, values, page),
            },
            Node::Parent | Node::Include { .. } | Node::Extends { .. } => {}
        }
    }
}

/// A template with the values put in. `None` for one that has nothing to fill in.
pub fn fill(written: &str, values: &BTreeMap<String, String>, find: Find) -> Option<Filled> {
    let (nodes, mut left, any) = parse(written);
    if !any {
        return None;
    }
    let mut layout = None;
    let nodes = whole(nodes, find, 0, &mut layout, &mut left);
    let mut asks = Vec::new();
    asks_of(&nodes, values, &mut asks, &mut BTreeSet::new());
    let mut html = String::with_capacity(written.len());
    shown(&nodes, values, &mut html);
    Some(Filled { html, asks, layout, left, part: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn values(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs.iter().map(|(key, value)| (key.to_string(), value.to_string())).collect()
    }

    fn alone(text: &str, pairs: &[(&str, &str)]) -> Filled {
        fill(text, &values(pairs), &|_| None).expect("the template has something to fill in")
    }

    fn keys(filled: &Filled) -> Vec<(&str, &str)> {
        filled.asks.iter().map(|ask| (ask.key.as_str(), ask.kind)).collect()
    }

    #[test]
    fn a_value_stands_where_the_template_names_it_and_a_place_with_none_stays_as_written() {
        let text = "<h1>{{ title }}</h1><p>Hi {{user.name|title}}, {{ code | default('0000') }}. {{ note|default:\"None\" }}</p>";
        let none = alone(text, &[]);
        assert_eq!(none.html, "<h1>{{ title }}</h1><p>Hi {{user.name|title}}, 0000. None</p>");
        assert_eq!(keys(&none), vec![("title", "text"), ("user.name", "text"), ("code", "text"), ("note", "text")]);
        assert_eq!(none.asks[1].written, "{{user.name|title}}");
        assert_eq!(none.asks[0].value, None);

        let some = alone(text, &[("title", "Tom & <Jerry>"), ("user.name", "Ann"), ("code", "4711")]);
        assert_eq!(some.html, "<h1>Tom &amp; &lt;Jerry&gt;</h1><p>Hi Ann, 4711. None</p>");
        assert_eq!(some.asks[0].value.as_deref(), Some("Tom & <Jerry>"));
        assert!(some.left.is_empty() && some.layout.is_none());
    }

    #[test]
    fn a_value_goes_in_as_it_is_only_where_the_template_says_it_is_safe() {
        let text = "{{ body|safe }} {{{ more }}} {{ plain }}";
        let filled = alone(text, &[("body", "<b>1</b>"), ("more", "<i>2</i>"), ("plain", "<u>3</u>")]);
        assert_eq!(filled.html, "<b>1</b> <i>2</i> &lt;u&gt;3&lt;/u&gt;");
    }

    #[test]
    fn the_user_says_which_way_a_condition_goes_and_one_nothing_is_said_about_holds() {
        let text = "{% if show_help %}Pay{% elif plan == \"free\" %}Free{% else %}Later{% endif %}\
            {% if not user.active %} Asleep{% endif %}{% unless quiet %} Loud{% endunless %}";
        let none = alone(text, &[]);
        assert_eq!(none.html, "Pay");
        assert_eq!(
            keys(&none),
            vec![("show_help", "yes"), ("plan == \"free\"", "yes"), ("user.active", "yes"), ("quiet", "yes")]
        );
        assert_eq!(none.asks[0].written, "{% if show_help %}");
        assert_eq!(alone(text, &[("show_help", "no")]).html, "Free");
        let all_no = [("show_help", "no"), ("plan == \"free\"", "no"), ("user.active", "no"), ("quiet", "no")];
        assert_eq!(alone(text, &all_no).html, "Later Asleep Loud");
        // A value that is no answer of yes or no counts as there being something.
        assert_eq!(alone(text, &[("show_help", "Ann")]).html, "Pay");
    }

    #[test]
    fn the_words_of_a_translation_are_shown_and_its_marks_are_not() {
        let text = "{% load i18n %}{% trans %}Sent by{% endtrans %} {% trans \"Our shop\" %}. \
            {% blocktrans count n=items|length %}One item for {{ name }}{% plural %}{{ n }} items{% endblocktrans %} \
            {{ _(\"Bye\") }} {{ gettext('See you') }} {{ \"Soon\"|upper }}";
        let filled = alone(text, &[("name", "Ann")]);
        assert_eq!(filled.html, "Sent by Our shop. One item for Ann Bye See you Soon");
        assert_eq!(keys(&filled), vec![("name", "text")]);
        assert!(filled.left.is_empty(), "{:?}", filled.left);
    }

    #[test]
    fn a_part_that_is_repeated_is_shown_once_or_as_often_as_the_user_says() {
        let text =
            "<ul>{% for item in order.items %}<li>{{ item.name }}</li>{% empty %}<li>Nothing</li>{% endfor %}</ul>";
        assert_eq!(alone(text, &[]).html, "<ul><li>{{ item.name }}</li></ul>");
        assert_eq!(keys(&alone(text, &[])), vec![("order.items", "times"), ("item.name", "text")]);
        let thrice = alone(text, &[("order.items", "3"), ("item.name", "Tea")]);
        assert_eq!(thrice.html, "<ul><li>Tea</li><li>Tea</li><li>Tea</li></ul>");
        assert_eq!(alone(text, &[("order.items", "0")]).html, "<ul><li>Nothing</li></ul>");
        assert_eq!(alone(text, &[("order.items", "900")]).html.matches("<li>").count(), MOST_TIMES);
    }

    #[test]
    fn a_template_is_put_into_the_layout_it_names_and_an_included_file_into_the_template() {
        let files = |name: &str| match name {
            "emails/base.html" => Some((
                "templates/emails/base.html".to_string(),
                "<html><body><h1>{{ title }}</h1>{% block content %}{% endblock %}\
                 <footer>{% block footer %}Bye{% endblock %}</footer>{% include \"emails/sign.html\" %}</body></html>"
                    .to_string(),
            )),
            "emails/sign.html" => Some(("templates/emails/sign.html".to_string(), "<i>{{ sender }}</i>".to_string())),
            _ => None,
        };
        let child = "{% extends \"emails/base.html\" %}\nOutside.\n{% block content %}<p>Hi {{ name }}</p>{% endblock %}\
            {% block footer %}{{ super() }} for now{% endblock %}";
        let filled = fill(child, &values(&[("name", "Ann"), ("sender", "The shop")]), &files).unwrap();
        assert_eq!(
            filled.html,
            "<html><body><h1>{{ title }}</h1><p>Hi Ann</p><footer>Bye for now</footer><i>The shop</i></body></html>"
        );
        assert_eq!(filled.layout.as_deref(), Some("templates/emails/base.html"));
        assert_eq!(keys(&filled), vec![("title", "text"), ("sender", "text"), ("name", "text")]);

        // The layout by itself: its empty block is a place the user can fill, with HTML as it is.
        let base = files("emails/base.html").unwrap().1;
        let by_itself = fill(&base, &values(&[("block content", "<p>Sample</p>")]), &files).unwrap();
        assert!(by_itself.html.contains("</h1><p>Sample</p><footer>Bye</footer>"), "{}", by_itself.html);
        assert_eq!(by_itself.layout, None);
        assert!(keys(&by_itself).contains(&("block content", "block")));
        assert!(
            !keys(&by_itself).iter().any(|(key, _)| *key == "block footer"),
            "a block with words in it is not asked"
        );

        // A layout or a file that is not found is said, and the template is shown without it.
        let lost = fill(
            "{% extends \"gone.html\" %}{% block a %}A{% endblock %}{% include 'none.html' %}",
            &values(&[]),
            &files,
        );
        let lost = lost.unwrap();
        assert_eq!(lost.html, "A");
        assert_eq!(
            lost.left,
            vec![
                "{% include 'none.html' %} (the file was not found)",
                "{% extends \"gone.html\" %} (the file was not found)"
            ]
        );
        // A layout that names itself does not go on for ever.
        let round =
            |_: &str| Some(("a.html".to_string(), "{% extends \"a.html\" %}{% block a %}x{% endblock %}".to_string()));
        assert!(fill("{% extends \"a.html\" %}", &values(&[]), &round).is_some());
    }

    #[test]
    fn the_sections_of_handlebars_and_mustache_are_read_as_conditions_and_loops() {
        let text = "{{#if paid}}Paid{{else}}Open{{/if}} {{#unless quiet}}Loud{{/unless}} \
            {{#each lines}}<li>{{this.name}}</li>{{/each}} {{#vip}}VIP{{/vip}}{{^vip}}Guest{{/vip}} \
            {{! a comment }}{{> footer}}{{#with user}}{{name}}{{/with}}";
        let none = alone(text, &[]);
        assert_eq!(none.html, "Paid  <li>{{this.name}}</li> VIP {{name}}");
        assert_eq!(
            keys(&none),
            vec![
                ("paid", "yes"),
                ("quiet", "yes"),
                ("lines", "times"),
                ("vip", "yes"),
                ("name", "text"),
                ("this.name", "text")
            ]
        );
        assert_eq!(none.left, vec!["{{> footer}}"]);
        let other =
            alone(text, &[("paid", "no"), ("quiet", "no"), ("lines", "2"), ("vip", "no"), ("this.name", "Tea")]);
        assert_eq!(other.html, "Open Loud <li>Tea</li><li>Tea</li> Guest {{name}}");
    }

    #[test]
    fn the_places_of_other_languages_take_a_value_and_their_code_is_left_out_and_listed() {
        let text = "<% if @user.admin? %>Admin <% end %>Hi <%= @user.name %>, ${count} for *|FNAME|*<%# a comment %>";
        let filled = alone(text, &[("@user.name", "Ann"), ("count", "3"), ("FNAME", "Bob")]);
        assert_eq!(filled.html, "Admin Hi Ann, 3 for Bob");
        assert_eq!(filled.left, vec!["<% if @user.admin? %>", "<% end %>"]);
        assert_eq!(keys(&filled), vec![("@user.name", "text"), ("count", "text"), ("FNAME", "text")]);
    }

    #[test]
    fn what_only_looks_like_a_mark_is_text() {
        // A style sheet in a page of Handlebars: "{#" begins a rule there, not a comment.
        let css = "<style>@media screen{#outlook a{padding:0}}</style>{{ name }}";
        assert_eq!(alone(css, &[("name", "Ann")]).html, "<style>@media screen{#outlook a{padding:0}}</style>Ann");
        // In Jinja the same two signs are a comment.
        assert_eq!(alone("a{# gone #}b{% if x %}c{% endif %}", &[]).html, "abc");
        // Never closed, or empty.
        assert_eq!(alone("{{ open {{ name }}", &[("name", "Ann")]).html, "{{ open Ann");
        assert_eq!(alone("{{}} {% %} {{ a }}", &[("a", "1")]).html, "{{}} {% %} 1");
        // A page with no mark at all has nothing to fill in.
        assert!(fill("<p>1 < 2 and 3 * 4 = $12 {plain}</p>", &values(&[]), &|_| None).is_none());
    }

    #[test]
    fn marks_that_were_opened_and_never_ended_do_not_lose_the_rest_of_the_message() {
        assert_eq!(alone("{% if a %}A{% for x in xs %}B{% endif %}C", &[]).html, "ABC");
        assert_eq!(alone("A{% endif %}B{% endfor %}{{/if}}C", &[]).html, "ABC");
        assert_eq!(alone("{% comment %}{% if a %}gone{% endcomment %}kept", &[]).html, "kept");
        // Tags that only say how a template is read put nothing into it; one that is unknown is listed.
        let odd = alone("{% load static %}{% set a = 1 %}{% with b=c %}in{% endwith %}{% now \"Y\" %}", &[]);
        assert_eq!(odd.html, "in");
        assert_eq!(odd.left, vec!["{% now \"Y\" %}"]);
        assert_eq!(
            alone("<img src=\"{% static 'img/logo.png' %}\"><a href=\"{% url 'home' %}\">", &[]).html,
            "<img src=\"/img/logo.png\"><a href=\"#\">"
        );
    }

    #[test]
    fn a_mark_that_asks_for_it_takes_the_blank_space_beside_it_away() {
        assert_eq!(alone("a  {%- if x -%}  b  {%- endif %}  c {{- d -}} e", &[("d", "D")]).html, "ab  cDe");
    }
}
