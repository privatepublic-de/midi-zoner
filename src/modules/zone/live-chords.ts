/**
 * Live chords: plays chords to a line as it is played, for every chords or bass zone that
 * follows it (one decision per line, so they agree). It can't know
 * a bar before it's played, so at each beat it guesses from what it has: notes held now,
 * the last notes before the beat, and what was played 1, 2 and 4 bars earlier (riffs
 * repeat). A moment after the beat it listens again and, if the note on the beat clashes
 * with its guess, changes chord (as an accompanist reacting). The key is found from the
 * last 8 bars and only changes when another one wins twice in a row.
 *
 * When the line rests for more than two bars, or plays one note over and over for two and a half,
 * the combo waits for it (`waitOf()`): it keeps the vamp
 * heard but plays it looser, as players do while the lead takes a breath: softer, a hit left out
 * here and there, now and then a bar laid back, other lengths and voicings, once in a while
 * another chord or a turnaround at a phrase's end. The first note played brings it back at once.
 *
 * Finish (`finish()`): from the next bar line the combo closes with a cadence (IV or ii, V7) and a
 * final tonic chord held out, or, ending open, a bar of IV and the V held out unresolved (a half
 * cadence, a question), then stays silent while the clock runs on, until Play on, Stop/Start
 * or Start over.
 *
 * Positions are song ticks (the arrangement's bar 1 = 0). The chords it played are kept per
 * beat (`log`), so a loop closed over them can keep what was heard.
 */
import { Meter, barTicks } from '../meter';
import { PPQ } from './seq-layer';
import { hashRoll } from '../prng';
import { MAX_LOOP_BARS } from './looper';
import {
  Chord,
  Key,
  HarmonyOptions,
  LineNote,
  Segment,
  analyse,
  phraseEndings,
  vocabulary,
  fitOf,
  chordTones,
  keyTones,
  freeNoise,
  transition,
  changeCost,
  segmentsOf,
  styleOf,
  rangeFor,
  voiceChord,
  spanNotes,
  hitsOf,
  bassLine,
  triadOn,
  chordName,
  QUALITY_INDEX,
  SegmentHint,
  hintLean,
  HintSpan,
  HintWeights,
  hintsPerSegment,
  hintWeights,
  fitsHint,
  chordForHint,
  withAdds,
  spanPedal,
  PedalChange
} from './harmonize';
import { DrumOptions, DrumCtx, drumsOf } from './drums';
import { LickNote, LickMove, phraseBefore, riffOf, lickHash, lickRoll, answerChance, riffChance, oneLine, toRegister, oneVoice, answerShift, softened, lickMove, moved, fitNote, isStrong } from './licks';

/** A note of the line, at song positions; `held`: still down */
export interface HeardNote {
  s: number;
  d: number;
  n: number;
  v: number;
  held: boolean;
}

/**
 * A zone playing to the line: its id, part and settings; `out` is where its notes go (the zone
 * object). A drums zone also has its drum options, and its notes are sounds (drum-kit.ts, 0–5):
 * its `send` looks them up in the zone's kit
 */
export interface Follower {
  id: string;
  part: 'chords' | 'bass' | 'drums';
  o: HarmonyOptions;
  out: unknown;
  drums?: DrumOptions;
}

/** The drums don't need a chord: a stand-in for `play()` before a key was found */
const NO_CHORD: Chord = { root: 0, quality: 'maj', degree: 0, kind: 'dia', prior: 0 };

/** `n` of a Send for the sustain pedal (`on` = down) */
export const PEDAL = -1;

/** A note on or off, through the follower's `out`; `delay`: ticks into this tick (a strum's later notes), 0 = now; `n` = PEDAL: the sustain pedal */
export type Send = (out: unknown, on: boolean, n: number, v: number, delay?: number) => void;

interface Event {
  at: number;
  on: boolean;
  n: number;
  v: number;
  /** the follower's id */
  f: string;
  token: number;
  /** an answer's note: which answer (fitted to the chord as it plays), and whether it's strong */
  lk?: number;
  st?: boolean;
  /** a lick's note: which lick (a bass plays a few of each) */
  lq?: number;
  /** a chords zone's lick note: how much louder than the lick's average it was played (half of it, velocity) */
  rel?: number;
  /** a chords zone's answer: a hit of the chord sounding then, this long (ticks), in the phrase's rhythm */
  hit?: number;
}

/** What one follower is playing */
interface Voice {
  out: unknown;
  voicing: number[] | null;
  lastBass: number | null;
  /** pitch → token of its note-on */
  sounding: Map<number, number>;
  /** the span playing: its notes' (and pedal changes') tokens */
  spanTokens: Set<number>;
  /** the sustain pedal is down */
  pedal: boolean;
  /** a bass zone's voice */
  bass: boolean;
  /** where the current chord's first hit comes in (song ticks): kept under a lick */
  spanFirst: number;
  /** licks taken up (licks.ts): where they play (song ticks), their notes' tokens (a chord change doesn't cut them) */
  licks: { from: number; to: number }[];
  lickTokens: Set<number>;
  /** a riff joined is scheduled up to here (song ticks) */
  riffUntil: number;
  /** where its own part last struck a note (song ticks), and how loud */
  ownAt: number;
  ownV: number;
  /** where a chords zone's answer last struck (song ticks) */
  hitAt: number;
  /** a bass: lick → how many of its notes it played */
  lickCount: Map<number, number>;
}

/** A bass plays at most this many notes of a lick, in the gaps of its own line */
const BASS_LICK_NOTES = 3;
/** A bass's fill: room after its own note struck, and before its next one (ticks) */
const BASS_FILL_AFTER = PPQ / 2;
const BASS_FILL_ROOM = PPQ / 6;
/** A chords zone's rhythmic answer: hits at least an 8th apart, at most this many, as long as this (ticks); over the chords' own level (velocity) */
const CHORD_ANSWER_HITS = 6;
const CHORD_HIT_MIN = PPQ / 4;
const CHORD_HIT_MAX = (PPQ * 3) / 4;
const CHORD_LICK_OVER = 4;
/** Its hits go to the nearest 16th or 8th triplet (ticks from the bar's 1; 6 and 8 at 24 PPQ); one played further off than this is left out, and a phrase mostly played so isn't answered */
const CHORD_HIT_GRIDS = [PPQ / 4, PPQ / 3];
const CHORD_HIT_OFF = 2;
/** Hits count as an 8th apart this much early (loosely played 8ths) */
const RIFF_LOOSE = 3;
/** The chord's first hit under an answer this much softer */
const CHORD_UNDER_LICK = 0.9;

/** Ticks before a bar line that belong to the round after it (riffs) */
const EARLY_RIFF = 3;

/** The bass's range for licks (as bassLine()'s, E1–E3) */
const LICK_BASS = { centre: 40, low: 28, high: 52 };

const WINDOW_BARS = 8;
/** How far back the line is listened to (bars), and that in ticks for the longest meter (32/4) */
export const HEARD_BARS = 9;
export const HEARD_TICKS = HEARD_BARS * 32 * PPQ;
/** The chords played are kept this long (bars): a loop closed over them (up to 64 bars) keeps them, the form looks 8 back */
const LOG_BARS = MAX_LOOP_BARS + 8;
/** Ticks after the beat when it listens again */
const LISTEN = 12; // an 8th: passing and approach notes are mostly let go by then
/** how much better than an 8th-early guess a chord must be to come in late (plus 0.4 × calm) */
const EARLY_MARGIN = 0.3;

/** Waiting starts after this much rest (bars) and has grown fully WAIT_GROW bars later */
const WAIT_AFTER = 2;
const WAIT_GROW = 2;
/** One note played over and over (at least this often) for this long (bars) counts as resting too */
const REPEAT_AFTER = 2.5;
const REPEAT_NOTES = 4;

/** A number 0…1 for this waiting stretch (`salt`), bar and purpose `k`: the same each time it's asked */
function roll(salt: number, bar: number, k: number, c = 0): number {
  return hashRoll(salt, bar, k + 101, c);
}

/** How calm live chords are, from Chord changes: 1 at Slow … 0 at Fast */
function calmOf(o: HarmonyOptions): number {
  return 1 - Math.max(0, Math.min(1, o.changes));
}

/**
 * How well a chord carries the notes, live: as fitOf(), but a 6th or 9th of the chord that is
 * in the key counts as its colour (C6, Cadd9), not against it, so a 6th on the beat doesn't
 * turn C into Am
 */
function liveFit(w: number[], c: Chord, key: Key): number {
  let f = fitOf(w, c, key);
  const tones = chordTones(c);
  const scale = keyTones(key);
  // a chromatic neighbour (out of the key, a half step from a chord tone: G Ab G, G F# G) decorates
  // the chord instead of fighting it
  for (let pc = 0; pc < 12; pc++) {
    if (!w[pc] || scale.includes(pc) || tones.includes(pc)) continue;
    const above = tones.includes((pc + 11) % 12);
    const below = tones.includes((pc + 1) % 12);
    if (above) f += w[pc] * (1.3 - 0.2);
    else if (below) f += w[pc] * (0.8 - 0.2);
  }
  // a 6th or 9th in the key colours a chord of the key (C6, Cadd9)
  if (c.kind !== 'dia' || c.quality === 'q' || c.quality === 'sus2' || c.quality === 'sus4' || c.quality === 'dim') return f;
  for (const i of [2, 9]) {
    const pc = (c.root + i) % 12;
    if (w[pc] && scale.includes(pc) && !tones.includes(pc)) f += w[pc] * 0.25;
  }
  return f;
}

