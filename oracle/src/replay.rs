//! Replays a trace through Loro and writes the same history as a kernel job.
//!
//! The recipe is `concurrent_traces/README.md`'s: a transaction is applied to the document state
//! of its parents, and parents are merged by applying the operations the target lacks. Every
//! agent's transactions are totally ordered (the README's rules), so each agent keeps one replica:
//! before its next transaction the replica holds a version inside that transaction's parents, and
//! receiving the transactions it lacks, in trace order, brings it exactly to the parents' version.
//! Agent `i` is Loro peer `i + 1` and kernel site `i + 1`. One more replica, the observer,
//! receives every transaction in trace order at the end; it and the last transaction's replica
//! hold the whole history.

use loro::{ExpandType, ExportMode, LoroDoc, LoroText, LoroValue, StyleConfig, StyleConfigMap, TextDelta};

use crate::trace::{MarkStep, Patch, Txn};

/// The mark keys of the augmented traces and their `Expand` (DESIGN §7.3). A clear is Loro's
/// `unmark`; the kernel gets the key's expand and derives the clear's edges itself.
/// `main::expand` numbers these for the kernel.
pub const KEYS: [(&str, ExpandType); 3] =
    [("bold", ExpandType::After), ("link", ExpandType::None), ("comment", ExpandType::Both)];

/// A step of a kernel job (`oracle/kernel/main.hirsel`). Each `Ins`, `Del` and `Mark` the kernel
/// accepts appends exactly one op to the log, so op `k` is the `k`-th such step.
pub enum Step {
    Ins { r: usize, at: usize, s: String },
    Del { r: usize, at: usize, n: usize },
    Op { r: usize, k: usize },
    Mark { r: usize, m: MarkStep },
}

/// `spans` as DESIGN §3 defines them, read from Loro's rich-text delta: for each key, the
/// maximal visible ranges with one value, ordered by `from` then key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Span {
    pub from: usize,
    pub to: usize,
    pub key: String,
    pub value: String,
}

pub struct Outcome {
    pub text: String,
    pub spans: Vec<Span>,
    pub steps: Vec<Step>,
    pub replicas: usize,
    pub full: Vec<usize>,
    /// Bytes of Loro's export without history (`state_only`), what the kernel's `Text` holds.
    pub state: usize,
    /// Bytes of Loro's snapshot, which also holds the whole history.
    pub snapshot: usize,
}

pub struct Replayer {
    agents: usize,
    docs: Vec<LoroDoc>,
    clock: Vec<Vec<usize>>,
    vc: Vec<Vec<usize>>,
    agent_of: Vec<usize>,
    seq_of: Vec<usize>,
    by_agent: Vec<Vec<usize>>,
    updates: Vec<Vec<u8>>,
    ops: Vec<(usize, usize)>,
    next_op: usize,
    open: Option<(usize, loro::VersionVector, usize)>,
    last_agent: usize,
    steps: Vec<Step>,
}

fn styled(doc: &LoroDoc) {
    let mut styles = StyleConfigMap::new();
    for (k, e) in KEYS {
        styles.insert(k.into(), StyleConfig { expand: e });
    }
    doc.config_text_style(styles);
}

impl Replayer {
    pub fn new(agents: usize) -> Self {
        let docs = (0..=agents)
            .map(|i| {
                let d = LoroDoc::new();
                d.set_peer_id(i as u64 + 1).expect("peer id");
                styled(&d);
                d
            })
            .collect();
        Replayer {
            agents,
            docs,
            clock: vec![vec![0; agents]; agents],
            vc: vec![],
            agent_of: vec![],
            seq_of: vec![],
            by_agent: vec![vec![]; agents],
            updates: vec![],
            ops: vec![],
            next_op: 0,
            open: None,
            last_agent: 0,
            steps: vec![],
        }
    }

    pub fn text(&self, r: usize) -> LoroText {
        self.docs[r].get_text("text")
    }

    pub fn len(&self, a: usize) -> usize {
        self.text(a).len_unicode()
    }

    pub fn txns(&self) -> usize {
        self.vc.len()
    }

