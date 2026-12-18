//! Where each number of a file of metrics is written: the line of the key that names it.
//!
//! A number is named by where it stands (`eval.accuracy`, `runs[0].f1`, see [`super::numbers`]).
//! The file is read a second time, now with the place of what is read, and each number gets the
//! line its key is written on; a number in a list has no key, and gets the line it stands on.
//! JSON is read by a reader of its own here, which follows the nesting the way serde_json does.
//! YAML is read by libyaml, the very parser serde_yaml_ng reads it with, whose events say where
//! each part begins.
//!
//! A name the file gives to more than one number has no line: a key written twice in one object,
//! a part an alias repeats under another name, `"a.b"` beside `a: { b }`. Nothing tells which one
//! is meant, so none is said.

use super::{item, leaf, member};
use std::collections::BTreeMap;

/// How deep the readers follow the nesting. The readers of serde stop at the same depth.
const DEEPEST: usize = 128;

/// The line of each number of a file of metrics, from 1, by its name. A name that stands for more
/// than one number, or whose place cannot be told, is not there. Empty for a file that does not
/// read.
pub fn key_lines(path: &str, text: &str) -> BTreeMap<String, usize> {
    let found = if path.to_lowercase().ends_with(".json") { json_places(text) } else { yaml_places(text) };
    let mut seen: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for (name, line) in found.unwrap_or_default() {
        seen.entry(name).and_modify(|(_, times)| *times += 1).or_insert((line, 1));
    }
    seen.into_iter().filter(|(_, (_, times))| *times == 1).map(|(name, (line, _))| (name, line)).collect()
}

// ---------- JSON ----------

/// A reader of JSON that knows the line it is on.
struct Json<'a> {
    text: &'a [u8],
    at: usize,
    line: usize,
}

impl Json<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.get(self.at).copied()
    }

    /// Passes over what stands between two parts: the four signs JSON allows there.
    fn space(&mut self) {
        while let Some(byte) = self.peek() {
            match byte {
                b'\n' => self.line += 1,
                b' ' | b'\t' | b'\r' => {}
                _ => break,
            }
            self.at += 1;
        }
    }

    fn expect(&mut self, sign: u8) -> Option<()> {
        self.space();
        (self.peek()? == sign).then(|| self.at += 1)
    }

    /// The four hex digits of a `\u` escape.
    fn hex(&mut self) -> Option<u32> {
        let digits = std::str::from_utf8(self.text.get(self.at..self.at + 4)?).ok()?;
        self.at += 4;
        u32::from_str_radix(digits, 16).ok()
    }

    /// A string, with its escapes made into the letters they stand for. The reader stands on its `"`.
    fn string(&mut self) -> Option<String> {
        self.at += 1;
        let mut said = Vec::new();
        loop {
            let byte = self.peek()?;
            self.at += 1;
            match byte {
                b'"' => return String::from_utf8(said).ok(),
                // JSON allows no line break or other control sign inside a string.
                0..=0x1f => return None,
                b'\\' => {
                    let escape = self.peek()?;
                    self.at += 1;
                    let letter = match escape {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let first = self.hex()?;
                            let code = if (0xd800..0xdc00).contains(&first) {
                                // A letter beyond the first plane is written as two halves.
                                if self.text.get(self.at..self.at + 2)? != b"\\u" {
                                    return None;
                                }
                                self.at += 2;
                                let second = self.hex()?;
                                if !(0xdc00..0xe000).contains(&second) {
                                    return None;
                                }
                                0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00)
                            } else {
                                first
                            };
                            char::from_u32(code)?
                        }
                        _ => return None,
                    };
                    let mut buffer = [0; 4];
                    said.extend_from_slice(letter.encode_utf8(&mut buffer).as_bytes());
                }
                _ => said.push(byte),
            }
        }
    }

    /// Reads one value named `name`. `key` is the line of the key it stands under, for a member of
    /// an object; a number is written down with that line, or with its own in a list.
    fn value(&mut self, name: &str, key: Option<usize>, depth: usize, found: &mut Vec<(String, usize)>) -> Option<()> {
        if depth > DEEPEST {
            return None;
        }
        self.space();
        let here = self.line;
        match self.peek()? {
            b'{' => {
                self.at += 1;
                self.space();
                if self.peek()? == b'}' {
                    self.at += 1;
                    return Some(());
                }
                loop {
                    self.space();
                    if self.peek()? != b'"' {
                        return None;
                    }
                    let line = self.line;
                    let key = self.string()?;
                    self.expect(b':')?;
                    self.value(&member(name, &key), Some(line), depth + 1, found)?;
                    self.space();
                    match self.peek()? {
                        b',' => self.at += 1,
                        b'}' => {
                            self.at += 1;
                            return Some(());
                        }
                        _ => return None,
                    }
                }
            }
            b'[' => {
                self.at += 1;
                self.space();
                if self.peek()? == b']' {
                    self.at += 1;
                    return Some(());
                }
                let mut index = 0;
                loop {
                    self.value(&item(name, index), None, depth + 1, found)?;
                    index += 1;
                    self.space();
                    match self.peek()? {
                        b',' => self.at += 1,
                        b']' => {
                            self.at += 1;
                            return Some(());
                        }
                        _ => return None,
                    }
                }
            }
            // A string is no number: it is passed over.
            b'"' => self.string().map(|_| ()),
            _ => {
                let start = self.at;
                while self.peek().is_some_and(|byte| byte.is_ascii_alphanumeric() || b"+-.".contains(&byte)) {
                    self.at += 1;
                }
                match &self.text[start..self.at] {
                    b"true" | b"false" | b"null" => Some(()),
                    [first, ..] if *first == b'-' || first.is_ascii_digit() => {
                        found.push((leaf(name), key.unwrap_or(here)));
                        Some(())
                    }
                    _ => None,
                }
            }
        }
    }
}