/**
 * The weight of notes that really clash with a chord: a half step over a chord tone, out of the
 * key, or a minor key's leading tone against a chord holding the tonic (D# over Em wants B)
 */
function clashOf(w: number[], c: Chord, key: Key): number {
  const tones = chordTones(c);
  const scale = keyTones(key);
  const leading = scale.length > 7 ? (key.tonic + 11) % 12 : -1;
  let x = 0;
  for (let pc = 0; pc < 12; pc++) {
    if (!w[pc] || tones.includes(pc)) continue;
    const inKey = scale.includes(pc);
    const neighbour = tones.includes((pc + 11) % 12) || tones.includes((pc + 1) % 12);
    // in the key: a half step over a chord tone clashes (F over C-E); out of it: anything but a neighbour
    if (pc === leading ? tones.includes(key.tonic) : inKey ? tones.includes((pc + 11) % 12) : !neighbour) x += w[pc];
  }
  return x;
}

/**
 * How far the line's `span` (a bar) up to `end` repeats the same `back` ticks earlier (0…1): its notes found
 * there by pitch class within a 16th of their place, both ways; two rests are a repeat, a rest and
 * notes none. Live playing seldom repeats closely, a riff, a loop or a sequence does
 */
export function lineRepeats(heard: HeardNote[], end: number, span: number, back: number): number {
  const win = (to: number) => heard.filter((h) => h.s >= to - span && h.s < to);
  const now = win(end);
  const then = win(end - back);
  if (!now.length || !then.length) return now.length || then.length ? 0 : 1;
  const found = (a: HeardNote[], b: HeardNote[], shift: number) =>
    a.filter((h) => b.some((x) => x.n % 12 === h.n % 12 && Math.abs(x.s + shift - h.s) <= PPQ / 4)).length / a.length;
  return Math.min(found(now, then, back), found(then, now, -back));
}

/** The V7 of a minor key, its leading tone in it (B7 in E minor) */
function isMinorDominant(c: Chord, key: Key): boolean {
  return c.quality === '7' && c.root === (key.tonic + 7) % 12 && keyTones(key).length > 7;
}

export class LiveChords {
  key: Key | null = null;
  chord: Chord | null = null;
  /** the chords played, per beat (song ticks of the beat → chord) */
  log = new Map<number, Chord>();
  private rival: { key: Key; count: number } | null = null;
  /** a key the line seems to have moved to by the beat checks of `newKey()`, and on how many running */
  private moved: { key: Key; count: number } | null = null;
  /** where the line began to be in the key `newKey()` moved to (song ticks): the bar checks don't look further back */
  private movedFrom = -Infinity;
  /** the key `newKey()` moved away from, when (song ticks), and its `keySince` / `movedFrom`: it comes back as quickly */
  private left: { key: Key; at: number; since: number | null; from: number } | null = null;
  /** where the key was found (song ticks) */
  private keySince: number | null = null;
  private queue: Event[] = [];
  private voices = new Map<string, Voice>();
  private token = 0;
  /** a beat to check just after it (`correct()`); `early`: decided an 8th before it, with the chord before then */
  private check: { seg: Segment; at: number; early: boolean; before: Chord | null } | null = null;
  /** how far the line repeats what it played 4 and 8 bars back, for the beat being scored (0…1, `lineRepeats()`) */
  private repeats: Record<number, number> = { 4: 0, 8: 0 };
  /** chords hinted around the beat being decided (song ticks): the line zone's sequence with Chord hints on */
  private hints: HintSpan[] = [];
  private hintsSeen = new Map<number, HintSpan>();
  /** where the line sounded last (song ticks; it outlives what `heard` reaches back) */
  private lastSound: number | null = null;
  /** 0 = the line plays … 1 = it has rested a while, the combo waits for it */
  waiting = 0;
  /** where this waiting stretch began: what makes its variations its own */
  private waitSalt = 0;
  /** Finish: where the cadence starts, its dominant comes in, the final chord comes in and ends (song ticks) */
  private ending: { at: number; dominant: number; final: number; end: number; open: boolean } | null = null;
  /** the ending has been played: silent until Play on, Stop/Start or Start over */
  finished = false;
  /** waiting: the vamp's chord at the last beat (what plays may stray from it) */
  private vamp: Chord | null = null;
  /** licks: phrases of the line ending up to here have been answered or let go (song ticks) */
  private answeredUpTo = -Infinity;
  /** licks: the line plays a riff up to here (no answers in its gaps) */
  private riffSeen = -Infinity;
  /** licks: an answer under way (it yields when the line plays again after `since`) */
  private answer: { f: string; since: number; span: { from: number; to: number }; tokens: Set<number> } | null = null;
  /** answers under way: the chord under their call, and their move once their first note played */
  private answers = new Map<number, { src: Chord | null; move: LickMove | null }>();
  private answerId = 0;
  private lickSerial = 0;
  /** the bass's and chords' notes just rendered for a span: the drums, rendered after them, follow them */
  private rendered: { t: number; end: number; bass?: LineNote[]; chords?: LineNote[] } | null = null;

  /**
   * Called on every clock tick while running with the zones following the line (the first one's
   * settings choose the chords); true when the chord or key changed. `heard` gives the line as
   * played, asked for only on ticks that decide something. `ahead`: the line's notes still to
   * come (from this tick on, a bar and a beat ahead) when they are known (a take playing along),
   * else null: then each beat is decided on what it will play, not guessed
   */
  tick(pos: number, heard: () => HeardNote[], followers: Follower[], meter: Meter, send: Send, ahead?: () => HeardNote[] | null, hints?: () => HintSpan[]): boolean {
    this.sync(followers, send);
    if (!followers.length) return false;
    let changed = false;
    const o = followers[0].o;
    // with pushes the chord is decided an 8th before its beat (it comes in there)
    // (and when a syncopated bass anticipates the next chord)
    const lead = followers.some((f) => (f.part !== 'drums' && styleOf(f.o) === 2) || (f.part === 'bass' && (f.o.syncopation ?? 0) >= 0.3)) ? PPQ / 2 : 0;
    const bar = barTicks(meter);
    let target = pos + lead;
    // a beat nobody decided ahead (bar 1 after Start or an arrangement switch: there was no tick
    // an 8th before it) is decided on it, so with a key heard before the followers come in on the 1;
    // without one the drums do (they need no key)
    const undecided = this.key ? !this.log.has(pos) : followers.some((f) => f.part === 'drums' && !this.voices.has(f.id));
    if (lead && undecided && !this.ending && !this.finished && barSegments(Math.floor(pos / bar), meter).some((s) => s.t === pos)) target = pos;
    const segs = barSegments(Math.floor(target / bar), meter);
    const seg = segs.find((s) => s.t === target);
    // up to the cadence the chords go on as before (no bar left empty)
    if (this.finished || (this.ending && target >= this.ending.at)) {
      if (seg && this.ending) changed = this.cadence(seg, segs, pos, heard, o, followers, meter) || changed;
      this.fire(pos, send);
      if (this.ending && pos >= this.ending.end) {
        // done: whatever still sounds goes off, silent from here on
        for (const id of [...this.voices.keys()]) this.release(id, send);
        this.ending = null;
        this.finished = true;
        this.chord = null;
        changed = true;
      }
      return changed;
    }
    // the beat just past is checked before the next one is decided: decided an 8th ahead, the next
    // beat's decision falls on the same tick and would replace the check
    if (this.check && pos >= this.check.at) {
      const c = this.check;
      this.check = null;
      changed = this.correct(c, pos, heard(), o, followers, meter) || changed;
    }
    if (seg) {
      // hints are kept as they come (the key needs the ones before this beat too), each by where it starts
      for (const h of hints?.() ?? []) this.hintsSeen.set(h.t, h);
      const keep = seg.t - WINDOW_BARS * bar;
      for (const [t, h] of this.hintsSeen) if (h.end < keep) this.hintsSeen.delete(t);
      this.hints = [...this.hintsSeen.values()];
      const played = heard();
      changed = this.decide(seg, segs, pos, played, ahead?.() ?? null, o, followers, meter) || changed;
      this.takeUp(seg, pos, played, followers, meter);
    } else if (pos % (PPQ / 2) === 0 && !this.answer && followers.some((f) => (f.o.licks ?? 0) > 0)) {
      // between the beats a phrase can be answered too (on the 8th): it may start a bar after its own start
      this.takeUp(null, pos, heard(), followers, meter);
    }
    // an answer yields to the line coming back (checked on every tick until it starts, then every 16th)
    if (this.answer && (pos <= this.answer.span.from || pos % (PPQ / 4) === 0)) this.yieldAnswer(pos, heard);
    this.fire(pos, send);
    return changed;
  }

  /** Followers gone or replaced (undo gives new zone objects): what they sound goes off */
  private sync(followers: Follower[], send: Send): void {
    for (const [id, v] of this.voices) {
      const f = followers.find((x) => x.id === id);
      if (!f || f.out !== v.out) this.release(id, send);
    }
  }

  /** One follower stops: its notes off, its events dropped */
  release(id: string, send: Send): void {
    const v = this.voices.get(id);
    if (!v) return;
    for (const [n] of v.sounding) send(v.out, false, n, 0);
    if (v.pedal) send(v.out, false, PEDAL, 0);
    this.queue = this.queue.filter((e) => e.f !== id);
    this.voices.delete(id);
  }

