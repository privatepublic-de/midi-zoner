/**
 * Drums zones: a groove for a drum machine played to the line, with the chords and bass (pure, no
 * Zone; checked by scripts/drums-check.mjs). Six sounds (drum-kit.ts), a Beat chosen by the style,
 * laid on the meter's own beats (x/8 groups too), so it holds in any meter. Every hit has a rank
 * (0 = the beat itself … 1 = an ornament): Busy decides how many come in, Syncopated lowers the
 * rank of hits off the beat and adds pushes. The kick follows the bass where one plays (its notes
 * of the same span), the hats lean into the chords' strong hits. Fills close 4- and 8-bar phrases,
 * the bar after one lands with an open hat. Everything is rolled from the seed per bar, so a bar
 * rendered again (a chord change mid-bar) plays the same, and live and loops agree.
 */
import { Meter, barTicks, beatOffsets, meterLabel } from '../meter';
import { PPQ } from './seq-layer';
import { hashRoll } from '../prng';
import { LineNote, swingWarp, strongOffsets, figureGroups } from './harmonize';
import { KICK, SNARE, STICK, HAT, OPEN_HAT, RIDE, BEATS, SOUND_TICKS } from './drum-kit';
import type { ChordSettings } from './chord-settings';
export { BEATS, BEAT_ORDER } from './drum-kit';

const BACKBEAT = 0;
const STRAIGHT = 1;
const HALFTIME = 2;
const SHUFFLE = 3;
const BOSSA = 4;
const BALLAD = 5;
const SPARSE_BEAT = 6;
const FOUR = 7;

export interface DrumOptions {
  beat: number;
  /** 0 sparse … 1 busy */
  busy: number;
  /** 0 straight … 1 syncopated */
  sync: number;
  /** 0 soft … 1 punchy */
  punch: number;
  /** 0 tight … 1 loose (timing and velocity) */
  loose: number;
  /** -1 the hats on the beat … 1 off it */
  accents: number;
  /** 0 never … 1 often */
  fills: number;
  swing: number;
  seed: number;
  /** the line rests (LiveChords.waiting, 0 … 1): fewer, softer hits, no fills */
  quiet?: number;
  /** rolls while waiting (LiveChords.waitSalt) */
  salt?: number;
  /** which sounds play, a bit per sound (63 or none: all); the others are left out, nothing stands in */
  sounds?: number;
  /** the cymbal keeping time: 0 the beat's own, 1 the hats, 2 the ride */
  timeOn?: number;
}

/** The cymbal a beat keeps time on by itself: 1 the hats, 2 the ride (Shuffle and Sparse ride) */
export function beatTimeOn(beat: number): 1 | 2 {
  return beat === SHUFFLE || beat === SPARSE_BEAT ? 2 : 1;
}

export interface DrumCtx {
  meter: Meter;
  /** the bass's notes of this span (song ticks, as they'll play): the kick follows them; none: no bass */
  bass?: LineNote[];
  /** the chords' notes of this span: the hats lean into their strong hits */
  chords?: LineNote[];
  /** Finish: 'fill' the bar ends in a fill, 'final' one closing hit, 'open' a softer one (Open end) */
  ending?: 'fill' | 'final' | 'open';
}

/** A hit: song ticks, length, sound (drum-kit.ts), velocity */
export interface DrumHit {
  t: number;
  d: number;
  s: number;
  v: number;
}

interface Cand {
  s: number;
  /** ticks into the bar (on the straight grid) */
  at: number;
  v: number;
  /** 0 the beat itself, always played … 1 an ornament */
  r: number;
  back?: boolean;
  fill?: boolean;
  /** a kick of the syncopated figure: it stays when a bass plays (the drums keep their figure) */
  own?: boolean;
  /** an anticipated backbeat: the snare it takes the place of (ticks into the bar) */
  push?: number;
}

