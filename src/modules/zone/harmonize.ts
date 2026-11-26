/**
 * Chord accompaniment for a line (experiment, Nov 2026): finds the line's key and mode,
 * picks a chord progression for it and plays it out as notes for another zone's loop.
 *
 * Three pure stages, no zone or DOM:
 * - analyse(): weighs the line's pitch classes (length × beat strength × velocity) and ranks
 *   keys in all 7 modes; the tonic comes from emphasis (first, last, long and downbeat notes).
 * - progress(): one chord per beat group of the meter, chosen over the whole loop at once
 *   (Viterbi on a cycle: the last chord leads into the first). `harmony` 0 = circle of
 *   fifths (ii–V–I, secondary dominants, cadence into the 1) … 1 = modal (tonic, the mode's
 *   own chord, steps, sus and fourths, no leading tone). `changes` sets how often chords
 *   change. `frozen` fixes the first chords (live: the ones already played).
 * - realise(): voices the chords with the least movement under the line and plays them in
 *   a rhythm from on-beat (pads, quarters) to off-beat (pushes, backbeat chops, off-beat 8ths).
 */
import { Meter, DEFAULT_METER, barTicks, beatOffsets } from '../meter';
import { PPQ } from './seq-layer';
import { hashRoll } from '../prng';

export interface LineNote {
  t: number;
  d: number;
  n: number;
  v: number;
  p?: 1;
}

export const MODES = ['Ionian', 'Dorian', 'Phrygian', 'Lydian', 'Mixolydian', 'Aeolian', 'Locrian'] as const;
const IONIAN = [0, 2, 4, 5, 7, 9, 11];
/** Scale steps of each mode from its tonic */
const MODE_STEPS = MODES.map((_, m) => IONIAN.map((_, i) => (IONIAN[(i + m) % 7] - IONIAN[m] + 12) % 12));
/** The degree (0-based) whose triad carries the mode's own colour; -1: none */
const CHARACTERISTIC = [-1, 3, 1, 1, 6, 5, -1];
const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

export interface Key {
  tonic: number; // pitch class
  mode: number; // index of MODES
  score: number;
}

export interface Analysis {
  keys: Key[]; // best first
  /** how far ahead the best is of the next with another tonic or pitch set (0…1, low = unsure) */
  margin: number;
  /** pitch classes the line never uses (left for the harmony to choose) */
  missing: number[];
}

export type Quality = 'maj' | 'min' | 'dim' | 'aug' | '7' | 'sus4' | 'sus2' | 'q';
const QUALITY: Record<Quality, number[]> = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  dim: [0, 3, 6],
  aug: [0, 4, 8],
  '7': [0, 4, 7, 10],
  sus4: [0, 5, 7],
  sus2: [0, 2, 7],
  q: [0, 5, 10]
};

export interface Chord {
  root: number; // pitch class
  quality: Quality;
  /** scale degree in the key (0-based), -1 if borrowed or chromatic */
  degree: number;
  /** what kind: diatonic, secondary dominant, borrowed, modal colour */
  /** `out`: free harmony (Harmony past FREE_FROM), a chord from outside the key on any root */
  kind: 'dia' | 'sec' | 'bor' | 'mod' | 'out';
  prior: number;
  /** tones a chord hint wrote beyond the chord's own (semitones from the root: 11 in Cmaj7, 9 in C6): always voiced, named */
  adds?: number[];
}

export interface HarmonyOptions {
  harmony: number; // 0 circle of fifths … 1 modal
  changes: number; // 0 slow (every 2 bars) … 1 fast (on beats)
  rhythm: number; // 0 on-beat … 1 off-beat
  colour: number; // 0 triads … 1 sevenths and ninths
  /** 0 = the best; others give other good choices ("Other chords") */
  seed: number;
  /** voicing range (MIDI notes); default under the line */
  low?: number;
  high?: number;
  /** 0 short stabs … 0.5 the rhythm's own lengths … 1 legato (up to the next hit) */
  length?: number;
  /** -1 louder on the beats … 0 flat … 1 louder off the beat (8ths and 16ths between) */
  accents?: number;
  /** -1 7ths, 9ths and b5 softer … 1 louder than the triad */
  tensions?: number;
  /** 0 even … 1 velocities vary by up to ±14 (with the seed) */
  vary?: number;
  /** 0 chords together … 1 rolled, the 7th / b5 and 9th coming in later */
  unfold?: number;
  /** semitones up or down from where the voicing would go */
  register?: number;
  /** chords: 0 close and drop 2 (as always) … 0.2 open (drop 3, drop 2+4, open triads) … 0.55 wide (a low pair and the rest an octave or more over it) … 1 as wide as fits */
  spread?: number;
  /** the bass: 0 roots held … root and fifth … with approach notes … 1 walking, with skips */
  bassMove?: number;
  /** the bass: 0 straight … anticipations and off-beats … 1 wild (16th pickups and re-strikes) */
  syncopation?: number;
  /** chords: 0 even … 1 barking (strong hits loud and short, the others soft and held) */
  dynamics?: number;
  /** chords: 0 off, 1 down (low notes first, a guitar's downstroke), 2 up (high first), 3 down on the beats and up between */
  strum?: number;
  /** the zone's swing (0 straight … 1): each beat's second half later, the rest stretched along */
  swing?: number;
  /** chords: leave out the root (and the fifth with 9ths) when a bass zone plays it (shell voicings) */
  shell?: boolean;
  /** blues: the key's I, IV and V are dominant seventh chords */
  blues?: boolean;
  /** jazz substitutes: tritone substitutes for dominants, related ii chords, dominants in chains */
  subs?: boolean;
  /** bass: a pedal point, the key's tonic held under the chords (pedalHolds()) */
  pedal?: boolean;
  /** chords: the sustain pedal (CC 64), 0 off, 1 per chord, 2 on the beats, 3 on the loud hits, 4 on the strong beats (spanPedal()) */
  sustain?: number;
  /** live: false = the combo doesn't wait while the line rests (no vamp loosened and thinned) */
  wait?: boolean;
  /** live: 0 never … 1 often, licks of the line answered and riffs doubled in the follower's register (licks.ts) */
  licks?: number;
  /** live: the licks' quantize grid (ticks, 0 = as played) */
  /** live: chords kept, per segment (null: free to choose) */
  frozen?: (Chord | null)[];
  /** chord hints per segment (the line zone's sequence with Chord hints on): fixed where a hint starts, leant on over the rest of it */
  hints?: (SegmentHint | null)[];
  /** live: the key found earlier (hysteresis), else analysed */
  key?: Key;
}

const EARLY = 3; // ticks before a beat that belong to it (as the looper's)

function lerp(a: number, b: number, x: number): number {
  return a + (b - a) * x;
}

export function chordTones(c: Chord): number[] {
  return QUALITY[c.quality].map((i) => (c.root + i) % 12);
}

export function chordName(c: Chord): string {
  if (c.adds?.length) return chordLabel(c.root, c.quality, c.adds);
  const r = NAMES[c.root];
  switch (c.quality) {
    case 'maj': return r;
    case 'min': return r + 'm';
    case 'dim': return r + '°';
    case 'aug': return r + '+';
    case '7': return r + '7';
    case 'sus4': return r + 'sus4';
    case 'sus2': return r + 'sus2';
    case 'q': return r + '4ths'; // stacked fourths
  }
}

/** A chord's name with the tones written beyond its type (a chord hint's): Cmaj7, Am7, C6, G9, Bm7b5 */
export function chordLabel(root: number, q: Quality, adds: number[] = []): string {
  const r = NAMES[root];
  const a = new Set(adds);
  switch (q) {
    case 'maj':
      if (a.has(11)) return r + (a.has(2) ? 'maj9' : 'maj7');
      if (a.has(9)) return r + (a.has(2) ? '6/9' : '6');
      return r + (a.has(2) ? 'add9' : '');
    case 'min':
      if (a.has(10)) return r + (a.has(5) ? 'm11' : a.has(2) ? 'm9' : 'm7');
      if (a.has(11)) return r + 'm(maj7)';
      if (a.has(9)) return r + 'm6';
      return r + (a.has(2) ? 'madd9' : 'm');
    case '7':
      if (a.has(9)) return r + '13';
      if (a.has(2)) return r + '9';
      if (a.has(1)) return r + '7b9';
      if (a.has(3)) return r + '7#9';
      return r + '7';
    case 'dim':
      return r + (a.has(10) ? 'm7b5' : a.has(9) ? '°7' : '°');
    case 'aug':
      return r + (a.has(10) ? '+7' : a.has(11) ? '+maj7' : '+');
    case 'sus4':
      return r + (a.has(10) ? '7sus4' : 'sus4');
    case 'sus2':
      return r + 'sus2';
    case 'q':
      return r + '4ths';
  }
}

export function keyName(k: Key): string {
  return `${NAMES[k.tonic]} ${MODES[k.mode]}`;
}

// ---------------------------------------------------------------- segments

export interface Segment {
  t: number;
  end: number;
  bar: number;
  beat: number; // index of the beat group in its bar
  beats: number; // beat groups in its bar
}

/** One segment per beat group of the meter, over the loop (a last part bar too) */
export function segmentsOf(length: number, meter: Meter = DEFAULT_METER): Segment[] {
  const bar = barTicks(meter);
  const offs = beatOffsets(meter);
  const segs: Segment[] = [];
  for (let b = 0; b * bar < length; b++) {
    offs.forEach((o, i) => {
      const t = b * bar + o;
      if (t >= length) return;
      const end = Math.min(length, i + 1 < offs.length ? b * bar + offs[i + 1] : (b + 1) * bar);
      segs.push({ t, end, bar: b, beat: i, beats: offs.length });
    });
  }
  return segs;
}

/** How strong a note start is: on the bar 1, on a beat 0.7, on an 8th 0.45, else 0.3 */
function strength(t: number, meter: Meter): number {
  const bar = barTicks(meter);
  const at = ((t % bar) + bar) % bar;
  if (at < 0.5) return 1;
  if (beatOffsets(meter).some((o) => Math.abs(o - at) < 0.5)) return 0.7;
  if (Math.abs(at % (PPQ / 2)) < 0.5) return 0.45;
  return 0.3;
}

/** Notes a few ticks early belong to the beat; pick-ups keep their place (they lead into the 1) */
function onBeat(n: LineNote, segs: Segment[]): number {
  for (const s of segs) if (s.t - n.t > 0 && s.t - n.t <= EARLY) return s.t;
  return n.t;
}

/** Weighted pitch classes per segment: overlap in beats × start strength × velocity */
function weighSegments(line: LineNote[], length: number, segs: Segment[], meter: Meter): number[][] {
  const w = segs.map(() => new Array(12).fill(0));
  for (const n of line) {
    const t = onBeat(n, segs);
    const end = Math.min(length, t + Math.max(n.d, 1));
    const st = strength(t, meter) * (n.p ? 0.6 : 1);
    const vel = 0.6 + 0.4 * (n.v / 127);
    segs.forEach((s, i) => {
      const o = Math.min(end, s.end) - Math.max(t, s.t);
      if (o <= 0) return;
      // where the note starts it counts with its strength, held on into later segments less
      const k = t >= s.t && t < s.end ? st : 0.35;
      w[i][n.n % 12] += (o / PPQ) * k * vel + (t >= s.t && t < s.end ? 0.25 * st : 0);
    });
  }
  return w;
}

// ---------------------------------------------------------------- analyse

/** Minor modes (Dorian, Aeolian): their raised 7th leads into the tonic as in harmonic minor (D# in E minor) */
const MINOR_MODES = [1, 5];

/**
 * Ranks keys for a line. `begins`: the line begins here, so its first strong note names the
 * tonic; live it is a window of what was played last, whose first note is only a beginning when
 * nothing came before it. `window`: a live window, which doesn't end where the line ends: its
 * latest note is only where the line is now (often the fifth, a tune starting again), so the
 * tonic comes from where its phrases came to rest instead
 */
export function analyse(line: LineNote[], length: number, meter: Meter = DEFAULT_METER, harmony = 0.5, begins = true, window = false, hinted?: HintWeights): Analysis {
  const segs = segmentsOf(length, meter);
  const seg = weighSegments(line, length, segs, meter);
  const hist = new Array(12).fill(0);
  seg.forEach((s) => s.forEach((x, pc) => (hist[pc] += x)));
  // chords hinted count towards the key: their tones as held notes, their roots as emphasis
  if (hinted) hinted.tones.forEach((x, pc) => (hist[pc] += x));
  const total = hist.reduce((a, b) => a + b, 0) || 1;

  // emphasis: the first strong note, the last note (live: where phrases rest), notes on bar 1s, the longest notes
  const emph = new Array(12).fill(0);
  const sorted = [...line].filter((n) => !n.p).sort((a, b) => a.t - b.t);
  // live, an emphasised note may also be the fifth of the tonic (`fifth`: how likely): a tune's first
  // note and a phrase's rest (a half cadence) often are, a downbeat less so (a riff's IV and V)
  const vote = (pc: number, w: number, fifth: number) => {
    emph[pc] += w;
    if (window) emph[(pc + 5) % 12] += fifth * w;
  };
  if (sorted.length) {
    const first = sorted.find((n) => strength(n.t, meter) >= 0.7) ?? sorted[0];
    if (begins) vote(first.n % 12, 1, 0.6);
    if (!window) {
      // the last note names the tonic when it lands: on a 1, or held with a rest after it; a loop goes
      // round, so a long note leading straight back into its first (a turnaround) isn't an ending
      const last = sorted.reduce((a, b) => (b.t + b.d >= a.t + a.d ? b : a));
      const rest = length - (last.t + last.d) + sorted[0].t >= PPQ;
      emph[last.n % 12] += strength(onBeat(last, segs), meter) === 1 || (last.d >= PPQ * 1.5 && rest) ? 2 : last.d >= PPQ * 1.5 ? 1.4 : 0.6;
    } else {
      // where its phrases came to rest
      phraseEndings(line, length, meter).forEach((w, pc) => vote(pc, w, 0.8));
    }
    const longest = Math.max(...sorted.map((n) => n.d));
    for (const n of sorted) {
      if (strength(onBeat(n, segs), meter) === 1) vote(n.n % 12, 0.5, 0.3);
      if (n.d >= longest * 0.8) vote(n.n % 12, 0.4, 0.3);
    }
    // the lowest note often names the tonic in a riff
    const lowest = Math.min(...sorted.map((n) => n.n));
    emph[lowest % 12] += 0.15;
  }
  if (hinted) hinted.roots.forEach((x, pc) => (emph[pc] += x));
  const emphTotal = emph.reduce((a, b) => a + b, 0) || 1;

  const prior = [0.06, 0.035, 0.0, 0.015, 0.035, 0.05, -0.25];
  // with the line open between two modes, the modal end likes the colourful one
  const modalLean = [0, 0.04, 0.01, 0.03, 0.04, -0.01, 0];
  const keys: Key[] = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    for (let mode = 0; mode < 7; mode++) {
      const steps = MODE_STEPS[mode];
      let fit = 0;
      for (let pc = 0; pc < 12; pc++) {
        const rel = (pc - tonic + 12) % 12;
        const deg = steps.indexOf(rel);
        let p = -0.7;
        if (deg === 0) p = 1;
        else if (deg === 4 || deg === 2) p = 0.8;
        else if (deg >= 0) p = 0.55;
        // minor: the leading tone belongs to the key (harmonic minor), Aeolian's raised 6th leads up to it (melodic minor)
        else if (MINOR_MODES.includes(mode) && rel === 11) p = 0.35;
        else if (mode === 5 && rel === 9) p = -0.2;
        fit += (hist[pc] / total) * p;
      }
      const fifth = (tonic + steps[4]) % 12;
      const score = fit + 0.5 * (emph[tonic] / emphTotal) + 0.12 * (emph[fifth] / emphTotal) + prior[mode] + harmony * modalLean[mode];
      keys.push({ tonic, mode, score });
    }
  }
  keys.sort((a, b) => b.score - a.score);
  const best = keys[0];
  const bestSet = scaleOf(best).join();
  const rival = keys.find((k) => k.tonic !== best.tonic || scaleOf(k).join() !== bestSet);
  const missing = hist.map((x, pc) => (x < total * 0.005 ? pc : -1)).filter((pc) => pc >= 0);
  return { keys, margin: rival ? Math.max(0, Math.min(1, (best.score - rival.score) * 4)) : 1, missing };
}

