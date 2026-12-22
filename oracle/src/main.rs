//! `loro-oracle` (DESIGN §7.3): real and generated editing traces through upstream Loro and
//! through the kernel's `replay` export.
//!
//!   crdt-oracle prepare TRACES WORK
//!     Replays every trace and its augmented copy through Loro. Writes both kernel jobs to
//!     WORK/jobs, the generated traces to WORK/generated and Loro's results to WORK/loro.json.
//!   crdt-oracle compare WORK KERNEL.jsonl
//!     Compares the kernel's results (`oracle/kernel`, one JSON line per job, plain and augmented)
//!     with Loro's and with `endContent`. Exits 1 on any red cell.
//!   crdt-oracle speed TRACES KERNEL.jsonl
//!     Times Loro on every recorded trace and prints it beside the kernel's times for the same
//!     trace (`kernel-replay speed`). Exits 1 when a timed text is wrong.

mod generate;
mod replay;
mod speed;
mod trace;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use loro::{ExportMode, LoroDoc};
use serde_json::{json, Value};

use replay::{Outcome, Replayer, Span, Step};
use trace::{Family, Trace};

const SEEDS: u64 = 64;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let r = match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["prepare", traces, work] => prepare(Path::new(traces), Path::new(work)),
        ["compare", work, kernel] => compare(Path::new(work), Path::new(kernel)),
        ["speed", traces, kernel] => speed::speed(Path::new(traces), Path::new(kernel)),
        _ => Err("usage: crdt-oracle prepare TRACES WORK | compare WORK KERNEL.jsonl | speed TRACES KERNEL.jsonl".into()),
    };
    match r {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("crdt-oracle: {e}");
            ExitCode::from(2)
        }
    }
}

/// What Loro reads after merging an edit that was made without a deletion its peer has since saved:
/// in a document with its history, and in one opened from a state-only export.
fn late_edit() -> Result<(String, String), loro::LoroError> {
    let whole = LoroDoc::new();
    whole.set_peer_id(1)?;
    whole.get_text("text").insert(0, "abc")?;
    whole.commit();
    let away = LoroDoc::new();
    away.set_peer_id(2)?;
    away.import(&whole.export(ExportMode::Snapshot)?)?;
    whole.get_text("text").delete(0, 3)?;
    whole.commit();
    let state = LoroDoc::new();
    state.import(&whole.export(ExportMode::state_only(None))?)?;
    let seen = away.oplog_vv();
    away.get_text("text").insert(2, "X")?;
    away.commit();
    let late = away.export(ExportMode::updates(&seen))?;
    whole.import(&late)?;
    let refused = state.import(&late).err().map(|e| format!(" ({e})")).unwrap_or_default();
    Ok((whole.get_text("text").to_string(), state.get_text("text").to_string() + &refused))
}

fn replay(t: &Trace) -> Result<Outcome, String> {
    let mut r = Replayer::new(t.agents);
    for (i, x) in t.txns.iter().enumerate() {
        r.push(x).map_err(|e| format!("{}: transaction {i}: {e}", t.id))?;
    }
    r.finish().map_err(|e| format!("{}: {e}", t.id))
}

fn job(id: &str, o: &Outcome) -> String {
    let steps: Vec<Value> = o
        .steps
        .iter()
        .map(|s| match s {
            Step::Ins { r, at, s } => json!({"r": r, "at": at, "ins": s}),
            Step::Del { r, at, n } => json!({"r": r, "at": at, "del": n}),
            Step::Op { r, k } => json!({"r": r, "op": k}),
            Step::Mark { r, m } => {
                let mut v = json!({
                    "r": r, "from": m.from, "to": m.to, "key": replay::KEYS[m.key].0,
                    "expand": expand(m),
                });
                if let Some(value) = &m.value {
                    v["value"] = json!(value);
                }
                v
            }
        })
        .collect();
    json!({"name": id, "replicas": o.replicas, "full": o.full, "steps": steps}).to_string()
}

/// The kernel `Expand` of a mark step, numbered as `laws.trace.expansion` reads it: 0 `None`,
/// 1 `Before`, 2 `After`, 3 `Both`. It is the key's on a clear too; `mark` derives the clear's
/// edges (DESIGN §5.1).
fn expand(m: &trace::MarkStep) -> u8 {
    // KEYS: bold After, link None, comment Both.
    const KEY: [u8; 3] = [2, 0, 3];
    KEY[m.key]
}

fn spans_json(s: &[Span]) -> Value {
    s.iter().map(|x| json!({"from": x.from, "to": x.to, "key": x.key, "value": x.value})).collect()
}

fn write(path: PathBuf, data: &str) -> Result<(), String> {
    fs::write(&path, data).map_err(|e| format!("{}: {e}", path.display()))
}