/// Every number of a JSON text with its line, by name. `None` when the text is not JSON.
fn json_places(text: &str) -> Option<Vec<(String, usize)>> {
    let mut reader = Json { text: text.as_bytes(), at: 0, line: 1 };
    let mut found = Vec::new();
    reader.value("", None, 0, &mut found)?;
    reader.space();
    (reader.at == reader.text.len()).then_some(found)
}

// ---------- YAML ----------

/// What libyaml reads in a YAML text, with the line each part begins on.
#[derive(Debug, PartialEq)]
enum Part {
    /// A value written out: its text, and whether it is plain (neither quoted nor a block).
    Scalar {
        value: String,
        plain: bool,
        line: usize,
    },
    /// A repeat of a part written elsewhere under an anchor.
    Alias,
    SequenceStart,
    SequenceEnd,
    MappingStart,
    MappingEnd,
}

mod libyaml {
    //! The parser serde_yaml_ng reads YAML with, asked for its events one by one.

    use super::Part;
    use std::mem::MaybeUninit;

    /// A parser that is let go of however the reading ends.
    struct Parser(Box<MaybeUninit<unsafe_libyaml::yaml_parser_t>>);

    impl Drop for Parser {
        fn drop(&mut self) {
            // SAFETY: the parser was set up by `yaml_parser_initialize` before this value was made,
            // and is let go of once, here.
            unsafe { unsafe_libyaml::yaml_parser_delete(self.0.as_mut_ptr()) }
        }
    }

    /// The parts of the first document of a text, in the order they are read. `None` when it is
    /// not YAML.
    pub(super) fn parts(text: &str) -> Option<Vec<Part>> {
        let mut parser = Box::new(MaybeUninit::<unsafe_libyaml::yaml_parser_t>::uninit());
        // SAFETY: the parser is set up in its own place on the heap, which does not move while it
        // is used. The text it reads lives until this function returns, after the parser is gone.
        let mut parser = unsafe {
            if unsafe_libyaml::yaml_parser_initialize(parser.as_mut_ptr()).fail {
                return None;
            }
            unsafe_libyaml::yaml_parser_set_encoding(parser.as_mut_ptr(), unsafe_libyaml::YAML_UTF8_ENCODING);
            unsafe_libyaml::yaml_parser_set_input_string(parser.as_mut_ptr(), text.as_ptr(), text.len() as u64);
            Parser(parser)
        };
        let mut parts = Vec::new();
        loop {
            let mut event = MaybeUninit::<unsafe_libyaml::yaml_event_t>::uninit();
            // SAFETY: the parser was set up above. An event it gives is read while it is there,
            // its text copied out, and let go of before the next one is asked for.
            let part = unsafe {
                if unsafe_libyaml::yaml_parser_parse(parser.0.as_mut_ptr(), event.as_mut_ptr()).fail {
                    return None;
                }
                let event = event.as_mut_ptr();
                let line = (*event).start_mark.line as usize + 1;
                let part = match (*event).type_ {
                    unsafe_libyaml::YAML_SCALAR_EVENT => {
                        let scalar = (*event).data.scalar;
                        let bytes = std::slice::from_raw_parts(scalar.value, scalar.length as usize);
                        let plain = scalar.style == unsafe_libyaml::YAML_PLAIN_SCALAR_STYLE && scalar.tag.is_null();
                        Some(Part::Scalar { value: String::from_utf8_lossy(bytes).into_owned(), plain, line })
                    }
                    unsafe_libyaml::YAML_ALIAS_EVENT => Some(Part::Alias),
                    unsafe_libyaml::YAML_SEQUENCE_START_EVENT => Some(Part::SequenceStart),
                    unsafe_libyaml::YAML_SEQUENCE_END_EVENT => Some(Part::SequenceEnd),
                    unsafe_libyaml::YAML_MAPPING_START_EVENT => Some(Part::MappingStart),
                    unsafe_libyaml::YAML_MAPPING_END_EVENT => Some(Part::MappingEnd),
                    // The start and the end of the stream and of the document hold nothing that is named.
                    _ => None,
                };
                // The end of the first document is as far as serde_yaml_ng reads one.
                let ended = matches!(
                    (*event).type_,
                    unsafe_libyaml::YAML_DOCUMENT_END_EVENT | unsafe_libyaml::YAML_STREAM_END_EVENT
                );
                unsafe_libyaml::yaml_event_delete(event);
                if ended {
                    break;
                }
                part
            };
            parts.extend(part);
        }
        Some(parts)
    }
}