/**
 * Where a line's phrases came to rest, per pitch class: notes on a beat held two beats or
 * followed by a beat's rest (1 on a bar's 1, 0.6 on another beat)
 */
export function phraseEndings(line: LineNote[], length: number, meter: Meter = DEFAULT_METER): number[] {
  const segs = segmentsOf(length, meter);
  const sorted = [...line].filter((n) => !n.p).sort((a, b) => a.t - b.t);
  const out = new Array(12).fill(0);
  sorted.forEach((n, i) => {
    // a long note rushed by up to an 8th rests on the beat it anticipates
    const ahead = n.d >= PPQ ? segs.find((sg) => sg.t > n.t && sg.t - n.t <= PPQ / 2) : undefined;
    const st = Math.max(strength(onBeat(n, segs), meter), ahead ? strength(ahead.t, meter) : 0);
    if (st < 0.7) return;
    const next = sorted.slice(i + 1).find((m) => m.t > n.t + EARLY);
    const rest = next ? next.t - (n.t + n.d) >= PPQ : n.t + n.d + PPQ <= length;
    if (n.d >= 2 * PPQ || rest) out[n.n % 12] += st === 1 ? 1 : 0.6;
  });
  return out;
}

export function scaleOf(k: Key): number[] {
  return MODE_STEPS[k.mode].map((s) => (k.tonic + s) % 12).sort((a, b) => a - b);
}

/** The notes that belong to the key: its scale, in minor modes with the leading tone (not for voicing: no Em(maj7)) */
export function keyTones(k: Key): number[] {
  const s = scaleOf(k);
  return MINOR_MODES.includes(k.mode) ? [...s, (k.tonic + 11) % 12] : s;
}

// ---------------------------------------------------------------- chords

export function triadOn(key: Key, deg: number): Quality {
  const s = MODE_STEPS[key.mode];
  const third = (s[(deg + 2) % 7] - s[deg] + 12) % 12;
  const fifth = (s[(deg + 4) % 7] - s[deg] + 12) % 12;
  if (third === 4 && fifth === 7) return 'maj';
  if (third === 3 && fifth === 7) return 'min';
  if (third === 3 && fifth === 6) return 'dim';
  return 'aug';
}

// ---------------------------------------------------------------- chord hints

/**
 * A chord hinted by the line zone's sequence (Chord hints on): a step's notes name a chord, a
 * single note only its root (`quality` null: the engine chooses which chord on it)
 */
export interface ChordHint {
  root: number;
  quality: Quality | null;
  /** tones written beyond the chord's own (semitones from the root), always voiced */
  adds?: number[];
}

/**
 * A segment's hint: `starts`, the hint comes in on this beat (its chord is fixed here); else the
 * beat lies further on in it, where the chord is leant on but passing and approach chords may
 * come in as often as Chord changes allows (as a player comps a lead sheet)
 */
export interface SegmentHint {
  hint: ChordHint;
  starts: boolean;
}

/** How much a beat further on in a hint likes chords that fit it: Chord changes Slow holds them, Fast lets other chords in */
export function hintLean(changes: number, beats: number): number {
  return lerp(2.0, 0.05, Math.max(0, Math.min(1, changes))) * beats;
}

/** A hint over a stretch of the line (ticks): from its step for the step's length */
export interface HintSpan {
  t: number;
  end: number;
  hint: ChordHint;
}

/** What hinted chords add to the key analysis: their tones (as held notes) and their roots (as emphasis) */
export interface HintWeights {
  tones: number[];
  roots: number[];
}

/**
 * How a hint's notes may be read, first match wins among equally good readings: the quality, the
 * tones it needs (from the root), the tones it may have (the fifth) and colour tones that don't
 * count against it (7ths, 6ths, 9ths and 11ths: the zone's 7th & 9th setting decides those)
 */
const HINT_READS: { q: Quality; need: number[]; may: number[] }[] = [
  { q: '7', need: [0, 4, 10], may: [7, 2, 9, 1, 3, 6, 8] },
  { q: 'dim', need: [0, 3, 6], may: [9, 10] },
  { q: 'aug', need: [0, 4, 8], may: [10, 11] },
  { q: 'min', need: [0, 3], may: [7, 10, 11, 2, 5, 9] },
  { q: 'maj', need: [0, 4], may: [7, 11, 2, 9, 6] },
  { q: 'sus4', need: [0, 5, 7], may: [10, 2] },
  { q: 'sus2', need: [0, 2, 7], may: [10, 11] },
  { q: 'q', need: [0, 5, 10], may: [3] }
];

/**
 * The chord a step's notes name: the reading that explains the most notes as chord tones, from the
 * lowest note on a tie (A C E G is Am, C E G A is C; E G C is C, B D F G is G7); a single pitch class, or
 * notes that name no chord (C G), hint only the lowest note as the root. Null without notes
 */
export function chordOfNotes(notes: number[]): ChordHint | null {
  if (!notes.length) return null;
  const sorted = [...notes].sort((a, b) => a - b);
  const pcs = [...new Set(sorted.map((n) => n % 12))];
  if (pcs.length === 1) return { root: pcs[0], quality: null };
  // fewer notes left over first, then fewer read as colour (B D F G is G7, not Dm with a 6th), then the lower root, then the reading listed first
  let best: ChordHint | null = null;
  let bestRank = Infinity;
  pcs.forEach((root, order) => {
    const rel = new Set(pcs.map((pc) => (pc - root + 12) % 12));
    HINT_READS.forEach((r, ri) => {
      if (!r.need.every((i) => rel.has(i))) return;
      const over = [...rel].filter((i) => !r.need.includes(i) && !r.may.includes(i)).length;
      // notes read only as colour (a 6th, 7th or 9th); the fifth is the chord's own
      const colour = [...rel].filter((i) => r.may.includes(i) && i !== 7).length;
      const rank = over * 10000 + colour * 1000 + order * 10 + ri;
      if (rank < bestRank) {
        bestRank = rank;
        const own = QUALITY[r.q];
        const adds = [...rel].filter((i) => !own.includes(i)).sort((x, y) => x - y);
        best = adds.length ? { root, quality: r.q, adds } : { root, quality: r.q };
      }
    });
  });
  return best ?? { root: sorted[0] % 12, quality: null };
}

/** A hint's name in the lanes: the chord ("Am"), or "on D" for a root only */
export function hintName(h: ChordHint): string {
  return h.quality ? chordLabel(h.root, h.quality, h.adds) : `on ${NAMES[h.root]}`;
}

/** Whether a chord is what a hint asks for (its root, and its quality when the hint names one) */
export function fitsHint(c: Chord, h: ChordHint): boolean {
  return c.root === h.root && (h.quality === null || c.quality === h.quality);
}

/** A hinted chord the key's choices don't have: the key's own triad on that root, else major */
export function chordForHint(h: ChordHint, key: Key): Chord {
  const s = MODE_STEPS[key.mode];
  const deg = s.indexOf((h.root - key.tonic + 12) % 12);
  const own = deg >= 0 ? triadOn(key, deg) : null;
  const quality = h.quality ?? (own && own !== 'aug' ? own : 'maj');
  const dia = deg >= 0 && quality === own;
  return withAdds({ root: h.root, quality, degree: dia ? deg : -1, kind: dia ? 'dia' : 'bor', prior: 0 }, h);
}

/** The chord with the tones a hint wrote beyond it (a copy; the chord itself when there are none) */
export function withAdds(c: Chord, h: ChordHint | null | undefined): Chord {
  return h?.adds?.length && fitsHint(c, h) ? { ...c, adds: h.adds } : c;
}

/**
 * The hint for each segment: the one covering the most of it (any part of it counts), else null;
 * it starts there when it comes in within the segment (a few ticks early counts, as for notes)
 */
export function hintsPerSegment(segs: { t: number; end: number }[], spans: HintSpan[]): (SegmentHint | null)[] {
  return segs.map((s) => {
    let best: HintSpan | null = null;
    let most = 0;
    for (const h of spans) {
      const o = Math.min(s.end, h.end) - Math.max(s.t, h.t);
      if (o > most) {
        most = o;
        best = h;
      }
    }
    return best ? { hint: best.hint, starts: best.t >= s.t - EARLY } : null;
  });
}

/** What the hinted segments add to the key analysis: each chord tone as a note held over the segment, the root emphasised */
export function hintWeights(segs: { t: number; end: number }[], hints: (ChordHint | null)[]): HintWeights | undefined {
  // (each segment's chord hint, started there or not)
  if (!hints.some((h) => h)) return undefined;
  const tones = new Array(12).fill(0);
  const roots = new Array(12).fill(0);
  hints.forEach((h, i) => {
    if (!h) return;
    const beats = (segs[i].end - segs[i].t) / PPQ;
    if (h.quality) for (const pc of QUALITY[h.quality].map((x) => (h.root + x) % 12)) tones[pc] += 0.5 * beats;
    tones[h.root] += (h.quality ? 0.3 : 0.8) * beats;
    // a root alone still says its fifth (every chord the engine picks on it has one): roots C and Bb
    // then give C, G, Bb, F, enough for a key without a note played
    if (!h.quality) tones[(h.root + 7) % 12] += 0.4 * beats;
    roots[h.root] += 0.1 * beats;
  });
  return { tones, roots };
}

/**
 * How much the circle-of-fifths end likes a chord, by its root's distance from the tonic: in
 * major I, IV, V first; in minor the relative major (bIII), bVI and bVII are as common as ii and vi
 */
const FUNCTIONAL = [1, 0.3, 0.5, 0.55, 0.15, 0.7, 0.05, 0.8, 0.5, 0.5, 0.5, 0.05];

/** The chords to choose from, with how much the harmony setting likes each */
export function vocabulary(key: Key, h: number, blues = false, subs = false): Chord[] {
  const s = MODE_STEPS[key.mode];
  const out: Chord[] = [];
  const add = (c: Chord) => {
    if (c.prior <= -0.4) return;
    const same = out.find((o) => o.root === c.root && o.quality === c.quality);
    if (same) same.prior = Math.max(same.prior, c.prior);
    else out.push(c);
  };
  for (let deg = 0; deg < 7; deg++) {
    const quality = triadOn(key, deg);
    const root = (key.tonic + s[deg]) % 12;
    let modal = deg === 0 ? 1.2 : deg === CHARACTERISTIC[key.mode] ? 0.9 : 0.3;
    // a diminished fifth against the tonic chord blurs a mode
    if (quality === 'dim' || quality === 'aug') modal = -0.5;
    let fn = FUNCTIONAL[s[deg]];
    if (quality === 'dim' || quality === 'aug') fn -= 0.6;
    // in minor modes the fifth degree's own chord is weak functionally (no leading tone)
    if (deg === 4 && quality === 'min') fn = 0.35;
    // blues: I, IV and V as dominant sevenths (in place of their triads)
    const q = blues && (deg === 0 || deg === 3 || deg === 4) && quality !== 'dim' ? ('7' as Quality) : quality;
    add({ root, quality: q, degree: deg, kind: 'dia', prior: lerp(fn, modal, h) + (q !== quality ? 0.2 : 0) });
  }
  const fifths = 1 - h;
  const middle = 4 * h * (1 - h);
  // the dominant seventh with a leading tone, also in minor modes
  add({ root: (key.tonic + 7) % 12, quality: '7', degree: 4, kind: 'sec', prior: 0.85 * fifths - 0.5 * h });
  // secondary dominants: the seventh chord a fifth above a major or minor degree
  for (const deg of [1, 3, 4, 5]) {
    const q = triadOn(key, deg);
    if (q !== 'maj' && q !== 'min') continue;
    const target = (key.tonic + s[deg]) % 12;
    add({ root: (target + 7) % 12, quality: '7', degree: -1, kind: 'sec', prior: 0.12 * fifths - 0.6 * h });
  }
  // jazz substitutes: each dominant's tritone substitute (Db7 for G7, the same tritone, resolving a
  // half step down) and the minor chord a fifth above a secondary dominant (its related ii: Gm
  // before C7), towards the fifths end where these belong
  if (subs) {
    for (const d of out.filter((c) => c.quality === '7' && c.kind === 'sec').map((c) => c.root)) {
      add({ root: (d + 6) % 12, quality: '7', degree: -1, kind: 'sec', prior: 0.25 * fifths - 0.6 * h });
      add({ root: (d + 7) % 12, quality: 'min', degree: -1, kind: 'sec', prior: 0.05 * fifths - 0.6 * h });
    }
  }
  // borrowed: iv, bVI, bVII in major modes; IV major in minor ones
  const major = s[2] === 4;
  if (major) {
    // (not with blues 7ths: the blues' IV is a dominant seventh, not a minor iv)
    if (!blues) add({ root: (key.tonic + 5) % 12, quality: 'min', degree: -1, kind: 'bor', prior: 0.35 * middle });
    add({ root: (key.tonic + 8) % 12, quality: 'maj', degree: -1, kind: 'bor', prior: 0.35 * middle });
    add({ root: (key.tonic + 10) % 12, quality: 'maj', degree: -1, kind: 'bor', prior: 0.4 * middle });
  } else {
    add({ root: (key.tonic + 5) % 12, quality: 'maj', degree: -1, kind: 'bor', prior: 0.3 * middle });
  }
  // modal colour: sus and stacked fourths on the tonic and the characteristic degree
  add({ root: key.tonic, quality: 'sus4', degree: 0, kind: 'mod', prior: 0.9 * h - 0.45 });
  add({ root: key.tonic, quality: 'sus2', degree: 0, kind: 'mod', prior: 0.9 * h - 0.45 });
  add({ root: key.tonic, quality: 'q', degree: 0, kind: 'mod', prior: 1.0 * h - 0.55 });
  const ch = CHARACTERISTIC[key.mode];
  if (ch > 0) add({ root: (key.tonic + s[ch]) % 12, quality: 'q', degree: ch, kind: 'mod', prior: 0.8 * h - 0.5 });
  // free harmony: past FREE_FROM chords leave the key: stacked fourths, dominant sevenths (tritone
  // substitutes and more), augmented and minor chords on every root; the line still decides
  if (h > FREE_FROM) {
    const free = (h - FREE_FROM) / (1 - FREE_FROM);
    for (let root = 0; root < 12; root++) {
      add({ root, quality: 'q', degree: -1, kind: 'out', prior: -0.35 + 0.6 * free });
      add({ root, quality: '7', degree: -1, kind: 'out', prior: -0.39 + 0.5 * free });
      add({ root, quality: 'aug', degree: -1, kind: 'out', prior: -0.39 + 0.4 * free });
      add({ root, quality: 'min', degree: -1, kind: 'out', prior: -0.39 + 0.4 * free });
    }
  }
  return out;
}