interface Plan {
  len: number;
  groups: { at: number; len: number }[];
  /** where the snare's backbeats are (ticks into the bar) */
  back: number[];
  /** the bar's strong middle, -1 none (3/4, 7/8) */
  mid: number;
  /** 3+3+2 figure starts (Bossa's side stick) */
  figure: number[];
}

const plans = new Map<string, Plan>();

function planOf(m: Meter): Plan {
  const key = meterLabel(m);
  let p = plans.get(key);
  if (p) return p;
  const len = barTicks(m);
  const offs = beatOffsets(m);
  const groups = offs.map((at, i) => ({ at, len: (i + 1 < offs.length ? offs[i + 1] : len) - at }));
  const g = groups.length;
  // backbeats: every other beat; three beats: 2 and 3 in 3/4, the long group's in 7/8; one beat: its middle
  const idx = g === 3 ? (m.d === 8 ? [2] : [1, 2]) : groups.map((_, i) => i).filter((i) => i % 2 === 1);
  const back = g === 1 ? (len >= 24 ? [Math.round(len / 2 / 6) * 6] : []) : idx.map((i) => groups[i].at);
  const strong = strongOffsets(m);
  const figure: number[] = [];
  let at = 0;
  for (const f of figureGroups(len / 12)) {
    figure.push(at);
    at += f * 12;
  }
  p = { len, groups, back, mid: strong.length > 1 ? strong[1] : -1, figure };
  plans.set(key, p);
  return p;
}

const isStart = (p: Plan, at: number) => p.groups.some((g) => g.at === at);
const eighths = (p: Plan) => Array.from({ length: Math.floor(p.len / 12) }, (_, i) => i * 12);
const sixteenths = (p: Plan) => Array.from({ length: Math.floor(p.len / 12) }, (_, i) => i * 12 + 6);

/** Hats on every 8th, the beats louder; 16ths as ornaments */
function hats(p: Plan, s: number, onV: number, offV: number, offR: number, sixR = -1, sixV = 40): Cand[] {
  const out = eighths(p).map((at) => (isStart(p, at) ? { s, at, v: onV, r: 0 } : { s, at, v: offV, r: offR }));
  if (sixR >= 0) for (const at of sixteenths(p)) out.push({ s, at, v: sixV, r: sixR });
  return out;
}

