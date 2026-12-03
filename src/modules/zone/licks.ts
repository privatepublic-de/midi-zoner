/**
 * Licks taken up (Nov 25, the user's ask): a chords or bass zone repeats a short line the zone it
 * follows played, in its own register, quantized on the way. Two ways, both live only:
 *
 * - Answer: a phrase of the line closed by a rest (a beat or more) is played back in that rest, at
 *   the same place in the bar a whole number of bars later, as call and response
 * - Riff: the line plays the same bar (or two) again; the follower joins it on the next round, as a
 *   rock or funk bass doubles a riff, and stays with it while it goes on
 *
 * `licks` (0…1) is how often: the chance a phrase is answered, and from 0.3 on the chance a riff is
 * joined (certain from 0.8). The rolls are seeded by the phrase itself (its notes and where in the
 * bar it lies), so a looped line gets the same answers every round.
 *
 * An answer is fitted to the chord sounding when it plays (`lickMove()`, `moved()`, `fitNote()`): moved
 * in the key by as many scale steps as the chord's root moved since the call (a sequence: call over C,
 * answer over F, a fourth up), its strong notes (on a beat, or an 8th long) then on a tone of the
 * chord, its passing notes taking the chord's own tones from outside the key (G# over E7 in A minor).
 * A riff stays as it is: it sounds with the line, which the chords follow anyway.
 *
 * Pure: positions are song ticks, notes as the line played them.
 */
import { PPQ } from './seq-layer';
import { hashRoll } from '../prng';
import { Chord, Key, chordTones, scaleOf } from './harmonize';

export interface LickNote {
  t: number;
  d: number;
  n: number;
  v: number;
}

/** A note of the line (as live-chords' HeardNote) */
interface Played {
  s: number;
  d: number;
  n: number;
  v: number;
  held: boolean;
}

/** A rest of this long (ticks) or more closes a phrase */
export const PHRASE_REST = Math.round(PPQ * 0.75);
/** A phrase is taken up once the line has rested this long after it (ticks; it yields if the line goes on) */
export const ANSWER_AFTER = PPQ / 2;
/** A phrase needs this many notes (and two pitches): a single note repeated isn't a lick */
export const MIN_NOTES = 3;
/** Notes starting within this many ticks of each other are struck together (a double stop, a chord) */
const TOGETHER = 3;
/** A riff's notes may be this many ticks off from their last round */
const RIFF_SLACK = 3;
/** Share of a riff's notes that must come again (both ways) */
const RIFF_MATCH = 0.85;

/** The chance a phrase is answered at this strength */
export function answerChance(licks: number): number {
  return Math.max(0, Math.min(1, licks));
}

/** The chance a riff is joined at this strength: none under 0.3, certain from 0.8 */
export function riffChance(licks: number): number {
  return Math.max(0, Math.min(1, (licks - 0.3) / 0.5));
}

/**
 * The phrase that ended last before `at`, when it has: no note held, the last one ended at least
 * ANSWER_AFTER before `at`, and it ended after `after` (not answered yet). Notes back to the last rest
 * of PHRASE_REST; a longer phrase gives its last bar (from its first note in that bar). Null when it
 * is no lick (under MIN_NOTES or one pitch only)
 */
export function phraseBefore(heard: Played[], at: number, bar: number, after: number): { notes: LickNote[]; start: number; end: number } | null {
  const notes = heard.filter((h) => h.s < at).sort((a, b) => a.s - b.s);
  if (!notes.length || notes.some((h) => h.held)) return null;
  const end = Math.max(...notes.map((h) => h.s + h.d));
  if (end <= after || at - end < ANSWER_AFTER) return null;
  // back to the last rest: a gap between a note's start and the latest end before it
  const endBefore: number[] = [];
  notes.forEach((h, j) => (endBefore[j + 1] = Math.max(j ? endBefore[j] : -Infinity, h.s + h.d)));
  let i = 0;
  for (let j = notes.length - 1; j > 0; j--)
    if (notes[j].s - endBefore[j] >= PHRASE_REST) {
      i = j;
      break;
    }
  let phrase = notes.slice(i);
  if (phrase[phrase.length - 1].s - phrase[0].s > 2 * bar) phrase = phrase.filter((h) => h.s >= end - bar);
  if (phrase.length < MIN_NOTES || new Set(phrase.map((h) => h.n % 12)).size < 2) return null;
  return { notes: phrase.map((h) => ({ t: h.s, d: h.d, n: h.n, v: h.v })), start: phrase[0].s, end };
}

/**
 * A riff: the line's notes in [now − period, now) came the round before too (same pitches, each
 * within RIFF_SLACK of its place a period earlier, RIFF_MATCH of them both ways). Returns that last
 * round's notes, or null. A round silent for half of it or longer is no riff (a call and its rest: answered).
 * With `rhythm` only where notes start counts (the pitches may change), and a steady pulse is no figure
 */