/** How well a chord carries the line in one segment (weighted pitch classes) */
export function fitOf(w: number[], c: Chord, key: Key): number {
  const cp = chordTones(c);
  const scale = keyTones(key);
  let f = 0;
  for (let pc = 0; pc < 12; pc++) {
    if (!w[pc]) continue;
    let x: number;
    if (pc === c.root) x = 1.1;
    else if (cp.includes(pc)) x = 1;
    // a half step over a chord tone (b9) clashes most
    else if (cp.includes((pc + 11) % 12)) x = -1.3;
    else if (scale.includes(pc)) x = -0.15;
    else x = -0.8;
    f += w[pc] * x;
  }
  return f;
}

/**
 * Free harmony's unpredictability: past FREE_FROM each chord gets a push up or down per beat
 * (with the seed: the same each time round), growing towards the right edge
 */
export function freeNoise(o: HarmonyOptions, seg: { bar: number; beat: number }, c: Chord): number {
  const h = Math.max(0, Math.min(1, o.harmony));
  if (h <= FREE_FROM) return 0;
  const free = (h - FREE_FROM) / (1 - FREE_FROM);
  return (hashRoll(o.seed + 1301, seg.bar * 16 + seg.beat, c.root, QUALITY_INDEX[c.quality]) - 0.5) * 2.4 * free;
}

/** Harmony above this: free harmony (chords from outside the key) */
export const FREE_FROM = 0.85;

/** Root motion a → b, as the harmony setting likes it */
export function transition(a: Chord, b: Chord, key: Key, h: number, subs = false): number {
  if (a.root === b.root && a.quality === b.quality) return 0;
  const i = (b.root - a.root + 12) % 12;
  const F = [0.1, -0.3, 0.45, 0.3, 0.3, 1.0, -0.5, 0.35, 0.4, 0.5, 0.45, 0.1];
  const M = [0.3, 0.2, 0.6, 0.3, 0.2, 0.3, -0.3, 0.4, 0.4, 0.3, 0.7, 0.2];
  let t = lerp(F[i], M[i], h);
  // with jazz substitutes a dominant resolves a fifth down or a half step down (its tritone substitute)
  const resolves = i === 5 || (subs && i === 11);
  if (a.quality === '7') t += (resolves ? 0.4 : -1) * (1 - h) - 0.3 * h;
  // jazz substitutes: a ii going to its V or to the V's tritone substitute
  if (subs && a.quality === 'min' && b.quality === '7' && (i === 5 || i === 11)) t += 0.35 * (1 - h);
  // one secondary dominant at a time: a chain of them reads as a modulation (with jazz
  // substitutes dominants may chain when each resolves, and a related ii leads into its V)
  if (a.kind === 'sec' && b.kind === 'sec' && b.root !== (key.tonic + 7) % 12) t -= subs && (resolves || (a.quality === 'min' && i === 5)) ? 0.1 : 0.8;
  if (b.root === key.tonic || a.root === key.tonic) t += 0.3 * h;
  return t;
}

// ---------------------------------------------------------------- progress

export interface Progression {
  key: Key;
  analysis?: Analysis;
  segments: Segment[];
  chords: Chord[]; // one per segment
}

/** The cost of a chord change at a segment's start */
export function changeCost(s: Segment, changes: number): number {
  if (s.beat === 0) return s.bar % 2 === 1 ? lerp(0.6, 0, changes) : lerp(0.1, 0, changes);
  if (s.beats % 2 === 0 && s.beat === s.beats / 2) return lerp(1.6, 0.15, changes);
  return lerp(3, 0.35, changes);
}

export function progress(line: LineNote[], length: number, meter: Meter, o: HarmonyOptions): Progression {
  const h = Math.max(0, Math.min(1, o.harmony));
  const segs = segmentsOf(length, meter);
  const hints = segs.map((_, i) => o.hints?.[i] ?? null);
  const analysis = o.key ? undefined : analyse(line, length, meter, h, true, false, hintWeights(segs, hints.map((x) => x?.hint ?? null)));
  const key = o.key ?? analysis!.keys[0];
  const w = weighSegments(line, length, segs, meter);
  const voc = vocabulary(key, h, !!o.blues, !!o.subs);
  const K = voc.length;
  const N = segs.length;
  // hinted segments: only chords that fit the hint (one the key's choices lack is added)
  hints.forEach((ht) => {
    if (ht && !voc.some((c) => fitsHint(c, ht.hint))) voc.push(chordForHint(ht.hint, key));
  });
  const frozen = o.frozen ?? [];
  const fixed = frozen.map((c) => (c ? voc.findIndex((v) => v.root === c.root && v.quality === c.quality) : -1));
  frozen.forEach((c, i) => {
    if (c && fixed[i] < 0) {
      // a chord from outside this key's choices: one entry for all its beats (so it holds)
      let k = voc.findIndex((v) => v.root === c.root && v.quality === c.quality);
      if (k < 0) {
        voc.push({ ...c, prior: 0 });
        k = voc.length - 1;
      }
      fixed[i] = k;
    }
  });
  const KK = voc.length;

  // per segment and chord: fit + prior (+ seeded noise per bar and chord for "Other chords")
  const node: number[][] = segs.map((s, i) =>
    voc.map((c, k) => {
      const len = (s.end - s.t) / PPQ;
      let x = fitOf(w[i], c, key) + 0.25 * c.prior * len;
      if (o.seed) x += (hashRoll(o.seed, s.bar, c.root, QUALITY_INDEX[c.quality]) - 0.5) * 1.2 * len;
      x += freeNoise(o, s, c) * len;
      // further on in a hint: its chords are liked, others may pass (as Chord changes allows)
      const ht = hints[i];
      if (ht && !ht.starts && fitsHint(c, ht.hint)) x += hintLean(o.changes, len);
      return x;
    })
  );
  const trans: number[][] = voc.map((a) => voc.map((b) => transition(a, b, key, h, !!o.subs)));
  const cadenceFirst = (c: Chord) => (c.root === key.tonic && c.degree === 0 ? 0.6 * (1 - h) + 0.4 * h : 0);
  const cadenceLast = (c: Chord) => (c.root === (key.tonic + 7) % 12 && (c.quality === 'maj' || c.quality === '7') ? 0.6 * (1 - h) : 0);
  // a change into segment i costs trans[a][b] + off[i] (staying costs nothing)
  const off = segs.map((s) => -changeCost(s, o.changes) + (s.beat === 0 ? 0.25 * (1 - h) : 0));
  const step = (i: number, a: number, b: number) => (a === b ? 0 : trans[a][b] + off[i]);
  // chords kept first (live already followed the hints), then hints; chords added for a hint or a kept chord only where asked for
  // (a chord added for a hint may also go on over the rest of it)
  const allowed = (i: number, k: number) => {
    if (fixed[i] >= 0) return fixed[i] === k;
    const ht = hints[i];
    if (ht?.starts) return fitsHint(voc[k], ht.hint);
    return k < K || (!!ht && fitsHint(voc[k], ht.hint));
  };
  const lastBonus = voc.map(cadenceLast);

  // An upper bound per first chord, from one backward pass: rest[b] = the best from segment i on
  // in chord b, with the closing step (last → first) bounded by its best over every first chord
  let rest = new Array(KK).fill(-Infinity);
  for (let b = 0; b < KK; b++) {
    if (!allowed(N - 1, b)) continue;
    let close = N > 1 ? -Infinity : 0;
    if (N > 1) for (let f = 0; f < KK; f++) if (allowed(0, f)) close = Math.max(close, step(0, b, f));
    rest[b] = node[N - 1][b] + lastBonus[b] + close;
  }
  for (let i = N - 2; i >= 1; i--) {
    const prev = rest;
    rest = new Array(KK).fill(-Infinity);
    for (let a = 0; a < KK; a++) {
      if (!allowed(i, a)) continue;
      let m = -Infinity;
      for (let b = 0; b < KK; b++) if (prev[b] > -Infinity) m = Math.max(m, prev[b] + step(i + 1, a, b));
      rest[a] = node[i][a] + m;
    }
  }

  // Viterbi for each first chord, then close the cycle (last → first). The most promising first
  // chords go first, and one whose bound can't beat the best is skipped: the same result, far fewer runs
  const firsts = [...Array(KK).keys()].filter((f) => allowed(0, f)).map((f) => {
    let u = node[0][f] + cadenceFirst(voc[f]);
    if (N > 1) {
      let m = -Infinity;
      for (let b = 0; b < KK; b++) if (rest[b] > -Infinity) m = Math.max(m, rest[b] + step(1, f, b));
      u += m;
    } else u += lastBonus[f];
    return { f, u };
  });
  firsts.sort((x, y) => y.u - x.u || x.f - y.f);
  let best = -Infinity;
  let bestFirst = -1;
  let bestPath: number[] = [];
  const EPS = 1e-9;
  for (const { f, u } of firsts) {
    if (u < best - EPS || (u <= best + EPS && f > bestFirst)) continue;
    let score = new Array(KK).fill(-Infinity);
    score[f] = node[0][f] + cadenceFirst(voc[f]);
    const back: number[][] = [];
    for (let i = 1; i < N; i++) {
      const next = new Array(KK).fill(-Infinity);
      const from = new Array(KK).fill(0);
      const o_i = off[i];
      for (let b = 0; b < KK; b++) {
        if (!allowed(i, b)) continue;
        let nb = -Infinity;
        let fb = 0;
        for (let a = 0; a < KK; a++) {
          const sa = score[a];
          if (sa === -Infinity) continue;
          const x = a === b ? sa : sa + trans[a][b] + o_i;
          if (x > nb) {
            nb = x;
            fb = a;
          }
        }
        next[b] = nb + node[i][b];
        from[b] = fb;
      }
      back.push(from);
      score = next;
    }
    for (let last = 0; last < KK; last++) {
      if (score[last] === -Infinity) continue;
      const total = score[last] + (N > 1 ? step(0, last, f) : 0) + lastBonus[last];
      // ties go to the lower first chord, as when they were tried in order
      if (total > best || (total === best && f < bestFirst)) {
        best = total;
        bestFirst = f;
        const path = [last];
        for (let i = N - 2; i >= 0; i--) path.unshift(back[i][path[0]]);
        bestPath = path;
      }
    }
  }
  // the tones hints (or kept chords) wrote go with their chords; one object per chord and tones,
  // so spans() still merges a chord held over several beats
  const memo = new Map<string, Chord>();
  const chords = bestPath.map((k, i) => {
    const adds = frozen[i]?.adds ?? (hints[i] && fitsHint(voc[k], hints[i]!.hint) ? hints[i]!.hint.adds : undefined);
    if (!adds?.length) return voc[k];
    const id = `${k}|${adds.join(',')}`;
    let c = memo.get(id);
    if (!c) memo.set(id, (c = { ...voc[k], adds }));
    return c;
  });
  return { key, analysis, segments: segs, chords };
}

export const QUALITY_INDEX: Record<Quality, number> = { maj: 0, min: 1, dim: 2, aug: 3, '7': 4, sus4: 5, sus2: 6, q: 7 };

/** Chords merged over segments: where each one starts and ends */
export function spans(p: Progression): { chord: Chord; t: number; end: number }[] {
  const out: { chord: Chord; t: number; end: number }[] = [];
  p.chords.forEach((c, i) => {
    const s = p.segments[i];
    const last = out[out.length - 1];
    if (last && last.chord === c) last.end = s.end;
    else out.push({ chord: c, t: s.t, end: s.end });
  });
  return out;
}

/** "| Dm . G7 . | C . . . |": the chart, a dot where the chord holds */
export function chart(p: Progression): string {
  let s = '';
  p.chords.forEach((c, i) => {
    const seg = p.segments[i];
    if (seg.beat === 0) s += '| ';
    const name = i > 0 && p.chords[i - 1] === c ? '.' : chordName(c);
    s += name.padEnd(6);
  });
  return s + '|';
}

// ---------------------------------------------------------------- realise