  /** Stop, or nobody follows any more: everything off, the next run starts fresh (the key stays) */
  stop(send: Send): void {
    for (const id of [...this.voices.keys()]) this.release(id, send);
    this.queue = [];
    this.chord = null;
    this.check = null;
    this.rival = null;
    this.moved = null;
    // song positions start over with the next run or arrangement
    this.movedFrom = -Infinity;
    this.left = null;
    this.lastSound = null;
    this.waiting = 0;
    this.vamp = null;
    this.ending = null;
    this.finished = false;
    this.hintsSeen.clear();
    this.hints = [];
    this.answeredUpTo = -Infinity;
    this.riffSeen = -Infinity;
    this.answer = null;
    this.answers.clear();
  }

  /**
   * Finish (`open`: on the V, unresolved): the cadence starts at the next bar line (the one after when it's less than a beat and a
   * half away, so the change can be decided in time), the final chord a bar later. Nothing heard yet
   * (no key): it just stops. Returns where the final chord comes in, or null when it stopped at once
   */
  finish(pos: number, meter: Meter, send: Send, open = false): number | null {
    if (this.ending) return this.ending.final;
    if (!this.key) {
      for (const id of [...this.voices.keys()]) this.release(id, send);
      this.finished = true;
      return null;
    }
    const bar = barTicks(meter);
    let at = Math.ceil((pos + 1) / bar) * bar;
    if (at - pos < PPQ * 1.5) at += bar;
    const segs = barSegments(at / bar, meter);
    const pre = Math.max(1, Math.floor(segs.length / 2));
    // ending open, the subdominant takes the whole bar and the V is the chord held out
    const dominant = open ? -1 : segs.length > 1 ? segs[pre].t : at + bar / 2;
    // the final chord rings a bar, at least four beats
    this.ending = { at, dominant, final: at + bar, end: at + bar + Math.max(bar, 4 * PPQ), open };
    this.check = null;
    // licks taken up stop where the cadence starts
    for (const v of this.voices.values()) {
      this.queue = this.queue.filter((e) => !(e.on && e.at >= at && v.lickTokens.has(e.token)));
      v.licks = v.licks.filter((l) => l.from < at).map((l) => ({ from: l.from, to: Math.min(l.to, at) }));
    }
    this.waiting = 0;
    return at + bar;
  }

  /** Play on after Finish: the next beat decides as usual and every follower comes in there */
  playOn(): void {
    this.ending = null;
    this.finished = false;
    this.chord = null;
  }

  /** Where the ending's cadence starts (song ticks) and whether it ends open; null when none is coming */
  get endingAt(): { at: number; open: boolean } | null {
    return this.ending ? { at: this.ending.at, open: this.ending.open } : null;
  }

  /** Finishing (the cadence under way): 'closed' or 'open', else null */
  get finishing(): 'closed' | 'open' | null {
    return this.ending ? (this.ending.open ? 'open' : 'closed') : null;
  }

  /**
   * The ending's beats: the subdominant (ii with Jazz subs in a major key, else IV, iv in minor),
   * the dominant seventh, then the tonic held, as one strike (strummed if it strums) with the bass
   * on its root
   */
  private cadence(seg: Segment, segs: Segment[], now: number, heard: () => HeardNote[], o: HarmonyOptions, followers: Follower[], meter: Meter): boolean {
    const e = this.ending!;
    const key = this.key!;
    const major = triadOn(key, 0) === 'maj';
    const sub: Chord =
      o.subs && major
        ? { root: (key.tonic + 2) % 12, quality: 'min', degree: 1, kind: 'dia', prior: 0 }
        : { root: (key.tonic + 5) % 12, quality: major ? 'maj' : 'min', degree: 3, kind: 'dia', prior: 0 };
    const dom: Chord = { root: (key.tonic + 7) % 12, quality: '7', degree: 4, kind: 'sec', prior: 0 };
    const tonic: Chord = { root: key.tonic, quality: major ? 'maj' : 'min', degree: 0, kind: 'dia', prior: 0 };
    const bar = barTicks(meter);
    let chord: Chord;
    let span: { t: number; end: number };
    let next: number | null;
    let final = false;
    if (seg.t === e.at) {
      chord = sub;
      span = { t: e.at, end: e.open ? e.at + bar : e.dominant };
      next = dom.root;
    } else if (seg.t === e.dominant) {
      chord = dom;
      span = { t: e.dominant, end: e.at + bar };
      next = tonic.root;
    } else if (seg.t === e.final) {
      // ending open: the V (a plain major triad, also in minor) rings out, unresolved
      chord = e.open ? { root: dom.root, quality: 'maj', degree: 4, kind: 'dia', prior: 0 } : tonic;
      span = { t: e.final, end: e.end };
      next = null;
      final = true;
    } else return false;
    this.chord = chord;
    this.log.set(seg.t, chord);
    const played = heard();
    for (const f of followers) {
      // the drums: the cadence's bar ends in a fill (rendered whole on its first beat), then one strike
      if (f.part === 'drums') {
        if (seg.t === e.at) this.playDrums(f, { t: e.at, end: e.at + bar }, now, meter, 'fill');
        else if (final) this.playDrums(f, span, now, meter, e.open ? 'open' : 'final');
        continue;
      }
      // the final chord: one strike held out (the bass on the root), a little louder
      const fo: HarmonyOptions = final ? { ...f.o, rhythm: 0, length: 1, dynamics: 0, bassMove: 0, syncopation: 0, unfold: 0 } : f.o;
      this.play(f, chord, span, segs, now, played, meter, false, { o: fo, next, louder: final ? 10 : 0 });
    }
    return true;
  }

  /** Starting over: the key and the chords heard are forgotten too */
  reset(send: Send): void {
    this.stop(send);
    this.key = null;
    this.keySince = null;
    this.log.clear();
  }

  /** Panic: the synths were reset, nothing to send */
  forget(): void {
    this.voices.clear();
    this.queue = [];
    this.chord = null;
    this.check = null;
    this.lastSound = null;
    this.waiting = 0;
    this.vamp = null;
    this.answeredUpTo = -Infinity;
    this.riffSeen = -Infinity;
    this.answer = null;
    this.answers.clear();
  }

  /** The log is in time order (beats are logged as they come; Start and arrangement switches clear it) */
  private trimLog(before: number): void {
    for (const t of this.log.keys()) {
      if (t >= before) break;
      this.log.delete(t);
    }
  }

  get name(): string {
    return this.chord ? chordName(this.chord) : '';
  }

  // ------------------------------------------------------------------ choosing

  private updateKey(seg: Segment, heard: HeardNote[], o: HarmonyOptions, meter: Meter): void {
    const bar = barTicks(meter);
    // after a move to another key, what came before it is the old key's
    const from = Math.max(seg.t - WINDOW_BARS * bar, this.movedFrom);
    const line: LineNote[] = heard
      .filter((h) => h.s >= from && h.s < seg.t)
      .map((h) => ({ t: h.s - from, d: Math.max(1, Math.min(h.d, seg.t - h.s)), n: h.n, v: h.v }));
    // chords hinted from the window on, up to two bars ahead (known: the sequence plays them), count towards the key
    const hinted = this.hintWeightsFor(from, seg.t + 2 * bar);
    const hintedTones = hinted ? hinted.tones.filter((x) => x > 0).length : 0;
    // a key needs a few notes and at least three pitch classes (or chords hinted with three)
    if ((line.length < 4 || new Set(line.map((n) => n.n % 12)).size < 3) && hintedTones < 3) return;
    // the window's first note opens the line only when nothing was heard before it
    const begins = !heard.some((h) => h.s < from);
    const a = analyse(line, seg.t - from, meter, o.harmony, begins, true, hinted);
    const best = a.keys[0];
    const same = (x: Key, y: Key) => x.tonic === y.tonic && x.mode === y.mode;
    if (!this.key) {
      this.key = best;
      this.keySince = seg.t;
      return;
    }
    if (same(best, this.key)) {
      this.rival = null;
      return;
    }
    const current = a.keys.find((k) => same(k, this.key!));
    // a key heard for a few bars, with a phrase resting on its tonic or a riff coming back to it on the
    // 1s, holds on: the relative major or the fifth's key share most notes, and a phrase resting on
    // the fifth (a half cadence) looks like its key for a bar or two. One that never came to rest
    // (found from a tune's first bar, which often circles the fifth) gives way easily
    const tonic = this.key.tonic;
    // (a downbeat rushed by up to an 8th still starts its bar)
    const onOne = (n: LineNote) => n.t % bar <= 3 || n.t % bar >= bar - PPQ / 2;
    const ones = new Set(line.filter(onOne).map((n) => Math.round(n.t / bar)));
    const onTonic = new Set(line.filter((n) => n.n % 12 === tonic && onOne(n)).map((n) => Math.round(n.t / bar)));
    const cadenced = phraseEndings(line, seg.t - from, meter)[tonic] > 0 || (ones.size >= 2 && onTonic.size * 2 >= ones.size);
    const settled = this.keySince !== null && seg.t - this.keySince >= 4 * bar && cadenced;
    if (current && best.score - current.score < (settled ? 0.1 : 0.04)) {
      this.rival = null;
      return;
    }
    this.rival = this.rival && same(this.rival.key, best) ? { key: best, count: this.rival.count + 1 } : { key: best, count: 1 };
    if (this.rival.count >= 2) {
      this.key = best;
      this.keySince = seg.t;
      this.rival = null;
    }
  }