/** A beat's hits for one bar, before density, fills and feel */
function beatCands(beat: number, p: Plan, bar: number, o: DrumOptions): Cand[] {
  const { len, back, mid } = p;
  const c: Cand[] = [];
  const snares = (s: number, v: number) => back.forEach((at) => c.push({ s, at, v, r: 0, back: true }));
  switch (beat) {
    case STRAIGHT:
      // driving: even 8ths on the hats, no ghosts, the kick pumping 8ths as it gets busier
      c.push({ s: KICK, at: 0, v: 104, r: 0 });
      if (mid > 0) c.push({ s: KICK, at: mid, v: 100, r: 0 }, { s: KICK, at: mid + 12, v: 90, r: 0.2 });
      if (len > 24) c.push({ s: KICK, at: 12, v: 86, r: 0.4 });
      for (const at of eighths(p)) if (at !== 0 && at !== 12 && at !== mid && at !== mid + 12) c.push({ s: KICK, at, v: isStart(p, at) ? 88 : 80, r: isStart(p, at) ? 0.55 : 0.8 });
      snares(SNARE, 104);
      c.push(...hats(p, HAT, 74, 72, 0));
      c.push({ s: OPEN_HAT, at: len - 12, v: 78, r: 0.7 });
      break;
    case HALFTIME: {
      const sn = mid > 0 ? mid : back.length ? back[back.length - 1] : -1;
      c.push({ s: KICK, at: 0, v: 100, r: 0 });
      if (len > 48) c.push({ s: KICK, at: 36, v: 82, r: 0.35 });
      if (sn > 0) c.push({ s: SNARE, at: sn, v: 104, r: 0, back: true }, { s: SNARE, at: sn - 6, v: 34, r: 0.7 });
      c.push({ s: SNARE, at: len - 6, v: 32, r: 0.85 });
      c.push(...hats(p, HAT, 66, 54, 0.1, 0.6));
      break;
    }
    case SHUFFLE:
      c.push(...hats(p, RIDE, 74, 58, 0.08));
      c.push({ s: KICK, at: 0, v: 90, r: 0 });
      for (const g of p.groups) if (g.at > 0) c.push({ s: KICK, at: g.at, v: 58, r: 0.55 });
      snares(SNARE, 88);
      for (const at of back) c.push({ s: HAT, at, v: 60, r: 0.3 });
      for (const at of eighths(p)) if (!isStart(p, at)) c.push({ s: SNARE, at, v: 30, r: 0.75 });
      break;
    case BOSSA: {
      for (const g of p.groups) {
        c.push({ s: KICK, at: g.at, v: 86, r: 0 });
        if (g.len === 24) c.push({ s: KICK, at: g.at + 18, v: 70, r: 0.2 });
      }
      // the clave: its 3 side in one bar (3+3+2), its 2 side in the next (the 2nd and 3rd beats)
      const two = bar % 2 === 1 && p.groups.length >= 3;
      const sticks = two ? [p.groups[1].at, p.groups[2].at] : p.figure;
      for (const at of sticks) c.push({ s: STICK, at, v: 80, r: 0 });
      c.push(...hats(p, HAT, 54, 48, 0, 0.7, 36));
      break;
    }
    case BALLAD:
      c.push({ s: KICK, at: 0, v: 90, r: 0 });
      if (mid > 0) c.push({ s: KICK, at: mid, v: 76, r: 0.35 });
      // punchy: the snare instead of the side stick
      snares(o.punch > 0.65 ? SNARE : STICK, o.punch > 0.65 ? 88 : 78);
      c.push(...hats(p, HAT, 56, 44, 0.3));
      break;
    case SPARSE_BEAT: {
      c.push({ s: KICK, at: 0, v: 84, r: bar % 2 === 0 ? 0.1 : 0.45 });
      if (back.length) c.push({ s: STICK, at: back[Math.floor(hashRoll(o.seed + 41, bar, 1, 0) * back.length)], v: 70, r: 0.3, back: true });
      p.groups.forEach((g, i) => c.push({ s: RIDE, at: g.at, v: 62, r: i % 2 === 0 ? 0.2 : 0.45 }));
      for (const at of eighths(p)) if (!isStart(p, at)) c.push({ s: HAT, at, v: 40, r: 0.8 });
      break;
    }
    case FOUR:
      for (const g of p.groups) {
        c.push({ s: KICK, at: g.at, v: 104, r: 0 }, { s: HAT, at: g.at, v: 52, r: 0.35 });
        for (let at = g.at + 12; at < g.at + g.len; at += 12) c.push(g.len === 24 ? { s: OPEN_HAT, at, v: 70, r: 0 } : { s: HAT, at, v: 56, r: 0.2 });
      }
      snares(SNARE, 96);
      for (const at of sixteenths(p)) c.push({ s: HAT, at, v: 38, r: 0.75 });
      break;
    default:
      // Backbeat: sparse = kick, backbeat and quarter hats; busy = 16th hats, ghosts, more kicks, an open hat
      c.push({ s: KICK, at: 0, v: 100, r: 0 });
      if (mid > 0) c.push({ s: KICK, at: mid, v: 92, r: 0.15 }, { s: KICK, at: mid - 12, v: 80, r: 0.6 });
      c.push({ s: KICK, at: len - 6, v: 72, r: 0.92 });
      snares(SNARE, 98);
      c.push(...hats(p, HAT, 70, 56, 0.3, 0.7));
      for (const at of back) c.push({ s: SNARE, at: at - 6, v: 34, r: 0.75 }, { s: SNARE, at: at + 18, v: 30, r: 0.88 });
      c.push({ s: OPEN_HAT, at: len - 12, v: 72, r: 0.82 });
  }
  return c.filter((x) => x.at >= 0 && x.at < len);
}