/// Whether a plain value of YAML is read as a number, by serde_yaml_ng itself. Every number YAML
/// writes begins with a digit, a sign or a point, so a value that does not is not asked about.
fn is_number(value: &str) -> bool {
    let may_be = value.trim_start().starts_with(|first: char| first.is_ascii_digit() || "+-.".contains(first));
    may_be && serde_yaml_ng::from_str::<serde_json::Value>(value).is_ok_and(|read| read.is_number())
}

/// Passes over one part, with all it holds.
fn skip(parts: &[Part], at: &mut usize) -> Option<()> {
    let mut open = 0usize;
    loop {
        match parts.get(*at)? {
            Part::SequenceStart | Part::MappingStart => open += 1,
            Part::SequenceEnd | Part::MappingEnd => open = open.checked_sub(1)?,
            Part::Scalar { .. } | Part::Alias => {}
        }
        *at += 1;
        if open == 0 {
            return Some(());
        }
    }
}

/// Reads one part named `name`, as [`Json::value`] reads a value.
fn walk(
    parts: &[Part],
    at: &mut usize,
    name: &str,
    key: Option<usize>,
    depth: usize,
    found: &mut Vec<(String, usize)>,
) -> Option<()> {
    if depth > DEEPEST {
        return None;
    }
    match parts.get(*at)? {
        Part::Scalar { value, plain, line } => {
            *at += 1;
            if *plain && is_number(value) {
                found.push((leaf(name), key.unwrap_or(*line)));
            }
        }
        // What an alias repeats is written where its anchor is, under another name: it has no line here.
        Part::Alias => *at += 1,
        Part::MappingStart => {
            *at += 1;
            loop {
                match parts.get(*at)? {
                    Part::MappingEnd => {
                        *at += 1;
                        break;
                    }
                    Part::Scalar { value, line, .. } => {
                        let (key, line) = (value.clone(), *line);
                        *at += 1;
                        walk(parts, at, &member(name, &key), Some(line), depth + 1, found)?;
                    }
                    // A key that is no plain text (a list, a mapping, an alias): what stands under it is passed over.
                    _ => {
                        skip(parts, at)?;
                        skip(parts, at)?;
                    }
                }
            }
        }
        Part::SequenceStart => {
            *at += 1;
            let mut index = 0;
            while *parts.get(*at)? != Part::SequenceEnd {
                walk(parts, at, &item(name, index), None, depth + 1, found)?;
                index += 1;
            }
            *at += 1;
        }
        Part::SequenceEnd | Part::MappingEnd => return None,
    }
    Some(())
}

