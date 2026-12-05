// Undervisited Radar — rank the next Roblox breakout (make.fun, program/v1).
//
// Reads one snapshot from /input/<id>.in, writes {"ranked": [...]} to
// /output/<id>.out. Node 22, standard library only, deterministic, no network.
//
// How it works (fitted on the kit's 12 public practice snapshots):
//  - Week kind is read off the established games (visits >= 25,000): the median
//    of each one's last-week / prior-week daily-visits ratio. Below ~0.89 the
//    platform is shrinking so hard that nothing breaks out: answer [].
//    ~0.89-0.99 quiet (at most 4 picks), 0.99-1.12 normal (at most 6),
//    above 1.12 viral (up to 10).
//  - Each eligible game (< 25,000 visits) gets a projected 30-day total:
//    recent level (mean of the last 3 days) times a growth sum. The daily
//    growth rate is the log-linear slope of the daily counts, taken as the
//    smaller of the last-7-day and 14-day slopes so one noisy week cannot
//    inflate it, capped at 0.25/day, and decayed (factor 0.96^t) over the
//    30 days. The staying-power multiplier (favorites share and session
//    length) applies only to the growth above a flat baseline, so a flat
//    game with great stats is not mistaken for a grower.
//  - Spike rejection: a game flat for days whose last 3 days jump to more
//    than 3.5x its earlier median (and which was not already growing, or is
//    already fading) is a one-day spike: it is scored at its old baseline
//    level with ~no growth, because spikes fade within days.
//  - New launches (4 or fewer non-zero days) have no slope to trust: they
//    are scored on their recent level times a fixed growth total, boosted by
//    favorites/session, and at most 1-2 of them fill the tail of a list.
//  - A game is picked only when visits + projected 30-day visits clear
//    90,000 — 10% below the 100,000 breakout bar, because the projection
//    undershoots games still accelerating at the snapshot (e.g. practice
//    p04's g93851: projected 85,400, actually broke out at 109,221).
//    Ranked by projected final total, likeliest first.
//
// Practice scores (bar 0.4, ex1 bar 1.0): 13/13 passed, mean score 0.764.
// p01 0.613, p02 0.613, p03 0.765, p04 0.616, p05 0.494, p06 0.653,
// p07 0.698, p08 0.727, p09 0.754, p10 1.000, p11 1.000, p12 1.000, ex1 1.000.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Fitted constants (see header; tuned on the 12 public practice snapshots).
const SPIKE_THR = 3.5;
const SLOPE_CAP = 0.25;
const DECAY_Q = 0.96;
const W_FAV = 6.0;
const W_SESS = 0.5;
const YOUNG_TOT = 50;
const YOUNG_NZ = 4;
const NEED_THR = 90000;
const EMPTY_THR = 0.89;
const MAX_QUIET = 4;
const MAX_NORMAL = 6;
const W_QUIET = 0.9;
const W_NORMAL = 1.0;
const W_VIRAL = 1.15;
const YOUNG_MAX = { quiet: 1, normal: 2, viral: 2 };
const YOUNG_WEEK = { quiet: 0.3, normal: 0.6, viral: 1.0 };
const YOUNG_NEED_FRAC = 0.8;

function median(xs) {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Log-linear slope of log(value) against day index, over the positive days.
function logSlope(vals) {
  let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let j = 0; j < vals.length; j++) {
    const v = vals[j];
    if (v <= 0) continue;
    const y = Math.log(v);
    n++; sx += j; sy += y; sxx += j * j; sxy += j * y;
  }
  if (n < 2) return 0;
  const den = n * sxx - sx * sx;
  if (den === 0) return 0;
  return (n * sxy - sx * sy) / den;
}

// Sum over the next 30 days of exp(cumulative growth), growth rate s decaying
// by DECAY_Q each day: day t runs at level exp(sum_{k<t} s * q^k).
function growthSum(s) {
  let tot = 0, acc = 0, qk = 1;
  for (let t = 0; t < 30; t++) {
    acc += s * qk;
    tot += Math.exp(acc);
    qk *= DECAY_Q;
  }
  return tot;
}

function weekRatio(games) {
  const ratios = [];
  for (const g of games) {
    if (g.visits < 25000) continue;
    const d = g.daily_visits;
    const h = Math.max(1, Math.floor(d.length / 2));
    let a = 0, b = 0;
    for (let i = 0; i < h; i++) a += d[i];
    for (let i = h; i < d.length; i++) b += d[i];
    a /= h; b /= d.length - h;
    if (a > 0) ratios.push(b / a);
  }
  return ratios.length ? median(ratios) : 1;
}