export function riffOf(heard: Played[], now: number, period: number, rhythm = false): LickNote[] | null {
  const inWin = (from: number, to: number) => onsets(heard.filter((h) => h.s >= from - 0.5 && h.s < to - 0.5), rhythm);
  const last = inWin(now - period, now);
  const before = inWin(now - 2 * period, now - period);
  if (last.length < MIN_NOTES || before.length < MIN_NOTES) return null;
  if (rhythm ? steadyPulse(last, period) : new Set(last.map((h) => h.n % 12)).size < 2) return null;
  // a call and its rest repeated isn't a riff (it is answered): silent under half the round
  if (longestRest(last, now - period, now) > period / 2) return null;
  const same = (x: Played, h: Played) => rhythm || x.n === h.n;
  const found = (a: Played[], b: Played[], shift: number) => a.filter((h) => b.some((x) => same(x, h) && Math.abs(x.s + shift - h.s) <= RIFF_SLACK)).length;
  if (found(last, before, period) < RIFF_MATCH * last.length || found(before, last, -period) < RIFF_MATCH * before.length) return null;
  // a note still held is as long as its round before
  return last.map((h) => {
    const prev = before.find((x) => same(x, h) && Math.abs(x.s + period - h.s) <= RIFF_SLACK);
    const d = h.held ? (prev ? prev.d : now - h.s) : h.d;
    return { t: h.s, d: Math.min(d, period), n: h.n, v: h.v };
  });
}

/** For a rhythm: notes struck together (within TOGETHER) count once, the loudest */
function onsets(notes: Played[], rhythm: boolean): Played[] {
  if (!rhythm) return notes;
  const out: Played[] = [];
  for (const h of [...notes].sort((a, b) => a.s - b.s)) {
    const prev = out[out.length - 1];
    if (prev && h.s - prev.s <= TOGETHER) {
      if (h.v > prev.v) out[out.length - 1] = { ...h, s: prev.s };
    } else out.push(h);
  }
  return out;
}

/** Every note the same distance from the next, round the corner: a pulse, not a figure (straight 8ths) */
function steadyPulse(notes: Played[], period: number): boolean {
  const gaps = notes.map((h, i) => (i + 1 < notes.length ? notes[i + 1].s : notes[0].s + period) - h.s);
  return Math.max(...gaps) - Math.min(...gaps) <= 2 * RIFF_SLACK;
}

/** The longest stretch without a note sounding in from…to, round the corner (the round repeats) */
function longestRest(notes: Played[], from: number, to: number): number {
  const xs = [...notes].sort((a, b) => a.s - b.s);
  let longest = 0;
  let reach = xs.length ? Math.max(...xs.map((h) => h.s + h.d)) - (to - from) : from;
  for (const h of xs) {
    longest = Math.max(longest, h.s - reach);
    reach = Math.max(reach, h.s + h.d);
  }
  return longest;
}

/** A number for the notes and where in the bar they lie (to the 16th, so a loose round rolls as a tight one): the same lick rolls the same each round */
export function lickHash(notes: LickNote[], bar: number, seed: number): number {
  let h = (seed * 7919) | 0;
  if (!notes.length) return h;
  const q = (t: number) => Math.round(t / (PPQ / 4));
  const t0 = notes[0].t;
  h = (h * 31 + q(((t0 % bar) + bar) % bar)) | 0;
  for (const x of notes) h = (h * 31 + q(x.t - t0) * 131 + x.n) | 0;
  return h;
}

export function lickRoll(hash: number, k: number): number {
  return hashRoll(hash, k, 977, 0);
}

/** One line from notes struck together: the lowest (a bass) or the highest (chords) of each group */
export function oneLine(notes: LickNote[], low: boolean): LickNote[] {
  const sorted = [...notes].sort((a, b) => a.t - b.t);
  const out: LickNote[] = [];
  for (const x of sorted) {
    const last = out[out.length - 1];
    if (last && x.t - last.t <= TOGETHER) {
      if (low ? x.n < last.n : x.n > last.n) out[out.length - 1] = { ...x, t: last.t };
    } else out.push(x);
  }
  return out;
}

/**
 * The lick moved by whole octaves so its middle note lies nearest `centre`, kept within
 * `low`…`high` where its span allows
 */
export function toRegister(notes: LickNote[], centre: number, low: number, high: number): LickNote[] {
  if (!notes.length) return notes;
  const ps = notes.map((x) => x.n).sort((a, b) => a - b);
  const mid = ps[Math.floor(ps.length / 2)];
  let k = Math.round((centre - mid) / 12);
  // within the range where it fits: up while under it, down while over it
  for (let i = 0; i < 4 && ps[0] + 12 * k < low && ps[ps.length - 1] + 12 * (k + 1) <= high; i++) k++;
  for (let i = 0; i < 4 && ps[ps.length - 1] + 12 * k > high && ps[0] + 12 * (k - 1) >= low; i++) k--;
  return notes.map((x) => ({ ...x, n: Math.max(0, Math.min(127, x.n + 12 * k)) }));
}