fn prepare(traces: &Path, work: &Path) -> Result<bool, String> {
    let pins = trace::manifest(include_str!("../traces.txt"));
    let mut all = trace::recorded(traces, &pins)?;
    for dir in ["jobs", "generated"] {
        fs::create_dir_all(work.join(dir)).map_err(|e| format!("{}: {e}", work.display()))?;
    }
    for seed in 0..SEEDS {
        let t = generate::concurrent(seed);
        write(work.join("generated").join(format!("seed-{seed:02}.json")), &trace::to_json(&t).to_string())?;
        // The written trace is read back, so the kernel and Loro replay the file as published.
        let v: Value = serde_json::from_str(&trace::to_json(&t).to_string()).unwrap();
        all.push(trace::concurrent(&t.id, Family::Generated, &v)?);
    }
    all.extend(generate::long());
    let mut results = Vec::new();
    for t in &all {
        let o = replay(t)?;
        write(work.join("jobs").join(format!("{}.json", t.id)), &job(&t.id, &o))?;
        let a = generate::augment(t)?;
        let marks: usize = a.txns.iter().map(|x| x.marks.len()).sum();
        let ao = replay(&a)?;
        write(work.join("jobs").join(format!("{}.json", a.id)), &job(&a.id, &ao))?;
        eprintln!("loro: {} ({} transactions, {} mark steps)", t.id, t.txns.len(), marks);
        results.push(json!({
            "id": t.id,
            "family": t.family.label(),
            "agents": t.agents,
            "transactions": t.txns.len(),
            "end": t.end,
            "text": o.text,
            "state": o.state,
            "snapshot": o.snapshot,
            "augmented": {"id": a.id, "marks": marks, "text": ao.text, "spans": spans_json(&ao.spans)},
        }));
    }
    write(work.join("loro.json"), &Value::Array(results).to_string())?;
    Ok(true)
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    (0..s.len())
        .step_by(2)
        .map(|i| s.get(i..i + 2).and_then(|b| u8::from_str_radix(b, 16).ok()))
        .collect()
}

/// The first scalar index where two texts differ, for the report.
fn differ_at(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count()
}

/// The kernel's `spans` (values hex-encoded bytes) against Loro's.
fn spans_equal(kernel: &Value, loro: &Value) -> Result<(), String> {
    let k = kernel.as_array().ok_or("kernel spans are not a list")?;
    let l = loro.as_array().ok_or("Loro spans are not a list")?;
    for (i, (x, y)) in k.iter().zip(l).enumerate() {
        let value = x["value"].as_str().and_then(unhex).and_then(|b| String::from_utf8(b).ok());
        if x["from"] != y["from"] || x["to"] != y["to"] || x["key"] != y["key"] || value.as_deref() != y["value"].as_str() {
            return Err(format!("span {i}: kernel {x}, Loro {y}"));
        }
    }
    if k.len() != l.len() {
        return Err(format!("kernel has {} spans, Loro {}", k.len(), l.len()));
    }
    Ok(())
}

fn fail(reds: &mut Vec<String>, family: &str, id: &str, why: String) {
    println!("RED   {family:<10} {id}: {why}");
    reds.push(format!("{id}: {why}"));
}

/// The replica fed over the faulty network ended as the ordered one did, and some op did arrive
/// before one it needs.
fn faulty(reds: &mut Vec<String>, family: &str, id: &str, k: &Value) {
    if k["faulty"] != "equal" {
        fail(reds, family, id, format!("faulty network: {}", k["faulty"]));
    }
    if k["late"].as_u64().unwrap_or(0) == 0 {
        fail(reds, family, id, "faulty network: no op arrived before one it needs".into());
    }
}

