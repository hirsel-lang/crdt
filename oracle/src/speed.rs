//! Loro's side of the speed comparison: the work `kernel-replay speed` times, on the same traces.
//!
//! Local is every patch of a sequential trace typed into one document, committed per transaction.
//! Remote is every transaction's encoded update imported by a fresh document, one at a time, in
//! trace order. Save exports the state without history; load imports it and reads the text.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Instant;

use loro::{ExportMode, LoroDoc};
use serde_json::Value;

use crate::generate;
use crate::replay::Replayer;
use crate::trace::{self, Trace};

struct Times {
    local: Option<u128>,
    remote: u128,
    save: u128,
    load: u128,
    wire: usize,
    saved: usize,
}

fn local(t: &Trace) -> Result<u128, String> {
    let doc = LoroDoc::new();
    doc.set_peer_id(1).map_err(|e| e.to_string())?;
    let text = doc.get_text("text");
    let start = Instant::now();
    for x in &t.txns {
        for p in &x.patches {
            if p.del > 0 {
                text.delete(p.pos, p.del).map_err(|e| e.to_string())?;
            }
            if !p.ins.is_empty() {
                text.insert(p.pos, &p.ins).map_err(|e| e.to_string())?;
            }
        }
        doc.commit();
    }
    let took = start.elapsed().as_nanos();
    if t.end.as_ref().is_some_and(|end| text.to_string() != *end) {
        return Err(format!("{}: Loro's local text is wrong", t.id));
    }
    Ok(took)
}

fn times(t: &Trace) -> Result<(Times, String), String> {
    let mut r = Replayer::new(t.agents);
    for x in &t.txns {
        r.push(x)?;
    }
    let updates = r.into_updates();
    let doc = LoroDoc::new();
    let start = Instant::now();
    for u in &updates {
        doc.import(u).map_err(|e| e.to_string())?;
    }
    let remote = start.elapsed().as_nanos();
    let start = Instant::now();
    let saved = doc.export(ExportMode::state_only(None)).map_err(|e| e.to_string())?;
    let save = start.elapsed().as_nanos();
    let start = Instant::now();
    let back = LoroDoc::new();
    back.import(&saved).map_err(|e| e.to_string())?;
    let text = back.get_text("text").to_string();
    let load = start.elapsed().as_nanos();
    let local = if t.agents == 1 { Some(local(t)?) } else { None };
    let wire = updates.iter().map(Vec::len).sum();
    Ok((Times { local, remote, save, load, wire, saved: saved.len() }, text))
}

pub fn speed(traces: &Path, kernel: &Path) -> Result<bool, String> {
    let mut got: BTreeMap<String, Value> = BTreeMap::new();
    for line in fs::read_to_string(kernel).map_err(|e| format!("{}: {e}", kernel.display()))?.lines() {
        let v: Value = serde_json::from_str(line).map_err(|e| format!("kernel output: {e}"))?;
        got.insert(v["name"].as_str().unwrap_or("?").to_string(), v);
    }
    let pins = trace::manifest(include_str!("../traces.txt"));
    let mut right = true;
    println!("| Trace | Ops | Local ms, kernel / Loro | Remote ms, kernel / Loro | Save us | Load us | Wire bytes | Saved bytes |");
    println!("|---|---|---|---|---|---|---|---|");
    for t in trace::recorded(traces, &pins)?.into_iter().chain(generate::long()) {
        let Some(k) = got.get(&t.id) else { continue };
        let (l, text) = times(&t)?;
        let hex: String = text.bytes().map(|b| format!("{b:02x}")).collect();
        if k["hex"] != hex || t.end.as_ref().is_some_and(|end| text != *end) {
            println!("RED {}: the timed texts differ ({})", t.id, k["error"]);
            right = false;
            continue;
        }
        let ns = |key: &str, div: f64| k[key].as_f64().unwrap_or(f64::NAN) / div;
        let local = match l.local {
            Some(x) => format!("{:.1} / {:.1}", ns("local_ns", 1e6), x as f64 / 1e6),
            None => "-".into(),
        };
        println!(
            "| {} | {} | {local} | {:.1} / {:.1} | {:.0} / {:.0} | {:.0} / {:.0} | {} / {} | {} / {} |",
            t.id, k["ops"],
            ns("remote_ns", 1e6), l.remote as f64 / 1e6,
            ns("save_ns", 1e3), l.save as f64 / 1e3,
            ns("load_ns", 1e3), l.load as f64 / 1e3,
            k["wire_bytes"], l.wire, k["saved_bytes"], l.saved,
        );
    }
    Ok(right)
}