const BASE_DENSITY: Record<number, number> = { [SPARSE_BEAT]: 0.3, [BALLAD]: 0.4 };

/** Kick figures off the beat, per beat group: '' none, 'a' the 16th before the next beat, '&' the 8th after this one, 'e&' both */
const SYNC_SLOTS = [-6, 12, 18];

/** Syncopated: a kick figure off the beat (a 2-bar figure from the seed, the same each round), the
 *  backbeat anticipated a 16th now and then, an open hat on an off-beat */
function syncCands(p: Plan, bar: number, o: DrumOptions): Cand[] {
  const out: Cand[] = [];
  const fig = (k: number, i: number) => hashRoll(o.seed + 6007, bar % 2, k, i);
  const keep = 0.9 - o.sync;
  p.groups.forEach((g, i) => {
    if (fig(1, i) > 0.25 + 0.6 * o.sync) return;
    const slot = SYNC_SLOTS[Math.floor(fig(2, i) * SYNC_SLOTS.length)];
    const at = slot < 0 ? (i + 1 < p.groups.length ? p.groups[i + 1].at : p.len) + slot : g.at + slot;
    if (at <= 0 || at >= p.len || p.back.includes(at) || (slot >= 0 && slot >= g.len)) return;
    out.push({ s: KICK, at, v: 84, r: Math.max(0.01, keep), own: true });
  });
  // the backbeat a 16th early on the second bar of the figure (a push)
  if (o.sync > 0.5 && bar % 2 === 1 && p.back.length) {
    const b = p.back[p.back.length - 1];
    out.push({ s: SNARE, at: b - 6, v: 86, r: Math.max(0.01, 1.4 - o.sync), back: true, push: b });
  }
  // an open hat on an off-beat 8th
  const offs = eighths(p).filter((at) => !isStart(p, at));
  if (offs.length) out.push({ s: OPEN_HAT, at: offs[Math.floor(fig(3, 0) * offs.length)], v: 76, r: Math.max(0.01, 1.2 - 0.8 * o.sync) });
  return out;
}

/** Soft ↔ Punchy as a drummer plays it: soft = side stick on the backbeat, no open hats, kicks only
 *  where they hold the bar; punchy = open hats on the accents, kicks on every strong beat, the kick
 *  doubling the backbeat now and then */
function feelCands(cands: Cand[], beat: number, p: Plan, bar: number, o: DrumOptions): Cand[] {
  if (o.punch < 0.3) {
    const soft = (0.3 - o.punch) / 0.3; // 0 … 1
    cands = cands
      .filter((c) => !(c.s === OPEN_HAT && beat !== FOUR) && !(c.s === KICK && c.r > 0 && !c.own && c.r > 0.9 - 0.6 * soft))
      .map((c) => (c.back && c.s === SNARE && c.v > 60 && beat !== FOUR && o.punch < 0.2 ? { ...c, s: STICK, v: c.v - 10 } : c));
  } else if (o.punch > 0.6) {
    const hard = (o.punch - 0.6) / 0.4; // 0 … 1
    cands = cands.map((c) => (c.s === OPEN_HAT && c.r > 0 ? { ...c, r: Math.max(0.01, c.r - 0.6 * hard) } : c));
    if (beat !== SPARSE_BEAT && beat !== BOSSA) {
      for (const g of p.groups) if (g.at > 0 && !p.back.includes(g.at)) cands.push({ s: KICK, at: g.at, v: 90, r: Math.max(0.01, 1 - hard) });
      // the & before the last backbeat opens
      const b = p.back[p.back.length - 1];
      if (b !== undefined && b >= 12) cands.push({ s: OPEN_HAT, at: b - 12, v: 82, r: Math.max(0.01, 1.1 - hard) });
      if (b !== undefined && hashRoll(o.seed + 6011, bar, 1, 0) < 0.5 * hard) cands.push({ s: KICK, at: b, v: 96, r: 0 });
    }
  }
  return cands;
}