/** In order, one note at a time: two notes struck together, the first stays; each ends before the next */
export function oneVoice(notes: LickNote[]): LickNote[] {
  const out: LickNote[] = [];
  for (const x of [...notes].sort((a, b) => a.t - b.t)) if (!out.length || x.t - out[out.length - 1].t > 0.5) out.push(x);
  return out.map((x, i) => {
    const next = out[i + 1];
    return { ...x, d: Math.max(1, next ? Math.min(x.d, next.t - x.t - 0.5) : x.d) };
  });
}

/** The answer's shift: whole bars, so it starts at `from` or later and after the phrase's end */
export function answerShift(start: number, end: number, from: number, bar: number): number {
  return Math.max(1, Math.ceil((Math.max(from, end) - start) / bar)) * bar;
}

/** Velocities of a lick taken up: a little under the line's */
export function softened(notes: LickNote[]): LickNote[] {
  return notes.map((x) => ({ ...x, v: Math.max(30, Math.min(127, Math.round(x.v * 0.9))) }));
}

/** How an answer moves: by scale steps (both roots in the key's scale), else by semitones */
export interface LickMove {
  steps: number;
  semis: number;
}

/**
 * The move from the chord under the call to the chord under the answer: the roots' distance in
 * scale steps, the nearer way (−3…3), or in semitones (−6…5) when a root is outside the scale
 */
export function lickMove(from: Chord | null, to: Chord | null, key: Key): LickMove {
  if (!from || !to) return { steps: 0, semis: 0 };
  const sc = scaleOf(key);
  const a = sc.indexOf(from.root);
  const b = sc.indexOf(to.root);
  if (a >= 0 && b >= 0) {
    let steps = (((b - a) % 7) + 7) % 7;
    if (steps > 3) steps -= 7;
    return { steps, semis: 0 };
  }
  let semis = (((to.root - from.root) % 12) + 12) % 12;
  if (semis > 5) semis -= 12;
  return { steps: 0, semis };
}

/** A note moved: by scale steps (a note outside the scale keeps its distance to the scale tone under it) or semitones */
export function moved(n: number, m: LickMove, key: Key): number {
  if (m.semis) return n + m.semis;
  if (!m.steps) return n;
  const sc = scaleOf(key);
  const below = (p: number) => {
    for (let d = 0; d < 12; d++) if (sc.includes((((p - d) % 12) + 12) % 12)) return p - d;
    return p;
  };
  const base = below(n);
  let at = base;
  // walk the scale step by step
  for (let i = 0; i < Math.abs(m.steps); i++) {
    if (m.steps > 0) {
      at++;
      while (!sc.includes(((at % 12) + 12) % 12)) at++;
    } else at = below(at - 1);
  }
  return at + (n - base);
}

/**
 * A note fitted to the chord: a strong one not a tone of the chord goes to the nearest tone (down on a
 * tie); a passing one takes a chord tone outside the key that alters it (G → G# over E7 in A minor)
 */
export function fitNote(n: number, chord: Chord | null, key: Key, strong: boolean): number {
  if (!chord) return n;
  const tones = [...chordTones(chord), ...(chord.adds ?? []).map((a) => (chord.root + a) % 12)];
  const pc = (p: number) => ((p % 12) + 12) % 12;
  if (tones.includes(pc(n))) return n;
  if (strong) {
    for (let d = 1; d <= 6; d++) {
      if (tones.includes(pc(n - d))) return n - d;
      if (tones.includes(pc(n + d))) return n + d;
    }
    return n;
  }
  // (the scale without a minor key's leading tone: G# over E7 in A minor is the chord's)
  const inKey = scaleOf(key);
  const from = (p: number) => pc(p - chord.root);
  for (const d of [-1, 1]) {
    const x = n + d;
    if (!tones.includes(pc(x)) || inKey.includes(pc(x))) continue;
    // only the scale tone it alters: the same place in the chord (G → G# as E7's third), or a ♭9 over its root (B → B♭ over B♭)
    if (SLOT[from(x)] === SLOT[from(n)] || (from(x) === 0 && from(n) === 1)) return x;
  }
  return n;
}

/** A tone's place in a chord by its distance from the root: third, fifth, seventh, ninth, eleventh */
const SLOT = ['1', '9', '9', '3', '3', '11', '5', '5', '5', '7', '7', '7'];

/** A strong note: on a beat (within 2 ticks) or an 8th long or more */
export function isStrong(t: number, d: number): boolean {
  const at = ((t % PPQ) + PPQ) % PPQ;
  return at <= 2 || at >= PPQ - 2 || d >= PPQ / 2 - 1;
}
