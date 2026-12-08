//! A file of rows, read as a table: its columns, how many rows it has, and
//! what each column holds.
//!
//! CSV and TSV are read by the rules people actually write them by (a field
//! in quotes may hold the separator, a line break and a doubled quote). JSON
//! Lines is one object on each line, and its columns are the keys the objects
//! have: those of the first line by name, then what later lines add. Nothing is guessed about what a
//! column means: a column is numbers when every value in it that is not empty
//! is one.

use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;

/// How many rows are counted and summed up. A longer file is said to be cut.
const MOST_ROWS: usize = 200_000;
/// How many columns a table is read to, and how many rows are shown.
const MOST_COLUMNS: usize = 60;
pub const SHOWN_ROWS: usize = 20;
/// How many different values of a column are told apart.
const MOST_DISTINCT: usize = 1000;
/// The longest value that is shown whole.
const MAX_CELL: usize = 120;

/// What one column of a table holds.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Column {
    pub name: String,
    /// How many rows have nothing in it.
    pub empty: usize,
    /// Whether every value in it is a number.
    pub numbers: bool,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub mean: Option<f64>,
    /// How many different values it has, when it is not numbers. `None` when there are too many to tell.
    pub distinct: Option<usize>,
}

/// A table, read.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Table {
    pub rows: usize,
    pub columns: Vec<Column>,
    /// The first rows, as text, cell by cell in the order of `columns`.
    pub head: Vec<Vec<String>>,
    /// Whether the file has more rows than were read.
    pub cut: bool,
}