/** Whether bar `bar` closes a phrase with a fill (the last of 4 now and then, of 8 more often) */
export function fillBar(bar: number, o: DrumOptions): boolean {
  if (!(o.fills > 0) || (o.quiet ?? 0) > 0.3 || bar < 0) return false;
  const roll = hashRoll(o.seed + 5113, bar, 9, 0);
  if (bar % 8 === 7) return roll < Math.min(1, o.fills * 1.25);
  if (bar % 4 === 3) return roll < 0.7 * o.fills;
  return false;
}

/**
 * Fill figures per beat, one letter per 16th: S accent, s ghost (snare), K kick, B kick and snare,
 * . rest. A drummer's fill has space, accents and ghosts, not an even stream of equal 16ths: the
 * beat into the next 1 has the figure, a beat before it leads in lightly. Plain ones (8ths) for a
 * sparse groove, busier ones as Busy goes up.
 */
const FILL_LEAD = { plain: ['K.S.', 'S...', 'K.s.', '..S.'], busy: ['S.sK', 'K.Ss', 's.S.', 'Ks.S', 'S..s'] };
const FILL_LAST = { plain: ['S.S.', 'K.S.', '.sS.', 'B.S.'], busy: ['S.SS', 'SsSs', 'K.SS', 's.SK', 'SsKS', '.SsS'] };
/** Triplets over the last beat (3 per beat, x/4 only) */
const FILL_TRIPLETS = ['SsS', 'sSS', 'KSS'];

/** A fill over the bar's last beat (two when it has four or more and closes 8 bars or plays busy): snare and kick figures, no toms */
function fillCands(p: Plan, bar: number, o: DrumOptions, long: boolean): { from: number; cands: Cand[] } {
  const g = p.groups.length;
  const win = g >= 4 && long ? 2 : 1;
  const from = p.groups[g - win].at;
  const roll = (k: number) => hashRoll(o.seed + 5119, bar, k, 0);
  const pick = <T>(list: T[], k: number) => list[Math.floor(roll(k) * list.length) % list.length];
  const busy = roll(1) < 0.25 + 0.7 * o.busy;
  const cands: Cand[] = [];
  const hit = (code: string, at: number, lift: number) => {
    const v = (code === 'S' || code === 'B' ? 96 : code === 'K' ? 88 : 46) + lift + Math.round((roll(40 + at) - 0.5) * 8);
    if (code === 'S' || code === 's' || code === 'B') cands.push({ s: SNARE, at, v, r: 0, fill: true });
    if (code === 'K' || code === 'B') cands.push({ s: KICK, at, v: v - 4, r: 0, fill: true });
  };
  for (let w = g - win; w < g; w++) {
    const grp = p.groups[w];
    const last = w === g - 1;
    const n = Math.round(grp.len / 6);
    const lift = last ? 6 : 0;
    if (last && grp.len === 24 && roll(2) < 0.25) {
      [...pick(FILL_TRIPLETS, 3)].forEach((c, i) => hit(c, grp.at + i * 8, lift));
      continue;
    }
    const lists = last ? FILL_LAST : FILL_LEAD;
    const cell = pick(busy ? lists.busy : lists.plain, last ? 4 : 5);
    // longer groups (x/8: 3 8ths) lead in with the start of a lighter figure, shorter take the cell's end
    let fig = n > 4 ? pick(FILL_LEAD.plain, 6).slice(0, n - 4) + cell : cell.slice(4 - n);
    if (last && !/[SsB]/.test(fig.slice(-2))) fig = fig.slice(0, n - 2) + 'S.';
    [...fig].forEach((c, i) => c !== '.' && hit(c, grp.at + i * 6, lift));
  }
  return { from, cands };
}