export interface Accompaniment {
  progression: Progression;
  notes: LineNote[]; // chords
  /** the chords' sustain pedal as a gesture series (zone/gestures.ts, `c64`: [t, value, …]), when it pedals */
  pedal?: number[];
  bass: LineNote[]; // roots, for a second zone
  rhythm: string; // the rhythm's name
}

/** Chord tones with the colour: sevenths, then ninths, left out where they'd clash with the line */
function voicedTones(c: Chord, key: Key, colour: number, line: number[], h: number, shell = false): number[] {
  const base = QUALITY[c.quality].map((i) => (c.root + i) % 12);
  const scale = scaleOf(key);
  const clash = (pc: number) => line.includes((pc + 1) % 12) || line.includes((pc + 11) % 12);
  const add = (pc: number) => {
    if (!base.includes(pc) && !clash(pc) && (scale.includes(pc) || c.quality === '7')) base.push(pc);
  };
  if (c.quality === 'maj' || c.quality === 'min' || c.quality === 'dim') {
    if (colour > 0.3) {
      // the scale's seventh over the root (maj7, m7, m7b5), or b7 when it isn't in the scale
      const seventh = [11, 10].map((i) => (c.root + i) % 12).find((pc) => scale.includes(pc));
      if (seventh !== undefined) add(seventh);
    }
    // the modal end trades the seventh for a sixth on the tonic now and then: plainer
    if (colour > 0.65) add((c.root + 2) % 12);
  } else if (c.quality === '7' && colour > 0.65) {
    add((c.root + 2) % 12);
  } else if (c.quality === 'q' && colour > 0.5) {
    add((c.root + 3 * 5) % 12); // a fourth fourth
  }
  void h;
  // tones a chord hint wrote: always, whatever 7th & 9th says or the line plays
  for (const i of c.adds ?? []) {
    const pc = (c.root + i) % 12;
    if (!base.includes(pc)) base.push(pc);
  }
  // shells: over a bass zone, a chord with its seventh leaves the root out (and the fifth with a 9th)
  if (shell && base.length >= 4 && base.some((pc) => pc === (c.root + 10) % 12 || pc === (c.root + 11) % 12)) {
    base.splice(base.indexOf(c.root % 12), 1);
    const fifth = (c.root + 7) % 12;
    if (base.length >= 4 && base.includes(fifth)) base.splice(base.indexOf(fifth), 1);
  }
  return base;
}

/** Colour below this: power chords */
export const POWER_BELOW = 0.1;

export function isPower(o: HarmonyOptions): boolean {
  return (o.colour ?? 1) < POWER_BELOW;
}

/** Root, the chord's own fifth and the octave (or root and fifth where the octave doesn't fit) */
function powerVoicings(chord: Chord, low: number, high: number): number[][] {
  const tones = QUALITY[chord.quality];
  const fifth = tones.includes(7) ? 7 : tones.includes(6) ? 6 : tones.includes(8) ? 8 : 7;
  const out: number[][] = [];
  // a little slack: three notes an octave wide don't always fit a narrow range (the cost keeps it near)
  for (let r = low - 5; r <= high; r++) {
    if (r % 12 !== chord.root) continue;
    if (r + 12 <= high + 5) out.push([r, r + fifth, r + 12]);
    else if (r + fifth <= high + 5) out.push([r, r + fifth]);
  }
  return out;
}

/**
 * Voicings in range by Spread: close position and drop 2 (at 0, as always); from 0.2 open ones:
 * drop 3 and drop 2+4, open triads (1-5-3, a tenth); from 0.55 wide: a low pair (the lowest tone and
 * its fifth, seventh or tenth, as a left hand) with the rest an octave or more over its lowest
 */
function voicings(tones: number[], low: number, high: number, spread = 0, root = tones[0]): number[][] {
  // every inversion, close and open (drop 2), in range
  const out: number[][] = [];
  const n = tones.length;
  const sorted = (v: number[]) => [...v].sort((a, b) => a - b);
  for (let inv = 0; inv < n; inv++) {
    const order = [...tones.slice(inv), ...tones.slice(0, inv)];
    for (let base = low - 12; base <= high; base++) {
      if (base % 12 !== order[0]) continue;
      const close = [base];
      for (let i = 1; i < n; i++) {
        let x = close[i - 1] + 1;
        while (x % 12 !== order[i]) x++;
        close.push(x);
      }
      const vs = [close];
      if (n >= 4) vs.push(sorted([close[n - 2] - 12, ...close.filter((_, i) => i !== n - 2)]));
      if (spread >= 0.2) {
        if (n >= 4) {
          // drop 3, drop 2+4
          vs.push(sorted([close[n - 3] - 12, ...close.filter((_, i) => i !== n - 3)]));
          vs.push(sorted([close[n - 2] - 12, close[n - 4] - 12, ...close.filter((_, i) => i !== n - 2 && i !== n - 4)]));
        } else if (n === 3) {
          // open triads: the middle tone an octave up (1-5-3 from root position: a tenth on top)
          vs.push([close[0], close[2], close[1] + 12]);
        }
      }
      for (const v of vs) {
        if (v[0] >= low && v[v.length - 1] <= high) out.push(v);
      }
    }
  }
  if (spread >= 0.55 && n >= 2) out.push(...wideVoicings(tones, low, high, root));
  return out;
}

/**
 * Two hands: a low pair, the rest an octave or more over its lowest note; three on top with the
 * root or the pair's notes doubled, or, short of room under the line, only the chord's own
 */
function wideVoicings(tones: number[], low: number, high: number, root: number): number[][] {
  const out: number[][] = [];
  for (const b0 of tones) {
    if (isNinth(b0, root)) continue;
    // the pair's top, as a left hand plays it: the fifth, the seventh, the tritone of a dominant's
    // guide tones or the tenth (else the low note alone)
    const iv = (pc: number) => (pc - b0 + 12) % 12;
    const step = [7, 10, 11, 6, 16].map((i) => ({ i, pc: tones.find((pc) => iv(pc) === i % 12) })).find((x) => x.pc !== undefined);
    const partner = step?.pc;
    const own = tones.filter((pc) => pc !== b0 && pc !== partner);
    const full = [...own];
    for (const d of [root, partner, b0]) if (full.length < 3 && d !== undefined && tones.includes(d) && !full.includes(d)) full.push(d);
    for (const rest of full.length > own.length && own.length >= 2 ? [full, own] : [full]) {
      if (!rest.length) continue;
      // in order round the octave, so that turning it gives its inversions
      rest.sort((a, c) => a - c);
      for (let b = low; b <= high - 12; b++) {
        if (b % 12 !== b0) continue;
        const pair = step ? [b, b + step.i] : [b];
        for (let inv = 0; inv < rest.length; inv++) {
          const order = [...rest.slice(inv), ...rest.slice(0, inv)];
          let x = Math.max(b + 12, pair[pair.length - 1] + 3);
          while (x % 12 !== order[0]) x++;
          const upper = [x];
          for (let i = 1; i < order.length; i++) {
            let y = upper[i - 1] + 1;
            while (y % 12 !== order[i]) y++;
            upper.push(y);
          }
          if (upper[upper.length - 1] <= high) out.push([...pair, ...upper]);
        }
      }
    }
  }
  return out;
}

function movement(a: number[], b: number[]): number {
  // the nearest note of a for each of b, both ways (voice counts may differ)
  const near = (x: number, set: number[]) => Math.min(...set.map((y) => Math.abs(x - y)));
  return b.reduce((s, x) => s + near(x, a), 0) + a.reduce((s, x) => s + near(x, b), 0) * 0.5;
}

interface Hit {
  t: number; // from the chord's start (may be negative: a push)
  d: number;
  v: number;
}

/** Indices 12–14 are a bass's own figures (rhythmFor() keeps them off chords zones) */
export const RHYTHMS = ['Held', 'Beats', 'Pushes', 'Backbeat', 'Off-beats', 'Eighths', 'Scattered', 'Comping', 'Broken', 'Dotted', 'Strong beats', 'Sparse', 'Off-beats', 'Comping', 'Sparse'] as const;
/** The bass's Off-beats: each beat its note, the & its octave (bassFigure()) */
export const BASS_OFFBEATS = 12;
/** The bass's Comping: its line on the Charleston figures the chords' Comping plays (bassFigure()) */
export const BASS_COMPING = 13;
/** The bass's Sparse: the chord's note where it comes in, then a note or two a bar anywhere (bassFigure()) */
export const BASS_SPARSE = 14;
/** The Broken rhythm's index: chord tones one after another, an 8th each */
export const BROKEN = 8;
/** The Dotted rhythm's index: hits on groups of 8ths, 3+3+2 in 4/4 (figureGroups()) */
export const DOTTED = 9;
/** The Sparse rhythm's index: a hit or two per bar, anywhere (sparseHits()) */
export const SPARSE = 11;
/** The order the Rhythm dropdown lists them: on the beat from held to busy, then off the beat, then free (indices of RHYTHMS; new ones are appended there, saved settings keep theirs) */
export const RHYTHM_ORDER = [0, 10, 1, 3, 5, 8, 2, 9, 7, 4, 11, 6];

/** The 8ths of a span, from its start (ticks from the span's start) */
function eighthsOf(span: { t: number; end: number }, meter: Meter): number[] {
  const out: number[] = [];
  const eighth = PPQ / 2;
  void meter;
  for (let t = Math.ceil(span.t / eighth) * eighth; t < span.end - 0.5; t += eighth) out.push(t - span.t);
  return out;
}

/**
 * A bar's 8ths in groups for Dotted: 3+3+2 per eight, the rest as 3s and 2s (7: 3+2+2, 6: 3+3,
 * 5: 3+2, 4: 2+2); a single 8th left over joins the group before
 */
export function figureGroups(eighths: number): number[] {
  const out: number[] = [];
  let rest = Math.max(1, Math.round(eighths));
  while (rest >= 8) {
    out.push(3, 3, 2);
    rest -= 8;
  }
  while (rest > 4) {
    out.push(3);
    rest -= 3;
  }
  if (rest === 4) out.push(2, 2);
  else if (rest === 1 && out.length) out[out.length - 1]++;
  else if (rest > 0) out.push(rest);
  return out;
}

/** Where Dotted's groups start within a span (song ticks) */
function figureStarts(span: { t: number; end: number }, meter: Meter): number[] {
  const bar = barTicks(meter);
  const eighth = PPQ / 2;
  const offs: number[] = [];
  let at = 0;
  for (const g of figureGroups(bar / eighth)) {
    offs.push(at * eighth);
    at += g;
  }
  const out: number[] = [];
  for (let b = Math.floor(span.t / bar); b * bar < span.end; b++) for (const o of offs) if (b * bar + o >= span.t - 0.5 && b * bar + o < span.end - 0.5) out.push(b * bar + o);
  return out;
}

/**
 * Irregular hits: each 16th of the span may hit, by a density that changes from bar to bar (some
 * bars nearly empty, some busy) and leans off the beat; a hit sometimes runs into the next 16th
 * (a burst). Positions come from the bar and the seed, so a bar plays the same each time round
 */
function scatteredHits(span: { t: number; end: number }, meter: Meter, seed: number): Hit[] {
  const sixteenth = PPQ / 4;
  const bar = barTicks(meter);
  const offs = beatOffsets(meter);
  const hits: Hit[] = [];
  let burst = false;
  for (let t = Math.ceil(span.t / sixteenth) * sixteenth; t < span.end - 0.5; t += sixteenth) {
    const b = Math.floor(t / bar);
    const at = ((t % bar) + bar) % bar;
    const i = Math.round(at / sixteenth);
    const density = 0.12 + 0.4 * hashRoll(seed + 911, b, 999, 2);
    const onBeat = offs.some((o) => Math.abs(o - at) < 0.5);
    const onEighth = Math.abs(at % (PPQ / 2)) < 0.5;
    const chance: number = density * (onBeat ? 0.7 : onEighth ? 1.3 : 0.8) + (burst ? 0.35 : 0);
    burst = hashRoll(seed + 911, b, i, 1) < chance;
    if (burst) hits.push({ t: t - span.t, d: sixteenth, v: 70 + Math.round(25 * hashRoll(seed + 911, b, i, 3)) });
  }
  // at least one hit for the chord, on an 8th of it
  if (!hits.length) {
    const len = span.end - span.t;
    const t = Math.floor((hashRoll(seed + 911, Math.floor(span.t / bar), 77, 4) * len) / (PPQ / 2)) * (PPQ / 2);
    hits.push({ t: Math.min(t, Math.max(0, len - sixteenth)), d: sixteenth, v: 80 });
  }
  // each up to the next hit (an 8th at most)
  hits.forEach((h, k) => (h.d = Math.min(PPQ / 2, (k + 1 < hits.length ? hits[k + 1].t : span.end - span.t) - h.t) * 0.9));
  return hits;
}

/**
 * Sparse: a bar's own hits (ticks from its 1): none, one or two (one the most often), each on a
 * beat, on an & or a 16th before a beat (the off-beats a little likelier), at least a beat apart.
 * From the bar and the seed, so a bar plays the same each time round
 */
function sparseBar(b: number, meter: Meter, seed: number): Hit[] {
  const bar = barTicks(meter);
  const sixteenth = PPQ / 4;
  const offs = beatOffsets(meter);
  const r = (i: number, k: number) => hashRoll(seed + 4421, b, i, k);
  const c = r(0, 1);
  const count = c < 0.2 ? 0 : c < 0.75 ? 1 : 2;
  // the places a hit may go, weighted: beats, &s (an 8th after a beat, before the next), a 16th before a beat or the next 1
  const cands: { t: number; w: number }[] = [];
  offs.forEach((o, i) => {
    const next = i + 1 < offs.length ? offs[i + 1] : bar;
    cands.push({ t: o, w: 1 });
    if (o + PPQ / 2 < next - 0.5) cands.push({ t: o + PPQ / 2, w: 1.4 });
    if (next - sixteenth > o + 0.5 && next - sixteenth !== o + PPQ / 2) cands.push({ t: next - sixteenth, w: 1.1 });
  });
  const hits: Hit[] = [];
  for (let h = 0; h < count; h++) {
    const free = cands.filter((c) => hits.every((x) => Math.abs(x.t - c.t) >= PPQ - 0.5));
    if (!free.length) break;
    let x = r(h + 1, 3) * free.reduce((sum, c) => sum + c.w, 0);
    const pick = free.find((c) => (x -= c.w) < 0) ?? free[free.length - 1];
    hits.push({ t: pick.t, d: PPQ, v: 76 + Math.round(10 * r(h + 1, 4)) });
  }
  return hits.sort((a, b) => a.t - b.t);
}