fn compare(work: &Path, kernel: &Path) -> Result<bool, String> {
    let loro: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(work.join("loro.json")).map_err(|e| format!("loro.json: {e}"))?,
    )
    .map_err(|e| format!("loro.json: {e}"))?;
    let mut got: BTreeMap<String, Value> = BTreeMap::new();
    for line in fs::read_to_string(kernel).map_err(|e| format!("{}: {e}", kernel.display()))?.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let v: Value = serde_json::from_str(line).map_err(|e| format!("kernel output: {e}"))?;
        got.insert(v["name"].as_str().unwrap_or("?").to_string(), v);
    }
    let mut reds: Vec<String> = Vec::new();
    let mut tally: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    for e in &loro {
        let id = e["id"].as_str().unwrap();
        let family = e["family"].as_str().unwrap();
        let loro_text = e["text"].as_str().unwrap();
        tally.entry(family).or_default().0 += 1;
        let before = reds.len();
        // Marks change no text, so Loro's augmented replay must read as its plain one.
        if e["augmented"]["text"].as_str() != Some(loro_text) {
            fail(&mut reds, family, id, "Loro's augmented text differs from its plain text".into());
        }
        if let Some(end) = e["end"].as_str() {
            if loro_text != end {
                fail(&mut reds, family, id, format!("Loro differs from endContent at scalar {}", differ_at(loro_text, end)));
            }
        }
        match got.get(id) {
            None => fail(&mut reds, family, id, "no kernel result".into()),
            Some(k) if k.get("error").is_some() => fail(&mut reds, family, id, format!("kernel: {}", k["error"])),
            Some(k) => {
                if let Some(step) = k["refused"].as_u64() {
                    fail(&mut reds, family, id, format!("the kernel refused step {step}"));
                }
                if k["equal"] != true {
                    fail(&mut reds, family, id, "the kernel's full replicas are not byte-equal".into());
                }
                if k["verified"] != true {
                    fail(&mut reds, family, id, "verify refused a full replica".into());
                }
                faulty(&mut reds, family, id, k);
                match k["text"].as_str().and_then(unhex).map(String::from_utf8) {
                    Some(Ok(text)) => {
                        if text != loro_text {
                            fail(&mut reds, family, id, format!("kernel differs from Loro at scalar {}", differ_at(&text, loro_text)));
                        }
                        if let Some(end) = e["end"].as_str() {
                            if text != end {
                                fail(&mut reds, family, id, format!("kernel differs from endContent at scalar {}", differ_at(&text, end)));
                            }
                        }
                    }
                    _ => fail(&mut reds, family, id, "kernel text is not hex UTF-8".into()),
                }
            }
        }
        if reds.len() == before {
            tally.get_mut(family).unwrap().1 += 1;
            println!("green {family:<10} {id} ({} transactions)", e["transactions"]);
        }
    }
    println!();
    println!("text: kernel = Loro = endContent where recorded");
    for (family, (n, green)) in &tally {
        println!("  {family:<10} {green}/{n} traces green");
    }
    println!();
    println!("saved bytes: the kernel plain, deflated, and compacted then deflated; Loro's state without history, its snapshot with it");
    for e in loro.iter().filter(|e| e["family"] != "generated") {
        let id = e["id"].as_str().unwrap();
        let k = got.get(id).unwrap_or(&Value::Null);
        println!("  {id}: {} {} {} {} {}", k["encoded"], k["packed"], k["compacted"], e["state"], e["snapshot"]);
    }
    let (whole, state) = late_edit().map_err(|e| format!("late edit: {e}"))?;
    println!("  an edit made beside a deletion, merged after it: whole history {whole:?}, state only {state:?}");
    println!();
    // The traces left out of the span comparison for differences 3, 4 and 5 of DESIGN §7.3. A
    // trace is counted under each difference it shows.
    let mut left_out: [Vec<String>; 3] = Default::default();
    let mut compared: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    for e in &loro {
        let family = e["family"].as_str().unwrap();
        let a = &e["augmented"];
        let id = a["id"].as_str().unwrap();
        let before = reds.len();
        if let Some(k) = got.get(id).filter(|k| k.get("error").is_none()) {
            // 3: an insert took a dead left origin, which matters only against a concurrent insert.
            // 4: an insert landed at the resolved start of a clear of a key that is not `Both`.
            // 5: an insert's gap held an anchor of a mark with no live element.
            let shows = [family != "sequential" && k["dead_left"] == true, k["clear_edge"] == true, k["dead_mark_anchor"] == true];
            for (d, s) in shows.iter().enumerate() {
                if *s {
                    left_out[d].push(id.to_string());
                }
            }
            if shows.iter().any(|s| *s) {
                continue;
            }
        }
        match got.get(id) {
            None => fail(&mut reds, family, id, "no kernel result".into()),
            Some(k) if k.get("error").is_some() => fail(&mut reds, family, id, format!("kernel: {}", k["error"])),
            Some(k) => {
                if let Some(step) = k["refused"].as_u64() {
                    fail(&mut reds, family, id, format!("the kernel refused step {step}"));
                }
                if k["equal"] != true || k["verified"] != true {
                    fail(&mut reds, family, id, "the kernel's full replicas are not byte-equal and verified".into());
                }
                faulty(&mut reds, family, id, k);
                let text = k["text"].as_str().and_then(unhex).and_then(|b| String::from_utf8(b).ok());
                if text.as_deref() != a["text"].as_str() {
                    fail(&mut reds, family, id, "kernel text differs from Loro".into());
                }
                if let Err(why) = spans_equal(&k["spans"], &a["spans"]) {
                    fail(&mut reds, family, id, format!("spans: {why}"));
                }
            }
        }
        let c = compared.entry(family).or_default();
        c.0 += 1;
        if reds.len() == before {
            c.1 += 1;
            println!("green {family:<10} {id} ({} mark steps, {} spans)", a["marks"], a["spans"].as_array().map_or(0, Vec::len));
        }
    }
    println!();
    println!("spans: kernel = Loro's rich-text delta on the augmented traces");
    for (family, (n, green)) in &compared {
        println!("  {family:<10} {green}/{n} augmented traces green");
    }
    let why = [
        "concurrent augmented traces in which an insert took a dead left origin",
        "augmented traces in which an insert landed at the resolved start of a clear of a key that is not Both",
        "augmented traces in which an insert's gap held an anchor of a mark with no live element",
    ];
    for (d, ids) in left_out.iter().enumerate() {
        println!("difference {}: {} left out ({})", d + 3, ids.len(), why[d]);
        for id in ids {
            println!("  left out: {id}");
        }
    }
    println!();
    println!("{} red cells", reds.len());
    Ok(reds.is_empty())
}
