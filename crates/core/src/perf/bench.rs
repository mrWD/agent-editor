//! What a benchmark printed, read as numbers, and two runs of it compared.
//!
//! Every tool prints its results its own way. The ones read here are the lines
//! of Go's `testing`, Rust's own `cargo bench` and Criterion, benchmark.js,
//! Vitest and tinybench, and hyperfine. A line that is none of them is passed
//! over: the output stays on show for whatever else it says.

use serde::Serialize;

/// How many results of one run are kept.
const MOST: usize = 200;
/// A run is called faster or slower only when its time differs by this part or more.
const TELLS: f64 = 0.10;

/// What a result counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Unit {
    /// Nanoseconds one run takes: less is better.
    Ns,
    /// Runs in a second: more is better.
    Ops,
}

/// One result of a benchmark.
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
pub struct Timing {
    pub name: String,
    pub value: f64,
    pub unit: Unit,
}

fn number(text: &str) -> Option<f64> {
    let plain: String = text.chars().filter(|letter| *letter != ',' && *letter != '_').collect();
    plain.parse::<f64>().ok().filter(|value| value.is_finite() && *value >= 0.0)
}

/// A time with its unit, in nanoseconds.
fn nanoseconds(value: &str, unit: &str) -> Option<f64> {
    let each = match unit.trim_end_matches([',', ']']) {
        "ps" => 0.001,
        "ns" => 1.0,
        "µs" | "μs" | "us" => 1_000.0,
        "ms" => 1_000_000.0,
        "s" => 1_000_000_000.0,
        _ => return None,
    };
    Some(number(value)? * each)
}

/// `BenchmarkParse-8      1000000        1234 ns/op       512 B/op`
fn go_line(line: &str) -> Option<Timing> {
    let mut words = line.split_whitespace();
    let name = words.next().filter(|name| name.starts_with("Benchmark") && name.len() > 9)?;
    words.next()?.parse::<u64>().ok()?;
    let value = number(words.next()?)?;
    (words.next()? == "ns/op").then_some(())?;
    // The number after the last dash is how many processors it ran on, not part of the name.
    let name = match name.rsplit_once('-') {
        Some((before, count)) if !count.is_empty() && count.chars().all(|letter| letter.is_ascii_digit()) => before,
        _ => name,
    };
    Some(Timing { name: name.to_string(), value, unit: Unit::Ns })
}

/// `test parse::bench_small ... bench:       1,234 ns/iter (+/- 56)`
fn libtest_line(line: &str) -> Option<Timing> {
    let rest = line.strip_prefix("test ")?;
    let (name, after) = rest.split_once(" ... bench:")?;
    let mut words = after.split_whitespace();
    let value = number(words.next()?)?;
    (words.next()? == "ns/iter").then_some(())?;
    Some(Timing { name: name.trim().to_string(), value, unit: Unit::Ns })
}

/// `fib 20                  time:   [26.029 µs 26.251 µs 26.505 µs]`, or the name on the line before.
fn criterion_line(line: &str, before: Option<&str>) -> Option<Timing> {
    let (name, after) = line.split_once("time:")?;
    let inside = after.trim().strip_prefix('[')?.split(']').next()?;
    let words: Vec<&str> = inside.split_whitespace().collect();
    // The lowest, the middle and the highest it stands by: the middle one is the result.
    let [_, _, value, unit, _, _] = words.as_slice() else { return None };
    let named = Some(name.trim()).filter(|name| !name.is_empty()).or(before.map(str::trim))?;
    let plain = !named.is_empty() && !named.starts_with("Benchmarking") && !named.contains("time:");
    plain.then_some(())?;
    Some(Timing { name: named.to_string(), value: nanoseconds(value, unit)?, unit: Unit::Ns })
}

/// `parse small x 1,234,567 ops/sec ±1.20% (90 runs sampled)`
fn benchmark_js_line(line: &str) -> Option<Timing> {
    let (name, after) = line.split_once(" x ")?;
    let mut words = after.split_whitespace();
    let value = number(words.next()?)?;
    (words.next()? == "ops/sec").then_some(())?;
    Some(Timing { name: name.trim().to_string(), value, unit: Unit::Ops })
}

/// `   · parse small  1,234,567.89  0.0007  0.0312 …`: the name, then how many runs in a second.
fn vitest_line(line: &str) -> Option<Timing> {
    let rest = line.trim_start().strip_prefix('·')?.trim_start();
    let (name, after) = rest.split_once("  ")?;
    let first = after.split_whitespace().next()?;
    // The rate is printed with its hundredths: a plain count beside a name is something else.
    first.contains('.').then_some(())?;
    Some(Timing { name: name.trim().to_string(), value: number(first)?, unit: Unit::Ops })
}

/// `  Time (mean ± σ):      12.3 ms ±   0.4 ms    [User: 9.1 ms, System: 2.0 ms]`, under `Benchmark 1: …`.
fn hyperfine_line(line: &str, command: Option<&str>) -> Option<Timing> {
    let after = line.trim_start().strip_prefix("Time (mean")?.split_once("):")?.1;
    let mut words = after.split_whitespace();
    let value = nanoseconds(words.next()?, words.next()?)?;
    Some(Timing { name: command?.to_string(), value, unit: Unit::Ns })
}