// Projected 30-day visits for one game. Returns { kind, proj }.
function project(g) {
  const d = g.daily_visits;
  const nz = d.reduce((c, v) => c + (v > 0 ? 1 : 0), 0);
  const fav = g.favorites / Math.max(1, g.visits);
  const sess = g.avg_session_min;
  const qm = (1 + W_FAV * Math.max(0, fav - 0.04))
    * (1 + W_SESS * Math.max(0, Math.min(sess, 30) - 12) / 18);
  if (nz <= YOUNG_NZ) {
    // New launch: no slope to trust; level is the mean of its non-zero days.
    let lvl = 0;
    for (const v of d) if (v > 0) lvl += v;
    lvl = nz > 0 ? lvl / nz : 0;
    return { kind: 'young', proj: lvl * YOUNG_TOT * qm };
  }
  const pre = d.slice(0, Math.max(0, d.length - 3)).filter((v) => v > 0);
  const base = median(pre);
  const sEarly = logSlope(d.slice(0, 7));
  const s7 = logSlope(d.slice(-7));
  const s14 = logSlope(d);
  const last3 = d.slice(-3);
  const max3 = Math.max(...last3);
  let lvl, s;
  const spike = pre.length >= 4 && base > 0
    && max3 > SPIKE_THR * base
    && (sEarly < 0.12 || d[d.length - 1] < 0.6 * max3);
  if (spike) {
    // A one-day spike that fades: score at the old baseline, ~no growth.
    lvl = base;
    s = Math.max(0, Math.min(sEarly, 0.05));
  } else {
    lvl = (last3[0] + last3[1] + last3[2]) / 3;
    s = Math.min(s7, s14);
    if (s < 0) s = 0;
    if (s > SLOPE_CAP) s = SLOPE_CAP;
  }
  const tot = growthSum(s);
  // Staying power boosts only the growth above a flat 30 days. A grower
  // that earns no staying-power boost at all (favorites share at/below 4%
  // and sessions at/below 12 min) has nothing holding its growth up, so
  // its growth is discounted by a fifth: fast-but-fading growers such as
  // practice p05's g58141/g82626/g67902 (projected ~105-128k, actually
  // 32-50k in 30 days) get trimmed toward the pick bar instead of sailing
  // past it on slope alone.
  const ret = qm <= 1 ? 0.8 : 1;
  return { kind: 'std', proj: lvl * (30 + (tot - 30) * qm * ret) };
}

function rank(snapshot) {
  const games = snapshot.games;
  const wr = weekRatio(games);
  if (wr < EMPTY_THR) return [];
  let wclass, maxp, wmult;
  if (wr < 0.99) { wclass = 'quiet'; maxp = MAX_QUIET; wmult = W_QUIET; }
  else if (wr < 1.12) { wclass = 'normal'; maxp = MAX_NORMAL; wmult = W_NORMAL; }
  else { wclass = 'viral'; maxp = 10; wmult = W_VIRAL; }
  const std = [];
  const young = [];
  for (const g of games) {
    if (g.visits >= 25000) continue;
    const p = project(g);
    let final = g.visits + p.proj * wmult;
    if (p.kind === 'young') {
      final = g.visits + p.proj * YOUNG_WEEK[wclass] * wmult;
      young.push([final, g.id]);
    } else {
      std.push([final, g.id]);
    }
  }
  const byFinal = (a, b) => (b[0] - a[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  std.sort(byFinal);
  young.sort(byFinal);
  const picks = [];
  for (const [final, id] of std) {
    if (final >= NEED_THR) picks.push(id);
    if (picks.length >= maxp) break;
  }
  const ymax = YOUNG_MAX[wclass];
  let added = 0;
  for (const [final, id] of young) {
    if (added >= ymax || picks.length >= maxp) break;
    if (final >= NEED_THR * YOUNG_NEED_FRAC) { picks.push(id); added++; }
  }
  return picks.slice(0, 10);
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const files = readdirSync(IN_DIR).filter((f) => f.endsWith('.in')).sort();
  for (const f of files) {
    const snapshot = JSON.parse(readFileSync(join(IN_DIR, f), 'utf8'));
    const ranked = rank(snapshot);
    const out = f.slice(0, -3) + '.out';
    writeFileSync(join(OUT_DIR, out), JSON.stringify({ ranked }) + '\n', 'utf8');
  }
}

main();