  /** What the hints between `from` and `to` (song ticks) add to the key analysis */
  private hintWeightsFor(from: number, to: number): HintWeights | undefined {
    const spans = this.hints.map((h) => ({ t: Math.max(from, h.t), end: Math.min(to, h.end) })).filter((x) => x.end > x.t);
    if (!spans.length) return undefined;
    return hintWeights(spans, this.hints.filter((h) => Math.min(to, h.end) > Math.max(from, h.t)).map((h) => h.hint));
  }

  /** The hint for a beat (the one covering most of it), else null */
  private hintAt(seg: { t: number; end: number }): SegmentHint | null {
    return this.hints.length ? hintsPerSegment([seg], this.hints)[0] : null;
  }

  /**
   * Playing in another key (C minor → A minor, C major): checked on every beat, so the chords follow
   * within a bar or two instead of waiting for the new key to fill the 8-bar window. It takes two
   * or more notes outside the key, each on a beat, a beat long or played twice (a slide, a blue note
   * or a passing note is one; chromatic neighbours don't count), and one key holding every note
   * since the bar the first of them came in (at least a bar back, at most two: a line mixing both
   * thirds, as blues does, has none), found on two beats running; one on the same tonic is
   * preferred when it is close. Coming back (an excursion of a bar or two) goes as quickly: for 8
   * bars after a move, once the notes since the last one outside the key it left (three or more,
   * over half a bar) fit it again, that key returns with all it had heard. The relative major and the fifth's key bring no notes outside the key: the bar
   * checks of `updateKey()` decide those
   */
  private newKey(seg: Segment, heard: HeardNote[], o: HarmonyOptions, meter: Meter): boolean {
    if (!this.key) return false;
    const bar = barTicks(meter);
    const scale = keyTones(this.key);
    if (this.left && seg.t - this.left.at > WINDOW_BARS * bar) this.left = null;
    // a chromatic neighbour or passing note (a half step from the notes either side: G Ab G, C C# D) only decorates
    const line0 = heard.filter((h) => h.s < seg.t).sort((a, b) => a.s - b.s);
    const decorates = (i: number) =>
      i > 0 && i < line0.length - 1 && Math.abs(line0[i].n - line0[i - 1].n) === 1 && Math.abs(line0[i + 1].n - line0[i].n) === 1;
    const window = line0.filter((h) => h.s >= seg.t - 2 * bar);
    const recent = line0.filter((h, i) => h.s >= seg.t - 2 * bar && !decorates(i));
    const len = (h: HeardNote) => Math.min(h.d, seg.t - h.s);
    const stressed = (h: HeardNote) => h.s % PPQ <= 3 || h.s % PPQ >= PPQ - 3 || len(h) >= PPQ - 2;
    const outside = recent.filter((h) => !scale.includes(h.n % 12));
    const strong = new Set(outside.filter((h) => stressed(h) || outside.some((x) => x !== h && x.n % 12 === h.n % 12)).map((h) => h.n % 12));
    if (strong.size < 2) return (this.moved = null), false;
    const same = (x: Key, y: Key) => x.tonic === y.tonic && x.mode === y.mode;
    let best: Key | undefined;
    let from = 0;
    // back to the key it left: the notes since the last one outside it (three or more, over half a bar) fit it again
    if (this.left) {
      const home = keyTones(this.left.key);
      let i = recent.length;
      while (i > 0 && home.includes(recent[i - 1].n % 12)) i--;
      const since = recent.slice(i);
      if (since.length >= 3 && seg.t - since[0].s >= bar / 2) best = this.left.key;
    }
    // from the bar the first of them came in, or from that note when the old key's notes came before it in its bar
    const first = Math.min(...outside.map((h) => h.s));
    for (const start of best ? [] : [first - (first % bar), first]) {
      from = Math.min(seg.t - bar, start);
      const line: LineNote[] = window
        .filter((h) => h.s >= from)
        .map((h) => ({ t: h.s - from, d: Math.max(1, len(h)), n: h.n, v: h.v }));
      if (line.length < 4 || new Set(line.map((n) => n.n % 12)).size < 3) break;
      const held = recent.filter((h) => h.s >= from);
      const fitting = analyse(line, seg.t - from, meter, o.harmony, false, true).keys.filter((k) => {
        const tones = keyTones(k);
        return held.every((h) => tones.includes(h.n % 12));
      });
      // a bar or two says little about which note is home: one close behind on the same tonic as
      // before wins (C major → C minor, or blues licks over C, rather than E♭ major)
      const home = fitting.find((k) => k.tonic === this.key!.tonic);
      best = home && fitting[0].score - home.score < 0.06 ? home : fitting[0];
      if (best) break;
    }
    if (!best || same(best, this.key)) return (this.moved = null), false;
    this.moved = this.moved && same(this.moved.key, best) ? { key: best, count: this.moved.count + 1 } : { key: best, count: 1 };
    if (this.moved.count < 2) return false;
    const back = this.left && same(best, this.left.key) ? this.left : null;
    // moving on from a key it only moved to keeps the way home
    this.left = back ? null : this.left ?? { key: this.key, at: seg.t, since: this.keySince, from: this.movedFrom };
    this.key = best;
    this.keySince = back ? back.since : seg.t;
    this.movedFrom = back ? back.from : from;
    this.rival = null;
    this.moved = null;
    return true;
  }

  /**
   * The line's pitch classes for a beat, as far as they can be known now; `until` (the notes to
   * come are known): weighed on to there, without the echoes of earlier bars
   */
  private weights(seg: Segment, now: number, heard: HeardNote[], meter: Meter, onBeat: boolean, until = 0): number[] {
    const w = new Array(12).fill(0);
    const bar = barTicks(meter);
    const add = (h: HeardNote, from: number, to: number, k: number) => {
      const o = Math.min(to, h.s + h.d) - Math.max(from, h.s);
      if (o > 0) w[h.n % 12] += (Math.max(o, PPQ / 4) / PPQ) * k * (0.6 + 0.4 * (h.v / 127));
    };
    for (const h of heard) {
      // held now: it sounds into the beat (a note known to come: as long as it is)
      if (h.held || h.s + h.d > seg.t) add(h.held ? { ...h, d: Math.max(h.d, seg.end - h.s) } : h, seg.t, seg.end, 1);
      // what led into the beat
      else if (h.s >= seg.t - PPQ / 2 && h.s < seg.t) w[h.n % 12] += 0.4;
      // played on the beat (listening again an 8th after it), by its length: a 16th counts half, an 8th or more fully
      if (onBeat && h.s >= seg.t - 3 && h.s <= now) w[h.n % 12] += 2 * Math.min(1, (h.held ? now - h.s : h.d) / (PPQ / 2));
      // known to come: what plays after the beat up to the half bar or the bar's end counts too, and
      // what was played before needn't stand in for it
      if (until > 0) {
        if (until > seg.end) add(h, seg.end, until, 0.6);
        continue;
      }
      // what was played here 1, 2, 4 and 8 bars ago (riffs and phrases repeat)
      [1, 2, 4, 8].forEach((bars, i) => add(h, seg.t - bars * bar, seg.end - bars * bar, [0.5, 0.3, 0.3, 0.4][i]));
    }
    // a note outside the key counts half, unless held a beat or more or played again within the bar:
    // a passing or approach note doesn't take the chord along, a note that stays does
    if (this.key) {
      const scale = keyTones(this.key);
      for (let pc = 0; pc < 12; pc++) {
        if (!w[pc] || scale.includes(pc)) continue;
        const recent = heard.filter((h) => h.n % 12 === pc && h.s >= seg.t - bar && h.s <= now);
        const stays = recent.length >= 2 || recent.some((h) => (h.held ? now - h.s : h.d) >= PPQ);
        if (!stays) w[pc] *= 0.5;
      }
    }
    return w;
  }

  private scores(seg: Segment, w: number[], o: HarmonyOptions, meter: Meter, waiting = false, prev = this.chord, extra: Chord[] = []): { chord: Chord; score: number }[] {
    const key = this.key!;
    const h = Math.max(0, Math.min(1, o.harmony));
    const len = (seg.end - seg.t) / PPQ;
    return [...vocabulary(key, h, !!o.blues, !!o.subs), ...extra].map((c) => {
      const calm = calmOf(o);
      let x = liveFit(w, c, key) + 0.25 * c.prior * len;
      if (prev) {
        const same = prev.root === c.root && prev.quality === c.quality;
        x += same ? 0.15 + 0.5 * calm : transition(prev, c, key, h, !!o.subs) - changeCost(seg, o.changes) + (seg.beat === 0 ? 0.25 * (1 - h) : 0);
      } else if (c.root === key.tonic && c.degree === 0) x += 0.5;
      // a chord from outside the key (a secondary dominant, borrowed) needs clearer reasons live;
      // the dominant of a minor key is its own (harmonic minor), not from outside
      if ((c.kind === 'sec' && !isMinorDominant(c, key)) || c.kind === 'bor' || c.kind === 'out') x -= 0.25 + 0.4 * calm;
      // sus and fourths are the modal end's colour: towards the circle of fifths they need reasons too
      else if (c.kind === 'mod') x -= (0.25 + 0.4 * calm) * (1 - h);
      if (o.seed) x += (hashRoll(o.seed, seg.bar, c.root, QUALITY_INDEX[c.quality]) - 0.5) * 1.2 * len;
      x += freeNoise(o, seg, c) * len;
      // the form: what was played here 4 and 8 bars ago, as far as the line repeats what it played
      // then (a riff, a loop, a rest), and only to bring a change back (staying has its own bonus).
      // The log is what these scores chose: counted for any line, a chord held for 8 bars (over a
      // pedal note or a rest) or a two-bar swing it fell into won every beat after and the chords
      // stopped following the line
      const stays = !!prev && prev.root === c.root && prev.quality === c.quality;
      if (!stays)
        for (const [bars, k] of [[4, 0.3], [8, 0.5]]) {
          const then = this.log.get(seg.t - bars * barTicks(meter));
          if (then && then.root === c.root && then.quality === c.quality) x += k * this.repeats[bars];
        }
      if (waiting) x += this.waitScore(seg, c, len);
      return { chord: c, score: x };
    });
  }