/** The ending's last strike: kick and open hat (and the snare, closing), held out */
function endingHits(barStart: number, p: Plan, open: boolean): DrumHit[] {
  const d = Math.max(p.len, 4 * PPQ);
  return open
    ? [{ t: barStart, d: 6, s: KICK, v: 92 }, { t: barStart, d, s: OPEN_HAT, v: 86 }]
    : [{ t: barStart, d: 6, s: KICK, v: 114 }, { t: barStart, d: 6, s: SNARE, v: 100 }, { t: barStart, d, s: OPEN_HAT, v: 106 }];
}

const isHat = (s: number) => s === HAT || s === OPEN_HAT || s === RIDE;
const clampV = (v: number) => Math.max(1, Math.min(127, Math.round(v)));

/** Onsets of notes (struck together within 3 ticks count once, the loudest) */
function onsetsOf(notes: LineNote[]): { t: number; v: number }[] {
  const sorted = [...notes].sort((a, b) => a.t - b.t);
  const out: { t: number; v: number }[] = [];
  for (const n of sorted) {
    const last = out[out.length - 1];
    if (last && n.t - last.t <= 3) last.v = Math.max(last.v, n.v);
    else out.push({ t: n.t, v: n.v });
  }
  return out;
}

/** One bar's hits (song ticks), then cut to the span */
function barHits(bar: number, p: Plan, o: DrumOptions, ctx: DrumCtx, from: number, to: number): DrumHit[] {
  const start = bar * p.len;
  const quiet = o.quiet ?? 0;
  const salt = o.salt ?? 0;
  const seed = o.seed * 131 + 7001;
  const roll = (k: number, i: number) => hashRoll(seed, bar, k, i);
  // a hit's own key for its rolls: the same whichever part of the bar is rendered
  const keyOf = (c: Cand) => c.s * 1000 + Math.round(c.at);
  const beat = o.beat >= 0 && o.beat < BEATS.length ? o.beat : BACKBEAT;
  let cands = beatCands(beat, p, bar, o);

  // syncopated: hits off the beat come in sooner, a kick figure of its own off the beat (a 2-bar
  // figure, the same each round), the backbeat anticipated now and then, open hats off the beat
  if (o.sync > 0) {
    // (kicks and snares: more hats are Busy's)
    cands = cands.map((c) => (c.r > 0 && !isStart(p, c.at) && !isHat(c.s) ? { ...c, r: Math.max(0.01, c.r - 0.4 * o.sync) } : c));
    if (beat !== SPARSE_BEAT && beat !== BALLAD) cands.push(...syncCands(p, bar, o));
  }

  // soft ↔ punchy changes what plays, not only how loud (many drum machines ignore velocity)
  cands = feelCands(cands, beat, p, bar, o);

  // loose: ghost snares come and go on the 16ths
  if (o.loose > 0.3 && beat !== SPARSE_BEAT && beat !== FOUR)
    for (const at of sixteenths(p)) if (!p.back.some((b) => Math.abs(b - at) <= 6)) cands.push({ s: SNARE, at, v: 28, r: 1.15 - 0.55 * o.loose });

  // busy: how far down the ranks it plays; loose lets the ornaments wander from bar to bar
  const density = (BASE_DENSITY[beat] ?? 0.5) + (o.busy - 0.5) * 1.6 - 0.6 * quiet;
  cands = cands.filter((c) => c.r === 0 || c.r <= density + (roll(1, keyOf(c)) - 0.5) * 0.8 * o.loose);
  // an anticipated backbeat takes the snare's place; kicks a 16th apart keep the stronger (no rolls of kicks)
  const pushed = cands.filter((c) => c.push !== undefined).map((c) => c.push!);
  if (pushed.length) cands = cands.filter((c) => !(c.s === SNARE && c.push === undefined && pushed.includes(c.at)));
  const kicks = cands.filter((c) => c.s === KICK).sort((a, b) => a.at - b.at);
  const strength = (c: Cand) => (c.r === 0 ? 2 : c.own ? 1 : 0) - c.r;
  const dropped = new Set<Cand>();
  let kept: Cand | undefined;
  for (const k of kicks) {
    if (kept && k.at - kept.at <= 6) {
      if (strength(kept) >= strength(k)) {
        dropped.add(k);
        continue;
      }
      dropped.add(kept);
    }
    kept = k;
  }
  if (dropped.size) cands = cands.filter((c) => !dropped.has(c));

  // a fill over the bar's end; the bar after one lands with an open hat
  const forced = ctx.ending === 'fill';
  if (forced || fillBar(bar, o)) {
    const f = fillCands(p, bar, o, forced || bar % 8 === 7 || o.busy > 0.6);
    cands = cands.filter((c) => c.at < f.from).concat(f.cands);
  }
  if (!forced && fillBar(bar - 1, o)) {
    cands = cands.filter((c) => !(isHat(c.s) && c.at === 0));
    cands.push({ s: OPEN_HAT, at: 0, v: 88, r: 0 });
    for (const c of cands) if (c.s === KICK && c.at === 0) c.v += 10;
  }

  // the time on the other cymbal: closed hats become the ride or the ride closed hats (open hats stay)
  const timeOn = o.timeOn === 1 || o.timeOn === 2 ? o.timeOn : beatTimeOn(beat);
  if (timeOn !== beatTimeOn(beat)) {
    const from = timeOn === 2 ? HAT : RIDE;
    cands = cands.map((c) => (c.s === from ? { ...c, s: timeOn === 2 ? RIDE : HAT } : c));
  }

  // one hat per place (an open one wins), one hit per sound and place
  const byPlace = new Map<string, Cand>();
  for (const c of cands) {
    const key = `${isHat(c.s) && c.s !== RIDE ? 'h' : c.s}:${c.at}`;
    const had = byPlace.get(key);
    if (!had || (c.s === OPEN_HAT && had.s === HAT) || (c.s === had.s && c.v > had.v) || c.fill) byPlace.set(key, c);
  }
  cands = [...byPlace.values()].filter((c) => start + c.at >= from - 0.01 && start + c.at < to - 0.01);

  // swing: as the chords and bass swing (the same warp, from the bar's 1: in 7/8 the 1 stays put), a Shuffle at least a triplet feel
  const swing = beat === SHUFFLE ? Math.max(o.swing, 0.67) : o.swing;
  let hits = cands.map((c) => ({ c, t: start + swingWarp(c.at, swing), v: c.v }));

  // the hats lean into the chords' strong hits (an off-beat one opens the hat now and then)
  if (ctx.chords?.length) {
    const ons = onsetsOf(ctx.chords.filter((n) => n.t >= start - 3 && n.t < start + p.len));
    const vs = ons.map((x) => x.v).sort((a, b) => a - b);
    const median = vs[Math.floor(vs.length / 2)] ?? 127;
    ons.forEach((on) => {
      if (on.v < median) return;
      const h = hits.find((x) => isHat(x.c.s) && Math.abs(x.t - on.t) <= 3);
      if (!h) return;
      h.v += 8;
      if (h.c.s === HAT && !isStart(p, h.c.at) && roll(4, Math.round(on.t)) < 0.35 * o.punch) h.c = { ...h.c, s: OPEN_HAT };
    });
  }

  // the kick follows the bass: its own kicks off the beat only where the bass plays, and the bass's
  // notes become kicks as far as Busy and Syncopated go (never two within an 8th)
  if (ctx.bass && !ctx.ending) {
    const ons = onsetsOf(ctx.bass.filter((n) => n.t >= Math.max(from, start) - 0.5 && n.t < Math.min(to, start + p.len)));
    hits = hits.filter((h) => h.c.s !== KICK || h.c.r === 0 || h.c.fill || h.c.own || ons.some((b) => Math.abs(b.t - h.t) <= 3));
    const reach = 0.25 + 0.5 * o.sync + 0.3 * o.busy - 0.4 * quiet;
    for (const b of ons) {
      const kicks = hits.filter((h) => h.c.s === KICK);
      if (kicks.some((k) => Math.abs(k.t - b.t) < 12)) continue;
      const at = b.t - start;
      const rank = beatOffsets(ctx.meter).some((g) => Math.abs(g - at) <= 1) ? 0.2 : Math.abs(at / 12 - Math.round(at / 12)) * 12 <= 1.5 ? 0.5 : 0.8;
      if (rank > reach || hits.some((h) => h.c.fill && h.t <= b.t)) continue;
      hits.push({ c: { s: KICK, at, v: 0, r: rank }, t: b.t, v: 78 + (b.v - 80) * 0.3 });
    }
  }

  // feel: punch spreads the dynamics, accents tip the hats on or off the beat, loose plays around the grid
  const out: DrumHit[] = [];
  hits.forEach((h) => {
    const { c } = h;
    const i = keyOf(c);
    let v = h.v;
    if (isHat(c.s)) v += (isStart(p, c.at) ? -1 : 1) * o.accents * 10;
    v = 64 + (v - 64) * (0.5 + 1.0 * o.punch);
    if (c.back) v += 10 * o.punch;
    // waiting: hats and ghosts thin out, everything softer; the 1's kick and the backbeat stay
    if (quiet > 0) {
      const keeps = (c.s === KICK && c.at === 0) || c.back;
      if (!keeps && (isHat(c.s) || c.v < 45) && hashRoll(salt, bar, 6, i) < 0.5 * quiet) return;
      v *= 1 - 0.3 * quiet;
    }
    v += (roll(5, i) - 0.5) * 24 * o.loose;
    // loose: the backbeat laid back, the beats a little late, the rest around the grid
    const late = roll(6, i) * 1.5 * o.loose + (c.back ? 1.5 * o.loose : 0);
    const t = isStart(p, c.at) || c.back ? h.t + late : h.t + (roll(7, i) - 0.5) * 4 * o.loose;
    out.push({ t, d: SOUND_TICKS[c.s], s: c.s, v: clampV(v) });
  });
  out.sort((a, b) => a.t - b.t);
  // lengths: up to the same sound's next hit, an open hat choked by the next hat, nothing past the bar
  const end = start + p.len;
  out.forEach((h, i) => {
    let lim = end - h.t;
    for (let j = i + 1; j < out.length; j++) {
      const n = out[j];
      if (n.s === h.s || (h.s === OPEN_HAT && n.s === HAT)) {
        lim = Math.min(lim, n.t - h.t - 1);
        break;
      }
    }
    h.d = Math.max(1, Math.min(h.d, lim));
  });
  return out;
}