/// The rows of CSV text. A field in quotes may hold the separator, a line break and `""` for a quote.
fn csv_rows(text: &str, separator: char) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut letters = text.chars().peekable();
    while let Some(letter) = letters.next() {
        if quoted {
            match letter {
                '"' if letters.peek() == Some(&'"') => {
                    letters.next();
                    field.push('"');
                }
                '"' => quoted = false,
                other => field.push(other),
            }
            continue;
        }
        match letter {
            '"' if field.is_empty() => quoted = true,
            '\r' => {}
            '\n' => {
                row.push(std::mem::take(&mut field));
                // A line with nothing on it is no row.
                if row.len() > 1 || !row[0].is_empty() {
                    rows.push(std::mem::take(&mut row));
                } else {
                    row.clear();
                }
                if rows.len() > MOST_ROWS {
                    return rows;
                }
            }
            other if other == separator => row.push(std::mem::take(&mut field)),
            other => field.push(other),
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows
}

fn cell_of(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

/// The rows of JSON Lines, with the keys of its objects as the first row.
fn jsonl_rows(text: &str) -> Option<Vec<Vec<String>>> {
    let mut names: Vec<String> = Vec::new();
    let mut objects = Vec::new();
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()).take(MOST_ROWS + 1) {
        let Ok(Value::Object(object)) = serde_json::from_str::<Value>(line) else { return None };
        for key in object.keys() {
            if !names.contains(key) && names.len() < MOST_COLUMNS {
                names.push(key.clone());
            }
        }
        objects.push(object);
    }
    if objects.is_empty() {
        return None;
    }
    let mut rows = vec![names.clone()];
    rows.extend(
        objects.iter().map(|object| names.iter().map(|name| object.get(name).map_or(String::new(), cell_of)).collect()),
    );
    Some(rows)
}

fn short(cell: &str) -> String {
    match cell.char_indices().nth(MAX_CELL) {
        Some((cut, _)) => format!("{}…", &cell[..cut]),
        None => cell.to_string(),
    }
}

/// Reads a file of rows as a table, by its ending: `.csv`, `.tsv`, `.jsonl` or `.ndjson`. `None` when it
/// is none of them, or holds no table.
pub fn read(path: &str, text: &str) -> Option<Table> {
    let lower = path.to_lowercase();
    let rows = if lower.ends_with(".csv") {
        csv_rows(text, ',')
    } else if lower.ends_with(".tsv") {
        csv_rows(text, '\t')
    } else if lower.ends_with(".jsonl") || lower.ends_with(".ndjson") {
        jsonl_rows(text)?
    } else {
        return None;
    };
    let (names, body) = rows.split_first()?;
    let names: Vec<String> = names.iter().take(MOST_COLUMNS).map(|name| name.trim().to_string()).collect();
    if names.is_empty() || names.iter().all(String::is_empty) {
        return None;
    }
    let cut = body.len() > MOST_ROWS;
    let body = &body[..body.len().min(MOST_ROWS)];
    let columns = names
        .iter()
        .enumerate()
        .map(|(at, name)| {
            let values = || body.iter().map(move |row| row.get(at).map_or("", |cell| cell.trim()));
            let empty = values().filter(|cell| cell.is_empty()).count();
            let parsed: Vec<Option<f64>> = values()
                .filter(|cell| !cell.is_empty())
                .map(|cell| cell.parse::<f64>().ok().filter(|n| n.is_finite()))
                .collect();
            let numbers = !parsed.is_empty() && parsed.iter().all(Option::is_some);
            let given: Vec<f64> = if numbers { parsed.into_iter().flatten().collect() } else { Vec::new() };
            let fold = |pick: fn(f64, f64) -> f64| given.iter().copied().reduce(pick);
            let distinct = (!numbers).then(|| {
                let mut seen = BTreeSet::new();
                for cell in values().filter(|cell| !cell.is_empty()) {
                    seen.insert(cell);
                    if seen.len() > MOST_DISTINCT {
                        return None;
                    }
                }
                Some(seen.len())
            });
            Column {
                name: name.clone(),
                empty,
                numbers,
                min: fold(f64::min),
                max: fold(f64::max),
                mean: (!given.is_empty()).then(|| given.iter().sum::<f64>() / given.len() as f64),
                distinct: distinct.flatten(),
            }
        })
        .collect();
    let head = body
        .iter()
        .take(SHOWN_ROWS)
        .map(|row| (0..names.len()).map(|at| short(row.get(at).map_or("", String::as_str))).collect())
        .collect();
    Some(Table { rows: body.len(), columns, head, cut })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_csv_file_is_read_as_people_write_them() {
        let text = "name,score,note\r\nparse,0.75,\"fast, and small\"\nrender,0.25,\"said \"\"ok\"\"\nthen stopped\"\n\nsort,,\n";
        let table = read("results/eval.csv", text).unwrap();
        assert_eq!(table.rows, 3, "a line with nothing on it is no row");
        assert_eq!(
            table.head,
            vec![
                vec!["parse", "0.75", "fast, and small"],
                vec!["render", "0.25", "said \"ok\"\nthen stopped"],
                vec!["sort", "", ""],
            ]
        );
        let score = &table.columns[1];
        assert_eq!((score.name.as_str(), score.empty, score.numbers), ("score", 1, true));
        assert_eq!((score.min, score.max, score.mean), (Some(0.25), Some(0.75), Some(0.5)));
        assert_eq!(score.distinct, None, "numbers are summed up, not told apart");
        let name = &table.columns[0];
        assert_eq!((name.numbers, name.distinct, name.min), (false, Some(3), None));
        assert_eq!((table.columns[2].empty, table.columns[2].distinct), (1, Some(2)));
        // Tabs, and a file without a line break at its end.
        let tabs = read("out.TSV", "id\tvalue\n1\t2.5\n2\t3.5").unwrap();
        assert_eq!((tabs.rows, tabs.columns[1].mean), (2, Some(3.0)));
    }

    #[test]
    fn json_lines_are_a_table_whose_columns_are_the_keys_of_its_objects() {
        let text = "{\"id\": 1, \"label\": \"cat\", \"score\": 0.9}\n\n{\"id\": 2, \"score\": 0.4, \"ok\": true}\n{\"id\": 3, \"label\": null, \"score\": 0.8, \"tags\": [\"a\"]}\n";
        let table = read("predictions.jsonl", text).unwrap();
        assert_eq!(
            table.columns.iter().map(|column| column.name.as_str()).collect::<Vec<_>>(),
            vec!["id", "label", "score", "ok", "tags"]
        );
        assert_eq!(table.rows, 3);
        assert_eq!(table.head[1], vec!["2", "", "0.4", "true", ""]);
        assert_eq!(table.head[2][4], "[\"a\"]");
        assert_eq!((table.columns[1].empty, table.columns[1].distinct), (2, Some(1)), "a null is nothing");
        assert_eq!(table.columns[2].max, Some(0.9));
        // A line that is no object makes the file no table.
        assert_eq!(read("log.jsonl", "{\"a\": 1}\nnot json\n"), None);
        assert_eq!(read("empty.ndjson", "\n\n"), None);
    }

    #[test]
    fn what_is_no_table_is_none_and_a_long_cell_is_shown_cut() {
        assert_eq!(read("notes.txt", "a,b\n1,2\n"), None);
        assert_eq!(read("empty.csv", ""), None);
        let only_names = read("names.csv", "a,b\n").unwrap();
        assert_eq!((only_names.rows, only_names.columns.len(), only_names.columns[0].numbers), (0, 2, false));
        let long = read("long.csv", &format!("text\n{}\n", "x".repeat(300))).unwrap();
        assert_eq!(long.head[0][0].chars().count(), MAX_CELL + 1);
        assert!(long.head[0][0].ends_with('…'));
        // A row shorter than the names has nothing in what is missing.
        let ragged = read("ragged.csv", "a,b,c\n1\n1,2,3,4\n").unwrap();
        assert_eq!(ragged.head, vec![vec!["1", "", ""], vec!["1", "2", "3"]]);
        assert_eq!(ragged.columns[1].empty, 1);
    }
}
