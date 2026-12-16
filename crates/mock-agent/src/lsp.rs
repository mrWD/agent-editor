//! A practice language server: `ae-mock-agent --lsp`.
//!
//! It speaks the Language Server Protocol over stdio, as real language
//! servers do, and knows nothing about any language. Everything it says is
//! scripted, so tests are repeatable and the editor can be tried without
//! installing a server.
//!
//! What it does with a file it is given:
//! - every line with the word `FIXME` gets an error under that word, and two
//!   fixes for it: one writes `DONE` in its place, the other would also write
//!   into `TODO.md`, a file the editor does not have open;
//! - completion always offers the same three words. Two of them need a line
//!   `use <word>` at the top of the file, as a name needs its import:
//!   `practiceGamma` brings that line along, `practiceBeta` says so only when
//!   it is asked for the rest of the completion;
//! - the word `limits` has hover text, and its definition is in
//!   `src/limits/config.ts` of the folder the server was started for, when that
//!   file is there; the word `outside` is "defined" in a file outside that folder;
//! - formatting takes the spaces and tabs off the end of every line.
//!
//! Words in a file that make it misbehave, to see what the editor does then:
//! - `CRASH-NOW`: the server ends at once, as a crash would;
//! - `SLOW-FORMAT`: formatting takes three seconds;
//! - `BAD-FORMAT`: formatting is refused with an error.
//!
//! Right after it has started it asks its client for settings, as real
//! servers do: its own, and the section `python` Pyright asks for. When the
//! answer arrives it says `practice/configured`, with the answer and with the
//! `VIRTUAL_ENV` and the first place on `PATH` it was started with.
//!
//! In a file whose name ends in `.py` it also does what Pyright does with
//! imports: `import <name>` and `from <name> import …` are underlined with
//! `Import "<name>" could not be resolved` unless the module is in the folder
//! the server was started for, or among the packages of the Python the client
//! named in `python.pythonPath`. Without one it knows only a few modules of
//! the standard library, as a Python that has nothing installed.
//!
//! And what Pyright does with a name nobody brought in: a word that begins with a
//! capital letter and is called (`StaticFiles(`) is underlined with
//! `"StaticFiles" is not defined`, under the code `reportUndefinedVariable`, unless
//! an `import`, a `class`, a `def` or an assignment of the file names it. Like
//! Pyright, it knows no fix for that.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

/// The words completion offers, whatever was typed.
const WORDS: [&str; 3] = ["practiceAlpha", "practiceBeta", "practiceGamma"];
/// The word whose `use` line comes along with its completion.
const BRINGS_ITS_USE: &str = "practiceGamma";
/// The word whose `use` line is only told when the completion is asked for in full.
const TELLS_ITS_USE_LATER: &str = "practiceBeta";
/// What the fix of a FIXME writes in its place.
const FIXED: &str = "DONE";
/// The file the second fix of a FIXME would write into as well, in the folder the server works in.
const NOTED_IN: &str = "TODO.md";
/// The word that has hover text and a definition.
const KNOWN_WORD: &str = "limits";
/// The file the known word is defined in, from the folder the server works in.
const DEFINED_IN: &str = "src/limits/config.ts";
/// The word whose definition is outside the folder the server works in.
const OUTSIDE_WORD: &str = "outside";
/// The modules every Python has, as far as this server knows.
const STANDARD_MODULES: [&str; 12] = [
    "os",
    "sys",
    "json",
    "re",
    "math",
    "typing",
    "pathlib",
    "datetime",
    "collections",
    "functools",
    "asyncio",
    "logging",
];

struct Server {
    out: io::Stdout,
    /// The text of every open file, by its address.
    docs: HashMap<String, String>,
    /// The folder the server was started for.
    root: Option<PathBuf>,
    /// The interpreter the client named in `python.pythonPath`: its packages are what imports find.
    python: Option<PathBuf>,
}

