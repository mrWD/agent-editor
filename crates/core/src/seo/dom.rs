//! A page as a tree, read the way a browser reads it.
//!
//! HTML that people and frameworks write is rarely tidy: tags are left open, a
//! `<title>` stands in the body, a table is nested wrongly. A search robot reads
//! such a page by the same rules a browser does, so the checks must as well, or
//! they would complain about a page the robot understands and pass one it does
//! not. The rules are those of `html5ever`, the parser of the Servo browser; this
//! file is only the tree it fills in.
//!
//! The tree is a list of nodes that name each other by their place in the list.
//! Nothing here knows what a title or a heading is: see `page` for that.

use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tree_builder::{ElemName, ElementFlags, NodeOrText, QuirksMode, TreeBuilderOpts, TreeSink};
use html5ever::{Attribute, LocalName, Namespace, ParseOpts, QualName, ns, parse_document};
use std::borrow::Cow;
use std::cell::{Cell, RefCell};

/// A node of a page, by its place in the list of them.
pub type Id = usize;

/// An element of a page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Element {
    /// Its name in small letters: "meta", "h1", "svg".
    pub name: String,
    /// Its attributes as they are written, names in small letters.
    pub attrs: Vec<(String, String)>,
    /// Whether it is an element of HTML, not one of a drawing or a formula inside the page.
    pub html: bool,
    /// The line of the text it was read from, counted from 1: where its opening tag ends.
    pub line: u32,
}

impl Element {
    pub fn attr(&self, name: &str) -> Option<&str> {
        self.attrs.iter().find(|(known, _)| known == name).map(|(_, value)| value.as_str())
    }

    pub fn has(&self, name: &str) -> bool {
        self.attrs.iter().any(|(known, _)| known == name)
    }