/** Sparse: a bar's hits as played (ticks from its 1): its own, less one too close after the previous bar's last (¾ beat) */
function sparseKept(b: number, meter: Meter, seed: number): Hit[] {
  const bar = barTicks(meter);
  const before = sparseBar(b - 1, meter, seed);
  const last = before.length ? before[before.length - 1].t - bar : -Infinity;
  return sparseBar(b, meter, seed).filter((h) => h.t - last >= PPQ * 0.75);
}

/**
 * Sparse over a chord's span: the bars' own hits (sparseKept(), at their places in the song, so
 * live and a kept loop play the same), and a chord coming in (`enters`) is struck once near where
 * it comes in (on it, an 8th or a 16th later; an 8th late when a hit just before is too close), the
 * loudest, so no change goes unheard. It takes the place of its bar's own hits after it (a chord
 * lasting the bar keeps one of them half the time). Each rings up to the next hit, about a beat
 */
function sparseHits(span: { t: number; end: number }, meter: Meter, seed: number, enters: boolean): Hit[] {
  const bar = barTicks(meter);
  const len = span.end - span.t;
  const near = PPQ * 0.75;
  // the bars' own hits around the span, in song ticks
  const all: Hit[] = [];
  for (let b = Math.floor(span.t / bar) - 1; b * bar < span.end; b++) for (const h of sparseKept(b, meter, seed)) all.push({ ...h, t: b * bar + h.t });
  let hits = all.filter((h) => h.t >= span.t - 0.5 && h.t < span.end - 0.5).map((h) => ({ ...h, t: Math.max(0, h.t - span.t) }));
  if (enters && !hits.some((h) => h.t < PPQ - 0.5)) {
    const prev = all.filter((h) => h.t < span.t - 0.5).pop();
    const r = hashRoll(seed + 4421, Math.round(span.t), 9, 5);
    let t = r < 0.45 ? 0 : r < 0.8 ? PPQ / 2 : PPQ / 4;
    if (prev && span.t + t - prev.t < near) t = PPQ / 2;
    if (t >= len - PPQ / 4) t = 0;
    // the entry's bar: its own hits after it go; a chord lasting the bar or longer keeps one of them half the time
    const entryBar = Math.floor((span.t + t) / bar);
    let left = len >= bar - 0.5 && hashRoll(seed + 4421, Math.round(span.t), 9, 6) < 0.5 ? 1 : 0;
    hits = [
      { t, d: PPQ, v: 90 },
      ...hits.filter((h) => h.t >= t + near && (Math.floor((span.t + h.t) / bar) !== entryBar || left-- > 0))
    ];
  }
  hits.forEach((h, k) => (h.d = Math.min(PPQ * 1.1, (k + 1 < hits.length ? hits[k + 1].t : len) - h.t) * 0.9));
  return hits.filter((h) => h.d > 1);
}

/** Charleston patterns in a bar (ticks from its 1, 4/4 positions; cut to shorter bars) */
const CHARLESTON: number[][] = [
  [0, 36], // the Charleston: 1, & of 2
  [0, 36], // (twice as likely)
  [12, 48], // reverse: & of 1, 3
  [0, 36, 84], // with a push on the & of 4
  [36, 84], // only the off-beats
  [0, 60] // 1 and & of 3
];

/** Comping: a Charleston pattern per bar (the same each time round); a short hit, the 1 a little longer */
function charlestonHits(span: { t: number; end: number }, meter: Meter, seed: number): Hit[] {
  const bar = barTicks(meter);
  const hits: Hit[] = [];
  for (let b = Math.floor(span.t / bar); b * bar < span.end; b++) {
    const pattern = CHARLESTON[Math.floor(hashRoll(seed + 2203, b, 5, 6) * CHARLESTON.length)];
    pattern.forEach((p, i) => {
      const t = b * bar + p;
      if (p < bar && t >= span.t && t < span.end) hits.push({ t: t - span.t, d: p === 0 ? PPQ * 0.9 : PPQ * 0.45, v: i === 0 ? 88 : 80 });
    });
  }
  if (!hits.length) hits.push({ t: 0, d: PPQ * 0.45, v: 80 });
  hits.forEach((h, k) => (h.d = Math.min(h.d, (k + 1 < hits.length ? hits[k + 1].t : span.end - span.t) - h.t - 1)));
  return hits.filter((h) => h.d > 0);
}

/**
 * Swing: within each beat its second half moves later (by `swing` × half of an 8th, up to a dotted
 * feel; 0.67 is a triplet swing) and everything in it is stretched along, so 16ths keep their order
 */
export function swingWarp(t: number, swing: number): number {
  if (!swing) return t;
  const beat = Math.floor(t / PPQ) * PPQ;
  const at = t - beat;
  const half = PPQ / 2;
  const mid = half + swing * (half / 2);
  return beat + (at < half ? (at * mid) / half : mid + ((at - half) * (PPQ - mid)) / half);
}

/** A note swung: its start and its end moved by the warp */
function swungNote(n: LineNote, swing: number): LineNote {
  if (!swing) return n;
  const t = swingWarp(n.t, swing);
  const end = swingWarp(n.t + n.d, swing);
  return { ...n, t, d: Math.max(1, end - t) };
}

/** The hits of one chord span, by rhythm style */
/** Where a bar's strong beats are (ticks into it): its 1 and its middle (1 and 3 in 4/4, 1 and 4 in 6/8 and 5/4; 3/4 and 7/8 only the 1) */
export function strongOffsets(meter: Meter): number[] {
  const offs = beatOffsets(meter);
  const mid = offs.length % 2 === 0 ? offs.length / 2 : offs.length >= 5 ? Math.ceil(offs.length / 2) : -1;
  return [0, ...(mid > 0 ? [offs[mid]] : [])];
}

export function hitsOf(style: number, span: { t: number; end: number }, meter: Meter, segs: Segment[], seed = 0, enters = true): Hit[] {
  const len = span.end - span.t;
  const beats = segs.filter((s) => s.t >= span.t && s.t < span.end);
  const eighth = PPQ / 2;
  switch (style) {
    case 0: // a held chord
      return [{ t: 0, d: len, v: 76 }];
    case 1: // every beat, the bar's 1 louder
      return beats.map((s) => ({ t: s.t - span.t, d: (s.end - s.t) * 0.9, v: s.beat === 0 ? 90 : 72 }));
    case 2: // pushed: the chord comes an 8th early and holds, a short hit on the following beat's &
      return [
        { t: -eighth, d: len - eighth * 0.2, v: 92 },
        ...(len >= PPQ * 2 ? [{ t: len - PPQ - eighth, d: eighth * 0.8, v: 68 }] : [])
      ];
    case 3: // chops on the bar's backbeats (2 and 4; in x/8 the later groups)
      return beats.filter((s) => s.beat % 2 === 1).map((s) => ({ t: s.t - span.t, d: Math.min(eighth, s.end - s.t) * 0.7, v: 84 }));
    case 6: // scattered: irregular comping on 8ths and 16ths, a different pattern every bar (with the seed)
      return scatteredHits(span, meter, seed);
    case SPARSE: // Sparse: a hit or two per bar, a chord coming in struck once (with the seed)
      return sparseHits(span, meter, seed, enters);
    case 7: // Comping: 1 and the & of 2 (the Charleston), with variations per bar (with the seed)
      return charlestonHits(span, meter, seed);
    case 10: {
      // Strong beats: the bar's 1 and its middle (1 and 3 in 4/4, 1 and 4 in 6/8 and 5/4; 3/4 only
      // the 1), each up to the next; a chord coming in between them is struck where it comes in
      const bar = barTicks(meter);
      const strong = strongOffsets(meter);
      const at: number[] = [];
      for (let b = Math.floor(span.t / bar); b * bar < span.end; b++) for (const o of strong) if (b * bar + o >= span.t - 0.5 && b * bar + o < span.end - 0.5) at.push(b * bar + o - span.t);
      if (!at.length || at[0] > 0.5) at.unshift(0);
      return at.map((t, i) => ({ t, d: ((i + 1 < at.length ? at[i + 1] : len) - t) * 0.9, v: Math.abs((((span.t + t) % bar) + bar) % bar) < 0.5 ? 90 : 82 }));
    }
    case 9: {
      // Dotted: on each group's start, the bar's 1 louder, each up to the next
      const starts = figureStarts(span, meter);
      if (!starts.length) return [{ t: 0, d: len * 0.9, v: 88 }];
      const bar = barTicks(meter);
      return starts.map((t, i) => {
        const until = i + 1 < starts.length ? starts[i + 1] : span.end;
        return { t: t - span.t, d: (until - t) * 0.9, v: Math.abs(((t % bar) + bar) % bar) < 0.5 ? 92 : 86 };
      });
    }
    case 8: // Broken: every 8th one tone (spanNotes), the bar's 1 a little louder, the &s lighter
      return eighthsOf(span, meter).map((t) => {
        const at = (((span.t + t) % barTicks(meter)) + barTicks(meter)) % barTicks(meter);
        const beat = beatOffsets(meter).some((o) => Math.abs(o - at) < 0.5);
        return { t, d: eighth * 0.9, v: at < 0.5 ? 86 : beat ? 78 : 72 };
      });
    case 5: // every 8th, driving: the bar's 1 loudest, then the beats, the &s lighter
      return eighthsOf(span, meter).map((t) => {
        const at = (((span.t + t) % barTicks(meter)) + barTicks(meter)) % barTicks(meter);
        const beat = beatOffsets(meter).some((o) => Math.abs(o - at) < 0.5);
        return { t, d: eighth * 0.8, v: at < 0.5 ? 96 : beat ? 86 : 72 };
      });
    default: // the & of every beat (in x/8: the middle of each group)
      return beats.map((s) => {
        const mid = s.t + Math.max(eighth, Math.floor((s.end - s.t) / 2 / eighth) * eighth);
        return { t: mid - span.t, d: Math.min(eighth * 0.7, s.end - mid), v: s.beat === 0 ? 80 : 74 };
      }).filter((x) => x.t < len && x.d > 0);
  }
}

/** Where chords stay clear down low: lowest note, close intervals over it (low interval limits) */
const FLOOR = 48; // C3: nothing under it
const CLOSE_FLOOR = 52; // E3: no second under it, no third under D3
function mud(v: number[]): number {
  let c = 0;
  for (let i = 0; i < v.length; i++) {
    if (v[i] < FLOOR) c += 6 + (FLOOR - v[i]);
    if (i === 0) continue;
    const gap = v[i] - v[i - 1];
    if (gap <= 2 && v[i - 1] < CLOSE_FLOOR + 3) c += 6;
    else if (gap <= 4 && v[i - 1] < CLOSE_FLOOR - 2) c += 4;
  }
  return c;
}

/**
 * The chords' range: under a line that sits high, over one that sits low (as a right hand
 * over a bass line), in the middle for a wide one; `register` shifts it (semitones)
 */
export function registerFor(line: LineNote[], register = 0): { low: number; high: number; over: boolean; around: boolean } {
  const sorted = line.map((n) => n.n).sort((a, b) => a - b);
  const at = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 72);
  const lineLow = at(0.2);
  const lineHigh = at(0.8);
  // under the line, as a pianist's left hand under a melody: centred 8 semitones under its lower notes,
  // never under G3 (lower gets muddy) nor over G#4; a line lower than that has the chords around it,
  // only a bass line (under E3) has them over it. It moves smoothly with the line, no jumps
  const bassLine = lineHigh < BASS_LINE_UNDER;
  const centre = bassLine
    ? Math.min(64, Math.max(CENTRE_LOW + 4, lineHigh + 8))
    : Math.min(CENTRE_HIGH, Math.max(CENTRE_LOW, lineLow - 8));
  const low = centre - 7;
  const high = centre + 8;
  const over = bassLine;
  const around = !over && lineLow - 1 < high - 2;
  const shift = Math.round(register);
  return { low: Math.max(FLOOR - 12, low + shift), high: Math.min(108, high + shift), over, around };
}

/** Chords centre: not under G3, not over G#4 (a 15-semitone range around it) */
const CENTRE_LOW = 55;
const CENTRE_HIGH = 68;
/** A line all under this (E3) is a bass line: the chords go over it */
const BASS_LINE_UNDER = 52;

/** A hit's length: 0 a stab (a 16th at most), 0.5 the rhythm's own, 1 up to the next hit (legato) */
function hitLength(hit: Hit, next: number, length: number): number {
  const stab = Math.min(hit.d, PPQ / 4 * 0.8);
  const legato = Math.max(hit.d, next - hit.t - 1);
  return length < 0.5 ? lerp(stab, hit.d, length * 2) : lerp(hit.d, legato, (length - 0.5) * 2);
}

/**
 * How far off the beat a position is: -1 on a bar's 1, -0.5 on its middle beat (3 in 4/4),
 * 0.3 on the other beats (the backbeat), 0.7 on an 8th between, 1 on a 16th (syncopated)
 */
function offBeatness(t: number, meter: Meter): number {
  const bar = barTicks(meter);
  const at = ((t % bar) + bar) % bar;
  const offs = beatOffsets(meter);
  const beat = offs.findIndex((o) => Math.abs(o - at) < 0.5);
  if (beat === 0) return -1;
  if (beat > 0) return offs.length % 2 === 0 && beat === offs.length / 2 ? -0.5 : 0.3;
  return Math.abs(at % (PPQ / 2)) < 0.5 ? 0.7 : 1;
}

/**
 * How late a voice comes in when chords unfold: 0 the triad (root, third, fifth; sus and
 * fourths chords all), 1 the 7th, 6th or a diminished fifth, 2 the 9th
 */
function tensionRank(n: number, c: Chord): number {
  const i = (n - c.root + 120) % 12;
  if (c.quality === 'q' || c.quality === 'sus4' || c.quality === 'sus2') return i === 0 || QUALITY[c.quality].includes(i) ? 0 : 2;
  if (i === 0 || i === 3 || i === 4 || i === 7) return 0;
  if (i === 6 && c.quality !== 'dim') return 2;
  if (i === 2 || i === 1 || i === 5) return 2;
  return 1; // 6 (dim), 8, 9, 10, 11
}