/// Runs the server until its input closes or it is told to exit.
pub fn run() {
    let mut server = Server { out: io::stdout(), docs: HashMap::new(), root: None, python: None };
    let stdin = io::stdin();
    let mut input = stdin.lock();
    while let Some(body) = read_message(&mut input) {
        match serde_json::from_slice::<Value>(&body) {
            Ok(message) => server.handle(message),
            Err(_) => eprintln!("practice-lsp: not JSON: {}", String::from_utf8_lossy(&body)),
        }
    }
}

/// Reads one message: header lines, an empty line, then as many bytes as the header says.
fn read_message(input: &mut impl BufRead) -> Option<Vec<u8>> {
    let mut length: Option<usize> = None;
    loop {
        let mut line = String::new();
        if input.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let line = line.trim_end();
        if line.is_empty() {
            // An empty line ends the headers. Without a length there is nothing to read yet.
            if length.is_some() {
                break;
            }
            continue;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().ok();
        }
    }
    let mut body = vec![0; length?];
    input.read_exact(&mut body).ok()?;
    Some(body)
}

/// A file address as a path on this machine. Only what this server itself needs: plain `file://` addresses.
fn path_of(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let mut bytes = Vec::with_capacity(rest.len());
    let raw = rest.as_bytes();
    let mut at = 0;
    while at < raw.len() {
        if raw[at] == b'%'
            && at + 2 < raw.len()
            && let Ok(byte) = u8::from_str_radix(&rest[at + 1..at + 3], 16)
        {
            bytes.push(byte);
            at += 3;
            continue;
        }
        bytes.push(raw[at]);
        at += 1;
    }
    let text = String::from_utf8(bytes).ok()?;
    // "file:///C:/folder" on Windows: the slash before the drive letter is not part of the path.
    let text = match text.as_bytes() {
        [b'/', drive, b':', ..] if drive.is_ascii_alphabetic() => text[1..].to_string(),
        _ => text,
    };
    Some(PathBuf::from(text))
}

/// A path as a file address. The other way round from `path_of`.
fn uri_of(path: &std::path::Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let mut uri = String::from("file://");
    if !text.starts_with('/') {
        uri.push('/');
    }
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' => uri.push(byte as char),
            other => uri.push_str(&format!("%{other:02X}")),
        }
    }
    uri
}

/// How far into a line a byte offset is, counted the way the protocol counts: in UTF-16 units.
fn column_of(line: &str, byte: usize) -> usize {
    line[..byte].encode_utf16().count()
}

/// The word around a column of a line, with the columns it starts and ends at.
fn word_at(line: &str, column: usize) -> Option<(String, usize, usize)> {
    let units: Vec<u16> = line.encode_utf16().collect();
    let is_word = |unit: u16| char::from_u32(u32::from(unit)).is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    let column = column.min(units.len());
    let mut from = column;
    while from > 0 && is_word(units[from - 1]) {
        from -= 1;
    }
    let mut to = column;
    while to < units.len() && is_word(units[to]) {
        to += 1;
    }
    (from < to).then(|| (String::from_utf16_lossy(&units[from..to]), from, to))
}

/// An error for every line that holds the word FIXME, under that word.
fn diagnostics_of(text: &str) -> Vec<Value> {
    text.lines()
        .enumerate()
        .filter_map(|(number, line)| {
            let at = line.find("FIXME")?;
            let from = column_of(line, at);
            Some(json!({
                "range": {
                    "start": { "line": number, "character": from },
                    "end": { "line": number, "character": from + "FIXME".len() }
                },
                "severity": 1,
                "source": "practice",
                "message": "FIXME: finish this before it ships"
            }))
        })
        .collect()
}