    /// Whether transaction `x` is in the causal past of transaction `y`.
    pub fn before(&self, x: usize, y: usize) -> bool {
        self.vc[y][self.agent_of[x]] > self.seq_of[x]
    }

    /// Brings agent `a`'s replica to the version of `parents`.
    pub fn merge(&mut self, a: usize, parents: &[usize]) -> Result<(), String> {
        if a >= self.agents {
            return Err(format!("agent {a} of {}", self.agents));
        }
        let mut target = vec![0; self.agents];
        for &p in parents {
            let v = self.vc.get(p).ok_or(format!("parent {p} is not an earlier transaction"))?;
            for b in 0..self.agents {
                target[b] = target[b].max(v[b]);
            }
        }
        if target[a] != self.by_agent[a].len() {
            return Err(format!("agent {a}'s transactions are not totally ordered"));
        }
        let mut missing = Vec::new();
        for b in 0..self.agents {
            if self.clock[a][b] > target[b] {
                return Err(format!("agent {a}'s replica is ahead of the parents"));
            }
            missing.extend_from_slice(&self.by_agent[b][self.clock[a][b]..target[b]]);
        }
        missing.sort_unstable();
        for u in missing {
            self.receive(a, u)?;
        }
        self.clock[a] = target;
        Ok(())
    }

    fn receive(&mut self, r: usize, u: usize) -> Result<(), String> {
        let st = self.docs[r].import(&self.updates[u]).map_err(|e| format!("Loro import: {e}"))?;
        if st.pending.is_some() {
            return Err(format!("Loro left transaction {u} pending at replica {r}"));
        }
        let (first, end) = self.ops[u];
        for k in first..end {
            self.steps.push(Step::Op { r, k });
        }
        Ok(())
    }

    pub fn begin(&mut self, a: usize) {
        assert!(self.open.is_none());
        self.open = Some((a, self.docs[a].oplog_vv(), self.next_op));
    }

    pub fn patch(&mut self, p: &Patch) -> Result<(), String> {
        let a = self.open.as_ref().expect("begin").0;
        let t = self.text(a);
        if p.pos + p.del > t.len_unicode() {
            return Err(format!("patch [{}, {}] past length {}", p.pos, p.del, t.len_unicode()));
        }
        if p.del > 0 {
            t.delete(p.pos, p.del).map_err(|e| format!("Loro delete: {e}"))?;
            self.steps.push(Step::Del { r: a, at: p.pos, n: p.del });
            self.next_op += 1;
        }
        if !p.ins.is_empty() {
            t.insert(p.pos, &p.ins).map_err(|e| format!("Loro insert: {e}"))?;
            self.steps.push(Step::Ins { r: a, at: p.pos, s: p.ins.clone() });
            self.next_op += 1;
        }
        Ok(())
    }

    pub fn mark(&mut self, m: &MarkStep) -> Result<(), String> {
        let a = self.open.as_ref().expect("begin").0;
        let t = self.text(a);
        if m.from >= m.to || m.to > t.len_unicode() {
            return Err(format!("mark [{}, {}) outside length {}", m.from, m.to, t.len_unicode()));
        }
        let key = KEYS[m.key].0;
        let done = match &m.value {
            Some(v) => t.mark(m.from..m.to, key, v.as_str()),
            None => t.unmark(m.from..m.to, key),
        };
        done.map_err(|e| format!("Loro mark: {e}"))?;
        self.steps.push(Step::Mark { r: a, m: m.clone() });
        self.next_op += 1;
        Ok(())
    }

    pub fn seal(&mut self) -> Result<(), String> {
        let (a, vv, first) = self.open.take().expect("begin");
        self.docs[a].commit();
        let bytes =
            self.docs[a].export(ExportMode::updates(&vv)).map_err(|e| format!("Loro export: {e}"))?;
        let t = self.vc.len();
        let mut v = self.clock[a].clone();
        v[a] += 1;
        self.seq_of.push(self.by_agent[a].len());
        self.agent_of.push(a);
        self.by_agent[a].push(t);
        self.vc.push(v.clone());
        self.clock[a] = v;
        self.updates.push(bytes);
        self.ops.push((first, self.next_op));
        self.last_agent = a;
        Ok(())
    }