/** The rhythm's index in RHYTHMS */
export function styleOf(o: HarmonyOptions): number {
  return Math.min(RHYTHMS.length - 1, Math.floor(Math.max(0, Math.min(1, o.rhythm)) * RHYTHMS.length));
}

export interface Range {
  low: number;
  high: number;
  over: boolean;
  /** the chords sit around the line (it's too low to go under): crossing it is fine */
  around: boolean;
  shift: number;
}

export function rangeFor(line: LineNote[], o: HarmonyOptions): Range {
  const reg = registerFor(line, o.register ?? 0);
  // open voicings need room: with Spread the range grows downwards (the top stays where it was,
  // under the line), to G2 at most, over a bass zone to C3
  const down = Math.round(spreadOf(o) * 14);
  // a register moved towards the line may cross into it
  return {
    low: o.low ?? Math.min(reg.low, Math.max(o.shell ? FLOOR : WIDE_FLOOR, reg.low - down)),
    high: o.high ?? reg.high,
    over: reg.over,
    around: reg.around,
    shift: Math.round(o.register ?? 0)
  };
}

/** Wide voicings go down to G2 at most (a left hand's fifth; lower is the bass's); over a bass zone to C3 */
const WIDE_FLOOR = 43;

function spreadOf(o: HarmonyOptions): number {
  return Math.max(0, Math.min(1, o.spread ?? 0));
}

/** A 9th (or b9) of the chord: no low note of an open voicing */
function isNinth(n: number, root: number): boolean {
  const i = (n - root + 120) % 12;
  return i === 1 || i === 2;
}

/** A voicing's width wanted by Spread (semitones, 0: no wish, as always) */
function spreadWish(spread: number): number {
  return spread <= 0 ? 0 : 12 + spread * 13;
}

/** A chord's voicing: near the last one, clear of the line's notes (`lineNotes`: sounding with it) */
export function voiceChord(chord: Chord, key: Key, o: HarmonyOptions, lineNotes: number[], prev: number[] | null, r: Range): number[] {
  const { low, high, over, around, shift } = r;
  const tones = voicedTones(chord, key, o.colour, lineNotes.map((n) => n % 12), o.harmony, !!o.shell);
  // power chords (Colour at its very bottom): root, fifth and the octave, no third
  const spread = spreadOf(o);
  const wish = isPower(o) ? 0 : spreadWish(spread);
  let cands = isPower(o) ? powerVoicings(chord, low, high) : voicings(tones, low, high, spread, chord.root % 12);
  if (!cands.length) cands = voicings(QUALITY[chord.quality].map((x) => (chord.root + x) % 12), low - 3, high + 7);
  if (!cands.length) cands = [QUALITY[chord.quality].map((x) => low + ((chord.root + x - low + 120) % 12))].map((v) => v.sort((a, b) => a - b));
  const cost = (v: number[]) =>
    (prev ? movement(prev, v) : 0) +
    // kept near the middle of its range, so the voicing doesn't wander off (and Register moves it)
    Math.abs(v.reduce((a, b) => a + b, 0) / v.length - (low + high) / 2) * (prev ? 0.6 : 2) +
    // no voice a half step from the line
    v.filter((x) => lineNotes.some((m) => m - x === 1 || x - m === 1)).length * 4 +
    (around
      ? 0
      : over
        ? Math.max(0, (lineNotes.length ? Math.max(...lineNotes) : 0) + Math.min(0, shift) - v[0]) * 0.8
        : // a wide voicing reaches down for its width, not up over the line
        Math.max(0, v[v.length - 1] - (lineNotes.length ? Math.min(...lineNotes) : 127) - Math.max(0, shift)) * (wish ? 0.8 + 2 * spread : 0.8)) +
    mud(v) +
    // Spread: narrower than wished costs (a wide voicing still moves smoothly)
    (wish ? Math.max(0, wish - (v[v.length - 1] - v[0])) * (0.5 + spread) : 0) +
    // and a 9th doesn't go to the bottom of an open voicing (it sounds as the bass)
    (wish && isNinth(v[0], chord.root) ? 8 : 0);
  return cands.reduce((a, b) => (cost(b) < cost(a) ? b : a), cands[0]);
}

/** Each rhythm's loudest hit (hitsOf): its strong hits bark when the accents are in the middle */
const STYLE_LOUDEST = [76, 90, 92, 84, 80, 96, 92, 88, 86, 92, 90, 90];

/**
 * Dynamics of a hit (`o.dynamics`: 0 even … 1 barking). How strong a hit is comes from the
 * accent setting (on or off the beat), or, when that's in the middle, from the rhythm's own
 * pattern (its louder hits; with Pads a chord coming in on the bar's 1). Strong hits get louder
 * and shorter, up to e-piano barks (velocity 112–127, a short stab); the others get softer and
 * held longer; every bar of four a little swell (with the seed). Returns the velocity change
 * and the length (undefined: the usual)
 */
function dynamicsOf(hit: Hit, style: number, pos: number, next: number, o: HarmonyOptions, meter: Meter): { dv: number; d?: number; floor?: number } {
  const D = Math.max(0, Math.min(1, o.dynamics ?? 0));
  if (D < 0.02) return { dv: 0 };
  const a = o.accents ?? 0;
  const bar = barTicks(meter);
  const onOne = Math.abs(((pos % bar) + bar) % bar) < 0.5;
  const e = Math.max(
    -1,
    Math.min(
      1,
      Math.abs(a) >= 0.15
        ? a * offBeatness(pos, meter) * 1.4
        : style === 0
          ? onOne ? 0.6 : 0
          : // the rhythm's loudest hits are its strong ones
            0.6 - (STYLE_LOUDEST[style] - hit.v) / 12
    )
  );
  const usual = hitLength(hit, next, o.length ?? 0.5);
  // a swell over four bars: softer at the start, fuller towards the fourth
  const barNo = Math.floor(pos / bar);
  const swell = D * ((((barNo % 4) + 4) % 4) / 3 - 0.5) * 14 + D * (hashRoll(o.seed + 3301, barNo, 1, 2) - 0.5) * 8;
  if (e > 0.3) {
    // a bark: up to 112–127, a short stab (an 8th at most)
    const target = 112 + 15 * e;
    const dv = (target - hit.v) * D + swell * 0.5;
    // held chords (Pads, a push) bark and ring on; in the other rhythms a bark is a short stab
    if (style === 0 || usual > PPQ * 1.5) return { dv };
    const stab = Math.min(usual, PPQ * 0.4);
    return { dv, d: lerp(usual, stab, Math.min(1, D * 1.3)) };
  }
  // the cushion: softer (not under about 45, where an e-piano stops sounding) and held on towards the next hit
  const dv = -D * (20 + 12 * Math.max(0, -e)) + swell;
  const legato = Math.max(hit.d, next - hit.t - 1);
  return { dv, d: lerp(usual, Math.max(usual, legato), D * 0.7), floor: Math.min(hit.v, 45) };
}

/**
 * The notes a voiced chord plays over its span (song or loop ticks) in the rhythm, with
 * build-up and expression. `wrap`: a loop's length (a push before 0 goes at its end), 0 = none
 */
export function spanNotes(
  chord: Chord,
  v: number[],
  s: { t: number; end: number },
  segs: Segment[],
  style: number,
  o: HarmonyOptions,
  meter: Meter,
  wrap: number,
  enters = true
): LineNote[] {
  const notes: LineNote[] = [];
  const unfold = Math.max(0, Math.min(1, o.unfold ?? 0));
  const ranks = v.map((n) => tensionRank(n, chord));
  const most = Math.max(...ranks);
  const spanLen = s.end - s.t;
  // where each tension tone comes in (from the chord's start, on the 8th grid): later with more build-up
  const enter = (r: number) => {
    if (!r || unfold < 0.15) return -Infinity;
    const at = Math.round((spanLen * unfold * r) / (most + 1) / (PPQ / 2)) * (PPQ / 2);
    return Math.min(Math.max(PPQ / 2, at), spanLen - PPQ / 2);
  };
  const hits = hitsOf(style, s, meter, segs, o.seed, enters);
  if (style === BROKEN) return brokenNotes(chord, v, s, hits, o, meter, wrap);
  hits.forEach((hit, h) => {
    // the next hit of this chord (or the next chord's, pushed an 8th early with Pushes)
    const next = h + 1 < hits.length ? hits[h + 1].t : spanLen - (style === 2 ? PPQ / 2 : 0);
    const pos = s.t + hit.t;
    const where = pos < 0 && wrap ? pos + wrap : pos;
    const accent = (o.accents ?? 0) * 22 * offBeatness(where, meter);
    // dynamics: strong hits bark (loud and short), the others are a soft held cushion
    const dyn = dynamicsOf(hit, style, where, next, o, meter);
    const d0 = dyn.d ?? hitLength(hit, next, o.length ?? 0.5);
    // a strum: down (low notes first) or up (high first, lighter); Down & up: down on the beats
    const strum = o.strum ?? 0;
    const up = strum === 2 || (strum === 3 && offBeatness(where, meter) > 0.3);
    let rolled = 0;
    v.forEach((n, k) => {
      const late = enter(ranks[k]);
      let from = Math.max(hit.t, late);
      let until = hit.t + d0;
      if (late > hit.t && until - late < PPQ / 4) {
        // a tension tone coming in after a short hit: its own short hit there, if it's before the next one
        if (late >= next - PPQ / 4 || late < hit.t + PPQ / 4) return;
        from = late;
        until = Math.min(next, late + Math.max(PPQ / 4, d0));
      }
      // a tension tone too late for this hit waits for a later one
      if (until - from < (from > hit.t ? PPQ / 4 : 0.5)) return;
      // rolled bottom up: a few ticks per voice that starts with the hit; strummed: a fraction of one
      const order = up ? v.length - 1 - k : k;
      const strumAt = strum && from === hit.t ? order * STRUM_STEP : 0;
      const roll = (from === hit.t ? rolled++ * 1.5 * Math.min(1, unfold * 2) : 0) + strumAt;
      const start = s.t + from + roll;
      // a rolled voice keeps its length (up to the next hit)
      let d = Math.min(s.t + until + roll, s.t + Math.max(until, next)) - start;
      let t = start;
      if (wrap) {
        // a push into bar 1 goes at the loop's end and rings on into the next round's 1
        if (t < 0) t += wrap;
        else d = Math.min(d, wrap - t);
      }
      d = Math.max(1, d);
      let vel = hit.v + dyn.dv + (from > hit.t ? -6 : accent);
      if (dyn.floor) vel = Math.max(dyn.floor, vel);
      if (ranks[k]) vel += (o.tensions ?? 0) * 22;
      // later strings a little softer, an upstroke lighter
      if (strum && from === hit.t) vel -= order * 3 + (up ? 8 : 0);
      if (o.vary) vel += (hashRoll(o.seed + 7919, Math.round(t * 8), n, 3) - 0.5) * 2 * 14 * o.vary;
      notes.push(swungNote({ t, d, n, v: Math.round(Math.max(1, Math.min(127, vel))) }, o.swing ?? 0));
    });
  });
  return notes;
}

/**
 * Broken-chord figures over a voicing's tones (indices, low to high), each played an 8th a tone
 * and repeated: up and down, Alberti (low, high, middle, high), rising, broken thirds
 */
const BROKEN_FIGURES: { weight: number; of: (n: number) => number[] }[] = [
  { weight: 0.35, of: (n) => [...Array(n).keys(), ...Array.from({ length: Math.max(0, n - 2) }, (_, i) => n - 2 - i)] },
  { weight: 0.25, of: (n) => (n < 3 ? [0, 1] : n === 3 ? [0, 2, 1, 2] : [0, n - 2, 1, n - 2]) },
  { weight: 0.2, of: (n) => [...Array(n).keys()] },
  { weight: 0.2, of: (n) => (n < 4 ? (n < 3 ? [0, 1] : [0, 2, 1, 2]) : [0, 2, 1, 3]) }
];

function brokenFigure(r: number): number {
  let acc = 0;
  for (let i = 0; i < BROKEN_FIGURES.length; i++) {
    acc += BROKEN_FIGURES[i].weight;
    if (r < acc) return i;
  }
  return 0;
}

/**
 * Broken chords: one tone of the voicing per 8th in a figure that starts over with each chord and
 * each bar. Played as a pianist would, the same each time round (with the seed): a figure lasts two
 * bars, a phrase's fourth bar may turn to another, now and then the last 8th before a bar or chord
 * splits into two 16ths (a neighbour leading into the next 1), an & is left out, or a chord opens with its top tone too. Short: detached;
 * from the middle of Length tones ring on, at Long to the chord's end (as with the pedal down), a
 * tone stopping where it comes round again. The lowest and the highest tone lean out a little; Human
 * also loosens the timing
 */