/// The modules a Python file imports: the dotted name, the line, and the columns it takes up.
/// Relative imports (`from . import x`) are the file's own business and are left out.
fn imports_of(text: &str) -> Vec<(String, usize, usize, usize)> {
    let mut found = Vec::new();
    for (number, line) in text.lines().enumerate() {
        let trimmed = line.trim_start();
        let indent = line.len() - trimmed.len();
        let (names, from) = if let Some(rest) = trimmed.strip_prefix("from ") {
            (rest.split(" import").next().unwrap_or_default(), indent + "from ".len())
        } else if let Some(rest) = trimmed.strip_prefix("import ") {
            (rest, indent + "import ".len())
        } else {
            continue;
        };
        let mut at = from;
        for part in names.split(',') {
            let name = part.split_whitespace().next().unwrap_or_default();
            let start = at + part.find(name).unwrap_or(0);
            at += part.len() + 1;
            if !name.is_empty() && !name.starts_with('.') {
                found.push((name.to_string(), number, column_of(line, start), column_of(line, start + name.len())));
            }
        }
    }
    found
}

/// Where the packages of a Python are: `site-packages` of its environment.
fn packages_of(python: &Path) -> Vec<PathBuf> {
    let Some(prefix) = python.parent().and_then(Path::parent) else { return vec![] };
    let mut places = vec![prefix.join("Lib").join("site-packages")];
    if let Ok(entries) = std::fs::read_dir(prefix.join("lib")) {
        places.extend(entries.flatten().map(|entry| entry.path().join("site-packages")));
    }
    places
}

/// The imports of a Python file that lead nowhere, each underlined the way Pyright does it.
fn unresolved_imports(text: &str, root: Option<&Path>, python: Option<&Path>) -> Vec<Value> {
    let mut places: Vec<PathBuf> = root.map(Path::to_path_buf).into_iter().collect();
    places.extend(python.map(packages_of).unwrap_or_default());
    imports_of(text)
        .into_iter()
        .filter(|(name, ..)| {
            let top = name.split('.').next().unwrap_or_default();
            !STANDARD_MODULES.contains(&top)
                && !places.iter().any(|place| place.join(top).is_dir() || place.join(format!("{top}.py")).is_file())
        })
        .map(|(name, number, from, to)| {
            json!({
                "range": { "start": { "line": number, "character": from }, "end": { "line": number, "character": to } },
                "severity": 1,
                "source": "practice-imports",
                "message": format!("Import \"{name}\" could not be resolved")
            })
        })
        .collect()
}

/// Whether a letter can be part of a name.
fn in_name(letter: char) -> bool {
    letter.is_alphanumeric() || letter == '_'
}

/// The names a Python file calls that nothing in it brings in, each underlined the way Pyright
/// does it. Only names that begin with a capital letter and are followed by a bracket are looked
/// at: a class that is made. What the file imports, defines or assigns is known.
fn undefined_names(text: &str) -> Vec<Value> {
    // The lines that bring names in, joined.
    let mut known = String::new();
    let mut in_brackets = false;
    for line in text.lines() {
        let bare = line.trim_start();
        let brings = ["import ", "from ", "class ", "def ", "async def "].iter().any(|start| bare.starts_with(start));
        if brings || in_brackets {
            known.push_str(line);
            known.push('\n');
            // Brackets that open and do not close on the line go on until a line closes them.
            in_brackets = !line.contains(')') && (in_brackets || line.contains('('));
        } else if let Some((target, _)) = line.split_once('=')
            && target.trim().chars().all(in_name)
        {
            // `Total = int`: one name and what it is from now on.
            known.push_str(target);
            known.push('\n');
        }
    }
    let names = |text: &str| -> Vec<String> { text.split(|letter| !in_name(letter)).map(str::to_string).collect() };
    let known = names(&known);
    let mut found = Vec::new();
    for (number, line) in text.lines().enumerate() {
        let bare = line.trim_start();
        if ["import ", "from ", "class ", "def ", "async def ", "#"].iter().any(|start| bare.starts_with(start)) {
            continue;
        }
        // What a comment says is nobody's code.
        let line = line.split('#').next().unwrap_or_default();
        let mut at = 0;
        while let Some(open) = line[at..].find('(').map(|open| at + open) {
            at = open + 1;
            let start = line[..open].rfind(|letter| !in_name(letter)).map_or(0, |before| before + 1);
            let name = &line[start..open];
            let after_a_dot = line[..start].ends_with('.');
            if name.chars().next().is_some_and(char::is_uppercase)
                && !after_a_dot
                && !known.iter().any(|one| one == name)
            {
                found.push(json!({
                    "range": {
                        "start": { "line": number, "character": column_of(line, start) },
                        "end": { "line": number, "character": column_of(line, open) }
                    },
                    "severity": 1,
                    "code": "reportUndefinedVariable",
                    "source": "practice-names",
                    "message": format!("\"{name}\" is not defined")
                }));
            }
        }
    }
    found
}

