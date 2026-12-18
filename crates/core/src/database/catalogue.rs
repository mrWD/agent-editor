//! What a database's own catalogue says about its tables and indexes.
//!
//! A database keeps count of itself: how large each table is, how often each
//! index was used, which columns point at other tables. A few questions to
//! that catalogue find what no reading of the code finds:
//!
//! - a key that points at another table and has no index, so every delete
//!   over there reads all of the table here;
//! - two indexes that index the same thing, where one only slows writes;
//! - an index nobody ever used.
//!
//! The last one is said with care. The counts are those of this database, on
//! this computer: an index nothing here asked for may be the one production
//! lives on. So it is said as "not used here", never as "not needed".
//!
//! Only PostgreSQL is read so far: the questions are asked of its catalogue
//! (`pg_class`, `pg_index`, `pg_constraint`, `pg_stat_user_indexes`).

use super::Rows;
use anyhow::Result;
use serde::Serialize;

/// The tables, the largest first: rows as the planner counts them, bytes with and without indexes,
/// and how often the table was read whole and through an index.
const TABLES: &str = "select c.relname, greatest(c.reltuples, 0)::bigint, pg_total_relation_size(c.oid), \
    pg_relation_size(c.oid), coalesce(s.seq_scan, 0), coalesce(s.idx_scan, 0) \
    from pg_class c join pg_namespace n on n.oid = c.relnamespace \
    left join pg_stat_user_tables s on s.relid = c.oid \
    where c.relkind = 'r' and n.nspname = any(current_schemas(false)) \
    order by pg_total_relation_size(c.oid) desc, c.relname";

/// Indexes that were never used and hold nothing unique: a unique index is a rule, used or not.
const UNUSED: &str = "select s.relname, s.indexrelname, pg_relation_size(s.indexrelid) \
    from pg_stat_user_indexes s join pg_index i on i.indexrelid = s.indexrelid \
    where s.schemaname = any(current_schemas(false)) and s.idx_scan = 0 \
    and not i.indisunique and not i.indisprimary \
    order by pg_relation_size(s.indexrelid) desc, s.indexrelname";

/// Keys to another table whose columns no index starts with.
const KEYS_WITHOUT_INDEX: &str = "select c.conrelid::regclass::text, \
    (select string_agg(a.attname, ', ' order by k.ord) from unnest(c.conkey) with ordinality k(attnum, ord) \
     join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum), \
    c.confrelid::regclass::text \
    from pg_constraint c join pg_namespace n on n.oid = c.connamespace \
    where c.contype = 'f' and n.nspname = any(current_schemas(false)) \
    and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and i.indpred is null \
        and (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey \
        and c.conkey @> (i.indkey::int2[])[0:cardinality(c.conkey) - 1]) \
    order by 1, 2";

/// Indexes of one table over the same columns, in the same order, with the same condition.
const DUPLICATES: &str = "select i.indrelid::regclass::text, \
    string_agg(i.indexrelid::regclass::text, ', ' order by i.indexrelid::regclass::text), \
    sum(pg_relation_size(i.indexrelid)) \
    from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace \
    where n.nspname = any(current_schemas(false)) \
    group by i.indrelid, i.indkey::text, i.indclass::text, i.indoption::text, \
        coalesce(pg_get_expr(i.indexprs, i.indrelid), ''), coalesce(pg_get_expr(i.indpred, i.indrelid), ''), \
        i.indisunique \
    having count(*) > 1 order by 1, 2";

