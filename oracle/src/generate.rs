//! Seeded traces: the generated concurrent traces whose branches insert at the same index, the long
//! documents edited all over, and the mark steps of the augmented traces.

use crate::replay::{critical, Replayer, KEYS};
use crate::trace::{Family, MarkStep, Patch, Trace, Txn};

/// splitmix64.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed ^ 0x6c6f_726f_2d6f_7261)
    }

    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    /// Uniform in `0..n`; `n > 0`.
    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    pub fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
}

/// One to four scalars, mixing ASCII, two- and three-byte scalars and non-BMP scalars.
fn word(rng: &mut Rng) -> String {
    const ALPHABET: [char; 12] = ['a', 'b', 'c', 'x', 'y', ' ', '\n', 'é', 'ß', '中', '😀', '𝄞'];
    (0..1 + rng.below(4)).map(|_| ALPHABET[rng.below(ALPHABET.len())]).collect()
}

struct Builder {
    r: Replayer,
    txns: Vec<Txn>,
}

impl Builder {
    /// Keeps only the parents that are not in the past of another parent.
    fn minimal(&self, mut parents: Vec<usize>) -> Vec<usize> {
        parents.sort_unstable();
        parents.dedup();
        let keep: Vec<usize> = parents
            .iter()
            .copied()
            .filter(|&p| !parents.iter().any(|&q| q != p && self.r.before(p, q)))
            .collect();
        keep
    }

    /// Adds a transaction by `a` on `parents` whose patches `edit` chooses from the length.
    fn txn(
        &mut self,
        rng: &mut Rng,
        a: usize,
        parents: Vec<usize>,
        edit: impl Fn(&mut Rng, usize) -> Vec<Patch>,
    ) -> usize {
        let parents = self.minimal(parents);
        self.r.merge(a, &parents).expect("generated parents are valid");
        let patches = edit(rng, self.r.len(a));
        self.r.begin(a);
        for p in &patches {
            self.r.patch(p).expect("generated patches fit");
        }
        self.r.seal().expect("Loro exports");
        self.txns.push(Txn { agent: a, parents, patches, marks: vec![] });
        self.txns.len() - 1
    }
}

/// A random edit at a length: an insert anywhere, or a delete of one to three scalars.
fn anywhere(rng: &mut Rng, len: usize) -> Vec<Patch> {
    if len > 0 && rng.chance(35) {
        let pos = rng.below(len);
        let del = 1 + rng.below((len - pos).min(3));
        vec![Patch { pos, del, ins: String::new() }]
    } else {
        vec![Patch { pos: rng.below(len + 1), del: 0, ins: word(rng) }]
    }
}

/// Seed `seed` of the generated family: 2–4 agents and ten rounds. A round starts with one agent
/// merging every head, a critical version. Two or more agents then branch from it and each
/// inserts at one index `p` the round chose, so their inserts share both origins. Each branch
/// goes on with edits that insert at `p` again, insert or delete elsewhere, or merge another
/// branch first. The last transaction merges every head.
pub fn concurrent(seed: u64) -> Trace {
    let mut rng = Rng::new(seed);
    let agents = 2 + rng.below(3);
    let mut b = Builder { r: Replayer::new(agents), txns: vec![] };
    let first = b.txn(&mut rng, 0, vec![], |rng, _| {
        vec![Patch { pos: 0, del: 0, ins: format!("{}{}", word(rng), word(rng)) }]
    });
    let mut heads = vec![first];
    for _ in 0..10 {
        let a = rng.below(agents);
        let base = b.txn(&mut rng, a, heads.clone(), anywhere);
        let mut order: Vec<usize> = (0..agents).collect();
        for i in (1..agents).rev() {
            order.swap(i, rng.below(i + 1));
        }
        let joined = 2 + rng.below(agents - 1);
        let p = rng.below(b.r.len(a) + 1);
        let mut branches: Vec<(usize, usize)> = order[..joined]
            .iter()
            .map(|&x| {
                let t = b.txn(&mut rng, x, vec![base], |rng, len| {
                    vec![Patch { pos: p.min(len), del: 0, ins: word(rng) }]
                });
                (x, t)
            })
            .collect();
        for _ in 0..rng.below(4) {
            let i = rng.below(branches.len());
            let (x, head) = branches[i];
            let mut parents = vec![head];
            if rng.chance(30) {
                parents.push(branches[rng.below(branches.len())].1);
            }
            let again = rng.chance(40);
            let t = b.txn(&mut rng, x, parents, |rng, len| {
                if again {
                    vec![Patch { pos: p.min(len), del: 0, ins: word(rng) }]
                } else {
                    anywhere(rng, len)
                }
            });
            branches[i].1 = t;
        }
        heads = b.minimal(branches.iter().map(|x| x.1).collect());
    }
    let last = rng.below(agents);
    b.txn(&mut rng, last, heads, anywhere);
    Trace { id: format!("generated~seed-{seed:02}"), family: Family::Generated, agents, txns: b.txns, end: None }
}