/// The edit that puts `use <word>` at the top of a text, or nothing when the line is there already.
fn use_edits(text: &str, word: &str) -> Vec<Value> {
    let line = format!("use {word}");
    if text.lines().any(|known| known.trim() == line) {
        return vec![];
    }
    let top = json!({ "line": 0, "character": 0 });
    vec![json!({ "range": { "start": top, "end": top }, "newText": format!("{line}\n") })]
}

/// The two fixes of a FIXME: one that changes the file itself, and one that reaches into another file too.
fn fixes_of(uri: &str, other: Option<String>, diagnostics: &[Value]) -> Vec<Value> {
    let mut fixes = Vec::new();
    for diagnostic in diagnostics.iter().filter(|one| one["source"] == "practice") {
        let replace = json!({ "range": diagnostic["range"], "newText": FIXED });
        fixes.push(json!({
            "title": format!("Write {FIXED} in its place"),
            "kind": "quickfix",
            "isPreferred": true,
            "diagnostics": [diagnostic],
            "edit": { "changes": { uri: [replace] } }
        }));
        if let Some(other) = &other {
            let top = json!({ "line": 0, "character": 0 });
            let note = json!({ "range": { "start": top, "end": top }, "newText": "- finish what was left\n" });
            fixes.push(json!({
                "title": format!("Write {FIXED} and note it in {NOTED_IN}"),
                "kind": "quickfix",
                "diagnostics": [diagnostic],
                "edit": { "changes": { uri: [replace], other: [note] } }
            }));
        }
    }
    fixes
}

/// The edits that take the spaces and tabs off the end of every line.
fn trailing_space_edits(text: &str) -> Vec<Value> {
    text.split('\n')
        .enumerate()
        .filter_map(|(number, line)| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            let kept = line.trim_end_matches([' ', '\t']);
            (kept.len() < line.len()).then(|| {
                json!({
                    "range": {
                        "start": { "line": number, "character": column_of(line, kept.len()) },
                        "end": { "line": number, "character": column_of(line, line.len()) }
                    },
                    "newText": ""
                })
            })
        })
        .collect()
}

impl Server {
    fn send(&mut self, message: &Value) {
        let body = message.to_string();
        // A broken pipe means the client is gone; there is nobody to tell.
        let _ = write!(self.out, "Content-Length: {}\r\n\r\n{body}", body.len());
        let _ = self.out.flush();
    }

    fn respond(&mut self, id: &Value, result: Value) {
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    }