/// The results in what a benchmark printed, each name once, in the order they were printed.
pub fn parse(text: &str) -> Vec<Timing> {
    let mut found: Vec<Timing> = Vec::new();
    let mut before: Option<&str> = None;
    let mut command: Option<String> = None;
    for line in text.lines() {
        let line = line.trim_end();
        if let Some(named) = line.trim_start().strip_prefix("Benchmark ").and_then(|rest| rest.split_once(": ")) {
            let numbered = named.0.chars().all(|letter| letter.is_ascii_digit());
            if numbered {
                command = Some(named.1.trim().to_string());
            }
        }
        let read = go_line(line)
            .or_else(|| libtest_line(line))
            .or_else(|| criterion_line(line, before))
            .or_else(|| benchmark_js_line(line))
            .or_else(|| vitest_line(line))
            .or_else(|| hyperfine_line(line, command.as_deref()));
        if let Some(timing) = read
            && !timing.name.is_empty()
            && found.len() < MOST
            && !found.iter().any(|known| known.name == timing.name)
        {
            found.push(timing);
        }
        if !line.trim().is_empty() {
            before = Some(line);
        }
    }
    found
}

/// One benchmark in the base and in the task.
#[derive(Debug, PartialEq, Serialize)]
pub struct Row {
    pub name: String,
    pub unit: Unit,
    pub base: Option<f64>,
    pub task: Option<f64>,
    /// By how many percent the time of one run changed: above zero, the task takes longer.
    pub change: Option<f64>,
    /// "faster" or "slower" when the time differs by a tenth or more, "same" when by less.
    pub verdict: Option<&'static str>,
}

/// The time one run takes, whichever way it was counted.
fn time_of(timing: &Timing) -> Option<f64> {
    match timing.unit {
        Unit::Ns => Some(timing.value),
        Unit::Ops => (timing.value > 0.0).then_some(1_000_000_000.0 / timing.value),
    }
}