function brokenNotes(chord: Chord, v: number[], s: { t: number; end: number }, hits: Hit[], o: HarmonyOptions, meter: Meter, wrap: number): LineNote[] {
  const tones = [...v].sort((a, b) => a - b);
  const top = tones.length - 1;
  const spanLen = s.end - s.t;
  const len = o.length ?? 0.5;
  const vary = o.vary ?? 0;
  const bar = barTicks(meter);
  const sixteenth = PPQ / 4;
  const salt = o.seed + 4409;
  // what is played: tone index, start (from the span's start), velocity change, the hit it belongs to
  const events: { i: number; t: number; dv: number; h: number }[] = [];
  hits.forEach((hit, h) => {
    const pos = s.t + hit.t;
    const barNo = Math.floor(pos / bar);
    const barStart = barNo * bar;
    // the figure: one per two bars, a phrase's fourth bar sometimes turns to another
    let f = brokenFigure(hashRoll(salt, Math.floor(barNo / 2), 1, 1));
    if (((barNo % 4) + 4) % 4 === 3 && hashRoll(salt, barNo, 2, 1) < 0.5) f = (f + 1 + Math.floor(hashRoll(salt, barNo, 3, 1) * 3)) % BROKEN_FIGURES.length;
    const fig = BROKEN_FIGURES[f].of(tones.length);
    // its place in the figure: from the chord's start or the bar line, whichever is later
    const from = Math.max(s.t, barStart);
    const k = Math.round((pos - from) / (PPQ / 2));
    const at = ((pos % bar) + bar) % bar;
    const onBeat = beatOffsets(meter).some((b) => Math.abs(b - at) < 0.5);
    const r = (x: number) => hashRoll(salt, Math.round(pos * 8), x, 2);
    // an & left out now and then (never the chord's first tone)
    if (h > 0 && !onBeat && r(1) < 0.12) return;
    const i = fig[k % fig.length];
    events.push({ i, t: hit.t, dv: i === 0 && k === 0 ? 4 : i === top ? 2 : -1, h });
    // the chord opens with its top tone as well (ringing on only)
    if (h === 0 && len >= 0.5 && top >= 2 && i !== top && r(2) < 0.3) events.push({ i: top, t: hit.t + 0.3, dv: -10, h });
    // the last 8th before a bar line or the chord's end: two 16ths, the second leading into the 1 (not the low tone)
    const nextT = h + 1 < hits.length ? hits[h + 1].t : spanLen;
    const endsHere = h + 1 >= hits.length || Math.floor((s.t + nextT) / bar) !== barNo;
    if (endsHere && nextT - hit.t >= PPQ / 2 - 0.5 && spanLen >= PPQ && r(3) < 0.18) events.push({ i: i === 1 || top < 1 ? top : 1, t: hit.t + sixteenth, dv: -6, h });
  });
  events.sort((a, b) => a.t - b.t);
  const notes: LineNote[] = [];
  events.forEach((e, j) => {
    const hit = hits[e.h];
    const n = tones[e.i];
    const step = (j + 1 < events.length ? events[j + 1].t : spanLen) - e.t;
    const pos = s.t + e.t;
    const where = pos < 0 && wrap ? pos + wrap : pos;
    const dyn = dynamicsOf(hit, BROKEN, where, e.t + step, o, meter);
    const short = Math.min(step, PPQ / 2);
    const ring = len < 0.5 ? lerp(Math.min(short, sixteenth * 0.8), short * 0.9, len * 2) : lerp(short * 0.9, spanLen - e.t, (len - 0.5) * 2);
    let d = len >= 0.5 ? Math.max(ring, Math.min(dyn.d ?? 0, spanLen - e.t)) : (dyn.d ?? ring);
    // a tone stops where it comes round again
    const again = events.find((x, m) => m > j && tones[x.i] === n);
    if (again) d = Math.min(d, again.t - e.t - 0.5);
    // Human: up to about ±10 ms at 120 BPM, a chord's first tone never early
    const jitter = vary ? (hashRoll(salt, Math.round(pos * 8), n, 4) - 0.5) * vary : 0;
    let t = pos + (e.t === 0 ? Math.abs(jitter) : jitter);
    if (wrap) {
      if (t < 0) t += wrap;
      else d = Math.min(d, wrap - t);
    }
    let vel = hit.v + dyn.dv + e.dv + (o.accents ?? 0) * 22 * offBeatness(where, meter);
    if (dyn.floor) vel = Math.max(dyn.floor, vel);
    if (tensionRank(n, chord)) vel += (o.tensions ?? 0) * 22;
    if (vary) vel += (hashRoll(o.seed + 7919, Math.round(t * 8), n, 3) - 0.5) * 2 * 14 * vary;
    notes.push(swungNote({ t, d: Math.max(1, d), n, v: Math.round(Math.max(1, Math.min(127, vel))) }, o.swing ?? 0));
  });
  return notes;
}

/**
 * A pedal point on the tonic holds under a chord unless a tone of the chord lies a half step above
 * it (a minor 9th over the held bass: the bII, an A7 over a C pedal); a major 7th under a chord, a
 * 4th or a tritone are the pedal's colour and stay
 */
export function pedalHolds(chord: Chord, tonic: number): boolean {
  return !QUALITY[chord.quality].some((i) => (chord.root + i) % 12 === (tonic + 1) % 12);
}

/** A strum's spread per note, in ticks (about 8 ms at 120 BPM) */
const STRUM_STEP = 0.4;

const BASS_LOW = 28; // E1
const BASS_HIGH = 52; // E3

/** Pitch class `pc` nearest to `to`, kept within lo…hi */
function nearestPitch(pc: number, to: number, lo = BASS_LOW, hi = BASS_HIGH): number {
  let n = to + ((((pc - to) % 12) + 18) % 12) - 6;
  while (n < lo) n += 12;
  while (n > hi) n -= 12;
  return n;
}

/** The beats (beat groups) of a span, song or loop ticks */
function spanBeats(s: { t: number; end: number }, meter: Meter): { t: number; strong: boolean; first: boolean }[] {
  const bar = barTicks(meter);
  const offs = beatOffsets(meter);
  const mid = offs.length % 2 === 0 ? offs.length / 2 : -1;
  const out: { t: number; strong: boolean; first: boolean }[] = [];
  for (let b = Math.floor(s.t / bar); b * bar < s.end; b++) {
    offs.forEach((o, i) => {
      const t = b * bar + o;
      if (t >= s.t - 0.5 && t < s.end - 0.5) out.push({ t, strong: i === 0 || i === mid, first: i === 0 });
    });
  }
  if (!out.length || out[0].t > s.t + 0.5) out.unshift({ t: s.t, strong: true, first: false });
  return out;
}

/**
 * The bass of a chord span. With `bassMove` 0 its root held (octave 2, on the chord's 1, pushed
 * with it); with more: root and fifth on the strong beats, then an approach note into the next
 * chord's root (`next`, pitch class; null: unknown, back to its own), then walking on every beat,
 * then 8th skips. `prev`: the last bass note (voice leading). Returns the notes and the last pitch
 */
export function bassLine(
  chord: Chord,
  s: { t: number; end: number },
  key: Key,
  next: number | null,
  prev: number | null,
  o: HarmonyOptions,
  style: number,
  meter: Meter,
  wrap: number
): { notes: LineNote[]; last: number } {
  const m = Math.max(0, Math.min(1, o.bassMove ?? 0));
  const push = style === 2 ? -PPQ / 2 : 0;
  const place = (t0: number, d0: number, n: number, v: number): LineNote => {
    // swung on the song's grid, before a loop's wrap
    const sw = swungNote({ t: t0, d: d0, n, v }, o.swing ?? 0);
    let t = sw.t;
    let d = sw.d;
    // an anticipation of bar 1 goes at the loop's end and rings on into the next round
    if (wrap && t < 0) t += wrap;
    else if (wrap) d = Math.min(d, wrap - t);
    return { t, d: Math.max(1, d), n, v: Math.round(Math.max(1, Math.min(127, v))) };
  };
  const roll = (a: number, b: number) => hashRoll(o.seed + 4243, Math.round(s.t), a, b);
  if (o.pedal && pedalHolds(chord, key.tonic)) {
    // a pedal point: the key's tonic under every chord, struck again where a chord comes in (softer
    // within a bar); with more Bass moves it jumps to its octave on the strong beats now and then
    const n = 36 + ((key.tonic - 36 + 120) % 12);
    const bar = barTicks(meter);
    const onOne = Math.abs(((s.t % bar) + bar) % bar) < 0.5;
    const held: RawBass[] = [{ t: s.t + push, until: s.end + push, n, v: onOne ? 96 : 80, first: true }];
    if (m >= 0.35 && n + 12 <= BASS_HIGH) {
      let up = false;
      for (const b of spanBeats(s, meter)) {
        if (!b.strong || b.t <= s.t || roll(Math.round(b.t), 7) >= m) continue;
        up = !up;
        held[held.length - 1].until = b.t;
        held.push({ t: b.t, until: s.end + push, n: up ? n + 12 : n, v: 82, first: false });
      }
    }
    const raw = syncopate(bassFigure(held, s, style, o, meter), o, push !== 0, roll);
    return { notes: raw.map((r) => place(r.t, r.d ?? (r.until - r.t) * (raw.length > 1 ? lerp(0.55, 0.97, o.length ?? 0.5) : 0.95), r.n, r.v)), last: n };
  }
  if (m < 0.2) {
    const n = 36 + ((chord.root - 36 + 120) % 12);
    const held: RawBass[] = [{ t: s.t + push, until: s.end + push, n, v: 96, first: true }];
    const raw = syncopate(bassFigure(held, s, style, o, meter), o, push !== 0, roll);
    return { notes: raw.map((r) => place(r.t, r.d ?? (r.until - r.t) * (raw.length > 1 ? lerp(0.55, 0.97, o.length ?? 0.5) : 0.95), r.n, r.v)), last: n };
  }
  const tones = QUALITY[chord.quality];
  const fifthI = tones.includes(7) ? 7 : tones.includes(6) ? 6 : tones.includes(8) ? 8 : 7;
  const chordPcs = tones.map((i) => (chord.root + i) % 12);
  const scale = scaleOf(key);
  const beats = spanBeats(s, meter);
  // the root low, near the last bass note
  const root = prev === null ? 36 + ((chord.root - 36 + 120) % 12) : nearestPitch(chord.root, prev, 31, 47);
  const fifth = nearestPitch(chord.root + fifthI, root - (root >= 40 ? 3 : -3));
  // which beats sound and what they play
  const slot: (number | null)[] = beats.map(() => null);
  const kind: string[] = beats.map(() => '');
  slot[0] = root;
  kind[0] = 'root';
  const strong = beats.map((b, i) => i > 0 && b.strong);
  if (!strong.some(Boolean) && beats.length >= 2) strong[Math.floor(beats.length / 2)] = true;
  let alt = 0;
  strong.forEach((x, i) => {
    if (!x) return;
    alt++;
    // root and fifth by turns; with more movement the root comes back an octave up now and then
    const octave = alt % 2 === 0 && m >= 0.35 && roll(i, 1) < m && root + 12 <= BASS_HIGH;
    slot[i] = alt % 2 === 1 ? fifth : octave ? root + 12 : root;
    kind[i] = alt % 2 === 1 ? 'fifth' : 'root';
  });
  const last = beats.length - 1;
  if (m >= 0.45 && last >= 1) {
    // into the next chord: a half step, a scale step or its fifth
    const target = nearestPitch(next ?? chord.root, slot[last - 1] ?? root);
    const r = roll(last, 2);
    const chromatic = m >= 0.7 ? 0.55 : 0.25;
    let a: number;
    if (r < chromatic) a = target + (roll(last, 3) < 0.6 ? -1 : 1);
    else if (r < chromatic + 0.3) {
      const below = scale.map((pc) => nearestPitch(pc, target - 2)).filter((n) => n < target && n >= target - 2);
      const above = scale.map((pc) => nearestPitch(pc, target + 2)).filter((n) => n > target && n <= target + 2);
      a = (roll(last, 4) < 0.5 ? below[0] : above[0]) ?? below[0] ?? above[0] ?? target - 1;
    } else a = nearestPitch((next ?? chord.root) + 7, target);
    if (a === slot[last - 1]) a = target - 1; // not the note before again
    if (a < BASS_LOW) a += 12;
    if (a > BASS_HIGH) a -= 12;
    slot[last] = a;
    kind[last] = 'approach';
  }
  if (m >= 0.7) {
    // walking: every beat, scale and chord tones from the root towards the approach note
    const end = slot[last] ?? root;
    for (let i = 1; i < beats.length; i++) {
      if (slot[i] !== null && (kind[i] === 'approach' || kind[i] === 'root')) continue;
      const before = slot[i - 1]!;
      const f = i / Math.max(1, last);
      let ideal = root + (end - root) * f;
      // little way to go: an arch up (or down from high) through the chord
      if (Math.abs(end - root) <= 2) ideal += (root < 42 ? 1 : -1) * 5 * Math.sin(Math.PI * f);
      let best = before;
      let bestCost = Infinity;
      for (let n = BASS_LOW; n <= BASS_HIGH; n++) {
        const pc = n % 12;
        const inChord = chordPcs.includes(pc);
        if (!inChord && !scale.includes(pc)) continue;
        const cost =
          Math.abs(n - ideal) +
          (n === before || n === slot[i + 1] ? 3 : 0) +
          (Math.abs(n - before) > 7 ? 2 : 0) -
          (inChord ? (strong[i] ? 2 : 0.6) : 0) +
          roll(i, n) * 1.5;
        if (cost < bestCost) {
          bestCost = cost;
          best = n;
        }
      }
      slot[i] = best;
      kind[i] = 'walk';
    }
  }
  // the notes: each up to the next (with Length), velocity by weight
  const lenK = lerp(0.55, 0.97, o.length ?? 0.5);
  const raw: RawBass[] = [];
  const playing = beats.map((b, i) => ({ b, i })).filter(({ i }) => slot[i] !== null);
  playing.forEach(({ b, i }, j) => {
    const t = b.t + (i === 0 ? push : 0);
    const until = j + 1 < playing.length ? playing[j + 1].b.t : s.end + push;
    let v = kind[i] === 'root' && b.first ? 100 : b.strong ? 92 : kind[i] === 'approach' ? 88 : 84;
    v += (o.accents ?? 0) * 10 * offBeatness(b.t, meter);
    // skips: an 8th before the next note, its pitch again or the octave
    const skip = m >= 0.85 && until - t >= PPQ && roll(i, 6) < (m - 0.85) * 4 * 0.6;
    raw.push({ t, until: skip ? until - PPQ / 2 : until, n: slot[i]!, v, first: i === 0 });
    if (skip) {
      const nextPitch = j + 1 < playing.length ? slot[playing[j + 1].i]! : nearestPitch(next ?? chord.root, slot[i]!);
      const g = roll(i, 7) < 0.5 ? nextPitch : slot[i]! + (slot[i]! + 12 <= BASS_HIGH ? 12 : -12);
      raw.push({ t: until - PPQ / 2, until, n: g, v: v - 26, first: false, d: (PPQ / 2) * 0.6 });
    }
  });
  // the rhythm's figure (Eighths, Dotted, Off-beats, Comping, Sparse; the others as the line is)
  const pumped = bassFigure(raw, s, style, o, meter);
  const notes = syncopate(pumped, o, push !== 0, roll).map((r) => {
    let v = r.v;
    if (o.vary) v += (hashRoll(o.seed + 7919, Math.round(r.t * 8), r.n, 5) - 0.5) * 2 * 12 * o.vary;
    return place(r.t, r.d ?? (r.until - r.t) * lenK, r.n, v);
  });
  return { notes, last: slot[playing[playing.length - 1].i]! };
}

/**
 * The bass line in a rhythm's figure: Eighths pumps 8ths of each note, Dotted, Comping and Sparse
 * play their hits with the pitch the line has there, Off-beats bounces each beat to its octave on the &
 */