    /// The opening tag as it would be written, without the marks the page script leaves on a
    /// page it hands over (`data-ae-…`), and cut short: for saying which element is meant.
    pub fn written(&self) -> String {
        let mut text = format!("<{}", self.name);
        for (name, value) in self.attrs.iter().filter(|(name, _)| !name.starts_with("data-ae-")) {
            let short: String = value.chars().take(80).collect();
            let cut = if short.len() < value.len() { "…" } else { "" };
            match value.is_empty() {
                true => text.push_str(&format!(" {name}")),
                false => text.push_str(&format!(" {name}=\"{short}{cut}\"")),
            }
            if text.len() > 200 {
                text.push_str(" …");
                break;
            }
        }
        text.push('>');
        text
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kind {
    /// The page itself, or what a `<template>` holds.
    Document,
    Doctype,
    Text(String),
    Comment,
    Element(Element),
}

#[derive(Debug, Clone)]
struct Node {
    parent: Option<Id>,
    children: Vec<Id>,
    kind: Kind,
}

/// A page as a tree.
#[derive(Debug, Clone)]
pub struct Dom {
    nodes: Vec<Node>,
}

/// The page is always the first node.
const DOCUMENT: Id = 0;

impl Dom {
    /// Reads a page. `scripting` says who reads: a browser that runs scripts takes what stands in
    /// `<noscript>` for text it never shows; a robot that runs none reads it as part of the page.
    pub fn parse(html: &str, scripting: bool) -> Dom {
        let sink = Sink {
            nodes: RefCell::new(vec![Node { parent: None, children: Vec::new(), kind: Kind::Document }]),
            names: RefCell::new(vec![None]),
            templates: RefCell::new(Vec::new()),
            line: Cell::new(1),
        };
        let opts = ParseOpts {
            tree_builder: TreeBuilderOpts { scripting_enabled: scripting, ..Default::default() },
            ..Default::default()
        };
        parse_document(sink, opts).one(StrTendril::from(html))
    }

    pub fn element(&self, id: Id) -> Option<&Element> {
        match &self.nodes.get(id)?.kind {
            Kind::Element(element) => Some(element),
            _ => None,
        }
    }

    pub fn kind(&self, id: Id) -> &Kind {
        &self.nodes[id].kind
    }

    pub fn parent(&self, id: Id) -> Option<Id> {
        self.nodes[id].parent
    }

    pub fn children(&self, id: Id) -> &[Id] {
        &self.nodes[id].children
    }

    /// Everything under a node, in the order it is written.
    pub fn under(&self, id: Id) -> Vec<Id> {
        let mut found = Vec::new();
        let mut stack: Vec<Id> = self.nodes[id].children.iter().rev().copied().collect();
        while let Some(next) = stack.pop() {
            found.push(next);
            stack.extend(self.nodes[next].children.iter().rev());
        }
        found
    }

    /// Every element of the page, in the order it is written.
    pub fn elements(&self) -> Vec<Id> {
        self.under(DOCUMENT).into_iter().filter(|id| self.element(*id).is_some()).collect()
    }

    /// The elements of one name under a node.
    pub fn named(&self, under: Id, name: &str) -> Vec<Id> {
        self.under(under)
            .into_iter()
            .filter(|id| self.element(*id).is_some_and(|element| element.html && element.name == name))
            .collect()
    }

    /// The `<html>`, `<head>` and `<body>` of the page. A browser makes all three for any page,
    /// written or not, so they are there unless there was nothing to read at all.
    pub fn html(&self) -> Option<Id> {
        self.nodes[DOCUMENT].children.iter().copied().find(|id| self.is(*id, "html"))
    }

    pub fn head(&self) -> Option<Id> {
        self.children(self.html()?).iter().copied().find(|id| self.is(*id, "head"))
    }

    pub fn body(&self) -> Option<Id> {
        self.children(self.html()?).iter().copied().find(|id| self.is(*id, "body"))
    }

    pub fn is(&self, id: Id, name: &str) -> bool {
        self.element(id).is_some_and(|element| element.html && element.name == name)
    }

    /// Whether a node stands inside an element of this name.
    pub fn inside(&self, id: Id, name: &str) -> bool {
        let mut at = self.parent(id);
        while let Some(up) = at {
            if self.is(up, name) {
                return true;
            }
            at = self.parent(up);
        }
        false
    }

    /// All the text under a node as it is written, scripts and styles included.
    pub fn text(&self, id: Id) -> String {
        let mut text = String::new();
        if let Kind::Text(own) = &self.nodes[id].kind {
            text.push_str(own);
        }
        for under in self.under(id) {
            if let Kind::Text(part) = &self.nodes[under].kind {
                text.push_str(part);
            }
        }
        text
    }
}

/// The name of an element as the parser asks for it.
#[derive(Debug)]
pub struct Named(QualName);

impl ElemName for Named {
    fn ns(&self) -> &Namespace {
        &self.0.ns
    }

    fn local_name(&self) -> &LocalName {
        &self.0.local
    }
}

/// What the parser fills in while it reads. The parser holds it by a shared reference, so
/// what changes is kept in cells.
struct Sink {
    nodes: RefCell<Vec<Node>>,
    /// The name of each element the way the parser gave it, by the node's place.
    names: RefCell<Vec<Option<QualName>>>,
    /// What each `<template>` holds: a tree of its own that is no part of the page.
    templates: RefCell<Vec<(Id, Id)>>,
    line: Cell<u64>,
}

impl Sink {
    fn add(&self, kind: Kind, name: Option<QualName>) -> Id {
        let mut nodes = self.nodes.borrow_mut();
        nodes.push(Node { parent: None, children: Vec::new(), kind });
        self.names.borrow_mut().push(name);
        nodes.len() - 1
    }

    fn detach(&self, id: Id) {
        let mut nodes = self.nodes.borrow_mut();
        if let Some(parent) = nodes[id].parent.take() {
            nodes[parent].children.retain(|child| *child != id);
        }
    }

    /// Puts a node or a text under `parent`, before the child at `before`, or last. Text that
    /// follows text becomes one text, as it is in a browser.
    fn insert(&self, parent: Id, before: Option<Id>, child: NodeOrText<Id>) {
        let at = |nodes: &Vec<Node>| match before {
            Some(sibling) => nodes[parent].children.iter().position(|one| *one == sibling).unwrap_or(0),
            None => nodes[parent].children.len(),
        };
        match child {
            NodeOrText::AppendText(text) => {
                let mut nodes = self.nodes.borrow_mut();
                let place = at(&nodes);
                let previous = place.checked_sub(1).map(|index| nodes[parent].children[index]);
                if let Some(previous) = previous
                    && let Kind::Text(known) = &mut nodes[previous].kind
                {
                    known.push_str(&text);
                    return;
                }
                nodes.push(Node { parent: Some(parent), children: Vec::new(), kind: Kind::Text(text.to_string()) });
                let id = nodes.len() - 1;
                nodes[parent].children.insert(place, id);
                self.names.borrow_mut().push(None);
            }
            NodeOrText::AppendNode(id) => {
                self.detach(id);
                let mut nodes = self.nodes.borrow_mut();
                let place = at(&nodes);
                nodes[parent].children.insert(place, id);
                nodes[id].parent = Some(parent);
            }
        }
    }
}

impl TreeSink for Sink {
    type Handle = Id;
    type Output = Dom;
    type ElemName<'a> = Named;

    fn finish(self) -> Dom {
        Dom { nodes: self.nodes.into_inner() }
    }

    // A page that breaks the rules is still read, as a browser reads it: what is wrong with it
    // for a robot is said by the checks, not by the parser.
    fn parse_error(&self, _: Cow<'static, str>) {}

    fn get_document(&self) -> Id {
        DOCUMENT
    }

    fn elem_name(&self, target: &Id) -> Named {
        Named(self.names.borrow()[*target].clone().expect("the parser asks only elements for a name"))
    }

    fn create_element(&self, name: QualName, attrs: Vec<Attribute>, flags: ElementFlags) -> Id {
        let element = Element {
            name: name.local.to_ascii_lowercase().to_string(),
            attrs: attrs
                .into_iter()
                .map(|attr| (attr.name.local.to_ascii_lowercase().to_string(), attr.value.to_string()))
                .collect(),
            html: name.ns == ns!(html),
            line: u32::try_from(self.line.get()).unwrap_or(u32::MAX),
        };
        let id = self.add(Kind::Element(element), Some(name));
        if flags.template {
            let contents = self.add(Kind::Document, None);
            self.templates.borrow_mut().push((id, contents));
        }
        id
    }

    fn create_comment(&self, _: StrTendril) -> Id {
        self.add(Kind::Comment, None)
    }

    fn create_pi(&self, _: StrTendril, _: StrTendril) -> Id {
        self.add(Kind::Comment, None)
    }

    fn append(&self, parent: &Id, child: NodeOrText<Id>) {
        self.insert(*parent, None, child);
    }

    fn append_before_sibling(&self, sibling: &Id, child: NodeOrText<Id>) {
        let parent = self.nodes.borrow()[*sibling].parent;
        if let Some(parent) = parent {
            self.insert(parent, Some(*sibling), child);
        }
    }

    fn append_based_on_parent_node(&self, element: &Id, previous: &Id, child: NodeOrText<Id>) {
        let has_parent = self.nodes.borrow()[*element].parent.is_some();
        match has_parent {
            true => self.append_before_sibling(element, child),
            false => self.append(previous, child),
        }
    }

    fn append_doctype_to_document(&self, _: StrTendril, _: StrTendril, _: StrTendril) {
        let id = self.add(Kind::Doctype, None);
        self.insert(DOCUMENT, None, NodeOrText::AppendNode(id));
    }

    fn get_template_contents(&self, target: &Id) -> Id {
        let templates = self.templates.borrow();
        templates
            .iter()
            .find(|(template, _)| template == target)
            .map(|(_, contents)| *contents)
            .expect("the parser asks only a template for what it holds")
    }

    fn same_node(&self, x: &Id, y: &Id) -> bool {
        x == y
    }

    fn set_quirks_mode(&self, _: QuirksMode) {}

    fn add_attrs_if_missing(&self, target: &Id, attrs: Vec<Attribute>) {
        let mut nodes = self.nodes.borrow_mut();
        let Kind::Element(element) = &mut nodes[*target].kind else { return };
        for attr in attrs {
            let name = attr.name.local.to_ascii_lowercase().to_string();
            if !element.has(&name) {
                element.attrs.push((name, attr.value.to_string()));
            }
        }
    }

    fn remove_from_parent(&self, target: &Id) {
        self.detach(*target);
    }

    fn reparent_children(&self, node: &Id, new_parent: &Id) {
        let mut nodes = self.nodes.borrow_mut();
        let moved = std::mem::take(&mut nodes[*node].children);
        for child in &moved {
            nodes[*child].parent = Some(*new_parent);
        }
        nodes[*new_parent].children.extend(moved);
    }

    fn set_current_line(&self, line: u64) {
        self.line.set(line);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(dom: &Dom, under: Id) -> Vec<String> {
        dom.under(under).into_iter().filter_map(|id| dom.element(id).map(|element| element.name.clone())).collect()
    }

    #[test]
    fn a_page_is_read_as_a_browser_reads_it_even_when_it_is_written_badly() {
        // No <html>, no <head>, a paragraph that is never closed, a title in the wrong place.
        let dom = Dom::parse("<title>Tea</title><p>One<p>Two<table><tr><td>cell</table>", true);
        assert_eq!(names(&dom, 0), ["html", "head", "title", "body", "p", "p", "table", "tbody", "tr", "td"]);
        assert_eq!(dom.text(dom.head().unwrap()), "Tea");
        let paragraphs = dom.named(dom.body().unwrap(), "p");
        assert_eq!(dom.text(paragraphs[0]), "One", "a paragraph ends where the next one begins");
        assert!(dom.inside(dom.named(0, "td")[0], "table"));
        // Nothing at all is still a page.
        let empty = Dom::parse("", true);
        assert!(empty.html().is_some() && empty.head().is_some() && empty.body().is_some());
    }

    #[test]
    fn attributes_are_read_with_their_names_in_small_letters_and_their_values_as_written() {
        let dom = Dom::parse(r#"<HTML Lang="en-GB"><META NAME="Robots" content="NoIndex, a > b" hidden>"#, true);
        let html = dom.element(dom.html().unwrap()).unwrap();
        assert_eq!(html.attr("lang"), Some("en-GB"));
        let meta = dom.element(dom.named(0, "meta")[0]).unwrap();
        assert_eq!(meta.attr("name"), Some("Robots"));
        assert_eq!(meta.attr("content"), Some("NoIndex, a > b"));
        assert!(meta.has("hidden") && !meta.has("lang"));
        assert_eq!(meta.attr("hidden"), Some(""));
    }

    #[test]
    fn what_stands_in_noscript_is_part_of_the_page_only_for_a_reader_without_scripts() {
        let html = "<body><noscript><p>Turn on JavaScript</p><img src=pixel.gif></noscript><p>Shop</p>";
        let robot = Dom::parse(html, false);
        assert_eq!(robot.named(0, "p").len(), 2);
        assert_eq!(robot.named(0, "img").len(), 1);
        let browser = Dom::parse(html, true);
        assert_eq!(browser.named(0, "p").len(), 1, "to a browser with scripts it is text that is never shown");
        assert!(browser.named(0, "img").is_empty());
    }

    #[test]
    fn what_a_template_holds_and_what_a_comment_says_is_not_the_page() {
        let dom = Dom::parse("<body><template><h1>Not yet</h1></template><!-- <h1>No</h1> --><h1>Yes</h1>", true);
        let body = dom.body().unwrap();
        assert_eq!(dom.named(body, "h1").len(), 1);
        assert_eq!(dom.text(body), "Yes");
    }

    #[test]
    fn an_element_knows_the_line_it_was_read_from() {
        let dom =
            Dom::parse("<!doctype html>\n<html>\n<head>\n<title>Tea</title>\n</head>\n<body>\n\n<h1>Tea</h1>\n", true);
        let line = |name: &str| dom.element(dom.named(0, name)[0]).unwrap().line;
        assert_eq!((line("title"), line("h1")), (4, 8));
    }

    #[test]
    fn an_element_is_written_out_short_and_without_our_own_marks() {
        let dom = Dom::parse(
            &format!(r#"<img src="/tea.png" data-ae-at="3" data-ae-off hidden alt="{}">"#, "x".repeat(200)),
            true,
        );
        let written = dom.element(dom.named(0, "img")[0]).unwrap().written();
        assert_eq!(written, format!("<img src=\"/tea.png\" hidden alt=\"{}…\">", "x".repeat(80)));
        // A drawing inside the page is not HTML, and is told apart.
        let drawing = Dom::parse("<svg><title>Chart</title></svg>", true);
        assert!(drawing.named(0, "title").is_empty());
        assert!(drawing.elements().iter().any(|id| drawing.element(*id).unwrap().name == "title"));
    }
}