/// The results of the task beside those of the base, in the order the task printed them, with the
/// ones only the base has after them.
pub fn compare(base: &[Timing], task: &[Timing]) -> Vec<Row> {
    let mut rows: Vec<Row> = Vec::new();
    for now in task {
        let was = base.iter().find(|one| one.name == now.name);
        let times = was.and_then(time_of).zip(time_of(now)).filter(|(was, _)| *was > 0.0);
        let change = times.map(|(was, now)| ((now / was - 1.0) * 1000.0).round() / 10.0);
        let verdict = times.map(|(was, now)| match now / was - 1.0 {
            part if part >= TELLS => "slower",
            part if part <= -TELLS => "faster",
            _ => "same",
        });
        // Counted another way in the base (a tool was changed): the numbers are not put side by side.
        let base = was.filter(|was| was.unit == now.unit).map(|was| was.value);
        rows.push(Row { name: now.name.clone(), unit: now.unit, base, task: Some(now.value), change, verdict });
    }
    for was in base.iter().filter(|was| !task.iter().any(|now| now.name == was.name)) {
        rows.push(Row {
            name: was.name.clone(),
            unit: was.unit,
            base: Some(was.value),
            task: None,
            change: None,
            verdict: None,
        });
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(text: &str) -> Vec<(String, f64, Unit)> {
        parse(text).into_iter().map(|timing| (timing.name, timing.value, timing.unit)).collect()
    }

    #[test]
    fn the_lines_of_go_and_of_cargo_bench_are_read() {
        let go = "goos: darwin\ngoarch: arm64\npkg: example.com/shop/parse\n\
            BenchmarkParse-8         \t 1000000\t      1234 ns/op\t     512 B/op\t       3 allocs/op\n\
            BenchmarkParse/large-8   \t    5000\t    250300.5 ns/op\n\
            BenchmarkRender          \t     100\t  12000000 ns/op\n\
            PASS\nok  \texample.com/shop/parse\t3.210s\n";
        assert_eq!(
            told(go),
            vec![
                ("BenchmarkParse".to_string(), 1234.0, Unit::Ns),
                ("BenchmarkParse/large".to_string(), 250300.5, Unit::Ns),
                ("BenchmarkRender".to_string(), 12_000_000.0, Unit::Ns),
            ]
        );
        let cargo = "running 3 tests\ntest parse::bench_small ... bench:       1,234 ns/iter (+/- 56)\n\
            test parse::bench_large ... bench:   2,500,000.50 ns/iter (+/- 12,000)\n\
            test parse::it_works ... ignored\n\ntest result: ok. 0 passed; 0 failed; 1 ignored; 2 measured\n";
        assert_eq!(
            told(cargo),
            vec![
                ("parse::bench_small".to_string(), 1234.0, Unit::Ns),
                ("parse::bench_large".to_string(), 2_500_000.5, Unit::Ns),
            ]
        );
    }

    #[test]
    fn the_middle_time_of_criterion_is_read_with_its_unit_and_the_name_from_either_line() {
        let printed = "Benchmarking fib 20: Collecting 100 samples in estimated 5.0 s\n\
            fib 20                  time:   [26.029 µs 26.251 µs 26.505 µs]\n\
            \x20                       change: [-0.5% +0.2% +1.0%] (p = 0.60 > 0.05)\n\
            \x20                       No change in performance detected.\n\
            parse/a_rather_long_name_of_a_benchmark\n\
            \x20                       time:   [1.2000 ms 1.2500 ms 1.3100 ms]\n\
            tiny                    time:   [850.00 ps 900.00 ps 950.00 ps]\n\
            slow                    time:   [1.9 s 2.0 s 2.1 s]\n";
        assert_eq!(
            told(printed),
            vec![
                ("fib 20".to_string(), 26_251.0, Unit::Ns),
                ("parse/a_rather_long_name_of_a_benchmark".to_string(), 1_250_000.0, Unit::Ns),
                ("tiny".to_string(), 0.9, Unit::Ns),
                ("slow".to_string(), 2_000_000_000.0, Unit::Ns),
            ]
        );
    }

    #[test]
    fn runs_in_a_second_are_read_from_benchmark_js_and_vitest_and_a_mean_from_hyperfine() {
        let js = "parse small x 1,234,567 ops/sec ±1.20% (90 runs sampled)\nparse large x 842 ops/sec ±0.42% (88 runs sampled)\nFastest is parse small\n";
        assert_eq!(
            told(js),
            vec![("parse small".to_string(), 1_234_567.0, Unit::Ops), ("parse large".to_string(), 842.0, Unit::Ops)]
        );
        let vitest = " ✓ src/parse.bench.ts > parse 1234ms\n     name               hz     min     max    mean     p75     p99    p995    p999     rme  samples\n   · parse small  1,234,567.89  0.0007  0.0312  0.0008  0.0008  0.0010  0.0011  0.0042  ±0.40%   617284\n   · parse large      842.10  1.1000  1.9000  1.1875  1.2000  1.7000  1.8000  1.9000  ±0.90%      422   slowest\n";
        assert_eq!(
            told(vitest),
            vec![("parse small".to_string(), 1_234_567.89, Unit::Ops), ("parse large".to_string(), 842.1, Unit::Ops)]
        );
        let hyperfine = "Benchmark 1: node build.js\n  Time (mean ± σ):      12.3 ms ±   0.4 ms    [User: 9.1 ms, System: 2.0 ms]\n  Range (min … max):    11.8 ms …  13.9 ms    200 runs\n\nBenchmark 2: node build.js --fast\n  Time (mean ± σ):      1.204 s ±  0.011 s    [User: 1.0 s, System: 0.1 s]\n";
        assert_eq!(
            told(hyperfine),
            vec![
                ("node build.js".to_string(), 12_300_000.0, Unit::Ns),
                ("node build.js --fast".to_string(), 1_204_000_000.0, Unit::Ns),
            ]
        );
    }

    #[test]
    fn what_is_no_result_is_passed_over_and_a_name_is_read_once() {
        let printed = "> shop@1.0.0 bench\n> node bench.js\n\nBenchmark results follow\nBenchmarkBroken-8 FAIL\n\
            test it_works ... ok\ntime: unknown\n· 3 files\nBenchmarkParse-8 10 5 ns/op\nBenchmarkParse-8 10 9 ns/op\n";
        assert_eq!(told(printed), vec![("BenchmarkParse".to_string(), 5.0, Unit::Ns)]);
        assert!(parse("").is_empty());
    }

    #[test]
    fn a_run_is_faster_or_slower_only_when_its_time_differs_by_a_tenth() {
        let ns = |name: &str, value: f64| Timing { name: name.into(), value, unit: Unit::Ns };
        let ops = |name: &str, value: f64| Timing { name: name.into(), value, unit: Unit::Ops };
        let base =
            [ns("parse", 1000.0), ns("render", 2000.0), ops("sort", 500.0), ns("gone", 10.0), ns("moved", 100.0)];
        let task =
            [ns("parse", 700.0), ns("render", 2100.0), ops("sort", 400.0), ns("new", 5.0), ops("moved", 20_000_000.0)];
        let rows = compare(&base, &task);
        let told: Vec<_> =
            rows.iter().map(|row| (row.name.as_str(), row.base, row.task, row.change, row.verdict)).collect();
        assert_eq!(
            told,
            vec![
                ("parse", Some(1000.0), Some(700.0), Some(-30.0), Some("faster")),
                ("render", Some(2000.0), Some(2100.0), Some(5.0), Some("same")),
                // Fewer runs in a second is more time for each: a quarter more.
                ("sort", Some(500.0), Some(400.0), Some(25.0), Some("slower")),
                ("new", None, Some(5.0), None, None),
                // Counted in runs a second now, in nanoseconds before: compared by time, shown without the old number.
                ("moved", None, Some(20_000_000.0), Some(-50.0), Some("faster")),
                ("gone", Some(10.0), None, None, None),
            ]
        );
        assert!(compare(&[], &[]).is_empty());
    }
}