/// Every number of a YAML text with its line, by name. `None` when the text is not YAML.
fn yaml_places(text: &str) -> Option<Vec<(String, usize)>> {
    let parts = libyaml::parts(text)?;
    let mut found = Vec::new();
    // An empty text has no part at all.
    if !parts.is_empty() {
        walk(&parts, &mut 0, "", None, 0, &mut found)?;
    }
    Some(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(path: &str, text: &str) -> Vec<(String, usize)> {
        key_lines(path, text).into_iter().collect()
    }

    fn told(pairs: &[(&str, usize)]) -> Vec<(String, usize)> {
        pairs.iter().map(|(name, line)| (name.to_string(), *line)).collect()
    }

    #[test]
    fn each_number_of_json_gets_the_line_its_key_is_written_on_inside_objects_and_lists() {
        let json = r#"{
  "eval": {
    "accuracy": 0.91,
    "loss":
      3e-1,
    "labels": ["cat", "dog"]
  },
  "runs": [
    { "f1": 0.8 },
    {
      "f1": -0.7
    }
  ],
  "scores": [1, 2,
    3],
  "say \"it\" é": 4,
  "ok": true, "none": null, "epochs": 3
}"#;
        assert_eq!(
            lines("reports/metrics.json", json),
            told(&[
                ("epochs", 17),
                ("eval.accuracy", 3),
                ("eval.loss", 4),
                ("runs[0].f1", 9),
                ("runs[1].f1", 11),
                ("say \"it\" é", 16),
                ("scores[0]", 14),
                ("scores[1]", 14),
                ("scores[2]", 15),
            ]),
            "a key's line, also when its value stands below it; in a list, the number's own"
        );
        // Every name the reader gives is a name `numbers` gives.
        let named: Vec<String> = crate::metrics::numbers("m.json", json).unwrap().into_iter().map(|(n, _)| n).collect();
        assert!(lines("m.json", json).iter().all(|(name, _)| named.contains(name)));
        assert_eq!(lines("score.json", "\n\n 0.5 \n"), told(&[("value", 3)]), "a file that is one number");
        assert_eq!(lines("score.json", "[\n1,\n2]"), told(&[("[0]", 2), ("[1]", 3)]));
    }

    #[test]
    fn a_name_json_gives_twice_has_no_line() {
        // A key written twice: serde_json keeps the last, and which line that is is not said.
        let twice = "{\n  \"a\": 1,\n  \"a\": 2,\n  \"b\": 3\n}";
        assert_eq!(lines("m.json", twice), told(&[("b", 4)]));
        // A key with a dot names the same number as a nested one.
        let dotted = "{\n  \"a\": { \"b\": 1 },\n  \"a.b\": 2,\n  \"c\": 3\n}";
        assert_eq!(lines("m.json", dotted), told(&[("c", 4)]));
        // What is not JSON gives no line at all.
        for broken in ["{\"a\": 1", "{\"a\": NaN}", "{\"a\": 1} x", "{'a': 1}", "{\"a\n\": 1}"] {
            assert!(lines("m.json", broken).is_empty(), "{broken}");
        }
        let deep = format!("{}1{}", "[".repeat(200), "]".repeat(200));
        assert!(lines("m.json", &deep).is_empty(), "deeper than serde_json reads");
    }

    #[test]
    fn each_number_of_yaml_gets_the_line_its_key_is_written_on_inside_mappings_and_lists() {
        let yaml = [
            "# what the evaluation gave",
            "---",
            "eval:",
            "  accuracy: 0.91   # on the test set",
            "  loss:",
            "    3.0e-1",
            "  label: small",
            "  quoted: \"0.5\"",
            "runs:",
            "  - f1: 0.8",
            "    name: a",
            "  -",
            "    f1: 0.7",
            "scores: [1, 2,",
            "  3]",
            "flow: { x: 1, 'y z': 2 }",
            "note: |",
            "  4",
            "  5",
            "epochs: 3",
            "",
        ]
        .join("\n");
        let yaml = yaml.as_str();
        assert_eq!(
            lines("eval/summary.yaml", yaml),
            told(&[
                ("epochs", 20),
                ("eval.accuracy", 4),
                ("eval.loss", 5),
                ("flow.x", 16),
                ("flow.y z", 16),
                ("runs[0].f1", 10),
                ("runs[1].f1", 13),
                ("scores[0]", 14),
                ("scores[1]", 14),
                ("scores[2]", 15),
            ]),
            "quoted text and a block of text are no numbers"
        );
        let named: Vec<String> =
            crate::metrics::numbers("summary.yaml", yaml).unwrap().into_iter().map(|(n, _)| n).collect();
        let found = lines("summary.yaml", yaml);
        assert!(found.iter().all(|(name, _)| named.contains(name)), "{found:?} {named:?}");
        assert_eq!(found.len(), named.len());
    }

    #[test]
    fn a_name_yaml_gives_twice_or_through_an_alias_has_no_line() {
        let yaml = "base: &base\n  lr: 0.1\n  depth: 4\nrun:\n  <<: *base\n  lr: 0.2\ncopy: *base\nsame: 1\nsame: 2\n";
        // What the anchor holds is written there; what an alias repeats is not, and a key written twice is neither.
        assert_eq!(lines("results.yaml", yaml), told(&[("base.depth", 3), ("base.lr", 2), ("run.lr", 6)]));
        assert!(lines("results.yaml", "a: [1\n").is_empty(), "not YAML");
        assert!(lines("results.yaml", "").is_empty());
        assert_eq!(lines("results.yml", "0.5\n"), told(&[("value", 1)]));
    }
}