  /**
   * How far the combo waits for the line at this beat: 0 while it plays (a note held, or one
   * sounding within the last WAIT_AFTER bars, its loop and sequence too), growing after that much rest.
   * Notes known to come (a take read ahead) within the bar end the wait
   */
  private waitOf(seg: Segment, played: HeardNote[], coming: HeardNote[] | null, meter: Meter, o: HarmonyOptions): number {
    const bar = barTicks(meter);
    for (const h of played) {
      const end = h.held ? seg.t : h.s + h.d;
      if (this.lastSound === null || end > this.lastSound) this.lastSound = end;
    }
    // When you rest: Play on (lastSound is kept, so switching Wait on mid-rest waits at once)
    if (o.wait === false) return 0;
    const grow = (bars: number, after: number) => (bars < after ? 0 : Math.min(1, 0.65 + (0.35 * (bars - after)) / WAIT_GROW));
    const repeat = this.repeatBars(seg, played, coming, bar);
    const waitRepeat = grow(repeat, REPEAT_AFTER);
    if (coming?.some((h) => h.s < seg.t + bar)) return waitRepeat;
    if (this.lastSound === null) return 0;
    return Math.max(waitRepeat, grow((seg.t - this.lastSound) / bar, WAIT_AFTER));
  }

  /**
   * How long (bars, up to this beat) the line has been playing one note over and over (octaves
   * too, at least REPEAT_NOTES times): a lead marking time, the combo waits for more as if it
   * rested. 0 when its latest notes aren't that, or notes known to come (a take read ahead)
   * within the bar leave the note
   */
  private repeatBars(seg: Segment, played: HeardNote[], coming: HeardNote[] | null, bar: number): number {
    const notes = played.filter((h) => h.s <= seg.t).sort((a, b) => b.s - a.s);
    if (!notes.length) return 0;
    const pc = notes[0].n % 12;
    if (coming?.some((h) => h.s < seg.t + bar && h.n % 12 !== pc)) return 0;
    // the note has to go on: the latest one sounding still or within a beat
    const last = notes[0].held ? seg.t : notes[0].s + notes[0].d;
    if (seg.t - last > PPQ) return 0;
    let from = notes[0].s;
    let count = 0;
    for (const h of notes) {
      if (h.n % 12 !== pc) break;
      from = h.s;
      count++;
    }
    return count >= REPEAT_NOTES ? (seg.t - from) / bar : 0;
  }

  /**
   * Waiting: once in a while (a 2-bar stretch in three, about, when fully waiting) another chord
   * than the vamp's, decided per bar, and at a 4-bar phrase's end now and then the dominant, a
   * turnaround handing back to the lead
   */
  private waitScore(seg: Segment, c: Chord, len: number): number {
    const w = this.waiting;
    if (!w || !this.key) return 0;
    let x = 0;
    if (roll(this.waitSalt, seg.bar >> 1, 1) < 0.5 * w) x += (roll(this.waitSalt, seg.bar, 2, c.root * 16 + QUALITY_INDEX[c.quality]) - 0.5) * 2.6 * w * len;
    const dominant = c.root === (this.key.tonic + 7) % 12 && (c.quality === 'maj' || c.quality === '7');
    if (dominant && seg.bar % 4 === 3 && seg.beat >= seg.beats / 2 && roll(this.waitSalt, seg.bar, 3) < 0.7 * w) x += 1.6 * w;
    return x;
  }

  private decide(seg: Segment, segs: Segment[], now: number, played: HeardNote[], coming: HeardNote[] | null, o: HarmonyOptions, followers: Follower[], meter: Meter): boolean {
    const keyBefore = this.key;
    // the notes to come known: the beat is weighed as if listened to after it (and isn't checked again)
    const heard = coming ? [...played, ...coming] : played;
    if (!this.newKey(seg, played, o, meter) && (seg.beat === 0 || !this.key)) this.updateKey(seg, played, o, meter);
    // no key yet: the coming bar may tell it (the chords come in with the line's first bar)
    if (!this.key && coming) this.updateKey({ ...seg, t: seg.t + barTicks(meter) }, heard, o, meter);
    if (!this.key) {
      // the drums don't wait for a key or the line's first notes: they play from the 1 (or the next beat, just switched on)
      for (const f of followers)
        if (f.part === 'drums' && (seg.beat === 0 || !this.voices.has(f.id))) this.play(f, NO_CHORD, { t: seg.t, end: segs[segs.length - 1].end }, segs, now, heard, meter, false);
      return false;
    }
    const waited = this.waiting;
    this.waiting = this.waitOf(seg, played, coming, meter, o);
    if (this.waiting && !waited) this.waitSalt = (o.seed * 7919 + Math.round(this.lastSound ?? 0)) | 0;
    // the line is back: what plays now goes on as it did before the wait
    const back = waited > 0 && !this.waiting;
    const until = seg.beats % 2 === 0 && seg.beat < seg.beats / 2 ? segs[seg.beats / 2].t : segs[segs.length - 1].end;
    const w = coming ? this.weights(seg, seg.t + LISTEN, heard, meter, true, until) : this.weights(seg, now, heard, meter, false);
    // waiting: the vamp goes on from its own last chord and is what's logged (the form, a loop kept
    // from it); what's played may stray from it
    // a hinted chord the key's choices lack (Bm, E or Esus4 in A minor) is scored too, so the beats
    // after the one it comes in on can stay on it
    const hintNow = this.hintAt(seg);
    const extra = hintNow && !vocabulary(this.key, Math.max(0, Math.min(1, o.harmony)), !!o.blues, !!o.subs).some((c) => fitsHint(c, hintNow.hint)) ? [chordForHint(hintNow.hint, this.key)] : [];
    this.formAt(seg, now, played, meter);
    const ranked = this.scores(seg, w, o, meter, false, this.waiting && waited ? this.vamp : this.chord, extra).sort((a, b) => b.score - a.score);
    // a hint coming in on this beat: the best chord that fits it (its own when none of the key's
    // choices does); further on in a hint its chords are liked, and on the beat before the next
    // one chords leading into it, so passing and approach chords come in as Chord changes allows
    const sh = hintNow;
    const key = this.key;
    const len = (seg.end - seg.t) / PPQ;
    const nextHint = this.hintAt({ t: seg.end, end: seg.end + (seg.end - seg.t) });
    const target = nextHint?.starts ? chordForHint(nextHint.hint, key) : null;
    const h = Math.max(0, Math.min(1, o.harmony));
    const lean = (list: { chord: Chord; score: number }[]) => {
      if (!sh && !target) return list;
      return list
        .map((r) => {
          let x = r.score;
          if (sh && !sh.starts && fitsHint(r.chord, sh.hint)) x += hintLean(o.changes, len);
          if (target) x += 0.8 * transition(r.chord, target, key, h, !!o.subs);
          return { chord: r.chord, score: x };
        })
        .sort((a, b) => b.score - a.score);
    };
    // (a chord fitting the hint takes the tones it wrote along)
    const pick = (list: { chord: Chord; score: number }[]) =>
      withAdds(sh?.starts ? (list.find((r) => fitsHint(r.chord, sh.hint))?.chord ?? chordForHint(sh.hint, key)) : lean(list)[0].chord, sh?.hint);
    const vamp = pick(ranked);
    this.vamp = vamp;
    const best = this.waiting ? pick(this.scores(seg, w, o, meter, true, this.chord, extra).sort((a, b) => b.score - a.score)) : vamp;
    const prev = this.chord;
    const same = prev && prev.root === best.root && prev.quality === best.quality;
    this.log.set(seg.t, this.waiting ? vamp : same ? prev! : best);
    this.trimLog(seg.t - LOG_BARS * barTicks(meter));
    // a hinted beat isn't corrected after it: the hint says what it is
    this.check = coming || sh ? null : { seg, at: seg.t + LISTEN, early: now < seg.t, before: prev };
    const barEnd = segs[segs.length - 1].end;
    if (same && seg.beat !== 0 && !back) {
      // the chord goes on; a follower without a voice (just switched on, or its zone replaced by undo) comes in now
      for (const f of followers) if (!this.voices.has(f.id)) this.play(f, prev!, { t: seg.t, end: barEnd }, segs, now, heard, meter, false);
      return this.key !== keyBefore;
    }
    this.chord = same ? prev : best;
    for (const f of followers) this.play(f, this.chord!, { t: seg.t, end: barEnd }, segs, now, heard, meter, !!same);
    return !same || this.key !== keyBefore;
  }