function bassFigure(raw: RawBass[], s: { t: number; end: number }, style: number, o: HarmonyOptions, meter: Meter): RawBass[] {
  const seed = o.seed ?? 0;
  if (style === 5) return pump(raw);
  if (style === BASS_OFFBEATS) return offBeats(raw);
  if (style === DOTTED) return onFigure(raw, figureStarts(s, meter));
  // the chords' Comping figures (with the same seed, so a bass and chords on Comping hit together)
  if (style === BASS_COMPING) return onFigure(raw, charlestonHits(s, meter, seed).map((h) => s.t + h.t));
  if (style === BASS_SPARSE) {
    // the bars' own hits (as the chords' Sparse), each ringing about a beat, longer with Length
    const ring = PPQ * lerp(0.5, 2, o.length ?? 0.5);
    const hits = sparseHits(s, meter, seed, false).map((h) => s.t + h.t);
    return onFigure(raw, hits).map((r, i) => ({ ...r, v: i === 0 ? r.v : r.v - 4, d: Math.max(1, Math.min(r.until - r.t, ring) * 0.95) }));
  }
  return raw;
}

/**
 * The line on a figure's hits (song ticks): a note on each (and where the chord comes in), each with
 * the pitch the line has there, so a root and fifth line on Dotted plays root, root, fifth; skips are left out
 */
function onFigure(raw: RawBass[], starts: number[]): RawBass[] {
  const main = raw.filter((r) => r.d === undefined);
  if (!main.length) return raw;
  const first = main[0].t;
  const end = main[main.length - 1].until;
  const ts = [first, ...starts.filter((t) => t > first + PPQ / 4 && t < end - PPQ / 4)];
  return ts.map((t, i) => {
    const src = main.filter((r) => r.t <= t + 0.5).pop() ?? main[0];
    return { t, until: i + 1 < ts.length ? ts[i + 1] : end, n: src.n, v: i === 0 ? src.v : src.v - 6, first: i === 0 };
  });
}

/** Off-beats: each note on its beats, its octave on the &s (a little louder: the bounce), skips as they are */
function offBeats(raw: RawBass[]): RawBass[] {
  const out: RawBass[] = [];
  for (const r of raw) {
    if (r.d !== undefined) {
      out.push(r);
      continue;
    }
    // the low note and its octave, inside the bass's range (too high to go up: the beats an octave down)
    const high = r.n + 12 <= BASS_HIGH ? r.n + 12 : r.n;
    const low = high === r.n && r.n - 12 >= BASS_LOW ? r.n - 12 : r.n;
    for (let t = r.t; t < r.until - PPQ / 4; t += PPQ / 2) {
      const and = Math.abs(((t % PPQ) + PPQ) % PPQ - PPQ / 2) < 0.5;
      out.push({ t, until: Math.min(r.until, t + PPQ / 2), n: and ? high : low, v: and ? r.v - 2 : t === r.t ? r.v : r.v - 8, first: r.first && t === r.t });
    }
  }
  return out;
}

/** Each note as 8ths of its pitch up to the next note (skips stay as they are) */
function pump(raw: RawBass[]): RawBass[] {
  const out: RawBass[] = [];
  for (const r of raw) {
    if (r.d !== undefined) {
      out.push(r);
      continue;
    }
    for (let t = r.t; t < r.until - PPQ / 4; t += PPQ / 2) {
      out.push({ t, until: Math.min(r.until, t + PPQ / 2), n: r.n, v: t === r.t ? r.v : r.v - 10, first: r.first && t === r.t });
    }
  }
  return out;
}

interface RawBass {
  t: number;
  /** where the next note comes in */
  until: number;
  n: number;
  v: number;
  /** the chord's first note */
  first: boolean;
  /** a fixed length (skips) */
  d?: number;
}

/**
 * Syncopation of a chord's bass notes (`o.syncopation`, with the seed): the first note
 * anticipated an 8th, tied over the 1 (unless pushed already); others moved onto the "and";
 * from the middle up re-strikes on the "and" of a held note, near the top 16th pickups just
 * before the next beat (the octave, the fifth or the note again)
 */
function syncopate(raw: RawBass[], o: HarmonyOptions, pushed: boolean, roll: (a: number, b: number) => number): RawBass[] {
  const y = Math.max(0, Math.min(1, o.syncopation ?? 0));
  if (y < 0.05) return raw;
  const end = raw.length ? raw[raw.length - 1].until : 0;
  // moves: the first note anticipated, others onto the "and"
  let moved = raw.map((r, j) => {
    let t = r.t;
    if (r.first && !pushed && roll(j, 11) < y * 0.7) t -= PPQ / 2;
    else if (!r.first && r.d === undefined && roll(j, 12) < y * 0.45) t += PPQ / 2;
    return { ...r, t, v: r.v + (t !== r.t ? 8 : 0) };
  });
  // one note per place (a moved note wins over a skip there), each up to the next
  moved.sort((a, b) => a.t - b.t || Number(a.d !== undefined) - Number(b.d !== undefined));
  moved = moved.filter((r, i) => i === 0 || r.t - moved[i - 1].t >= PPQ / 8);
  moved.forEach((r, i) => (r.until = i + 1 < moved.length ? moved[i + 1].t : end));
  moved = moved.filter((r) => r.until - r.t >= PPQ / 8);
  // re-strikes in a held note's time: the "and" after it, near the top the 16th before the next beat
  const out: RawBass[] = [];
  moved.forEach((n, j) => {
    out.push(n);
    if (n.d !== undefined || y < 0.35 || n.until - n.t < PPQ || roll(j, 13) >= (y - 0.35) * 1.4) return;
    const sixteenth = y > 0.65 && roll(j, 14) < (y - 0.65) * 2.2;
    const at = sixteenth ? Math.ceil((n.t + PPQ / 2) / PPQ) * PPQ - PPQ / 4 : Math.floor(n.t / (PPQ / 2) + 1) * (PPQ / 2);
    if (at <= n.t + PPQ / 4 || at >= n.until - PPQ / 8) return;
    const pick = roll(j, 15);
    const pitch =
      pick < 0.4 && n.n + 12 <= BASS_HIGH ? n.n + 12 : pick < 0.65 && n.n + 7 <= BASS_HIGH ? n.n + 7 : pick < 0.8 && n.n - 5 >= BASS_LOW ? n.n - 5 : n.n;
    out.push({ t: at, until: n.until, n: pitch, v: n.v - (sixteenth ? 14 : 8), first: false, d: sixteenth ? (PPQ / 4) * 0.8 : undefined });
    n.until = at;
  });
  return out;
}

/** Bass notes in time order, each cut where the next one starts (a pushed chord cuts the one before) */
export function tidyBass(notes: LineNote[], length = 0): LineNote[] {
  // stable: at the same place the later chord's note (an anticipation) comes last and wins
  notes.sort((a, b) => a.t - b.t);
  for (let i = notes.length - 2; i >= 0; i--) if (notes[i + 1].t - notes[i].t < PPQ / 8) notes.splice(i, 1);
  for (let i = 0; i + 1 < notes.length; i++) notes[i].d = Math.max(1, Math.min(notes[i].d, notes[i + 1].t - notes[i].t - 1));
  // a loop's last note rings into the next round up to its first note
  const last = notes[notes.length - 1];
  if (length && last) last.d = Math.max(1, Math.min(last.d, length - last.t + notes[0].t - 1));
  return notes;
}

export function harmonize(line: LineNote[], length: number, meter: Meter, o: HarmonyOptions): Accompaniment {
  const p = progress(line, length, meter, o);
  const style = styleOf(o);
  const r = rangeFor(line, o);
  const sp = spans(p);
  const sounding = (s: { t: number; end: number }) => line.filter((n) => n.t < s.end && n.t + n.d > s.t).map((n) => n.n);
  // twice round: the first chord's voicing follows on from the last
  const voiced: number[][] = [];
  let prev: number[] | null = null;
  for (let round = 0; round < 2; round++) {
    sp.forEach((s, i) => {
      voiced[i] = prev = voiceChord(s.chord, p.key, o, sounding(s), prev, r);
    });
  }
  const notes: LineNote[] = [];
  const bass: LineNote[] = [];
  // the bass twice round as well: the first chord's root follows on from the last note
  let low: number | null = null;
  for (let round = 0; round < 2; round++) {
    sp.forEach((s, i) => {
      const b = bassLine(s.chord, s, p.key, sp[(i + 1) % sp.length].chord.root, low, o, style, meter, length);
      low = b.last;
      if (round === 1) bass.push(...b.notes);
    });
  }
  sp.forEach((s, i) => notes.push(...spanNotes(s.chord, voiced[i], s, p.segments, style, o, meter, length)));
  notes.sort((a, b) => a.t - b.t || a.n - b.n);
  // the pedal from each chord's notes as they come (a push before its span unwrapped), each chord's
  // changes up to where the next chord's begin
  let pedal: number[] | undefined;
  if (o.sustain && sp.length) {
    const per = sp.map((s, i) => spanPedal(spanNotes(s.chord, voiced[i], s, p.segments, style, o, meter, 0), s, o.sustain!, meter));
    const changes: PedalChange[] = [];
    per.forEach((cs, i) => {
      const next = i + 1 < per.length ? per[i + 1] : per[0].map((c) => ({ ...c, t: c.t + length }));
      const until = next.length ? next[0].t : Infinity;
      changes.push(...cs.filter((c) => c.t < until));
    });
    pedal = pedalSeries(changes, length);
  }
  return { progression: p, notes, bass: tidyBass(bass, length), rhythm: RHYTHMS[style], ...(pedal ? { pedal } : {}) };
}

// ---------------------------------------------------------------- the sustain pedal

/** The Sustain choices (HarmonyOptions.sustain) */
export const SUSTAINS = ['Off', 'Chord', 'Beats', 'Accents', 'Strong beats'];

/** A change of the sustain pedal (positions as the notes') */
export interface PedalChange {
  t: number;
  down: boolean;
}

/** Lifted this long before a change (ticks): the dampers fall before the new notes */
const PEDAL_LIFT = 0.5;
/** Pressed again this long after it: the new notes are down, the old ones damped (syncopated pedalling) */
const PEDAL_PRESS = 1;
/** Note starts closer than this to a hit's first belong to it (a strum's or a roll's later voices) */
const HIT_SPREAD = 5;

/**
 * The sustain pedal over a chord span, worked as a keyboard player in a band does, from the notes
 * the span plays (a push before `span.t` included): changes in time order, lifted again before
 * `span.end`. 1 Chord: down just after the chord comes in, up right before the next. 2 Beats:
 * lifted and pressed again on every beat. 3 Accents: down on the loudest hits (and a bar's 1),
 * which ring up to the next hit; the softer hits stay short. 4 Strong beats: down on the bar's 1
 * and its middle, lifted on the other beats (dry backbeats in 4/4)
 */
export function spanPedal(notes: LineNote[], span: { t: number; end: number }, mode: number, meter: Meter): PedalChange[] {
  if (!mode || !notes.length) return [];
  const out: PedalChange[] = [];
  const repedal = (b: number) => out.push({ t: b - PEDAL_LIFT, down: false }, { t: b + PEDAL_PRESS, down: true });
  const lift = (b: number) => out.push({ t: b - PEDAL_LIFT, down: false });
  const first = Math.min(...notes.map((n) => n.t));
  const bar = barTicks(meter);
  const inBar = (t: number) => ((t % bar) + bar) % bar;
  if (mode === 1) repedal(first);
  else if (mode === 3) {
    // the hits: note starts grouped, each as loud as its loudest note
    const hits: { t: number; v: number; size: number }[] = [];
    for (const n of [...notes].sort((a, b) => a.t - b.t)) {
      const h = hits[hits.length - 1];
      if (h && n.t - h.t < HIT_SPREAD) {
        h.v = Math.max(h.v, n.v);
        h.size++;
      } else hits.push({ t: n.t, v: n.v, size: 1 });
    }
    // a tension tone coming in on its own isn't a hit (it would lift under the chord), unless
    // the chord is played a tone at a time (Broken)
    const chordal = hits.filter((h) => h.size >= 2).length * 2 >= hits.length;
    const real = chordal ? hits.filter((h) => h.size >= 2 || h === hits[0]) : hits;
    const loudest = Math.max(...real.map((h) => h.v));
    for (const h of real) {
      const one = inBar(h.t) < 0.5 || bar - inBar(h.t) < 0.5;
      if (h.v >= loudest - 6 || one) repedal(h.t);
      else lift(h.t);
    }
  } else {
    // on the beats (2) or only the strong ones (4); the chord's first hit counts as its first beat
    const strong = strongOffsets(meter);
    const isStrong = (t: number) => strong.some((o) => Math.abs(inBar(t) - o) < 0.5);
    const offs = beatOffsets(meter);
    if (mode === 2 || isStrong(span.t)) repedal(first);
    else lift(first);
    for (let b = Math.floor(span.t / bar); b * bar < span.end; b++) {
      for (const o of offs) {
        const t = b * bar + o;
        if (t < Math.max(span.t, first) + PPQ / 4 || t > span.end - PPQ / 4) continue;
        if (mode === 2 || isStrong(t)) repedal(t);
        else lift(t);
      }
    }
  }
  lift(span.end);
  return out;
}

/**
 * A loop's pedal changes (in time order, positions before 0 or past its end wrapping round) as a
 * gesture series: [0, value at its 1, t, value, …]; a change just before the end (EARLY) belongs to
 * the next round's 1, as the loop player has it
 */
export function pedalSeries(changes: PedalChange[], length: number): number[] {
  if (!changes.length) return [];
  const at = changes
    .map((c, i) => {
      let t = ((c.t % length) + length) % length;
      if (t > length - EARLY) t -= length;
      return { t, v: c.down ? 127 : 0, i };
    })
    .sort((a, b) => a.t - b.t || a.i - b.i);
  // at the 1: what the last change before it left (going round: the last of all)
  const before = at.filter((c) => c.t <= 0);
  const start = (before.length ? before[before.length - 1] : at[at.length - 1]).v;
  const series = [0, start];
  let last = start;
  for (const c of at) {
    if (c.t <= 0 || c.v === last) continue;
    series.push(Math.round(c.t * 8) / 8, c.v);
    last = c.v;
  }
  return series;
}
