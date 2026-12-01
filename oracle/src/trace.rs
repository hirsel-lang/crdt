//! Traces: the recorded ones named in `traces.txt`, read from the directory
//! `tools/fetch-traces.sh` filled, and the in-memory form every family shares.

use std::fs;
use std::io::Read;
use std::path::Path;

use serde_json::Value;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Family {
    Sequential,
    Concurrent,
    Generated,
}

impl Family {
    pub fn label(self) -> &'static str {
        match self {
            Family::Sequential => "sequential",
            Family::Concurrent => "concurrent",
            Family::Generated => "generated",
        }
    }
}

/// `[pos, del, ins]`: delete `del` scalars at `pos`, then insert `ins` at `pos`.
#[derive(Clone, Debug)]
pub struct Patch {
    pub pos: usize,
    pub del: usize,
    pub ins: String,
}

/// A mark step of an augmented trace: key `KEYS[key]` over `[from, to)`, with a value or, for
/// `None`, a clear.
#[derive(Clone, Debug)]
pub struct MarkStep {
    pub from: usize,
    pub to: usize,
    pub key: usize,
    pub value: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Txn {
    pub agent: usize,
    pub parents: Vec<usize>,
    pub patches: Vec<Patch>,
    pub marks: Vec<MarkStep>,
}

#[derive(Clone, Debug)]
pub struct Trace {
    /// Unique and usable as a file name.
    pub id: String,
    pub family: Family,
    pub agents: usize,
    pub txns: Vec<Txn>,
    /// `endContent`, recorded with the trace.
    pub end: Option<String>,
}

/// One line of `traces.txt`: `sha256 owner/repo commit path`.
pub struct Pinned {
    pub sha256: String,
    pub repo: String,
    pub path: String,
}

pub fn manifest(text: &str) -> Vec<Pinned> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            assert_eq!(f.len(), 4, "traces.txt: `{l}` is not `sha256 owner/repo commit path`");
            Pinned { sha256: f[0].into(), repo: f[1].into(), path: f[3].into() }
        })
        .collect()
}

/// Reads every pinned trace from `dir/<repo>/<path>`, where `tools/fetch-traces.sh` put it after
/// checking its digest.
pub fn recorded(dir: &Path, pins: &[Pinned]) -> Result<Vec<Trace>, String> {
    let mut out = Vec::new();
    for p in pins {
        let file = dir.join(&p.repo).join(&p.path);
        let raw = fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?;
        let id = format!("{}/{}", p.repo.rsplit('/').next().unwrap(), p.path)
            .trim_end_matches(".json.gz")
            .trim_end_matches(".js")
            .replace('/', "~");
        let t = if p.path.ends_with(".js") {
            automerge_js(&id, &String::from_utf8(raw).map_err(|e| format!("{id}: {e}"))?)
        } else {
            let mut s = String::new();
            flate2::read::GzDecoder::new(&raw[..])
                .read_to_string(&mut s)
                .map_err(|e| format!("{id}: {e}"))?;
            let v: Value = serde_json::from_str(&s).map_err(|e| format!("{id}: {e}"))?;
            if v["kind"] == "concurrent" {
                concurrent(&id, Family::Concurrent, &v)
            } else {
                sequential(&id, &v)
            }
        }?;
        out.push(t);
    }
    Ok(out)
}

fn patches(id: &str, v: &Value) -> Result<Vec<Patch>, String> {
    let bad = || format!("{id}: a patch is not [pos, del, ins]");
    v.as_array()
        .ok_or_else(bad)?
        .iter()
        .map(|p| {
            Ok(Patch {
                pos: p[0].as_u64().ok_or_else(bad)? as usize,
                del: p[1].as_u64().ok_or_else(bad)? as usize,
                ins: p.get(2).map_or(Some(""), Value::as_str).ok_or_else(bad)?.to_string(),
            })
        })
        .collect()
}

/// A sequential trace is one agent whose transaction `i` has parent `i - 1`.
fn sequential(id: &str, v: &Value) -> Result<Trace, String> {
    let txns = v["txns"].as_array().ok_or(format!("{id}: no txns"))?;
    let mut out = Vec::with_capacity(txns.len());
    for (i, t) in txns.iter().enumerate() {
        out.push(Txn {
            agent: 0,
            parents: if i == 0 { vec![] } else { vec![i - 1] },
            patches: patches(id, &t["patches"])?,
            marks: vec![],
        });
    }
    let end = v["endContent"].as_str().ok_or(format!("{id}: no endContent"))?.to_string();
    Ok(Trace { id: id.into(), family: Family::Sequential, agents: 1, txns: out, end: Some(end) })
}

/// The format of `concurrent_traces/README.md`.
pub fn concurrent(id: &str, family: Family, v: &Value) -> Result<Trace, String> {
    let agents = v["numAgents"].as_u64().ok_or(format!("{id}: no numAgents"))? as usize;
    let txns = v["txns"].as_array().ok_or(format!("{id}: no txns"))?;
    let mut out = Vec::with_capacity(txns.len());
    for t in txns {
        let parents = t["parents"]
            .as_array()
            .ok_or(format!("{id}: a txn has no parents"))?
            .iter()
            .map(|p| p.as_u64().map(|p| p as usize).ok_or(format!("{id}: bad parent")))
            .collect::<Result<_, _>>()?;
        let agent = t["agent"].as_u64().ok_or(format!("{id}: a txn has no agent"))? as usize;
        out.push(Txn { agent, parents, patches: patches(id, &t["patches"])?, marks: vec![] });
    }
    let end = v["endContent"].as_str().map(str::to_string);
    Ok(Trace { id: id.into(), family, agents, txns: out, end })
}

/// `edit-by-index/editing-trace.js`: `const edits = [ [pos, del, ins?], ... ];` one edit per
/// line, then `const finalText = "...";`. Each edit is one transaction of one agent.
fn automerge_js(id: &str, src: &str) -> Result<Trace, String> {
    let mut txns = Vec::new();
    let mut end = None;
    let mut inside = false;
    for line in src.lines() {
        if line.starts_with("const edits = [") {
            inside = true;
        } else if inside && line.starts_with("];") {
            inside = false;
        } else if inside {
            let v: Value = serde_json::from_str(line.trim().trim_end_matches(','))
                .map_err(|e| format!("{id}: {e} in `{line}`"))?;
            let i = txns.len();
            txns.push(Txn {
                agent: 0,
                parents: if i == 0 { vec![] } else { vec![i - 1] },
                patches: patches(id, &Value::Array(vec![v]))?,
                marks: vec![],
            });
        } else if let Some(rest) = line.strip_prefix("const finalText = ") {
            let s: String = serde_json::from_str(rest.trim_end_matches(';'))
                .map_err(|e| format!("{id}: finalText: {e}"))?;
            end = Some(s);
        }
    }
    if txns.is_empty() || end.is_none() {
        return Err(format!("{id}: no edits or no finalText"));
    }
    Ok(Trace { id: id.into(), family: Family::Sequential, agents: 1, txns, end })
}

/// Writes a trace in the format of `concurrent_traces/README.md`.
pub fn to_json(t: &Trace) -> Value {
    let txns: Vec<Value> = t
        .txns
        .iter()
        .map(|x| {
            serde_json::json!({
                "parents": x.parents,
                "agent": x.agent,
                "patches": x.patches.iter().map(|p| serde_json::json!([p.pos, p.del, p.ins])).collect::<Vec<_>>(),
            })
        })
        .collect();
    serde_json::json!({ "kind": "concurrent", "numAgents": t.agents, "txns": txns })
}