  /** How far the line repeats itself 4 and 8 bars back, up to this beat (for the form in `scores()`) */
  private formAt(seg: Segment, now: number, heard: HeardNote[], meter: Meter): void {
    const bar = barTicks(meter);
    const end = Math.min(seg.t, now + 1);
    // the line is heard HEARD_BARS back from now: past the beat (correcting it) both windows are as much shorter
    const span = bar - Math.max(0, now + 1 - end);
    for (const bars of [4, 8]) this.repeats[bars] = lineRepeats(heard, end, span, bars * bar);
  }

  /**
   * Just after the beat: the note played on it decides between the guess and a better chord. A beat
   * decided an 8th before it (pushes, a syncopated bass) was guessed without its note: it is decided
   * again as on the beat, from the chord before it, and the better chord comes in late when it is
   * better by a little; one decided on the beat only changes for a real clash and a clear margin
   */
  private correct(check: { seg: Segment; early: boolean; before: Chord | null }, now: number, heard: HeardNote[], o: HarmonyOptions, followers: Follower[], meter: Meter): boolean {
    if (!this.key || !this.chord) return false;
    const seg = check.seg;
    const w = this.weights(seg, now, heard, meter, true);
    this.formAt(seg, now, heard, meter);
    const ranked = this.scores(seg, w, o, meter, false, check.early ? check.before : this.chord).sort((a, b) => b.score - a.score);
    const cur = this.chord;
    const best = ranked[0];
    if (best.chord.root === cur.root && best.chord.quality === cur.quality) return false;
    const mine = ranked.find((r) => r.chord.root === cur.root && r.chord.quality === cur.quality);
    if (check.early) {
      if (mine && best.score - mine.score < EARLY_MARGIN + 0.4 * calmOf(o)) return false;
    } else {
      // only when the guess really clashes with a note held on the beat, or two notes struck together on it
      // (a double stop, a chord) both miss it; and the better chord is clearly better
      const struck = this.struckOn(seg, now, heard);
      const missed = struck.length >= 2 && !struck.some((pc) => chordTones(cur).includes(pc)) && struck.every((pc) => chordTones(best.chord).includes(pc));
      if ((!missed && clashOf(w, cur, this.key) < 1.5) || (mine && best.score - mine.score < 1.2 + 0.8 * calmOf(o))) return false;
    }
    this.chord = best.chord;
    this.vamp = best.chord;
    this.log.set(seg.t, best.chord);
    const segs = barSegments(seg.bar, meter);
    for (const f of followers) this.play(f, best.chord, { t: seg.t, end: segs[segs.length - 1].end }, segs, now, heard, meter, false);
    return true;
  }

  /** The pitch classes struck together on the beat (within a few ticks of each other) */
  private struckOn(seg: Segment, now: number, heard: HeardNote[]): number[] {
    const on = heard.filter((h) => h.s >= seg.t - 3 && h.s <= now).sort((a, b) => a.s - b.s);
    if (!on.length) return [];
    return [...new Set(on.filter((h) => h.s - on[0].s <= 3).map((h) => h.n % 12))];
  }

  // ------------------------------------------------------------------ playing

  private play(
    f: Follower,
    chord: Chord,
    span: { t: number; end: number },
    segs: Segment[],
    now: number,
    heard: HeardNote[],
    meter: Meter,
    continuing: boolean,
    as: { o?: HarmonyOptions; next?: number | null; louder?: number } = {}
  ): void {
    if (f.part === 'drums') {
      this.playDrums(f, span, now, meter);
      return;
    }
    const v = this.voiceOf(f);
    const bar = segs[0].bar;
    const w = this.waiting;
    const o = as.o ?? (w ? this.looser(f, bar) : f.o);
    const style = styleOf(o);
    // a chord coming in late (a correction): what it would have played up to now comes in now
    const fromNow = (ns: LineNote[]) => ns.map((n) => (n.t < now ? { ...n, t: now, d: n.d - (now - n.t) } : n)).filter((n) => n.d >= 3);
    let notes: LineNote[];
    if (f.part === 'bass') {
      // the next chord isn't known yet: a moving bass leads back to this one's root
      const line = bassLine(chord, span, this.key!, as.next ?? null, v.lastBass, o, style, meter, 0);
      v.lastBass = line.last;
      notes = fromNow(line.notes);
    } else {
      const sounding = heard.filter((h) => h.held || (h.s < span.end && h.s + h.d > span.t)).map((h) => h.n);
      const recent: LineNote[] = heard.map((h) => ({ t: h.s, d: h.d, n: h.n, v: h.v }));
      // waiting: now and then the same chord voiced anew on a bar's 1
      const revoice = w > 0 && span.t === segs[0].t && roll(this.waitSalt, bar, 4) < 0.8 * w;
      const voicing = continuing && v.voicing && !revoice ? v.voicing : voiceChord(chord, this.key!, o, sounding, v.voicing, rangeFor(recent, o));
      v.voicing = voicing;
      notes = fromNow(spanNotes(chord, voicing, span, segs, style, o, meter, 0, !continuing));
    }
    if (as.louder) notes = notes.map((n) => ({ ...n, v: Math.min(127, n.v + as.louder!) }));
    if (w && !as.o) notes = this.thinned(f, notes, span, segs, bar, meter, style, o.seed, !continuing);
    // kept for the drums (rendered after the chords and bass, same span)
    if (!this.rendered || this.rendered.t !== span.t || this.rendered.end !== span.end) this.rendered = { t: span.t, end: span.end };
    const part = f.part === 'bass' ? 'bass' : 'chords';
    this.rendered[part] = [...(this.rendered[part] ?? []), ...notes];
    if (!notes.length) return;
    const first = Math.min(...notes.map((n) => n.t));
    // the sustain pedal as worked over these notes; switched off (or nothing to pedal): it lifts
    let pedal = f.part === 'chords' ? spanPedal(notes, span, o.sustain ?? 0, meter) : [];
    if (!pedal.length && v.pedal) pedal = [{ t: first - 0.5, down: false }];
    // a lick taken up plays over this span: the bass leaves it the room, the chords keep their first hit, the pedal is up
    const under = v.licks.filter((l) => l.to > span.t && l.from < span.end);
    if (under.length) {
      const inLick = (t: number) => under.some((l) => t >= l.from - 0.5 && t < l.to);
      pedal = pedal.filter((c) => !inLick(c.t));
      for (const l of under) if (l.from >= first) pedal.push({ t: l.from - 0.5, down: false });
      pedal.sort((a, b) => a.t - b.t);
    }
    if (!continuing || style !== 0 || f.part !== 'chords') v.spanFirst = first;
    if (continuing && style === 0 && f.part === 'chords') {
      // a held chord going on into the next bar: its notes keep sounding, held to the new end
      const keep = new Set(notes.filter((n) => n.t === first && v!.sounding.has(n.n)).map((n) => n.n));
      this.queue = this.queue.filter((e) => !(e.f === f.id && v!.spanTokens.has(e.token) && !e.on && keep.has(e.n)));
      // and the pedal stays down over the bar line: the old span's lift goes, the new one's comes later
      this.queue = this.queue.filter((e) => !(e.f === f.id && e.n === PEDAL && e.at >= first - 1));
      for (const n of notes) {
        if (n.t === first && keep.has(n.n)) this.queue.push({ at: n.t + n.d, on: false, n: n.n, v: 0, f: f.id, token: v.sounding.get(n.n)! });
        else this.schedule(f.id, v, n);
      }
      for (const c of pedal) if (c.t >= first + 0.5) this.schedulePedal(f.id, v, c);
      return;
    }
    // the chord before stops where this one comes in: its notes still queued from the change on go
    // (a figure's note on the beat would sound for a moment before a rolled or loosened first note cut it)
    const cut = Math.min(first, Math.max(span.t, now));
    this.queue = this.queue.filter((e) => !(e.f === f.id && v!.spanTokens.has(e.token) && e.at >= cut));
    for (const [n, token] of v.sounding) if (v.spanTokens.has(token)) this.queue.push({ at: first, on: false, n, v: 0, f: f.id, token });
    // its notes still to come before then (a strum's later voices, a push) end there too, or they'd hang
    for (const e of [...this.queue]) if (e.on && e.n !== PEDAL && e.f === f.id && v.spanTokens.has(e.token)) this.queue.push({ at: Math.max(first, e.at + 1), on: false, n: e.n, v: 0, f: f.id, token: e.token });
    v.spanTokens.clear();
    for (const n of notes) this.schedule(f.id, v, n);
    for (const c of pedal) this.schedulePedal(f.id, v, c);
  }

  /**
   * A drums zone's span (drums.ts): its kick on the bass's notes of the same span, the hats leaning into
   * the chords'; waiting and the ending are the engine's (`quiet`, `ending`). Hits from the span on that
   * were queued before go (a chord change renders the rest of the bar again: the same hits, the kick
   * following the new bass); hits sounding keep their note-offs
   */
  private playDrums(f: Follower, span: { t: number; end: number }, now: number, meter: Meter, ending?: DrumCtx['ending']): void {
    if (!f.drums) return;
    const v = this.voiceOf(f);
    const r = this.rendered && this.rendered.t === span.t && this.rendered.end === span.end ? this.rendered : null;
    const hits = drumsOf(span, { ...f.drums, quiet: this.waiting, salt: this.waitSalt }, { meter, bass: r?.bass, chords: r?.chords, ending });
    const cut = Math.max(span.t, now);
    const dropped = new Set(this.queue.filter((e) => e.f === f.id && e.on && e.at >= cut - 0.01).map((e) => e.token));
    this.queue = this.queue.filter((e) => !dropped.has(e.token));
    // (the drums don't use span tokens: they'd only grow)
    v.spanTokens.clear();
    // (from where the queue was cleared: an earlier hit was played already)
    for (const h of hits) if (h.t >= cut - 0.01) this.schedule(f.id, v, { t: h.t, d: h.d, n: h.s, v: h.v });
    v.spanTokens.clear();
  }