    pub fn push(&mut self, x: &Txn) -> Result<(), String> {
        self.merge(x.agent, &x.parents)?;
        self.begin(x.agent);
        for p in &x.patches {
            self.patch(p)?;
        }
        for m in &x.marks {
            self.mark(m)?;
        }
        self.seal()
    }

    /// Each transaction's exported update, in trace order.
    pub fn into_updates(self) -> Vec<Vec<u8>> {
        self.updates
    }

    /// Delivers everything to the observer and reads both replicas that hold the whole history.
    pub fn finish(mut self) -> Result<Outcome, String> {
        let o = self.agents;
        let n = self.txns();
        if n == 0 || (0..n).any(|u| u != n - 1 && !self.before(u, n - 1)) {
            return Err("the last transaction does not contain every other".into());
        }
        for u in 0..n {
            self.receive(o, u)?;
        }
        let last = self.last_agent;
        let text = self.text(o).to_string();
        let spans = spans(&self.text(o));
        if self.text(last).to_string() != text || self::spans(&self.text(last)) != spans {
            return Err("Loro's two full replicas differ".into());
        }
        let size = |m: ExportMode| self.docs[o].export(m).map(|b| b.len()).map_err(|e| format!("Loro export: {e}"));
        let (state, snapshot) = (size(ExportMode::state_only(None))?, size(ExportMode::Snapshot)?);
        Ok(Outcome { text, spans, steps: self.steps, replicas: o + 1, full: vec![last, o], state, snapshot })
    }
}

fn value(v: &LoroValue) -> Option<String> {
    match v {
        LoroValue::Null => None,
        LoroValue::String(s) => Some(s.to_string()),
        other => Some(format!("{other:?}")),
    }
}

pub fn spans(t: &LoroText) -> Vec<Span> {
    let mut out = Vec::new();
    let mut open: Vec<Option<(usize, String)>> = vec![None; KEYS.len()];
    let mut at = 0;
    let close = |out: &mut Vec<Span>, open: &mut Option<(usize, String)>, k: usize, at: usize| {
        if let Some((from, value)) = open.take() {
            out.push(Span { from, to: at, key: KEYS[k].0.into(), value });
        }
    };
    for d in t.to_delta() {
        let TextDelta::Insert { insert, attributes } = d else { continue };
        for (k, (key, _)) in KEYS.iter().enumerate() {
            let v = attributes.as_ref().and_then(|m| m.get(*key)).and_then(value);
            if open[k].as_ref().map(|o| &o.1) != v.as_ref() {
                close(&mut out, &mut open[k], k, at);
                open[k] = v.map(|v| (at, v));
            }
        }
        at += insert.chars().count();
    }
    for k in 0..KEYS.len() {
        close(&mut out, &mut open[k], k, at);
    }
    out.sort_by(|a, b| (a.from, &a.key).cmp(&(b.from, &b.key)));
    out
}

/// Whether each transaction is a critical version: every earlier transaction is in its past and
/// it is in the past of every later one.
pub fn critical(agents: usize, txns: &[Txn]) -> Vec<bool> {
    let n = txns.len();
    let mut vc: Vec<Vec<usize>> = Vec::with_capacity(n);
    let mut seq = Vec::with_capacity(n);
    let mut count = vec![0; agents];
    for x in txns {
        let mut v = vec![0; agents];
        for &p in &x.parents {
            for b in 0..agents {
                v[b] = v[b].max(vc[p][b]);
            }
        }
        seq.push(count[x.agent]);
        count[x.agent] += 1;
        v[x.agent] = count[x.agent];
        vc.push(v);
    }
    let mut out = vec![false; n];
    let mut later = vec![usize::MAX; agents];
    for t in (0..n).rev() {
        let all_before = vc[t].iter().sum::<usize>() == t + 1;
        out[t] = all_before && later[txns[t].agent] > seq[t];
        for b in 0..agents {
            later[b] = later[b].min(vc[t][b]);
        }
    }
    out
}