/// One author fills a document with 100,000 scalars and then goes to random places in
/// it. `scattered` makes one edit at each; `visits` stays for a burst of keystrokes, a fifth of
/// them backspaces. The recorded traces mostly type at one place.
pub fn long() -> Vec<Trace> {
    let one = |id: &str, seed: u64, visits: usize, keys: usize| {
        let mut rng = Rng::new(seed);
        let mut patches: Vec<Patch> = Vec::new();
        let mut len = 0;
        for _ in 0..100 {
            patches.push(Patch { pos: rng.below(len + 1), del: 0, ins: prose(&mut rng, 1000) });
            len += 1000;
        }
        for _ in 0..visits {
            let mut at = rng.below(len + 1);
            if keys == 1 {
                let n = 1 + rng.below(8);
                if rng.chance(60) {
                    patches.push(Patch { pos: at, del: 0, ins: prose(&mut rng, n) });
                    len += n;
                } else if at < len {
                    let del = n.min(len - at);
                    patches.push(Patch { pos: at, del, ins: String::new() });
                    len -= del;
                }
                continue;
            }
            for _ in 0..1 + rng.below(keys) {
                if at > 0 && rng.chance(20) {
                    at -= 1;
                    patches.push(Patch { pos: at, del: 1, ins: String::new() });
                    len -= 1;
                } else {
                    patches.push(Patch { pos: at, del: 0, ins: prose(&mut rng, 1) });
                    at += 1;
                    len += 1;
                }
            }
        }
        let txns = patches
            .into_iter()
            .enumerate()
            .map(|(i, p)| Txn { agent: 0, parents: i.checked_sub(1).into_iter().collect(), patches: vec![p], marks: vec![] })
            .collect();
        Trace { id: id.into(), family: Family::Sequential, agents: 1, txns, end: None }
    };
    vec![one("generated~scattered", 1, 10_000, 1), one("generated~visits", 2, 2_000, 24)]
}

/// `n` scalars of lowercase text with an accented letter now and then.
fn prose(rng: &mut Rng, n: usize) -> String {
    const LETTERS: &[u8] = b"etaoin shrdlu cmfwyp vbgkqjxz.,\n";
    (0..n).map(|_| if rng.chance(2) { 'é' } else { LETTERS[rng.below(LETTERS.len())] as char }).collect()
}

/// The augmented trace: about `MARKS` mark and clear steps, each added at the end of a
/// transaction that is a critical version, on a random key and range. Values repeat across steps
/// so equal neighbouring values merge into one span. Positions come from a replay, so the
/// augmented trace is replayed again by the caller.
pub const MARKS: usize = 32;

pub fn augment(t: &Trace) -> Result<Trace, String> {
    let mut rng = Rng::new(t.id.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3)));
    let crit = critical(t.agents, &t.txns);
    let places = crit.iter().filter(|&&c| c).count().max(1);
    let mut r = Replayer::new(t.agents);
    let mut out = t.clone();
    out.id = format!("{}+marks", t.id);
    for (i, x) in t.txns.iter().enumerate() {
        r.merge(x.agent, &x.parents)?;
        r.begin(x.agent);
        for p in &x.patches {
            r.patch(p)?;
        }
        let len = r.len(x.agent);
        if crit[i] && len > 0 && rng.below(places) < MARKS {
            let from = rng.below(len);
            let to = from + 1 + rng.below((len - from).min(64));
            let key = rng.below(KEYS.len());
            let value = if rng.chance(30) { None } else { Some(format!("v{}", rng.below(3))) };
            let m = MarkStep { from, to, key, value };
            r.mark(&m)?;
            out.txns[i].marks.push(m);
        }
        r.seal()?;
    }
    Ok(out)
}