  /**
   * A follower's settings for a bar while waiting: other lengths, accents, roll and colour each
   * bar (within reach of its own), the bass moving a little more or less
   */
  private looser(f: Follower, bar: number): HarmonyOptions {
    const w = this.waiting;
    const o = f.o;
    const k = f.part === 'bass' ? 20 : 10;
    const r = (i: number) => (roll(this.waitSalt, bar, k + i) - 0.5) * 2 * w;
    const c01 = (x: number) => Math.max(0, Math.min(1, x));
    if (f.part === 'bass') return { ...o, bassMove: c01((o.bassMove ?? 0) + 0.6 * r(0)), length: c01((o.length ?? 0.5) + 0.45 * r(1)), syncopation: c01((o.syncopation ?? 0) + 0.45 * r(2)), vary: c01((o.vary ?? 0) + 0.5 * w) };
    return {
      ...o,
      length: c01((o.length ?? 0.5) + 0.65 * r(0)),
      dynamics: c01((o.dynamics ?? 0) + 0.6 * r(1)),
      unfold: c01((o.unfold ?? 0) + 0.5 * Math.abs(r(2))),
      colour: c01(o.colour + 0.45 * r(3)),
      register: (o.register ?? 0) + Math.round(4 * r(5)),
      accents: Math.max(-1, Math.min(1, (o.accents ?? 0) + 0.65 * r(4))),
      vary: c01((o.vary ?? 0) + 0.7 * w)
    };
  }

  /**
   * Waiting: the chords play softer and leave hits out (never the chord's first, so a change is
   * heard), now and then a bar's second half laid back; the bass keeps time, a little softer
   */
  private thinned(f: Follower, notes: LineNote[], span: { t: number; end: number }, segs: Segment[], bar: number, meter: Meter, style: number, seed: number, enters = true): LineNote[] {
    const w = this.waiting;
    const soft = (n: LineNote, k: number) => ({ ...n, v: Math.max(30, Math.round(n.v * (1 - k * w))) });
    if (f.part === 'bass') {
      // the bass keeps time on the chord's first note, the others now and then left out
      const first = Math.min(...notes.map((n) => n.t));
      return notes.filter((n, i) => n.t === first || roll(this.waitSalt, bar, 7, i) >= 0.25 * w).map((n) => soft(n, 0.2));
    }
    // held pads: only softer
    if (style === 0) return notes.map((n) => soft(n, 0.35));
    // each note belongs to the rhythm's hit it came with (a rolled or strummed voice a few ticks
    // after it, a tension tone coming in later with the build-up): a hit left out goes whole
    const hits = hitsOf(style, span, meter, segs, seed, enters).map((h) => span.t + h.t);
    const hitOf = (n: LineNote) => {
      let i = 0;
      while (i + 1 < hits.length && hits[i + 1] <= n.t + 0.5) i++;
      return i;
    };
    const barLen = barTicks(meter);
    const half = span.t - (span.t % barLen) + barLen / 2;
    const layBack = roll(this.waitSalt, bar, 5) < 0.45 * w;
    return notes
      .filter((n) => {
        const i = hitOf(n);
        // the chord's first hit always sounds: a change is heard
        if (i === 0) return true;
        if (layBack && hits[i] >= half) return false;
        return roll(this.waitSalt, bar, 6, i) >= 0.6 * w;
      })
      .map((n) => soft(n, 0.35));
  }

  private voiceOf(f: Follower): Voice {
    let v = this.voices.get(f.id);
    if (!v) {
      v = { out: f.out, bass: f.part === 'bass', voicing: null, lastBass: null, sounding: new Map(), spanTokens: new Set(), pedal: false, spanFirst: -Infinity, licks: [], lickTokens: new Set(), riffUntil: -Infinity, ownAt: -Infinity, ownV: 80, hitAt: -Infinity, lickCount: new Map() };
      this.voices.set(f.id, v);
    }
    return v;
  }

  // ------------------------------------------------------------------ licks taken up

  /**
   * On each beat: a riff the line plays again (checked on a bar's 1) is joined by the followers whose
   * roll says so, from now on for one more round; else a phrase the line just closed with a rest is
   * answered by one of them, a whole number of bars later (licks.ts)
   */
  private takeUp(seg: Segment | null, now: number, played: HeardNote[], followers: Follower[], meter: Meter): void {
    const takers = followers.filter((f) => (f.o.licks ?? 0) > 0);
    if (!takers.length || !this.key || this.finished || this.ending) return;
    const bar = barTicks(meter);
    if (seg?.beat === 0) {
      for (const period of [bar, 2 * bar]) {
        // a downbeat played a little early belongs to its round; a bass doubles a riff, the chords
        // play along with a rhythm that came back (the pitches may change)
        const riff = riffOf(played, now - EARLY_RIFF, period);
        const beat = riffOf(played, now - EARLY_RIFF, period, true);
        if (!riff && !(beat && takers.some((f) => f.part === 'chords'))) continue;
        this.riffSeen = now + period;
        followers.forEach((f, i) => {
          const figure = f.part === 'bass' ? riff : beat;
          if (!takers.includes(f) || !figure) return;
          // (the rhythm's roll leaves the pitches out: a figure played with other notes rolls the same)
          const hash = lickHash(f.part === 'bass' ? figure : figure.map((x) => ({ ...x, n: 0 })), bar, 0);
          const v = this.voiceOf(f);
          // once joined it stays with the riff while it goes on
          const joined = v.riffUntil >= now - PPQ;
          if (!joined && lickRoll(hash, 1 + i) >= riffChance(f.o.licks ?? 0)) return;
          const from = Math.max(now, v.riffUntil);
          // (an early note of this round, already past, comes in now)
          const next = figure.map((x) => ({ ...x, t: Math.max(now, x.t + period) }));
          this.lick(f, next, now, bar, from);
          v.riffUntil = now + period;
        });
        break;
      }
    }
    // one answer at a time (the one under way keeps its yield)
    if (now < this.riffSeen || this.answer) return;
    const ph = phraseBefore(played, now, bar, this.answeredUpTo);
    if (!ph) return;
    this.answeredUpTo = ph.end;
    const hash = lickHash(ph.notes, bar, 0);
    const cands = followers.filter((f, i) => takers.includes(f) && lickRoll(hash, 10 + i) < answerChance(f.o.licks ?? 0));
    if (!cands.length) return;
    const f = cands[Math.min(cands.length - 1, Math.floor(lickRoll(hash, 50) * cands.length))];
    // a 16th's room at least: the line coming back on the beat (a little late) is heard before the answer starts
    const shift = answerShift(ph.start, ph.end, now + PPQ / 4, bar);
    const id = ++this.answerId;
    this.answers.set(id, { src: this.chordAt(ph.start), move: null });
    if (this.answers.size > 16) this.answers.delete(this.answers.keys().next().value!);
    const taken = this.lick(f, ph.notes.map((x) => ({ ...x, t: x.t + shift })), now, bar, now, id);
    if (taken) this.answer = { f: f.id, since: now, ...taken };
  }

  /** The line plays again while an answer is under way: the answer's notes still to come go, its follower plays on as before */
  private yieldAnswer(pos: number, heard: () => HeardNote[]): void {
    const a = this.answer!;
    const v = this.voices.get(a.f);
    const lick = v?.licks.find((l) => l === a.span);
    if (!v || !lick || pos >= lick.to) {
      this.answer = null;
      return;
    }
    if (!heard().some((h) => h.s >= a.since && h.s <= pos)) return;
    this.queue = this.queue.filter((e) => !(e.on && a.tokens.has(e.token)));
    lick.to = Math.max(lick.from, pos);
    this.answer = null;
  }

  /** A lick (song ticks) played by a follower in its register, quantized; what it plays there makes room. Its tokens, or null when nothing came of it */
  private lick(f: Follower, notes: LickNote[], now: number, bar: number, after = now, answer = 0): { span: { from: number; to: number }; tokens: Set<number> } | null {
    const bass = f.part === 'bass';
    let line = oneLine(notes, bass);
    // a bass in its register (the whole lick, then only what is still to come: a riff's two bars stay in one octave)
    if (bass) line = toRegister(line, LICK_BASS.centre, LICK_BASS.low, LICK_BASS.high);
    line = oneVoice(line).filter((x) => x.t >= Math.max(now, after) - 0.5);
    // a bass's fill a little under the line; the chords answer with the phrase's rhythm (`chordHits()`)
    if (bass) line = softened(line);
    else line = chordHits(line, bar, !!answer);
    const mean = line.reduce((a, x) => a + x.v, 0) / Math.max(1, line.length);
    if (line.length < 2) return null;
    const v = this.voiceOf(f);
    const from = line[0].t;
    const to = Math.max(...line.map((x) => x.t + x.d));
    v.licks = v.licks.filter((l) => l.to > now - PPQ * 8);
    const lickSpan = { from, to };
    v.licks.push(lickSpan);
    // what it was going to play there makes room as it comes (`underLick()` in fire(), so an answer
    // yielding gives it back): the bass's notes, the chords' after their first hit, the pedal lifts
    if (!bass) this.queue.push({ at: from - 0.5, on: false, n: PEDAL, v: 0, f: f.id, token: ++this.token });
    const tokens = new Set<number>();
    const lq = ++this.lickSerial;
    for (const x of line) {
      const token = ++this.token;
      v.lickTokens.add(token);
      tokens.add(token);
      if (!bass) {
        // its notes are the chord's as it comes, their note-offs queued then
        this.queue.push({ at: x.t, on: true, n: 0, v: x.v, f: f.id, token, lq, rel: Math.round((x.v - mean) / 2), hit: x.d });
        continue;
      }
      this.queue.push({ at: x.t, on: true, n: x.n, v: x.v, f: f.id, token, lq, ...(answer ? { lk: answer, st: isStrong(x.t, x.d) } : {}) });
      this.queue.push({ at: x.t + x.d, on: false, n: x.n, v: 0, f: f.id, token });
    }
    return { span: lickSpan, tokens };
  }