/// A table with this many rows is large enough for a whole reading of it to matter.
pub const LARGE: u64 = 10_000;
/// A table smaller than this, in bytes without its indexes, is read whole whatever indexes it
/// has: that is the cheaper way. An index that was not used on it says nothing about the index.
const TOO_SMALL_FOR_AN_INDEX: u64 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSize {
    pub name: String,
    /// As the planner counts them: about right after an `ANALYZE`, a guess before one.
    pub rows: u64,
    /// With its indexes.
    pub bytes: u64,
    pub table_bytes: u64,
    /// How often it was read whole, and how often through an index, since the counts began.
    pub read_whole: u64,
    pub read_by_index: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Finding {
    /// "key-without-index", "duplicate-indexes" or "unused-index".
    pub kind: &'static str,
    pub table: String,
    pub text: String,
    /// The statement that would mend it, where there is one to offer.
    pub fix: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Catalogue {
    pub tables: Vec<TableSize>,
    pub findings: Vec<Finding>,
}

fn number(cell: Option<&String>) -> u64 {
    cell.and_then(|text| text.trim().parse::<f64>().ok()).map_or(0, |n| n.max(0.0) as u64)
}

fn cell(row: &[String], at: usize) -> String {
    row.get(at).cloned().unwrap_or_default()
}

/// "1.1 MB": a size of a table or an index.
pub fn size_words(bytes: u64) -> String {
    match bytes {
        0..=1023 => format!("{bytes} B"),
        1024..=1_048_575 => format!("{} kB", bytes / 1024),
        1_048_576..=1_073_741_823 => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
        _ => format!("{:.1} GB", bytes as f64 / 1_073_741_824.0),
    }
}

/// "about 120,000 rows": a count as the planner has it.
pub fn rows_words(rows: u64) -> String {
    let digits = rows.to_string();
    let mut grouped = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    format!("about {grouped} {}", if rows == 1 { "row" } else { "rows" })
}

/// How many rows each table has, as the planner counts them.
pub fn sizes(ask: &dyn Fn(&str) -> Result<Rows>) -> Result<std::collections::HashMap<String, u64>> {
    Ok(ask(TABLES)?.rows.iter().map(|row| (cell(row, 0), number(row.get(1)))).collect())
}

/// The tables, the largest first, with how large each is and how it was read.
pub fn tables(ask: &dyn Fn(&str) -> Result<Rows>) -> Result<Vec<TableSize>> {
    Ok(ask(TABLES)?
        .rows
        .iter()
        .map(|row| TableSize {
            name: cell(row, 0),
            rows: number(row.get(1)),
            bytes: number(row.get(2)),
            table_bytes: number(row.get(3)),
            read_whole: number(row.get(4)),
            read_by_index: number(row.get(5)),
        })
        .collect())
}

/// Asks the catalogue its questions through `ask` and says what the answers show.
pub fn read(ask: &dyn Fn(&str) -> Result<Rows>) -> Result<Catalogue> {
    let tables = tables(ask)?;
    let rows_of = |table: &str| tables.iter().find(|one| one.name == table).map_or(0, |one| one.rows);
    let mut findings = Vec::new();

    // A key without an index costs most on the largest table: those first.
    let mut keys: Vec<Vec<String>> = ask(KEYS_WITHOUT_INDEX)?.rows;
    keys.sort_by_key(|row| std::cmp::Reverse(rows_of(&cell(row, 0))));
    for row in &keys {
        let (table, columns, other) = (cell(row, 0), cell(row, 1), cell(row, 2));
        let size = match rows_of(&table) {
            0 => String::new(),
            rows => format!(" ({})", rows_words(rows)),
        };
        findings.push(Finding {
            kind: "key-without-index",
            text: format!(
                "`{table}.{columns}` points at `{other}` and has no index: a delete in `{other}`, or a join from it, reads all of `{table}`{size}"
            ),
            fix: Some(format!("create index on {table} ({columns});")),
            table,
        });
    }
    for row in &ask(DUPLICATES)?.rows {
        let (table, names) = (cell(row, 0), cell(row, 1));
        let marked: Vec<String> = names.split(", ").map(|name| format!("`{name}`")).collect();
        findings.push(Finding {
            kind: "duplicate-indexes",
            text: format!(
                "{} on `{table}` index the same thing ({} together): all but one only slow every write",
                marked.join(" and "),
                size_words(number(row.get(2)))
            ),
            fix: names.split(", ").nth(1).map(|name| format!("drop index {name};")),
            table,
        });
    }
    // On a database that was just made for a task every index is unused, and hundreds of them
    // said one by one bury what is worth reading. Only the tables an index is for are looked at.
    let holds = |table: &str| tables.iter().find(|one| one.name == table).map_or(0, |one| one.table_bytes);
    for row in &ask(UNUSED)?.rows {
        let (table, name) = (cell(row, 0), cell(row, 1));
        if holds(&table) < TOO_SMALL_FOR_AN_INDEX {
            continue;
        }
        findings.push(Finding {
            kind: "unused-index",
            text: format!(
                "`{name}` on `{table}` was not used here ({}). That is this database on this computer: what runs elsewhere may still ask for it",
                size_words(number(row.get(2)))
            ),
            fix: None,
            table,
        });
    }
    Ok(Catalogue { tables, findings })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(table: &[&[&str]]) -> Rows {
        Rows {
            rows: table.iter().map(|row| row.iter().map(|cell| cell.to_string()).collect()).collect(),
            ..Rows::default()
        }
    }

    /// A catalogue that answers each question with what a small shop would.
    fn shop(sql: &str) -> Result<Rows> {
        Ok(if sql == TABLES {
            rows(&[
                &["lines", "300000", "22446080", "15654912", "1", "0"],
                &["orders", "120000", "14270464", "8183808", "4", "300001"],
                &["buyers", "-1", "376832", "131072", "2", "120000"],
            ])
        } else if sql == KEYS_WITHOUT_INDEX {
            rows(&[&["buyers", "referrer_id", "buyers"], &["lines", "order_id", "orders"]])
        } else if sql == DUPLICATES {
            rows(&[&["orders", "ix_orders_sku, ix_orders_sku_again", "2228224"]])
        } else if sql == UNUSED {
            // The index of `buyers` is on a table of 128 kB, which is read whole in any case.
            rows(&[&["orders", "ix_orders_sku", "1114112"], &["buyers", "ix_buyers_city", "16384"]])
        } else {
            panic!("a question nobody expected: {sql}")
        })
    }

    #[test]
    fn the_tables_are_sized_and_what_the_catalogue_shows_is_said_with_its_numbers() {
        let found = read(&shop).unwrap();
        assert_eq!(found.tables[0].name, "lines");
        assert_eq!((found.tables[0].rows, found.tables[0].bytes, found.tables[0].read_whole), (300_000, 22_446_080, 1));
        assert_eq!(found.tables[2].rows, 0, "a table never counted has no rows to say");

        let kinds: Vec<&str> = found.findings.iter().map(|one| one.kind).collect();
        assert_eq!(kinds, ["key-without-index", "key-without-index", "duplicate-indexes", "unused-index"]);
        // The key of the larger table comes first, with what it costs and what would mend it.
        assert_eq!(
            found.findings[0].text,
            "`lines.order_id` points at `orders` and has no index: a delete in `orders`, or a join from it, reads all of `lines` (about 300,000 rows)"
        );
        assert_eq!(found.findings[0].fix.as_deref(), Some("create index on lines (order_id);"));
        assert!(found.findings[1].text.ends_with("reads all of `buyers`"), "no count for a table never counted");
        assert_eq!(
            found.findings[2].text,
            "`ix_orders_sku` and `ix_orders_sku_again` on `orders` index the same thing (2.1 MB together): all but one only slow every write"
        );
        assert_eq!(found.findings[2].fix.as_deref(), Some("drop index ix_orders_sku_again;"));
        // An index nobody used here is said as that, and nothing is offered to drop.
        assert!(found.findings[3].text.starts_with("`ix_orders_sku` on `orders` was not used here (1.1 MB)."));
        assert_eq!(found.findings[3].fix, None);
        // An index of a table too small to be read through one is passed over.
        assert!(!found.findings.iter().any(|one| one.text.contains("ix_buyers_city")));
    }

    #[test]
    fn sizes_and_counts_are_written_the_way_they_are_read() {
        assert_eq!([512, 2048, 1_114_112, 3_221_225_472].map(size_words), ["512 B", "2 kB", "1.1 MB", "3.0 GB"]);
        assert_eq!(
            [1, 999, 1000, 1_234_567].map(rows_words),
            ["about 1 row", "about 999 rows", "about 1,000 rows", "about 1,234,567 rows"]
        );
    }
}