/** The drums of a span (song ticks): its bars' hits from span.t to span.end, in time order */
export function drumsOf(span: { t: number; end: number }, o: DrumOptions, ctx: DrumCtx): DrumHit[] {
  const p = planOf(ctx.meter);
  const first = Math.floor(span.t / p.len);
  const plays = (h: DrumHit) => o.sounds === undefined || ((o.sounds >> h.s) & 1) === 1;
  if (ctx.ending === 'final' || ctx.ending === 'open') {
    const at = first * p.len;
    return at >= span.t - 0.01 && at < span.end ? endingHits(at, p, ctx.ending === 'open').filter(plays) : [];
  }
  const out: DrumHit[] = [];
  for (let bar = first; bar * p.len < span.end; bar++) out.push(...barHits(bar, p, o, ctx, span.t, span.end));
  return o.sounds === undefined || o.sounds === 63 ? out : out.filter(plays);
}

/** The engine's drum options from a drums zone's settings */
export function drumOptions(s: Pick<ChordSettings, 'beat' | 'busy' | 'sync' | 'bark' | 'vary' | 'accents' | 'fills' | 'seed' | 'sounds' | 'timeon'>, swing: number): DrumOptions {
  return { beat: s.beat, busy: s.busy, sync: s.sync, punch: s.bark, loose: s.vary, accents: s.accents * 2 - 1, fills: s.fills, swing, seed: s.seed, sounds: s.sounds, timeOn: s.timeon };
}