  /** The chord played on the beat at or before `t` (the log), null when none was */
  private chordAt(t: number): Chord | null {
    let found: Chord | null = null;
    for (const [at, c] of this.log) {
      if (at > t) break;
      found = c;
    }
    return found;
  }

  /**
   * An answer's note as it comes: moved with the chords since its call (the first note decides the
   * move for the whole answer, so it keeps its shape), then fitted to the chord sounding; its note-off
   * follows it
   */
  private fitAnswer(e: Event, due: Event[]): void {
    const a = this.answers.get(e.lk!);
    if (!a || !this.key) return;
    a.move ??= lickMove(a.src, this.chord, this.key);
    const n = Math.max(0, Math.min(127, fitNote(moved(e.n, a.move, this.key), this.chord, this.key, !!e.st)));
    if (n === e.n) return;
    const off = this.queue.find((x) => !x.on && x.token === e.token) ?? due.find((x) => !x.on && x.token === e.token);
    if (off) off.n = n;
    e.n = n;
  }

  /** An event of a follower's own part that a lick playing then leaves out (bass notes, the chords' after their first hit, pedal downs) */
  private underLick(v: Voice, e: Event, bass: boolean): boolean {
    if (!e.on || !v.licks.length || !v.spanTokens.has(e.token)) return false;
    if (!v.licks.some((l) => e.at >= l.from - 0.5 && e.at < l.to)) return false;
    return e.n === PEDAL || (!bass && e.at >= v.spanFirst + PPQ / 4);
  }

  /**
   * A bass's lick note: played only in a gap of its own line (its own note struck half a beat ago or
   * more, its next one at least a 16th triplet away, ending there), and a few of each lick
   */
  private bassFill(v: Voice, e: Event, due: Event[]): boolean {
    const played = v.lickCount.get(e.lq!) ?? 0;
    if (played >= BASS_LICK_NOTES || e.at < v.ownAt + BASS_FILL_AFTER) return false;
    const own = (x: Event) => x.on && x.n !== PEDAL && v.spanTokens.has(x.token) && x.at > e.at - 0.5;
    const next = Math.min(Infinity, ...this.queue.filter((x) => x.f === e.f && own(x)).map((x) => x.at), ...due.filter((x) => x.f === e.f && own(x)).map((x) => x.at));
    if (next - e.at < BASS_FILL_ROOM) return false;
    const off = this.queue.find((x) => !x.on && x.token === e.token) ?? due.find((x) => !x.on && x.token === e.token);
    if (off && off.at > next - 0.5) off.at = next - 0.5;
    v.lickCount.set(e.lq!, played + 1);
    if (v.lickCount.size > 16) v.lickCount.delete(v.lickCount.keys().next().value!);
    return true;
  }

  private schedule(f: string, v: Voice, n: LineNote): void {
    const token = ++this.token;
    v.spanTokens.add(token);
    this.queue.push({ at: n.t, on: true, n: n.n, v: n.v, f, token });
    this.queue.push({ at: n.t + n.d, on: false, n: n.n, v: 0, f, token });
  }

  private schedulePedal(f: string, v: Voice, c: PedalChange): void {
    const token = ++this.token;
    v.spanTokens.add(token);
    this.queue.push({ at: c.t, on: c.down, n: PEDAL, v: c.down ? 127 : 0, f, token });
  }

  /** Events due within this tick, each sent with its delay into it (strums): note-offs before note-ons at the same time */
  private fire(pos: number, send: Send): void {
    const due = this.queue.filter((e) => e.at < pos + 1 - 1e-6).sort((a, b) => a.at - b.at || Number(a.on) - Number(b.on));
    if (!due.length) return;
    const set = new Set(due);
    this.queue = this.queue.filter((e) => !set.has(e));
    for (const e of due) {
      const v = this.voices.get(e.f);
      if (!v) continue;
      const delay = Math.max(0, e.at - pos);
      if (this.underLick(v, e, v.bass)) continue;
      if (e.n === PEDAL) {
        if (v.pedal !== e.on) send(v.out, e.on, PEDAL, e.v, delay);
        v.pedal = e.on;
      } else if (e.hit) {
        // the chords' answer: the chord sounding, voiced as they play it, in the phrase's rhythm
        v.lickTokens.delete(e.token);
        // the chord struck just now is that hit (no flam)
        if (!v.voicing || e.at - v.ownAt < PPQ / 4) continue;
        v.hitAt = e.at;
        const vel = Math.max(30, Math.min(124, v.ownV + CHORD_LICK_OVER + (e.rel ?? 0)));
        for (const n of v.voicing) {
          const token = ++this.token;
          v.lickTokens.add(token);
          if (v.sounding.has(n)) send(v.out, false, n, 0, delay);
          send(v.out, true, n, vel, delay);
          v.sounding.set(n, token);
          this.queue.push({ at: e.at + e.hit, on: false, n, v: 0, f: e.f, token });
        }
      } else if (e.on) {
        const lick = v.lickTokens.has(e.token);
        let vel = e.v;
        if (lick && v.bass && !this.bassFill(v, e, due)) {
          v.lickTokens.delete(e.token);
          continue;
        }
        if (e.lk) this.fitAnswer(e, due);
        // (an answer's hit just struck is this one)
        if (!lick && !v.bass && e.at - v.hitAt < PPQ / 4) continue;
        if (!lick) {
          // the chords' hit under a lick steps back
          if (!v.bass && v.licks.some((l) => e.at >= l.from - 0.5 && e.at < l.to)) vel = Math.max(30, Math.round(vel * CHORD_UNDER_LICK));
          else v.ownV = e.v;
          v.ownAt = e.at;
        }
        // a bass is one voice: what rings ends where its lick fill or its own next note comes in
        if (v.bass)
          for (const [n, token] of v.sounding) {
            send(v.out, false, n, 0, delay);
            v.sounding.delete(n);
            v.lickTokens.delete(token);
          }
        if (v.sounding.has(e.n)) send(v.out, false, e.n, 0, delay);
        send(v.out, true, e.n, vel, delay);
        v.sounding.set(e.n, e.token);
      } else {
        if (v.sounding.get(e.n) === e.token) {
          send(v.out, false, e.n, 0, delay);
          v.sounding.delete(e.n);
        }
        v.lickTokens.delete(e.token);
      }
    }
  }
}

/** A chords zone's answer: the phrase's rhythm on the nearest 16th or 8th triplet, as hits at least an 8th apart (the first of close ones), a few, short to a dotted 8th. Playing along (`snap` false) keeps your timing */
function chordHits(notes: LickNote[], bar: number, snap: boolean): LickNote[] {
  // an answer: each hit on the nearest 16th or 8th triplet from the bar's 1 (a stab between them sounds
  // like a mistake); one played far from both is left out, and a phrase mostly played so isn't answered
  let line = notes;
  if (snap) {
    line = [];
    for (const x of notes) {
      const b = Math.floor(x.t / bar) * bar;
      const g = b + CHORD_HIT_GRIDS.map((step) => Math.round((x.t - b) / step) * step).reduce((a, y) => (Math.abs(y - (x.t - b)) < Math.abs(a - (x.t - b)) ? y : a));
      if (Math.abs(g - x.t) <= CHORD_HIT_OFF) line.push({ ...x, t: g });
    }
    if (line.length < notes.length / 2) return [];
  }
  const kept: LickNote[] = [];
  for (const x of line) if (!kept.length || x.t - kept[kept.length - 1].t >= PPQ / 2 - RIFF_LOOSE) kept.push(x);
  return kept.slice(0, CHORD_ANSWER_HITS).map((x, i, a) => {
    const room = a[i + 1] ? a[i + 1].t - x.t - 1 : Infinity;
    return { ...x, d: Math.max(3, Math.min(room, Math.max(CHORD_HIT_MIN, Math.min(CHORD_HIT_MAX, x.d)))) };
  });
}

/** The beats of bar `bar` (song ticks) */
function barSegments(bar: number, meter: Meter): Segment[] {
  const len = barTicks(meter);
  return segmentsOf(len, meter).map((s) => ({ ...s, t: s.t + bar * len, end: s.end + bar * len, bar }));
}

/**
 * The chords heard for a loop's beats: for each, the last time it was played before `now`
 * (song ticks; the loop's bar 1 lies on `anchor` + n × its length); null where none was
 */
export function heardChords(log: Map<number, Chord>, segs: Segment[], length: number, anchor: number, now: number): (Chord | null)[] {
  return segs.map((s) => {
    const m = Math.floor((now - 1 - (anchor + s.t)) / length);
    return log.get(anchor + s.t + m * length) ?? null;
  });
}