    fn respond_error(&mut self, id: &Value, code: i64, message: &str) {
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }));
    }

    fn notify(&mut self, method: &str, params: Value) {
        self.send(&json!({ "jsonrpc": "2.0", "method": method, "params": params }));
    }

    /// Keeps the new text of a file and says what is wrong in it.
    fn took(&mut self, uri: &str, text: String) {
        if text.contains("CRASH-NOW") {
            eprintln!("practice-lsp: asked to crash");
            std::process::exit(3);
        }
        let mut diagnostics = diagnostics_of(&text);
        if uri.ends_with(".py") {
            diagnostics.extend(unresolved_imports(&text, self.root.as_deref(), self.python.as_deref()));
            diagnostics.extend(undefined_names(&text));
        }
        self.docs.insert(uri.to_string(), text);
        self.notify("textDocument/publishDiagnostics", json!({ "uri": uri, "diagnostics": diagnostics }));
    }

    /// The word a request points at: the file's address, and the word with where it starts and ends.
    fn pointed_at(&self, params: &Value) -> Option<(u64, String, usize, usize)> {
        let uri = params.pointer("/textDocument/uri")?.as_str()?;
        let line_number = params.pointer("/position/line")?.as_u64()?;
        let column = params.pointer("/position/character")?.as_u64()? as usize;
        let line = self.docs.get(uri)?.split('\n').nth(line_number as usize)?;
        let (word, from, to) = word_at(line.strip_suffix('\r').unwrap_or(line), column)?;
        Some((line_number, word, from, to))
    }

    fn hover(&self, params: &Value) -> Value {
        match self.pointed_at(params) {
            Some((line, word, from, to)) if word == KNOWN_WORD => json!({
                "contents": {
                    "kind": "markdown",
                    "value": "**limits**\n\nHow many requests each route allows. This text comes from the practice language server."
                },
                "range": {
                    "start": { "line": line, "character": from },
                    "end": { "line": line, "character": to }
                }
            }),
            _ => Value::Null,
        }
    }

    fn definition(&self, params: &Value) -> Value {
        let Some((_, word, _, _)) = self.pointed_at(params) else { return Value::Null };
        if word == OUTSIDE_WORD {
            // A place no task's folder holds: the editor must not open it.
            let start = json!({ "line": 0, "character": 0 });
            return json!({ "uri": "file:///ae-practice/outside.txt", "range": { "start": start, "end": start } });
        }
        if word != KNOWN_WORD {
            return Value::Null;
        }
        let Some(target) = self.root.as_ref().map(|root| root.join(DEFINED_IN)) else { return Value::Null };
        let Ok(text) = std::fs::read_to_string(&target) else { return Value::Null };
        // The first place the file names the word; the top of the file when it never does.
        let (line, column) = text
            .lines()
            .enumerate()
            .find_map(|(number, line)| line.find(KNOWN_WORD).map(|at| (number, column_of(line, at))))
            .unwrap_or((0, 0));
        json!({
            "uri": uri_of(&target),
            "range": {
                "start": { "line": line, "character": column },
                "end": { "line": line, "character": column + KNOWN_WORD.len() }
            }
        })
    }

    fn handle(&mut self, message: Value) {
        let id = message.get("id").cloned().filter(|id| !id.is_null());
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            // An answer to the one question this server asks.
            if id == Some(json!("practice-settings")) {
                let answer = message.get("result").cloned().unwrap_or(Value::Null);
                self.python = answer.pointer("/1/pythonPath").and_then(Value::as_str).map(PathBuf::from);
                let first_on_path = std::env::var_os("PATH")
                    .and_then(|path| std::env::split_paths(&path).next())
                    .map(|place| place.to_string_lossy().into_owned());
                self.notify(
                    "practice/configured",
                    json!({
                        "answer": answer,
                        "virtualEnv": std::env::var("VIRTUAL_ENV").ok(),
                        "firstOnPath": first_on_path
                    }),
                );
                // What the Python files open so far import may be found now, as with Pyright.
                let open: Vec<(String, String)> = (self.docs.iter())
                    .filter(|(uri, _)| uri.ends_with(".py"))
                    .map(|(uri, text)| (uri.clone(), text.clone()))
                    .collect();
                for (uri, text) in open {
                    self.took(&uri, text);
                }
            }
            return;
        };
        let text_uri = || params.pointer("/textDocument/uri").and_then(Value::as_str).map(str::to_string);

        match (method, id) {
            ("initialize", Some(id)) => {
                self.root = params.get("rootUri").and_then(Value::as_str).and_then(path_of);
                self.respond(
                    &id,
                    json!({
                        "capabilities": {
                            "positionEncoding": "utf-16",
                            "textDocumentSync": { "openClose": true, "change": 1, "save": true },
                            "completionProvider": { "triggerCharacters": ["."], "resolveProvider": true },
                            "codeActionProvider": { "codeActionKinds": ["quickfix"] },
                            "hoverProvider": true,
                            "definitionProvider": true,
                            "documentFormattingProvider": true
                        },
                        "serverInfo": { "name": "Practice language server", "version": env!("CARGO_PKG_VERSION") }
                    }),
                );
            }
            ("initialized", _) => {
                // Real servers ask for their settings at this point and wait for the answer.
                self.send(&json!({
                    "jsonrpc": "2.0",
                    "id": "practice-settings",
                    "method": "workspace/configuration",
                    "params": { "items": [{ "section": "practice" }, { "section": "python" }] }
                }));
            }
            ("workspace/didChangeWatchedFiles", _) => {
                // Said back as it was heard, so a test can tell what the editor told its servers.
                self.notify("practice/files", json!({ "changes": params.get("changes") }));
            }
            ("textDocument/didOpen", _) => {
                let text = params.pointer("/textDocument/text").and_then(Value::as_str).unwrap_or_default();
                if let Some(uri) = text_uri() {
                    self.took(&uri, text.to_string());
                }
            }
            ("textDocument/didChange", _) => {
                // Only whole texts are taken: that is what this server said it wants.
                let last = params.get("contentChanges").and_then(Value::as_array).and_then(|list| list.last());
                let text = last.and_then(|change| change.get("text")).and_then(Value::as_str);
                if let (Some(uri), Some(text)) = (text_uri(), text) {
                    self.took(&uri, text.to_string());
                }
            }
            ("textDocument/didClose", _) => {
                if let Some(uri) = text_uri() {
                    self.docs.remove(&uri);
                    // A closed file has no problems to show any more.
                    self.notify("textDocument/publishDiagnostics", json!({ "uri": uri, "diagnostics": [] }));
                }
            }
            ("textDocument/completion", Some(id)) => {
                let uri = text_uri().unwrap_or_default();
                let text = self.docs.get(&uri).cloned().unwrap_or_default();
                let items: Vec<Value> = WORDS
                    .iter()
                    .map(|word| {
                        let mut item = json!({
                            "label": word,
                            "kind": 6,
                            "detail": "practice word",
                            "insertText": word,
                            // What the server needs to say the rest of the completion later.
                            "data": { "uri": uri, "word": word }
                        });
                        if *word == BRINGS_ITS_USE {
                            item["additionalTextEdits"] = json!(use_edits(&text, word));
                        }
                        item
                    })
                    .collect();
                self.respond(&id, json!({ "isIncomplete": false, "items": items }));
            }
            ("completionItem/resolve", Some(id)) => {
                // The whole completion goes back, with what was left out of the list.
                let mut item = params.clone();
                let word = item.pointer("/data/word").and_then(Value::as_str).unwrap_or_default().to_string();
                let uri = item.pointer("/data/uri").and_then(Value::as_str).unwrap_or_default().to_string();
                item["documentation"] = json!({
                    "kind": "markdown",
                    "value": format!("**{word}** is one of the three words the practice language server completes.")
                });
                if word == TELLS_ITS_USE_LATER {
                    let text = self.docs.get(&uri).cloned().unwrap_or_default();
                    item["additionalTextEdits"] = json!(use_edits(&text, &word));
                }
                self.respond(&id, item);
            }
            ("textDocument/codeAction", Some(id)) => {
                let uri = text_uri().unwrap_or_default();
                let other = self.root.as_ref().map(|root| uri_of(&root.join(NOTED_IN)));
                let asked =
                    params.pointer("/context/diagnostics").and_then(Value::as_array).cloned().unwrap_or_default();
                self.respond(&id, json!(fixes_of(&uri, other, &asked)));
            }
            ("textDocument/hover", Some(id)) => {
                let answer = self.hover(&params);
                self.respond(&id, answer);
            }
            ("textDocument/definition", Some(id)) => {
                let answer = self.definition(&params);
                self.respond(&id, answer);
            }
            ("textDocument/formatting", Some(id)) => {
                let text = text_uri().and_then(|uri| self.docs.get(&uri).cloned()).unwrap_or_default();
                if text.contains("BAD-FORMAT") {
                    self.respond_error(&id, -32803, "The practice server was asked to fail at formatting");
                    return;
                }
                if text.contains("SLOW-FORMAT") {
                    thread::sleep(Duration::from_secs(3));
                }
                self.respond(&id, json!(trailing_space_edits(&text)));
            }
            ("shutdown", Some(id)) => self.respond(&id, Value::Null),
            ("exit", _) => std::process::exit(0),
            (_, Some(id)) => self.respond_error(&id, -32601, &format!("Not supported: {method}")),
            // A notification this server has no use for.
            (_, None) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_read_from_its_header_and_body() {
        let mut input: &[u8] = b"Content-Type: x\r\ncontent-length: 2\r\n\r\n{}Content-Length: 4\r\n\r\nnull";
        assert_eq!(read_message(&mut input).unwrap(), b"{}");
        assert_eq!(read_message(&mut input).unwrap(), b"null");
        assert!(read_message(&mut input).is_none(), "the input is over");
    }

    #[test]
    fn every_line_with_fixme_gets_an_error_under_the_word() {
        let found = diagnostics_of("fine\n  // FIXME later\nпривет FIXME\n");
        assert_eq!(found.len(), 2);
        assert_eq!(found[0]["range"]["start"], json!({ "line": 1, "character": 5 }));
        assert_eq!(found[0]["range"]["end"], json!({ "line": 1, "character": 10 }));
        // Columns count UTF-16 units, not bytes: six letters and a space come before the word.
        assert_eq!(found[1]["range"]["start"], json!({ "line": 2, "character": 7 }));
    }

    #[test]
    fn formatting_takes_the_spaces_off_the_ends_of_lines() {
        let edits = trailing_space_edits("a  \nb\n\tc\t \r\n");
        assert_eq!(edits.len(), 2);
        assert_eq!(
            edits[0]["range"],
            json!({ "start": { "line": 0, "character": 1 }, "end": { "line": 0, "character": 3 } })
        );
        assert_eq!(
            edits[1]["range"],
            json!({ "start": { "line": 2, "character": 2 }, "end": { "line": 2, "character": 4 } })
        );
        assert!(trailing_space_edits("clean\nlines\n").is_empty());
    }

    #[test]
    fn a_word_brings_its_use_line_unless_the_line_is_there() {
        let edits = use_edits("alpha\nbeta\n", "practiceGamma");
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0]["newText"], "use practiceGamma\n");
        assert_eq!(edits[0]["range"]["start"], json!({ "line": 0, "character": 0 }));
        assert!(use_edits("use practiceGamma\nalpha\n", "practiceGamma").is_empty());
        assert_eq!(use_edits("use practiceGamma\n", "practiceBeta").len(), 1, "another word needs its own line");
    }

    #[test]
    fn a_fixme_has_a_fix_in_its_file_and_one_that_reaches_into_another() {
        let uri = "file:///work/notes.practice";
        let found = diagnostics_of("one FIXME\n");
        let fixes = fixes_of(uri, Some("file:///work/TODO.md".into()), &found);
        assert_eq!(fixes.len(), 2);
        assert_eq!(fixes[0]["title"], "Write DONE in its place");
        assert_eq!(fixes[0]["isPreferred"], true);
        assert_eq!(fixes[0]["edit"]["changes"][uri][0]["newText"], "DONE");
        assert_eq!(fixes[0]["edit"]["changes"][uri][0]["range"], found[0]["range"]);
        assert_eq!(fixes[1]["title"], "Write DONE and note it in TODO.md");
        assert!(fixes[1]["edit"]["changes"]["file:///work/TODO.md"].is_array());
        // Without a folder there is no other file to reach into, and a problem of another server has no fix here.
        assert_eq!(fixes_of(uri, None, &found).len(), 1);
        assert!(fixes_of(uri, None, &[json!({ "source": "other", "range": found[0]["range"] })]).is_empty());
    }

    #[test]
    fn imports_lead_to_the_folder_or_to_the_packages_of_the_python_named() {
        let root = std::env::temp_dir().join(format!("ae-practice-imports-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let env = root.join("venv");
        std::fs::create_dir_all(env.join("lib/python3.12/site-packages/sqlalchemy")).unwrap();
        std::fs::create_dir_all(root.join("app")).unwrap();
        let text = "import os\nfrom sqlalchemy.orm import Session\nfrom app import routes\nfrom . import here\n  import fastapi as api, sqlalchemy\n";

        assert_eq!(
            imports_of(text)
                .iter()
                .map(|(name, line, from, to)| format!("{name} {line}:{from}-{to}"))
                .collect::<Vec<_>>(),
            ["os 0:7-9", "sqlalchemy.orm 1:5-19", "app 2:5-8", "fastapi 4:9-16", "sqlalchemy 4:25-35"]
        );
        let messages = |python: Option<&Path>| {
            unresolved_imports(text, Some(&root), python)
                .iter()
                .map(|one| one["message"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        // Without a Python of the project's own, its packages are unknown.
        assert_eq!(
            messages(None),
            [
                "Import \"sqlalchemy.orm\" could not be resolved",
                "Import \"fastapi\" could not be resolved",
                "Import \"sqlalchemy\" could not be resolved"
            ]
        );
        assert_eq!(messages(Some(&env.join("bin/python"))), ["Import \"fastapi\" could not be resolved"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_name_that_is_called_and_that_nothing_brings_in_is_not_defined() {
        let text = "\
from fastapi import FastAPI
from typing import (
    Optional,
)

class Order: ...
Total = int

app = FastAPI()
app.mount(\"/static\", StaticFiles(directory=\"static\"))
x = Optional(Order(Total(1)))  # Missing(
y = module.Thing() or lower()
    z = Привет(Unknown())
";
        let found = undefined_names(text);
        let said: Vec<String> =
            found.iter().map(|one| format!("{} {}", one["message"].as_str().unwrap(), one["range"]["start"])).collect();
        assert_eq!(
            said,
            [
                "\"StaticFiles\" is not defined {\"character\":21,\"line\":9}",
                "\"Привет\" is not defined {\"character\":8,\"line\":12}",
                "\"Unknown\" is not defined {\"character\":15,\"line\":12}"
            ]
        );
        assert_eq!(found[0]["code"], "reportUndefinedVariable");
        assert_eq!(found[0]["range"]["end"], json!({ "line": 9, "character": 32 }));
        // Once the file imports the name, on one line or in brackets over several, it is known.
        assert!(undefined_names("from fastapi.staticfiles import StaticFiles\nStaticFiles()\n").is_empty());
        assert!(
            undefined_names("from fastapi.staticfiles import (\n    Other,\n    StaticFiles,\n)\nStaticFiles()\n")
                .is_empty()
        );
    }

    #[test]
    fn the_word_under_a_column_is_found() {
        assert_eq!(word_at("use limits here", 6), Some(("limits".into(), 4, 10)));
        assert_eq!(word_at("use limits here", 10), Some(("limits".into(), 4, 10)), "right after the word counts");
        assert_eq!(word_at("a  b", 2), None);
    }

    #[test]
    fn a_file_address_and_its_path_are_the_same_place() {
        let path = PathBuf::from("/tmp/a folder/файл.ts");
        let uri = uri_of(&path);
        assert!(uri.starts_with("file:///tmp/a%20folder/"), "{uri}");
        assert_eq!(path_of(&uri).unwrap(), path);
        assert_eq!(path_of("file:///C:/work/a.ts").unwrap(), PathBuf::from("C:/work/a.ts"));
        assert!(path_of("https://example.com/a.ts").is_none());
    }
}
