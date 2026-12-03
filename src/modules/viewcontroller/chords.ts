/**
 * Chords zones: a zone set to "Play chords" or "Play bass" (⋯ menu) plays to another zone's
 * line. While running and without its loop playing it follows live (one decision per line,
 * zone/live-chords.ts, so a chords and a bass zone on one line agree); its loop is made of
 * the chords (Loop chip on a chords zone without a loop, or when the line zone closes a loop),
 * and remembers them (`Zone.chordPlan`) for its chord names and for redoing it when a setting
 * changes. The block (`.chords-block` in the zone template) holds Follows, Style, Rhythm, two
 * pads, More and the actions; in the track view it is the dock's Chords tab. In the cards a
 * zone shows only a summary row (`.chords-sum`), its Edit opens the Chords sheet
 * (`#chordsSheet`), which draws a block of its own for the zone it shows, with the line's chords
 * and bass zones as chips in its header.
 */
import { Zone } from '../zone/zone-class';
import { Take } from '../zone/take';
import { Meter, barTicks } from '../meter';
import { PPQ } from '../zone/seq-layer';
import { takeStore } from '../take-store';
import { timeline, nowTick, NoteHistory } from '../timeline';
import { escapeHTML, setRangeValue } from '../domutils';
import { toast } from './toast';
import { harmonize, progress, segmentsOf, chordName, keyName, RHYTHMS, RHYTHM_ORDER, DOTTED, SPARSE, BASS_OFFBEATS, BASS_COMPING, BASS_SPARSE, POWER_BELOW, FREE_FROM, LineNote, Chord, Key, HarmonyOptions, SegmentHint, HintSpan, chordOfNotes, hintsPerSegment, SUSTAINS } from '../zone/harmonize';
import { LiveChords, HeardNote, Follower, Send, heardChords, HEARD_BARS, PEDAL } from '../zone/live-chords';
import { SUSTAIN } from '../zone/gestures';
import { drumOptions, beatTimeOn } from '../zone/drums';
import { BEATS, BEAT_ORDER, SOUNDS } from '../zone/drum-kit';
import { kitHTML, syncKit, lightKit, kitFieldChanged, kitClick, kitSelectChanged, kitSaveKey, learnDrumNote, CommitZone } from './drum-kit-view';
import { PART_NAME, ChordPart, ChordPlan, ChordSettings, DEFAULT_CHORD_SETTINGS, DRUMS_FEEL, harmonyOptions, loopSig, BASS_RHYTHM_ORDER, rhythmFor, rhythmName } from '../zone/chord-settings';
import MIDI from '../midi';
import { STYLE_GROUPS, stylesIn, styleById, styleOrNone, styleSettings, differsFromStyle } from '../zone/chord-styles';
import { initSheetHeader, setSheetZone } from './editor-sheet';

interface Hooks {
  zones: () => Zone[];
  /** one undo step changing the zones at `indices` */
  commit: (indices: number[], label: string, change: () => void) => void;
  meter: () => Meter;
}

let hooks: Hooks;

// ------------------------------------------------------------------------------ zones

/** The zone a chords zone follows (null: none or gone) */
export function lineZoneOf(zone: Zone): Zone | null {
  if (!zone.chords) return null;
  return hooks.zones().find((z) => z.id === zone.chords!.follows && z !== zone && !z.chords) ?? null;
}

const PART_ORDER: Record<ChordPart, number> = { chords: 0, bass: 1, drums: 2 };

/**
 * The chords, bass and drums zones following `line`: chords first (their settings choose the chords),
 * the drums last (the engine renders them after the bass, whose notes their kick follows)
 */
export function followersOf(line: Zone): Zone[] {
  const zs = hooks.zones();
  return zs
    .filter((z) => z.chords && z.chords.follows === line.id && z !== line)
    .sort((a, b) => PART_ORDER[a.chords!.part] - PART_ORDER[b.chords!.part] || zs.indexOf(a) - zs.indexOf(b));
}

/** The chords and bass zones of a list (drums zones make no chord loops) */
function pitched(zs: Zone[]): Zone[] {
  return zs.filter((z) => z.chords!.part !== 'drums');
}

/** The zone choosing the chords of a line: its first chords (else bass) zone; drums never do */
function deciderOf(line: Zone): Zone | null {
  return pitched(followersOf(line))[0] ?? null;
}


/** The zone a chords zone follows, by name: "1 Lead", "Zone 3" */
export function lineLabel(z: Zone): string {
  const i = hooks.zones().indexOf(z);
  return z.label ? `${i + 1} ${z.label}` : `Zone ${i + 1}`;
}

function zoneName(z: Zone): string {
  return z.label || `Zone ${hooks.zones().indexOf(z) + 1}`;
}

/** Who a new chords zone follows: a zone with a loop, else with a sequence, else the first */
function defaultLine(zone: Zone): string {
  const cands = hooks.zones().filter((z) => z !== zone && !z.chords);
  const pick = cands.find((z) => z.loop) ?? cands.find((z) => lineOf(z)) ?? cands[0];
  return pick?.id ?? '';
}

/** Whether the zone's sequence hints chords (Chord hints on and Seq on): then it isn't part of the line */
export function hintsChords(zone: Zone): boolean {
  const seq = zone.sequence;
  return seq.chordHints && !seq.isDrumSequence;
}

/**
 * The chords the line zone's sequence hints over a loop of `length` whose bar 1 lies on song tick
 * `anchor`, per beat: its steps where they play in the song (step 1 on the arrangement's bar 1,
 * round and round, as playback runs them), so a loop gets the hints heard while it was played.
 * Conditions and chance aren't decided ahead here: every step with notes counts. Undefined without hints
 */
function loopHints(zone: Zone, length: number, anchor: number, meter: Meter): (SegmentHint | null)[] | undefined {
  const seq = zone.sequence;
  if (!hintsChords(zone) || !seq.active || seq.length < 1) return undefined;
  const ticks = seq.ticks;
  const len = seq.length;
  const spans: HintSpan[] = [];
  // from a cycle before the loop's start (a long step reaching into it)
  for (let k = Math.floor(anchor / ticks) - len; k * ticks < anchor + length; k++) {
    const st = seq.steps[((k % len) + len) % len];
    const hint = st && chordOfNotes(st.notesArray.map((n) => n.number));
    if (!hint) continue;
    const t = k * ticks - anchor;
    const end = Math.min(length, t + Math.max(1, st!.length) * ticks);
    if (end > 0) spans.push({ t: Math.max(0, t), end, hint });
  }
  if (!spans.length) return undefined;
  return hintsPerSegment(segmentsOf(length, meter), spans);
}

/**
 * The chords the line zone's sequence hints around run tick `pos`, at song positions: the hint steps
 * played lately and the ones coming within two bars and a beat (as playback will decide them;
 * the key is found from them before they play)
 */
function liveHints(line: Zone, pos: number, meter: Meter): HintSpan[] {
  const seq = line.sequence;
  if (!hintsChords(line) || !seq.active || seq.length < 1) return [];
  const off = timeline.sectionStart;
  const out: HintSpan[] = [];
  for (const h of seq.hintLog) {
    const hint = chordOfNotes(h.notes);
    if (hint && h.end > pos) out.push({ t: h.at - off, end: h.end - off, hint });
  }
  const ticks = seq.ticks;
  const until = pos + 2 * barTicks(meter) + PPQ;
  // the next step starts on the next step boundary (this tick's own: the zones play it after the chords)
  let at = Math.ceil(pos / ticks) * ticks;
  for (const { step, plays } of seq.upcoming()) {
    if (at >= until) break;
    const st = seq.steps[step];
    const hint = plays && st ? chordOfNotes(st.notesArray.map((n) => n.number)) : null;
    if (hint) out.push({ t: at - off, end: at + Math.max(1, st!.length) * ticks - off, hint });
    at += ticks;
  }
  return out;
}

/** The zone's line: its loop, else its melodic sequence (not when it hints chords), else its shown take; `hints`: the chords its sequence hints, per beat */
function lineOf(zone: Zone): { notes: LineNote[]; length: number; anchor: number; hints?: (SegmentHint | null)[] } | null {
  const src = lineNotesOf(zone);
  if (!src) return null;
  const hints = loopHints(zone, src.length, Math.max(0, src.anchor), hooks.meter());
  return hints ? { ...src, hints } : src;
}

function lineNotesOf(zone: Zone): { notes: LineNote[]; length: number; anchor: number } | null {
  if (zone.loop && zone.loop.notes.length) {
    return { notes: zone.loop.notes.map((n) => ({ t: n.t, d: n.d, n: n.n, v: n.v })), length: zone.loop.length, anchor: zone.looper.anchor };
  }
  const seq = zone.sequence;
  if (!seq.isDrumSequence && !hintsChords(zone) && seq.steps.some((s) => s && s.notesArray.length)) {
    const ticks = seq.ticks;
    const notes: LineNote[] = [];
    seq.steps.slice(0, seq.length).forEach((s, i) => {
      if (!s) return;
      for (const note of s.notesArray) notes.push({ t: i * ticks, d: Math.max(1, s.length * ticks * s.gateLength), n: note.number, v: note.velo });
    });
    return { notes, length: seq.length * ticks, anchor: 0 };
  }
  const shown = takeStore.shownTake(zone.id);
  if (shown) {
    const vis = shown.visibleNotes();
    if (vis.length) {
      const bar = barTicks(hooks.meter());
      const from = Math.floor(vis[0].s / bar) * bar;
      let end = 0;
      for (const n of vis) end = Math.max(end, n.s + n.d);
      const length = Math.max(bar, Math.ceil((end - from - 6) / bar) * bar);
      return { notes: vis.map((n) => ({ t: n.s - from, d: n.d, n: n.n, v: n.v })).filter((n) => n.t >= 0 && n.t < length), length, anchor: -1 };
    }
  }
  return null;
}

/** The followers of a chords zone's line (empty: none or no line) */
function fellowsOf(z: Zone): Zone[] {
  const line = lineZoneOf(z);
  return line ? followersOf(line) : [];
}

/** The bass zone playing under a chords zone (on the same line), if any; `fs`: the line's followers */
function bassUnder(z: Zone, fs = fellowsOf(z)): Zone | null {
  if (z.chords?.part !== 'chords') return null;
  // a bass holding a pedal point doesn't play the roots: the chords keep theirs
  return fs.find((f) => f !== z && f.chords!.part === 'bass' && f.chordSet.pedal !== 1) ?? null;
}

/** A follower's engine options: its settings, the zone's swing, shells over a bass zone; `fs`: the line's followers */
function optionsOf(z: Zone, fs = fellowsOf(z)): HarmonyOptions {
  const o = harmonyOptions(z.chordSet);
  // a second chords zone on the line keeps clear of the first (it doesn't double its notes)
  const lead = pitched(fs)[0];
  const above = z.chords?.part === 'chords' && lead && lead !== z && lead.chords?.part === 'chords' ? SECOND_CHORDS_ABOVE : 0;
  if (z.chords?.part === 'drums') return { ...o, swing: swingOf(z, fs), shell: false, licks: 0 };
  return { ...o, register: (o.register ?? 0) + above, swing: z.swingAmount, shell: !!bassUnder(z, fs) };
}

/** A drums zone swings as the line's chords zone does (they can't drift apart); alone, its own Swing */
function swingOf(z: Zone, fs = fellowsOf(z)): number {
  return (fs.find((f) => f.chords!.part === 'chords') ?? z).swingAmount;
}

/** How far a second chords zone on the same line sits above the first (semitones) */
const SECOND_CHORDS_ABOVE = 5;

// ------------------------------------------------------------------------------ live

/** One decision per followed line (by its zone id) */
const deciders = new Map<string, LiveChords>();
/** After the chords were switched on: the line's notes before this (session position) aren't heard */
const freshFrom = new Map<string, number>();

/** The clock's tick, for notes sent a little into it (strums) */
let tickMs = 20;
/** Note-ons waiting a few ms (a strum), by zone and pitch: a note-off sent now cancels them (nothing hangs) */
const waiting = new Map<string, ReturnType<typeof setTimeout>>();

/** Pedal changes waiting a few ms into their tick, per zone */
const pedalWaiting = new Map<Zone, Set<ReturnType<typeof setTimeout>>>();

const send: Send = (out, on, n, v, delay = 0) => {
  const zone = out as Zone;
  // a drums zone's notes are its sounds: the kit decides the note and channel
  const drums = zone.chords?.part === 'drums';
  if (n === PEDAL) {
    // the sustain pedal: through the zone's mix (your pedal, its loop's and the Pedal button hold it too).
    // A change sent now (a release at Stop, chords off, undo) cancels the zone's changes still
    // waiting, or a press a few ms into its tick would come after the lift and hold the pedal down
    const ms = delay * tickMs;
    const pending = pedalWaiting.get(zone) ?? new Set();
    if (ms < 1) {
      pending.forEach(clearTimeout);
      pedalWaiting.delete(zone);
      zone.gestureMix.chordsPedal(on);
      return;
    }
    const timer = setTimeout(() => {
      pending.delete(timer);
      zone.gestureMix.chordsPedal(on);
    }, ms);
    pending.add(timer);
    pedalWaiting.set(zone, pending);
    return;
  }
  const key = `${zone.id}:${n}`;
  const now = () => {
    if (drums) return zone.playDrum(n, on, v);
    const status = on ? MIDI.MESSAGE.NOTE_ON : MIDI.MESSAGE.NOTE_OFF;
    zone.handleMidi(status, Uint8Array.from([status, n, on ? v : 0]), true);
  };
  const ms = delay * tickMs;
  if (!on && ms < 1) {
    const w = waiting.get(key);
    if (w !== undefined) {
      // its note-on hasn't gone out yet: it won't
      clearTimeout(w);
      waiting.delete(key);
      return;
    }
  }
  if (ms < 1) {
    now();
    return;
  }
  const timer = setTimeout(() => {
    if (waiting.get(key) === timer) waiting.delete(key);
    now();
  }, ms);
  if (on) waiting.set(key, timer);
};

/** Plays live: switched on, and its loop isn't playing */
function playsLive(z: Zone): boolean {
  return !!z.chords && z.chordsOn && !(z.loop && z.loopOn);
}

/** The line as played, at song positions: what is played into the zone (also muted) and what its loop and sequence play */
function heard(line: Zone, songPos: number, meter: Meter): HeardNote[] {
  const offset = timeline.runStart + timeline.sectionStart;
  const now = offset + songPos;
  const from = Math.max(now - HEARD_BARS * barTicks(meter), offset, freshFrom.get(line.id) ?? -Infinity);
  const take = (h: NoteHistory, played: boolean) =>
    h
      .between(from, now + 1, 0)
      .filter((n) => n.start >= from && (played || !n.live))
      .map((n) => ({ s: n.start - offset, d: Math.max(1, (n.end ?? now) - n.start), n: n.pitch, v: n.velo, held: n.end === null }));
  return [...take(line.inputHistory, true), ...take(line.noteHistory, false)].sort((a, b) => a.s - b.s);
}

/** The line's take playing along while it sounds (its loop hasn't taken over): its notes are known ahead */
function takeAhead(line: Zone, pos: number): Take | null {
  const take = line.playingTake;
  if (!take || take.length <= 0 || !timeline.running) return null;
  if (line.loop && line.loopOn && pos - timeline.sectionStart >= line.looper.anchor) return null;
  return take;
}

/**
 * The notes of the line's take playing along still to come, from run tick `pos` (this tick's
 * own too: the zones play it after the chords) a bar and a beat ahead, at song positions;
 * null when it plays none (then the chords are guessed as for keys played)
 */
function ahead(line: Zone, pos: number, meter: Meter): HeardNote[] | null {
  const take = takeAhead(line, pos);
  if (!take) return null;
  const len = take.length;
  const end = take.offset + len;
  const until = pos + barTicks(meter) + PPQ;
  const anchor = line.takeAnchor;
  const out: HeardNote[] = [];
  // cycle by cycle from the one playing (run ticks), as the take player plays it
  for (let c = pos < anchor ? anchor : anchor + Math.floor((pos - anchor) / len) * len; c < until; c += len) {
    // sorted by t: from the first note at or after pos in this cycle
    const notes = take.notes;
    for (let i = take.firstAtOrAfter(take.offset + Math.max(0, pos - c)); i < notes.length; i++) {
      const n = notes[i];
      if (n.t >= end) break;
      const at = c + n.t - take.offset;
      if (at >= until) break;
      out.push({ s: at - timeline.sectionStart, d: Math.max(1, Math.min(n.d, end - n.t)), n: n.n, v: n.v, held: false });
    }
  }
  return out;
}

/** Every clock tick (run position): the live chords */
export function chordsTick(pos: number, tickIntervalMs = 0): void {
  if (!hooks) return;
  if (tickIntervalMs > 0) tickMs = tickIntervalMs;
  const zs = hooks.zones();
  const meter = hooks.meter();
  const songPos = pos - timeline.sectionStart;
  // lines someone follows (live or not: a loop kept later wants the chords heard)
  const followed = new Set<string>();
  for (const line of zs) {
    if (line.chords) continue;
    const all = followersOf(line);
    if (!all.length) continue;
    followed.add(line.id);
    const fs = all.filter(playsLive);
    let d = deciders.get(line.id);
    if (!fs.length) {
      if (d) d.stop(send);
      continue;
    }
    if (!d) deciders.set(line.id, (d = new LiveChords()));
    const followers: Follower[] = fs.map((z) => {
      const o = optionsOf(z, all);
      return { id: z.id, part: z.chords!.part, o, out: z, ...(z.chords!.part === 'drums' ? { drums: drumOptions(z.chordSet, o.swing ?? 0) } : {}) };
    });
    let notes: HeardNote[] | null = null;
    d.tick(songPos, () => (notes ??= heard(line, songPos, meter)), followers, meter, send, () => ahead(line, pos, meter), () => liveHints(line, pos, meter));
  }
  // lines gone or followed by nobody: their decisions go
  for (const [id, d] of deciders) {
    if (followed.has(id)) continue;
    d.stop(send);
    deciders.delete(id);
  }
  for (const id of freshFrom.keys()) if (!followed.has(id)) freshFrom.delete(id);
  chipsNextFrame();
}

let chipFrame = 0;

/** The chips and status lines follow on the next frame (once per frame, not on every tick) */
function chipsNextFrame(): void {
  if (chipFrame) return;
  chipFrame = requestAnimationFrame(() => {
    chipFrame = 0;
    updateChordChips();
  });
}

/** Start, Stop, an arrangement switch: live chords start over (the key stays, the chords heard go) */
export function chordsTransport(): void {
  for (const d of deciders.values()) {
    d.stop(send);
    d.log.clear();
  }
  updateChordChips();
}

/** The clock paused (the run goes on): live chords let go and come in again with the ticks; what was heard stays */
export function chordsPause(): void {
  for (const d of deciders.values()) d.stop(send);
  updateChordChips();
}

/** Panic: the synths were reset */
export function chordsPanic(): void {
  for (const d of deciders.values()) d.forget();
  for (const w of waiting.values()) clearTimeout(w);
  waiting.clear();
  for (const p of pedalWaiting.values()) p.forEach(clearTimeout);
  pedalWaiting.clear();
}

/** Switched on: the line's decider starts fresh (a new key, listening from now) */
function freshStart(line: Zone): void {
  const d = deciders.get(line.id);
  if (d) d.reset(send);
  freshFrom.set(line.id, timeline.running ? timeline.runStart + nowTick() : -Infinity);
}

// ------------------------------------------------------------------------------ loops

function loopOf(notes: LineNote[], length: number, pedal?: number[]): Take {
  const take = new Take();
  take.start = 0;
  take.length = length;
  take.notes = notes.map((n) => ({ t: n.t, d: n.d, n: n.n, v: n.v })).sort((a, b) => a.t - b.t);
  // the chords' sustain pedal: played and drawn as a loop's pedal
  if (pedal?.length) take.g = { [SUSTAIN]: pedal };
  return take;
}

/** A plan still matching its loop (the loop's notes weren't edited another way) */
function planOf(zone: Zone): ChordPlan | null {
  const p = zone.chordPlan;
  return p && zone.loop && p.sig === loopSig(zone.loop) && p.length === zone.loop.length ? p : null;
}

/** Loop signatures worked out in this task (a frame's chips and lanes ask several times per zone) */
let sigs: WeakMap<Take, number> | null = null;

/**
 * planOf() for showing (chips, status, lane names): the loop's signature is worked out once per
 * task (a loop's notes can be edited in place, so it isn't kept longer). Decisions use planOf()
 */
function shownPlanOf(zone: Zone): ChordPlan | null {
  const p = zone.chordPlan;
  const loop = zone.loop;
  if (!p || !loop || p.length !== loop.length) return null;
  if (!sigs) {
    sigs = new WeakMap();
    queueMicrotask(() => (sigs = null));
  }
  let sig = sigs.get(loop);
  if (sig === undefined) sigs.set(loop, (sig = loopSig(loop)));
  return p.sig === sig ? p : null;
}

/** The decision settings: the lead zone's (the first chords zone on the line) */
function leadOf(line: Zone): ChordSettings {
  return deciderOf(line)?.chordSet ?? DEFAULT_CHORD_SETTINGS;
}

/** Writes a follower's loop from a plan (inside a commit) */
function renderLoop(z: Zone, src: { notes: LineNote[]; length: number }, plan: { key: Key; chords: (Chord | null)[]; length: number }, lead: ChordSettings, anchor: number): void {
  const o = {
    ...optionsOf(z),
    harmony: lead.harmony,
    changes: lead.changes,
    seed: lead.seed,
    frozen: plan.chords,
    key: plan.key
  };
  const acc = harmonize(src.notes, src.length, hooks.meter(), o);
  const bass = z.chords!.part === 'bass';
  z.loop = loopOf(bass ? acc.bass : acc.notes, src.length, bass ? undefined : acc.pedal);
  z.loopOn = true;
  z.loopPlayer.release(true);
  z.looper.anchor = anchor;
  z.chordPlan = { key: acc.progression.key, length: src.length, chords: acc.progression.chords, sig: loopSig(z.loop) };
}

/** Where a chord loop's bar 1 goes: with the line's loop; a take lines up at the next bar */
function anchorFor(src: { anchor: number }): number {
  if (src.anchor >= 0) return src.anchor;
  if (!timeline.running) return 0;
  const bar = barTicks(hooks.meter());
  return Math.ceil((nowTick() - timeline.sectionStart) / bar) * bar;
}

/**
 * The line's chords as loops of its followers (`which`; one undo step). `fromLive`: the chords
 * heard while it played are kept; `fresh`: chosen anew (Harmony, Chord changes, Other chords), else each
 * keeps its own plan where it has one
 */
function makeLoops(line: Zone, which: Zone[], label: string, fromLive: boolean): boolean {
  const src = lineOf(line);
  if (!src) {
    toast(`${escapeHTML(lineLabel(line))} has no loop or sequence yet: record a loop there first`);
    return false;
  }
  const busy = which.find((z) => z.looper.mode !== 'idle');
  if (busy) {
    toast(`${escapeHTML(zoneName(busy))}: its loop is being recorded, finish that first`);
    return false;
  }
  const meter = hooks.meter();
  const lead = leadOf(line);
  let frozen: (Chord | null)[] | undefined;
  let key: Key | undefined;
  const d = deciders.get(line.id);
  if (fromLive && d && timeline.running) {
    const songNow = nowTick() - timeline.sectionStart;
    frozen = heardChords(d.log, segmentsOf(src.length, meter), src.length, src.anchor >= 0 ? src.anchor : 0, songNow);
    if (!frozen.some((c) => c)) frozen = undefined;
    if (d.key) key = d.key;
  }
  const p = progress(src.notes, src.length, meter, { ...harmonyOptions(lead), hints: src.hints, ...(frozen ? { frozen } : {}), ...(key ? { key } : {}) });
  const plan = { key: p.key, chords: p.chords as (Chord | null)[], length: src.length };
  const zs = hooks.zones();
  const anchor = anchorFor(src);
  hooks.commit(
    which.map((z) => zs.indexOf(z)),
    label,
    () => which.forEach((z) => renderLoop(z, src, plan, lead, anchor))
  );
  return true;
}

/** Loop chip of a chords zone without a loop: the chords heard (and the rest worked out) become the loop */
export function keepChords(zone: Zone): void {
  const line = lineZoneOf(zone);
  if (!line) {
    toast(`${escapeHTML(zoneName(zone))}: pick the zone it follows first`);
    return;
  }
  if (zone.chords?.part === 'drums') {
    toast(`${escapeHTML(zoneName(zone))}: drums play live for now, they don’t keep a loop yet`);
    return;
  }
  // the line's other followers get theirs too, so chords and bass stay together
  makeLoops(line, pitched(followersOf(line)).filter((z) => z === zone || (z.chordsOn && !planOf(z))), 'Keep Chords', true);
}

/** The line zone recorded or overdubbed its loop (an undo step already): its followers' chords become loops */
export function chordsLineLoopChanged(line: Zone): void {
  if (!hooks || line.chords) return;
  // followers set to follow live (their loop off) or with a loop edited by hand keep theirs
  const fs = pitched(followersOf(line)).filter((z) => z.chordsOn && (!z.loop || (z.loopOn && planOf(z))));
  if (fs.length) makeLoops(line, fs, 'Chords', true);
}

/** The zone's Swing changed (inside the action's undo step): its loop made of chords is played anew */
export function chordsSwingChanged(zone: Zone): void {
  const line = lineZoneOf(zone);
  const plan = planOf(zone);
  const src = line && lineOf(line);
  if (!zone.chords || !plan || !src || src.length !== plan.length) return;
  renderLoop(zone, src, plan, leadOf(line!), zone.looper.anchor);
}

/** A chords zone's Loop chip switched on again: in step with the line */
export function alignToLine(zone: Zone): void {
  const line = lineZoneOf(zone);
  const src = line && lineOf(line);
  if (src && zone.loop && src.anchor >= 0 && zone.loop.length === src.length) zone.looper.anchor = src.anchor;
}

// ------------------------------------------------------------------------------ role and switch

/** ⋯ menu: Play chords / Play bass (inside the action's undo step) */
export function playChords(zone: Zone, part: ChordPart): void {
  const was = zone.chords?.part;
  zone.setChordRole({ part, follows: zone.chords?.follows || defaultLine(zone) });
  // drums start in the middle of Soft ↔ Punchy (at Soft they play the side stick and no open hats)
  if (part === 'drums' && was !== 'drums') {
    if (zone.chordSet.bark === 0) zone.chordSet.bark = DRUMS_FEEL;
    zone.arrangements.forEach((a, i) => {
      const set = (a.chord_set ?? {}) as { bark?: number };
      if (i !== zone.currentArrangementIndex && !set.bark) a.chord_set = { ...set, bark: DRUMS_FEEL };
    });
  }
  zone.chordsOn = true;
  zone.chordSet.rhythm = rhythmFor(part, zone.chordSet.rhythm);
  // a loop it had (not made of chords) is kept, switched off: the zone follows live
  if (zone.loop && !planOf(zone)) zone.setLoopOn(false);
  const line = lineZoneOf(zone);
  if (line) freshStart(line);
  // which line it took (chosen for you): said once, changed in its settings
  const what = part === 'bass' ? 'a bass line' : part;
  toast(
    line
      ? `${escapeHTML(zoneNumberName(zone))} plays ${what} to ${escapeHTML(lineLabel(line))}`
      : `${escapeHTML(zoneNumberName(zone))} plays ${what}: add a zone to follow, then choose it in its settings`
  );
}

/** ⋯ menu: Stop playing chords: a normal zone again, its Seq and Arp switches back */
export function stopChords(zone: Zone): void {
  zone.setChordRole(null);
}

/** The chip: chords on/off (on: listening anew) */
export function toggleChords(zone: Zone): void {
  zone.setChordsOn(!zone.chordsOn);
  if (zone.chordsOn) {
    const line = lineZoneOf(zone);
    if (line && !followersOf(line).some((z) => z !== zone && playsLive(z))) freshStart(line);
  }
}

/** ⋯ menu entries for a zone */
export function chordsMenu(index: number): string[] {
  const zone = hooks?.zones()[index];
  if (!zone) return [];
  if (zone.chords) return [...(zone.loop ? [`${index}:zone_chords_clear`] : []), `${index}:zone_chords_stop`];
  // a zone others follow can't follow itself
  if (hooks.zones().some((z) => z.chords?.follows === zone.id)) return [];
  return [`${index}:zone_chords_play:chords`, `${index}:zone_chords_play:bass`, `${index}:zone_chords_play:drums`];
}

// ------------------------------------------------------------------------------ chip and lanes

/** The chord sounding (or, stopped, the loop's first one) */
/** The chord sounding now (stopped: the loop's first), '' when none */
function chordNow(zone: Zone): string {
  // the drums play no chord
  if (zone.chords?.part === 'drums') return '';
  const line = lineZoneOf(zone);
  const plan = shownPlanOf(zone);
  if (zone.loop && zone.loopOn && plan) {
    let at = 0;
    if (timeline.running) {
      const songNow = nowTick() - timeline.sectionStart;
      at = (((songNow - zone.looper.anchor) % plan.length) + plan.length) % plan.length;
    }
    const segs = segmentsOf(plan.length, hooks.meter());
    const i = segs.findIndex((s) => at >= s.t && at < s.end);
    const c = plan.chords[Math.max(0, i)];
    if (c) return chordName(c);
  }
  if (timeline.running && line && zone.chordsOn && playsLive(zone)) {
    const d = deciders.get(line.id);
    if (d?.chord) return chordName(d.chord);
  }
  // nothing sounding
  return '';
}

/** Whether a zone chooses the chords of its line (the first chords zone on it), else who does (drums never do) */
function leaderOf(zone: Zone): Zone | null {
  const line = lineZoneOf(zone);
  return line ? deciderOf(line) : null;
}

/**
 * Finish, Open end and Play on, for the block's actions (all, hidden: `showEnds()` shows them) and a
 * followed zone's mini lane (only those `shown`); `cls`: their look, `who`: the zones they end
 */
function endsHtml(cls: string, shown?: 'finish' | 'playon', who = 'every chords, bass and drums zone following the same zone'): string {
  const all = [
    { end: 'closed', label: 'Finish', title: `End with a cadence from the next bar line (IV, V7; the drums a fill) and the key’s chord held out, then stay silent while the clock runs on: ${who}` },
    { end: 'open', label: 'Open end', title: `End open from the next bar line: a bar of IV (the drums a fill), then the V held out, unresolved; then stay silent while the clock runs on: ${who}` },
    { end: 'on', label: 'Play on', title: `Play on: ${who} follow live again from the next beat` }
  ];
  return all
    .filter((a) => !shown || (a.end === 'on') === (shown === 'playon'))
    .map((a) => `<a class="${cls} cb-finish" data-end="${a.end}" title="${a.title}"${shown ? '' : ' hidden'}>${a.label}</a>`)
    .join('');
}

/** Which of Finish / Open end / Play on show for a line now: none while stopped or nothing plays live */
function endsShown(line: Zone | null): 'finish' | 'playon' | null {
  if (!line || !timeline.running) return null;
  const d = deciders.get(line.id);
  if (!d) return null;
  return d.finished || d.finishing ? 'playon' : 'finish';
}

function showEnds(root: ParentNode, line: Zone | null): void {
  const shown = endsShown(line);
  root.querySelectorAll<HTMLElement>('.cb-finish').forEach((a) => {
    const on = a.dataset.end === 'on' ? shown === 'playon' : shown === 'finish';
    if (a.hidden === on) a.hidden = !on;
  });
}

/**
 * Finish (`open`: ending on the V) or, while an ending is under way or done, Play on: for all
 * chords, bass and drums zones following the line, live (a chord loop playing goes on)
 */
function finishLine(line: Zone, end: 'closed' | 'open' | 'on'): void {
  const d = deciders.get(line.id);
  const fs = followersOf(line);
  if (!d || !timeline.running) {
    toast('Finish works while the chords play live');
    return;
  }
  if (end === 'on' || d.finished || d.finishing) {
    d.playOn();
    toast(`${escapeHTML(followerNames(fs))} play on`);
  } else {
    const meter = hooks.meter();
    const final = d.finish(nowTick() - timeline.sectionStart, meter, send, end === 'open');
    toast(
      final === null
        ? `${escapeHTML(followerNames(fs))} stop: nothing heard yet to end on`
        : `${escapeHTML(followerNames(fs))} ${end === 'open' ? 'end open' : 'finish'}: the last chord at bar ${Math.round(final / barTicks(meter)) + 1}`
    );
  }
  fs.forEach((z) => showStatus(z));
  updateFollowRows();
}

/** The status line of a chords zone's block: what it does now, in words, and a dot (live, loop, waiting) */
function statusOf(zone: Zone): { dot: 'live' | 'loop' | 'wait'; main: string; more: string[]; tag: string } {
  const st = statusSentence(zone);
  return { ...st, tag: tagOf(zone, st.dot) };
}

/** The status in two or three words, for the tag at the end of the Follows row */
function tagOf(zone: Zone, dot: 'live' | 'loop' | 'wait'): string {
  const line = lineZoneOf(zone);
  if (!line) return 'follows nothing';
  if (!zone.chordsOn) return 'off';
  // the loop's key while it plays, else the key heard live
  const plan = zone.loop && zone.loopOn ? shownPlanOf(zone) : null;
  const key = plan?.key ?? deciders.get(line.id)?.key;
  if (dot === 'loop') return `its loop · ${Take.lengthLabel(zone.loop!.length, hooks.meter())}`;
  if (!timeline.running) return 'stopped';
  const d = deciders.get(line.id);
  if (d?.finished) return 'finished';
  if (d?.finishing) return d.finishing === 'open' ? 'ending open' : 'finishing';
  // the drums play with the line before a key is found
  if (!key) return zone.chords?.part === 'drums' && d ? 'live' : 'listening…';
  // the line rests: the combo plays on, looser, waiting for it
  if (d?.waiting) return `waits for you · ${keyLabel(key)}`;
  return `live · ${keyLabel(key)}`;
}

function statusSentence(zone: Zone): { dot: 'live' | 'loop' | 'wait'; main: string; more: string[] } {
  const line = lineZoneOf(zone);
  if (!line) return { dot: 'wait', main: 'Not following a zone yet', more: ['choose one in its settings'] };
  const leader = leaderOf(zone);
  const from = leader && leader !== zone ? [`chords from ${zoneNumberName(leader)}`] : [];
  const plan = zone.loop && zone.loopOn ? shownPlanOf(zone) : null;
  const d = deciders.get(line.id);
  const key = plan?.key ?? d?.key;
  const keyText = key ? [`key ${keyLabel(key)}`] : [];
  if (!zone.chordsOn) return { dot: 'wait', main: 'Switched off', more: ['the chip in its header switches it on'] };
  if (zone.loop && zone.loopOn) {
    return {
      dot: 'loop',
      main: `Playing its loop (${Take.lengthLabel(zone.loop.length, hooks.meter())})`,
      // its loop holds the chords it kept (not necessarily the leading zone's now)
      more: ['Loop off: follow live', ...keyText]
    };
  }
  const label = lineLabel(line);
  if (!timeline.running) {
    return { dot: 'wait', main: 'Stopped', more: [`plays to ${label} while the clock runs`, ...(zone.loop ? ['its loop is kept, switched off'] : [])] };
  }
  if (d?.finished) return { dot: 'wait', main: 'Finished', more: ['silent while the clock runs on', 'Play on, Stop or Start bring it back'] };
  if (d?.finishing) {
    return { dot: 'live', main: d.finishing === 'open' ? 'Ending open: IV, then the V held out' : 'Finishing: a cadence, then the key’s chord held out', more: ['Play on cancels'] };
  }
  const drums = zone.chords?.part === 'drums';
  if (!d?.key) return drums ? { dot: 'live', main: `Playing to ${label} live`, more: ['the kick follows the bass zone on the same line'] } : { dot: 'live', main: `Listening to ${label}`, more: ['chords come in once it has heard a few notes'] };
  const under = bassUnder(zone);
  const shells = under ? [`rootless over ${zoneNumberName(under)}`] : [];
  const take = takeAhead(line, nowTick());
  const reads = take ? [`reads its Take ${takeStore.of(line.id).indexOf(take) + 1} a bar ahead`] : [];
  const rests = d.waiting > 0 ? [`plays on, looser, while ${label} rests`] : [];
  return { dot: 'live', main: `Following ${label} live`, more: [...rests, ...from, ...reads, ...shells, ...(zone.loop || drums ? [] : ['Loop keeps these chords']), ...keyText] };
}

/** A key as shown: "A major", "E minor", "D Dorian" (the engine's names say Ionian and Aeolian) */
function keyLabel(k: Key): string {
  return keyName(k).replace(/ Ionian$/, ' major').replace(/ Aeolian$/, ' minor');
}

/** "2 E-Piano" */
function zoneNumberName(z: Zone): string {
  const i = hooks.zones().indexOf(z);
  return z.label ? `${i + 1} ${z.label}` : `Zone ${i + 1}`;
}

/** The status line, written only when it changed */
function showStatus(zone: Zone): void {
  for (const b of blocksOf(zone)) if (b) showEnds(b, lineZoneOf(zone));
  // the sheet has them in its header, next to Stop (the top row has no room for them)
  const sheetEnds = sheet && isChordsSheetOpen() && sheetZoneId === zone.id ? sheet.querySelector<HTMLElement>('.chs-ends') : null;
  if (sheetEnds) {
    if (!sheetEnds.childElementCount) sheetEnds.innerHTML = endsHtml('es-button');
    showEnds(sheetEnds, lineZoneOf(zone));
  }
  // the block's status (sheet, dock) and, on the card, a plate at the bottom right of the mini lane
  const lane = zone.elements?.zoneElement?.querySelector<HTMLElement>('.mini-lane .lane-status') ?? null;
  // the sheet's in its header (its top row's is hidden)
  const sheetStatus = sheet && isChordsSheetOpen() && sheetZoneId === zone.id ? sheet.querySelector<HTMLElement>('.chs-status') : null;
  const els = [...blocksOf(zone).map((b) => b?.querySelector<HTMLElement>('.cb-status') ?? null), lane, sheetStatus].filter((e): e is HTMLElement => !!e);
  if (!els.length) return;
  const st = statusOf(zone);
  const key = `${st.dot}|${st.tag}|${st.main}|${st.more.join('|')}`;
  // the card's plate leaves out the key heard live ("live", not "live · C major"): the followed
  // zone's lane names it at its playhead (Nov 21); the sheet and the dock keep it
  const laneTag = st.tag.replace(/^(live|waits for you) · .*$/, '$1');
  for (const el of els) {
    const tag = el === lane ? laneTag : st.tag;
    const k = `${key}|${tag}`;
    if (el.dataset.key === k) continue;
    el.dataset.key = k;
    // the tag: a dot and a few words; the whole sentence in its tooltip
    el.title = [st.main, ...st.more].join(' · ');
    el.innerHTML = `<span class="cb-dot-state ${st.dot}"></span>${escapeHTML(tag)}`;
  }
}

/**
 * Clear: the line's chords, bass and drums zones forget what they heard (key, chords, notes so far)
 * and listen anew from now; chord loops playing on the line are switched off, kept (one undo step)
 */
function startOver(zone: Zone): void {
  const line = lineZoneOf(zone);
  if (line) startOverLine(line);
}

function startOverLine(line: Zone): void {
  const fs = followersOf(line);
  if (fs.length === 0) return;
  const looping = fs.filter((z) => z.loop && z.loopOn);
  if (looping.find((z) => z.looper.mode !== 'idle')) {
    toast('A loop there is being recorded: finish that first');
    return;
  }
  if (looping.length) {
    const zs = hooks.zones();
    hooks.commit(
      looping.map((z) => zs.indexOf(z)),
      'Clear Key',
      () => looping.forEach((z) => z.setLoopOn(false))
    );
  }
  freshStart(line);
  anew.set(line.id, 'listening anew');
  toast(`${escapeHTML(followerNames(fs))} listen anew to ${escapeHTML(lineLabel(line))}`);
  fs.forEach((z) => showStatus(z));
  updateFollowRows();
}

/** Zones as they are on screen (followersOf() puts chords before bass, for the engine) */
function inZoneOrder(fs: Zone[]): Zone[] {
  const zs = hooks.zones();
  return [...fs].sort((a, b) => zs.indexOf(a) - zs.indexOf(b));
}

/** "3 Chords and 4 Bass", in zone order */
function followerNames(fs: Zone[]): string {
  const names = inZoneOrder(fs).map((z) => zoneNumberName(z));
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] ?? '';
}

// why a followed zone's chords, bass and drums listen anew, until they've heard a key again (zone id → words)
const anew = new Map<string, string>();

/**
 * Take along switched (on, off or to another take) on a zone others follow: they hear different
 * music now, so they forget what they heard and listen anew (chord loops stay as they are)
 */
export function chordsTakeAlongChanged(line: Zone): void {
  const fs = followersOf(line);
  if (fs.length === 0) return;
  freshStart(line);
  const take = line.playingTake;
  const what = take ? `Take ${takeStore.of(line.id).indexOf(take) + 1} plays along` : 'Play along off';
  anew.set(line.id, `listening anew: ${what}`);
  toast(`${escapeHTML(what)} on ${escapeHTML(lineLabel(line))}: ${escapeHTML(followerNames(fs))} listen anew`);
  fs.forEach((z) => showStatus(z));
  updateFollowRows();
}

/**
 * A followed zone's mini lane: "D minor [Clear]" bottom left, "to [3][4]" bottom right
 * (rebuilt only when what it says changes)
 */
/** Sentence case for a status leading a row */
function upFirst(t: string): string {
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function updateFollowRows(): void {
  if (!hooks) return;
  hooks.zones().forEach((line) => {
    const el = line.elements?.zoneElement;
    const row = el?.querySelector<HTMLElement>('.card-follow');
    const endsEl = el?.querySelector<HTMLElement>('.card-ends');
    if (!el || !row) return;
    const fs = line.chords ? [] : inZoneOrder(followersOf(line));
    const show = fs.length > 0;
    if (el.classList.contains('has-card-follow') !== show) el.classList.toggle('has-card-follow', show);
    if (!show) {
      if (endsEl && endsEl.dataset.html) endsEl.dataset.html = endsEl.innerHTML = '';
      return;
    }
    const key = deciders.get(line.id)?.key;
    if (key) anew.delete(line.id);
    const waits = timeline.running && deciders.get(line.id)?.waiting ? ' · waiting for you' : '';
    const dd = deciders.get(line.id);
    const ends = timeline.running && dd ? (dd.finished ? ' · finished' : dd.finishing ? (dd.finishing === 'open' ? ' · ending open' : ' · finishing') : '') : '';
    // on the mini lane, bottom right (Nov 25, the user's pick from mocks: the lane was loaded): the
    // key heard (or what happens) with Clear as its ×, then "to", the followers as their numbers in
    // their colours (the name boxes' look); the key first, so a longer name grows into the lane and
    // moves nothing
    const status = ends
      ? escapeHTML(upFirst(ends.slice(3)))
      : key
        ? `<span class="cf-key">${escapeHTML(keyLabel(key))}</span>${escapeHTML(waits)}`
        : escapeHTML(upFirst(anew.get(line.id) ?? (timeline.running ? 'listening…' : '')));
    const colours = fs.map((z) => (z.elements?.zoneElement ? getComputedStyle(z.elements.zoneElement).getPropertyValue('--zone-color').trim() : ''));
    // Clear only while there is something to clear: a key or chords heard, a chord loop playing
    const clearable = !!(dd && (dd.key || dd.chord || dd.log.size)) || fs.some((z) => z.loop && z.loopOn);
    // Finish / Open end (Play on while ending) for the whole line: at the right end of the card's
    // switch row, where what plays is changed (Nov 25, the user's pick from mocks; was on the lane)
    const endsNow = endsShown(line);
    const endBtns = endsNow ? endsHtml('ce-end', endsNow, escapeHTML(followerNames(fs))) : '';
    if (endsEl && endsEl.dataset.html !== endBtns) endsEl.dataset.html = endsEl.innerHTML = endBtns;
    // a finished line: its followers' switches dim (they're on, but silent until Play on)
    fs.forEach((z) => z.elements?.zoneElement?.classList.toggle('chords-finished', !!(timeline.running && dd?.finished)));
    const clearTitle = escapeHTML(
      `Clear the key and chords heard from ${lineLabel(line)} and listen anew: ${followerNames(fs)}; chord loops playing there are switched off (kept). Switching Play along here does this by itself`
    );
    // Clear is the key's × (the word when there's no key to put it on)
    const clear = clearable ? (status ? `<i class="material-icons cf-startover" title="${clearTitle}">close</i>` : `<a class="cf-startover cf-word" title="${clearTitle}">Clear</a>`) : '';
    const html =
      (status || clear
        ? `<span class="cf-plate cf-heard" title="${escapeHTML(key ? `The key heard from ${lineLabel(line)}` : `What ${followerNames(fs)} hear from ${lineLabel(line)}`)}">${status ? `<span class="cf-status">${status}</span>` : ''}${clear}</span>`
        : '') +
      `<span class="cf-plate cf-to"><span class="cf-towho" title="${escapeHTML(`Followed by ${followerNames(fs)}`)}">to</span>` +
      fs.map((z, i) => `<span class="cf-num" style="background:${escapeHTML(colours[i])}" title="${escapeHTML(zoneNumberName(z))}">${hooks.zones().indexOf(z) + 1}</span>`).join('') +
      `</span>`;
    if (row.dataset.html !== html) {
      row.dataset.html = html;
      row.innerHTML = html;
    }
  });
}

/**
 * Where a line's ending comes in, for the lanes of the line zone and its followers (song
 * positions): "Finish" / "Open end" at the bar line its cadence starts on, while still ahead
 */
export function endingMarks(zone: Zone): { at: number; tag: string }[] {
  if (!timeline.running) return [];
  const line = zone.chords ? lineZoneOf(zone) : zone;
  const e = line ? deciders.get(line.id)?.endingAt : null;
  return e ? [{ at: e.at, tag: e.open ? 'Open end' : 'Finish' }] : [];
}

/** The chips of chords zones show the chord */
export function updateChordChips(): void {
  if (!hooks) return;
  updateFollowRows();
  hooks.zones().forEach((z) => {
    if (!z.chords) return;
    const el = z.elements?.zoneElement;
    const chip = el?.querySelector<HTMLElement>('.channels .showchords');
    if (!chip) return;
    // cards: the chip is the switch ("Chords" / "Bass") and the chord is read out beside it;
    // the Tracks header and the mini view have room for one chip, which shows the chord
    const what = PART_NAME[z.chords.part];
    const chord = chordNow(z);
    const text = chord || what;
    const part = chip.querySelector<HTMLElement>('.chc-part');
    const now = chip.querySelector<HTMLElement>('.chc-now');
    if (part && part.textContent !== what) part.textContent = what;
    if (now && now.textContent !== text) {
      now.textContent = text;
      chip.classList.toggle('long', text.length > 4);
    }
    // cards: "Chords Am" in one switch; with no chord sounding only "Chords"
    chip.classList.toggle('no-chord', !chord);
    const readout = el!.querySelector<HTMLElement>('.channels > .chordnow');
    const shown = chord || '–';
    if (readout && readout.textContent !== shown) {
      readout.textContent = shown;
      readout.classList.toggle('none', !chord);
    }
    showStatus(z);
    renderSummary(z);
    const line = lineZoneOf(z);
    const title = !line
      ? `${what} on/off · not following a zone yet (choose one in its settings)`
      : `${what} on/off · follows ${lineLabel(line)}${deciders.get(line.id)?.key ? ' · ' + keyLabel(deciders.get(line.id)!.key!) : ''}`;
    if (chip.title !== title) chip.title = title;
  });
  showSheetChords();
}

/** Chord names for a zone's lane between song positions: its loop's chords, or the ones played live */
export function chordMarks(zone: Zone, from: number, to: number): { s: number; name: string }[] {
  if (!hooks || !zone.chords || zone.chords.part === 'drums') return [];
  const out: { s: number; name: string }[] = [];
  const plan = shownPlanOf(zone);
  if (zone.loop && zone.loopOn && plan) {
    // where the chord changes (the same chord over several beats is one name)
    const segs = segmentsOf(plan.length, hooks.meter());
    const changes: { t: number; name: string }[] = [];
    segs.forEach((seg, i) => {
      const c = plan.chords[i];
      const name = c ? chordName(c) : '';
      if (name && (!changes.length || changes[changes.length - 1].name !== name)) changes.push({ t: seg.t, name });
    });
    // the loop plays from its anchor (bar 1 when stopped), not before
    const anchor = zone.looper.anchor;
    const first = Math.max(0, Math.floor((from - anchor) / plan.length) - 1);
    for (let k = first; anchor + k * plan.length < to; k++) {
      changes.forEach((c, j) => {
        const at = anchor + k * plan.length + c.t;
        // a cycle starts with its first chord's name even when the last one was the same
        if (j === 0 || at >= from) out.push({ s: at, name: c.name });
      });
    }
    return out.filter((m) => m.s < to);
  }
  const line = lineZoneOf(zone);
  const d = line && deciders.get(line.id);
  if (!d) return out;
  // the log is in time order and trimmed (LiveChords.trimLog)
  let last = '';
  const after = from - 4 * barTicks(hooks.meter());
  for (const [s, c] of d.log) {
    if (s >= to) break;
    const name = chordName(c);
    if (name !== last && s >= after) out.push({ s, name });
    last = name;
  }
  return out;
}

// ------------------------------------------------------------------------------ the block


/** The Strum chips (ChordSettings.strum) */
const STRUMS = ['Off', 'Down', 'Up', 'Down & up'];

interface PadSpec {
  name: string;
  x: keyof ChordSettings;
  y: keyof ChordSettings;
  left: string;
  right: string;
  bottom: string;
  top: string;
  title: string;
}

const PADS: Record<ChordPart, PadSpec[]> = {
  chords: [
    { name: 'Harmony', x: 'harmony', y: 'colour', left: 'Classic', right: 'Modal', bottom: 'Plain', top: 'Rich', title: 'Which chords: classic (along the circle of fifths) to modal, at the far right free (chords from outside the key); plain triads to rich sevenths and ninths, at the very bottom power chords (double-click: middle)' },
    { name: 'Feel', x: 'length', y: 'bark', left: 'Short', right: 'Long', bottom: 'Soft', top: 'Punchy', title: 'How they are played: short stabs to long and held; even and soft to punchy, the strong hits loud and short (an e-piano\'s barks) over a soft held cushion (double-click: middle)' }
  ],
  bass: [
    { name: 'Line', x: 'bass', y: 'sync', left: 'Roots', right: 'Walking', bottom: 'Straight', top: 'Syncopated', title: 'Which notes and when: the roots held to walking with approach notes and skips; straight to syncopated, with anticipations, off-beats and pickups (double-click: middle, straight)' },
    { name: 'Feel', x: 'length', y: 'vary', left: 'Short', right: 'Long', bottom: 'Tight', top: 'Loose', title: 'How it is played: short to long and held; tight and even to loose, as a player would (double-click: middle)' }
  ],
  drums: [
    { name: 'Groove', x: 'busy', y: 'sync', left: 'Sparse', right: 'Busy', bottom: 'Straight', top: 'Syncopated', title: 'How much it plays: the beat alone to busy, with 16ths and ghost notes; straight to syncopated, hits off the beat and pushes into the next 1. The kick follows the bass zone on the same line (double-click: middle, straight)' },
    { name: 'Feel', x: 'bark', y: 'vary', left: 'Soft', right: 'Punchy', bottom: 'Tight', top: 'Loose', title: 'How it is played: soft and even to punchy, loud backbeats over soft ghosts; tight to loose, timing and touch as a drummer’s (double-click: middle)' }
  ]
};

interface SliderSpec {
  k: keyof ChordSettings;
  label: string;
  left: string;
  right: string;
  min?: number;
  max?: number;
  step?: number;
  title: string;
}

const MORE: Record<ChordPart, SliderSpec[]> = {
  chords: [
    { k: 'accents', label: 'Accents', left: 'On-beat', right: 'Off-beat', title: 'Louder on the beat or off it; with Barking up, where the barks fall (middle: the rhythm\'s own strong hits)' },
    { k: 'changes', label: 'Chord changes', left: 'Slow', right: 'Fast', title: 'How often the chord changes; towards Slow, live chords also let passing and off-key notes go by' },
    { k: 'unfold', label: 'Build-up', left: 'Together', right: 'Rolled', title: 'Chords rolled, the 7th and 9th coming in later' },
    { k: 'spread', label: 'Spread', left: 'Close', right: 'Wide', title: 'How far apart the chord’s notes are: Close keeps them near each other (as before Spread), towards the middle open voicings, Wide a low note and its fifth or seventh with the rest an octave or more over them, as with two hands; the top stays under the line (double-click: Close)' },
    { k: 'register', label: 'Register', left: 'Lower', right: 'Higher', min: -12, max: 12, step: 1, title: 'Where the chords sit: semitones down or up (double-click: back to 0)' },
    { k: 'tensions', label: '7th & 9th', left: 'Softer', right: 'Louder', title: 'The 7th, 9th and b5 softer or louder than the triad' },
    { k: 'vary', label: 'Human', left: 'Exact', right: 'Loose', title: 'Velocities vary a little, as a player\'s would' }
  ],
  bass: [
    { k: 'accents', label: 'Accents', left: 'On-beat', right: 'Off-beat', title: 'Louder on the beat or off it' },
    { k: 'harmony', label: 'Harmony', left: 'Classic', right: 'Modal', title: 'Only when no chords zone follows the same line (that one chooses the chords)' },
    { k: 'changes', label: 'Chord changes', left: 'Slow', right: 'Fast', title: 'How often the chord changes (when no chords zone follows the same line)' }
  ],
  drums: [
    { k: 'accents', label: 'Accents', left: 'On-beat', right: 'Off-beat', title: 'The hats louder on the beat or off it' },
    { k: 'fills', label: 'Fills', left: 'Never', right: 'Often', title: 'A fill on the snare closing every 4 or 8 bars, the next bar coming in with an open hat (double-click: never)' }
  ]
};

/** Licks taken up: how often (a group of its own under More, both parts) */
const LICKS_SLIDER: SliderSpec = {
  k: 'licks',
  label: 'Repeat',
  left: 'Never',
  right: 'Often',
  title: 'Answers the zone it follows: a phrase you end with a rest is answered in the rest, the same place in the bar a bar later (it stops when you play again). A bass takes a few of its notes, moved with the chords, into the gaps of its own line, and from about a third up doubles a riff you play again; chords answer with the phrase’s rhythm as chord hits, with a little triplet feel, and from about a third up strike along with a rhythm you play again. Live only: a chord loop kept with Rec has chords only (double-click: never)'
};

const MIDDLE: Partial<Record<keyof ChordSettings, number>> = { busy: 0.5, fills: 0, licks: 0, length: 0.5, accents: 0.5, tensions: 0.5, register: 0, spread: 0, harmony: 0.3, colour: 0.4, bass: 0.5, vary: 0, changes: 0.5, unfold: 0, sync: 0, bark: 0 };

/** The zone's block and, while the Chords sheet shows the zone, the sheet's */
function blocksOf(zone: Zone): HTMLElement[] {
  const own = zone.elements?.zoneElement?.querySelector<HTMLElement>('.chords-block');
  const out = own ? [own] : [];
  if (sheet && isChordsSheetOpen() && sheetZoneId === zone.id) out.push(sheet.querySelector<HTMLElement>('.chords-block')!);
  return out;
}

function inSheet(el: Element): boolean {
  return !!sheet && sheet.contains(el);
}

/** The block's layout (rebuilt only when this changes, never during a drag) */
function layoutKey(zone: Zone): string {
  const zs = hooks.zones();
  return [zone.chords?.part, zone.chords?.follows, leaderOf(zone) === zone, ...zs.map((z) => `${z.id}:${z.label}:${!!z.chords}:${z.chords?.part}`)].join('|');
}

let dragging: HTMLElement | null = null;

/** Draws a zone's block (after every change of the zone) */
export function renderChordBlock(zone: Zone): void {
  if (!zone.chords || !hooks) return;
  renderSummary(zone);
  if (isChordsSheetOpen() && sheetZoneId === zone.id) renderSheetBar();
  for (const el of blocksOf(zone)) drawBlock(zone, el);
  showStatus(zone);
}

function drawBlock(zone: Zone, el: HTMLElement): void {
  if (!zone.chords) return;
  if (dragging && el.contains(dragging)) return;
  const part = zone.chords.part;
  const key = layoutKey(zone);
  if (el.dataset.layout !== key) {
    el.dataset.layout = key;
    el.innerHTML = blockHTML(zone);
  }
  // values
  const s = zone.chordSet;
  el.querySelectorAll<HTMLElement>('.cb-pad').forEach((pad, i) => {
    const spec = PADS[part][i];
    placeDot(pad, s[spec.x] as number, s[spec.y] as number);
    showReadout(pad, spec, s[spec.x] as number, s[spec.y] as number);
  });
  const rs = el.querySelector<HTMLSelectElement>('.cb-rhythm-sel');
  if (rs && document.activeElement !== rs) rs.value = String(s.rhythm);
  const bs = el.querySelector<HTMLSelectElement>('.cb-beat-sel');
  if (bs && document.activeElement !== bs) bs.value = String(s.beat);
  if (part === 'drums') syncKit(el, zone);
  el.querySelectorAll<HTMLElement>('.cb-strum a').forEach((a) => a.classList.toggle('on', Number(a.dataset.strum) === s.strum));
  el.querySelectorAll<HTMLElement>('.cb-sustain a').forEach((a) => a.classList.toggle('on', Number(a.dataset.sustain) === s.sustain));
  el.querySelectorAll<HTMLElement>('.cb-flags a').forEach((a) => a.classList.toggle('on', s[a.dataset.flag as 'blues' | 'subs'] === 1));
  el.querySelectorAll<HTMLElement>('.cb-timeon a').forEach((a) => a.classList.toggle('on', Number(a.dataset.timeon) === (s.timeon || beatTimeOn(s.beat))));
  el.querySelectorAll<HTMLElement>('.cb-pedal a').forEach((a) => a.classList.toggle('on', Number(a.dataset.pedal) === s.pedal));
  el.querySelectorAll<HTMLElement>('.cb-wait a').forEach((a) => a.classList.toggle('on', Number(a.dataset.wait) === s.wait));
  const sw = el.querySelector<HTMLInputElement>('input[data-swing]');
  if (sw) setSlider(sw, zone.swingAmount);
  // a drums zone swinging with the line's chords zone: that zone's colour and how much it swings
  const amt = el.querySelector<HTMLElement>('.cb-swing-amt');
  if (amt) {
    const from = fellowsOf(zone).find((f) => f.chords!.part === 'chords');
    const a = swingOf(zone);
    const text = a < 0.005 ? 'straight' : `${Math.round(a * 100)} %`;
    if (amt.textContent !== text) amt.textContent = text;
    const sq = el.querySelector<HTMLElement>('.cb-zsq');
    if (sq) sq.dataset.colorindex = from?.elements?.zoneElement?.dataset.colorindex ?? '0';
  }
  el.querySelectorAll<HTMLInputElement>('.cb-more input[type=range][data-k]').forEach((inp) => {
    setSlider(inp, s[inp.dataset.k as keyof ChordSettings] as number);
  });
  el.querySelectorAll<HTMLElement>('.cb-best').forEach((b) => (b.hidden = !s.seed));
  // the style, marked • once something was changed since, with Reset beside it then
  // (No style: the defaults)
  const st = styleOrNone(s.style);
  const changed = differsFromStyle(s, part);
  el.querySelectorAll<HTMLElement>('.cb-reset').forEach((b) => {
    b.hidden = !changed;
    b.title = st.id ? `Back to ${st.name}’s settings` : 'Back to the default settings';
  });
  const sel = el.querySelector<HTMLSelectElement>('.cb-style');
  if (sel && document.activeElement !== sel) {
    sel.value = st.id;
    for (const opt of sel.options) {
      const name = styleOrNone(opt.value).name;
      const text = opt.value === st.id && changed ? `${name} •` : name;
      if (opt.textContent !== text) opt.textContent = text;
    }
  }
}

/** A slider's thumb and its filled part; left alone while held */
function setSlider(inp: HTMLInputElement, v: number): void {
  if (!inp.matches(':active')) setRangeValue(inp, v);
}

/** What a pad's settings sound like, in words (the engine's steps) */
const WORDS: Partial<Record<keyof ChordSettings, (v: number) => string>> = {
  harmony: (v) => (v < 0.2 ? 'fifths' : v < 0.4 ? 'mostly fifths' : v < 0.6 ? 'fifths & modal' : v < 0.75 ? 'mostly modal' : v <= FREE_FROM ? 'modal' : 'free'),
  colour: (v) => (v < POWER_BELOW ? 'power chords' : v <= 0.3 ? 'triads' : v <= 0.65 ? '7ths' : '7ths & 9ths'),
  length: (v) => (v < 0.2 ? 'stabs' : v < 0.45 ? 'short' : v < 0.7 ? 'held' : 'legato'),
  bark: (v) => (v < 0.05 ? 'even' : v < 0.5 ? 'some barks' : 'barking'),
  bass: (v) => (v < 0.2 ? 'roots' : v < 0.45 ? 'root & fifth' : v < 0.7 ? 'approach notes' : v < 0.85 ? 'walking' : 'walking with skips'),
  sync: (v) => (v < 0.05 ? 'straight' : v < 0.35 ? 'a little syncopated' : v < 0.65 ? 'syncopated' : 'wild'),
  vary: (v) => (v < 0.05 ? 'exact' : v < 0.5 ? 'a little loose' : 'loose'),
  busy: (v) => (v < 0.2 ? 'the beat' : v < 0.45 ? 'sparse' : v < 0.7 ? 'groove' : v < 0.85 ? 'busy' : '16ths & ghosts')
};

function showReadout(pad: HTMLElement, spec: PadSpec, x: number, y: number): void {
  const ro = pad.closest('.cb-padbox')?.querySelector<HTMLElement>('.cb-ro');
  if (!ro) return;
  const text = `${WORDS[spec.x]?.(x) ?? ''} · ${WORDS[spec.y]?.(y) ?? ''}`;
  if (ro.textContent !== text) ro.textContent = text;
}

function placeDot(pad: HTMLElement, x: number, y: number): void {
  const dot = pad.querySelector<HTMLElement>('.cb-dot')!;
  const lx = pad.querySelector<HTMLElement>('.cb-x')!;
  const ly = pad.querySelector<HTMLElement>('.cb-y')!;
  const px = x * 100;
  const py = (1 - y) * 100;
  dot.style.left = `${px}%`;
  dot.style.top = `${py}%`;
  // each line from the dot to the pad's middle: how far the setting is from the middle, each way
  lx.style.left = `${px}%`;
  lx.style.top = `${Math.min(py, 50)}%`;
  lx.style.height = `${Math.abs(py - 50)}%`;
  ly.style.top = `${py}%`;
  ly.style.left = `${Math.min(px, 50)}%`;
  ly.style.width = `${Math.abs(px - 50)}%`;
}

/** The block's controls (the cards' sheet and the track view's dock both have room: More is always shown) */
function blockHTML(zone: Zone): string {
  const part = zone.chords!.part;
  const zs = hooks.zones();
  const line = lineZoneOf(zone);
  const cands = zs.filter((z) => z !== zone && !z.chords);
  const options =
    (line ? '' : `<option value="" selected>${zone.chords!.follows ? '⚠ missing' : 'choose a zone'}</option>`) +
    cands.map((z) => `<option value="${escapeHTML(z.id)}"${z === line ? ' selected' : ''}>${escapeHTML(lineLabel(z))}</option>`).join('');
  const what = PART_NAME[part];
  const drums = part === 'drums';
  // a bass zone on a line a chords zone follows: the chords zone chooses the chords (drums never do)
  const leads = !drums && (leaderOf(zone) === zone || !line);
  // In rests is the line's: decided by the zone choosing the chords, or by the drums alone on it
  const decidesWait = leads || (drums && !!line && !leaderOf(zone));
  const sliders = MORE[part].filter((m) => leads || (m.k !== 'harmony' && m.k !== 'changes'));
  // a chords zone following another one's choice: Classic ↔ Modal is that zone's
  const leader = leaderOf(zone);
  const chosenBy = part === 'chords' && !leads && leader ? zoneNumberName(leader) : '';
  const pads = PADS[part]
    .map((p, i) => {
      const borrowed = chosenBy && i === 0;
      const title = borrowed ? `${p.title}. Classic ↔ Modal here does nothing: ${chosenBy} chooses the chords on this line` : p.title;
      return `
    <div class="cb-padbox" title="${escapeHTML(title)}">
      <div class="cb-pt"><span class="cb-pt-name">${p.name}</span><span class="cb-ro"></span></div>
      <div class="cb-pad" data-pad="${i}">
        <span class="cb-lbl top">${p.top}</span><span class="cb-lbl bottom">${p.bottom}</span>
        <span class="cb-lbl left${borrowed ? ' off' : ''}">${p.left}</span><span class="cb-lbl right${borrowed ? ' off' : ''}">${p.right}</span>
        <div class="cb-x"></div><div class="cb-y"></div><div class="cb-dot"></div></div>
    </div>`;
    })
    .join('');
  // the drums swing with the line's chords zone (they can't drift apart)
  const swingFrom = drums && line ? followersOf(line).find((f) => f.chords!.part === 'chords') : undefined;
  const swingRow = swingFrom
    ? `<div class="cb-sl" title="The drums swing as ${escapeHTML(zoneNumberName(swingFrom))} does: set its Swing there"><span class="label">Swing</span><span class="cb-note">from <span class="cb-zsq"></span>${escapeHTML(zoneNumberName(swingFrom))} · <span class="cb-swing-amt"></span></span></div>`
    : `<label class="cb-sl" title="The zone's Swing (the same as in its settings): each beat's second half later; about 67 % is a triplet swing"><span class="label">Swing</span><small>Straight</small>
      <input type="range" data-swing min="0" max="1" step="0.01" tabindex="-1"><small>Swung</small></label>`;
  // Blues 7ths and Jazz subs: two switches in one row (both on: a jazz blues)
  const bluesRow = `<div class="cb-sl" title="Blues 7ths: the key's I, IV and V are dominant seventh chords. Jazz subs: a dominant's tritone substitute (D♭7 for G7), a ii before its V, dominants leading into each other, towards Classic. Each on/off"><span class="label">Blues &amp; jazz</span>
      <div class="cb-segs cb-flags"><a data-flag="blues">Blues 7ths</a><a data-flag="subs">Jazz subs</a></div></div>`;
  const pedalRow = `<div class="cb-sl" title="Pedal point: the bass holds the key's tonic under the chords; only a chord with a tone a half step above it gets its own root"><span class="label">Pedal</span>
      <div class="cb-segs cb-pedal"><a data-pedal="0">Off</a><a data-pedal="1">On</a></div></div>`;
  const timeOnRow = `<div class="cb-sl" title="The cymbal keeping time: the closed hats or the ride (open hats stay). Each beat has its own until you choose; with the sound switched off in the kit, the time is left out"><span class="label">Time on</span>
      <div class="cb-segs cb-timeon"><a data-timeon="1">Hats</a><a data-timeon="2">Ride</a></div></div>`;
  const strumRow = `<div class="cb-sl" title="Notes of a chord one after another, quickly, as on a guitar: Down plays the low notes first, Up the high ones first (lighter), Down &amp; up downstrokes on the beats and upstrokes between"><span class="label">Strum</span>
      <div class="cb-segs cb-strum">${STRUMS.map((name, i) => `<a data-strum="${i}">${escapeHTML(name)}</a>`).join('')}</div></div>`;
  const sustainRow = `<div class="cb-sl" title="The sustain pedal (CC 64), worked as a keyboard player in a band does. Chord: down just after a chord comes in, up right before the next. Beats: lifted and pressed again on every beat. Accents: down on the loudest hits, which ring, up on the softer ones. Strong beats: rings over the bar's 1 and its middle (1 and 3 in 4/4), lifted on the other beats. For devices that answer the sustain pedal"><span class="label">Sustain</span>
      <div class="cb-segs cb-sustain">${SUSTAINS.map((name, i) => `<a data-sustain="${i}">${escapeHTML(name)}</a>`).join('')}</div></div>`;
  // In rests: the zone choosing the chords decides for the whole line (LiveChords waits once per line),
  // so it sits with the line's actions (Clear, Finish), not among the zone's own settings
  const waitRow = decidesWait
    ? `<div class="cb-wait-row" title="When the zone you play rests for two bars or plays one note over and over: Wait = the chords, bass and drums go on with their last chords, looser and thinner, until you play again; Play on = they keep playing as before. For every chords, bass and drums zone following the same zone"><span class="label">In rests</span>
      <div class="cb-segs cb-wait"><a data-wait="1">Wait</a><a data-wait="0">Play on</a></div></div>`
    : '';
  // More in two groups (Nov 23, the user's pick from mocks): how it plays (how a chord is struck, the
  // pedal, timing, touch), then which chords (and where they sit); a bass has its Pedal with how it plays
  const row = (k: keyof ChordSettings) => sliders.find((m) => m.k === k);
  const slider = (m: SliderSpec | undefined) =>
    m
      ? `<label class="cb-sl" title="${escapeHTML(m.title)}"><span class="label">${m.label}</span><small>${m.left}</small>
      <input type="range" data-k="${m.k}" min="${m.min ?? 0}" max="${m.max ?? 1}" step="${m.step ?? 0.05}" tabindex="-1"><small>${m.right}</small></label>`
      : '';
  const feel =
    part === 'chords'
      ? strumRow + slider(row('unfold')) + sustainRow + swingRow + slider(row('accents')) + slider(row('vary'))
      : drums
        ? swingRow + slider(row('accents')) + slider(row('fills')) + timeOnRow
        : swingRow + slider(row('accents')) + pedalRow;
  const chordsGroup =
    part === 'chords'
      ? slider(row('changes')) + bluesRow + slider(row('register')) + slider(row('spread')) + slider(row('tensions'))
      : drums
        ? ''
        : slider(row('harmony')) + slider(row('changes'));
  // the drums have their kit where the others have licks
  const licksGroup = drums ? kitHTML() : `<div class="cb-head">Licks</div>${slider(LICKS_SLIDER)}`;
  const actions = `<span class="cb-actions">
        ${line ? '<a class="cb-text cb-startover" title="Clear the key and chords heard and listen anew, for every chords, bass and drums zone following the same zone; chord loops playing there are switched off (kept)">Clear</a>' : ''}
        ${waitRow}
        ${line ? `<span class="cb-ends">${endsHtml('lightButton')}</span>` : ''}
        ${leads ? '<a class="lightButton cb-another" title="Other chords that also fit">Other chords</a><a class="cb-text cb-best" title="Back to the chords that fit best" hidden>Back to best</a>' : ''}
      </span>`;
  // one row on top (the actions too in the dock, which is low), the pads beside More, the actions
  // in a footer in the sheet
  return `
    <div class="cb-top">
      <span class="cb-what">${what}</span><span class="label">from</span>
      <select class="cb-follows" tabindex="-1" title="The zone whose line it plays to">${options}</select>
      <span class="label cb-gap">Style</span>
      <select class="cb-style" tabindex="-1" title="Sets this zone and the other chords, bass and drums zones on the same line together (• : changed since)">
        <option value="">No style</option>${STYLE_GROUPS.map((g) => `<optgroup label="${escapeHTML(g)}">${stylesIn(g).map((st) => `<option value="${st.id}">${escapeHTML(st.name)}</option>`).join('')}</optgroup>`).join('')}
      </select><a class="cb-text cb-reset" hidden>Reset</a>
      ${
        drums
          ? `<span class="label cb-gap">Beat</span>
      <select class="cb-beat-sel" tabindex="-1" title="The drums' beat, laid on the meter's beats">${BEAT_ORDER.map((i) => `<option value="${i}">${escapeHTML(BEATS[i])}</option>`).join('')}</select>`
          : `<span class="label cb-gap">Rhythm</span>
      <select class="cb-rhythm-sel" tabindex="-1" title="${part === 'bass' ? 'How the bass plays its line' : 'How the chords hit'}">${rhythmOptions(part)}</select>`
      }
      ${actions}
      <span class="cb-status"></span>
    </div>
    <div class="cb-pads">${pads}</div>
    <div class="cb-more">
      <div class="cb-group"><div class="cb-head">How it plays</div>${feel}</div>
      <div class="cb-group">${chordsGroup ? `<div class="cb-head">Which chords</div>${chordsGroup}` : ''}${licksGroup}</div>
    </div>
    <div class="cb-foot">${actions}</div>`;
}

/** A setting changed (one undo step): a loop made of chords is redone, live it applies to the next chord */
function setSettings(zone: Zone, change: Partial<ChordSettings>, label = 'Chords', also?: () => void): void {
  const zs = hooks.zones();
  const index = zs.indexOf(zone);
  // the zone was replaced meanwhile (undo, an arrangement switch during a drag)
  if (index < 0) return;
  const line = lineZoneOf(zone);
  // only a real change of these chooses new chords (a pad's other axis moved alone doesn't)
  const decides = (['harmony', 'changes', 'seed', 'blues', 'subs'] as const).some((k) => k in change && change[k] !== zone.chordSet[k]);
  const plan = planOf(zone);
  // a change of the chords themselves goes to every follower with a loop made of chords
  if (line && decides && plan && deciderOf(line) === zone) {
    makeLoopsWith(line, pitched(followersOf(line)).filter((z) => planOf(z)), label, () => {
      Object.assign(zone.chordSet, change);
      also?.();
    });
    return;
  }
  // the bass's pedal decides whether the chords leave out their roots: their loops are played anew too
  const chordsToo = line && 'pedal' in change && change.pedal !== zone.chordSet.pedal ? followersOf(line).filter((z) => z !== zone && z.chords!.part === 'chords' && planOf(z)) : [];
  // In rests is live only: loops made of chords stay as they are
  const liveOnly = Object.keys(change).every((k) => k === 'wait' || k === 'licks');
  const redo: [Zone, ChordPlan | null][] = liveOnly ? [] : [[zone, plan], ...chordsToo.map((z): [Zone, ChordPlan | null] => [z, planOf(z)])];
  hooks.commit([index, ...chordsToo.map((z) => zs.indexOf(z))], label, () => {
    Object.assign(zone.chordSet, change);
    also?.();
    const src = line ? lineOf(line) : null;
    for (const [z, p] of redo) if (p && line && src && src.length === p.length) renderLoop(z, src, p, leadOf(line), z.looper.anchor);
  });
}

/**
 * Reset: the zone back to its style's settings and swing (this zone only; Sustain, Licks and Other
 * chords kept, as a style pick keeps the first two), one undo step; its loop made of chords played
 * anew, and new chords for the line when it chooses them and its Harmony or Chord changes differed
 */
function resetToStyle(zone: Zone): void {
  if (!zone.chords) return;
  const st = styleOrNone(zone.chordSet.style);
  const s = zone.chordSet;
  const want: ChordSettings = { ...styleSettings(st, zone.chords.part), sustain: s.sustain, licks: s.licks, sounds: s.sounds, seed: s.seed };
  setSettings(zone, want, st.id ? `Reset to ${st.name}` : 'Reset to Defaults', () => (zone.swingAmount = st.swing ?? 0));
}

/**
 * A style for the zone and the other chords, bass and drums zones on its line (one undo step): their
 * settings set, loops made of chords redone with new chords
 */
function applyStyle(zone: Zone, id: string): void {
  // No style: the defaults
  const style = styleOrNone(id);
  const line = lineZoneOf(zone);
  // the chords change only when the zone choosing them gets the style: then every follower with a
  // loop made of chords gets the new ones, so they keep agreeing
  const decides = !!line && leaderOf(zone) === zone;
  // its zone, and from the zone choosing the chords the bass and drums on the line too; another chords zone
  // keeps its own style, and a second chords zone's style is its own only
  const targets = line
    ? [zone, ...(decides && zone.chords!.part === 'chords' ? followersOf(line).filter((z) => z !== zone && z.chords!.part !== 'chords') : [])]
    : [zone];
  const zs = hooks.zones();
  const redo = line ? (decides ? followersOf(line) : targets).filter((z) => planOf(z)) : [];
  const touched = [...new Set([...targets, ...redo])];
  const busy = touched.find((z) => z.looper.mode !== 'idle');
  if (busy) {
    toast(`${escapeHTML(zoneName(busy))}: its loop is being recorded, finish that first`);
    renderChordBlock(zone);
    return;
  }
  hooks.commit(
    touched.map((z) => zs.indexOf(z)),
    `Style: ${style.name}`,
    () => {
      for (const z of targets) {
        z.chordSet = { ...styleSettings(style, z.chords!.part), sustain: z.chordSet.sustain, licks: z.chordSet.licks, sounds: z.chordSet.sounds };
        z.swingAmount = style.swing ?? 0;
      }
      const src = line && lineOf(line);
      const withPlan = redo.filter((z) => src && z.loop!.length === src.length);
      if (!line || !src || !withPlan.length) return;
      const lead = leadOf(line);
      if (decides) {
        const p = progress(src.notes, src.length, hooks.meter(), { ...harmonyOptions(lead), hints: src.hints });
        const plan = { key: p.key, chords: p.chords as (Chord | null)[], length: src.length };
        withPlan.forEach((z) => renderLoop(z, src, plan, lead, z.looper.anchor));
      } else {
        // the same chords, played the new way
        withPlan.forEach((z) => renderLoop(z, src, planOf(z)!, lead, z.looper.anchor));
      }
    }
  );
}

/** makeLoops with a settings change inside the same undo step */
function makeLoopsWith(line: Zone, which: Zone[], label: string, change: () => void): void {
  const src = lineOf(line);
  if (!src) return;
  const zs = hooks.zones();
  const indices = which.map((z) => zs.indexOf(z));
  hooks.commit(indices, label, () => {
    change();
    const meter = hooks.meter();
    const lead = leadOf(line);
    const p = progress(src.notes, src.length, meter, { ...harmonyOptions(lead), hints: src.hints });
    const plan = { key: p.key, chords: p.chords as (Chord | null)[], length: src.length };
    which.forEach((z) => renderLoop(z, src, plan, lead, z.looper.anchor));
  });
}

// ------------------------------------------------------------------------------ cards: summary row and sheet

function summaryOf(zone: Zone): HTMLElement | null {
  return zone.elements?.zoneElement?.querySelector<HTMLElement>('.chords-sum') ?? null;
}

/** Tooltips of the Rhythm dropdown's entries, per part */
const RHYTHM_TITLES: Record<ChordPart, Partial<Record<number, string>>> = {
  chords: {
    [DOTTED]: 'Hits on dotted quarters, the bar closed by a shorter group: 3+3+2 8ths in 4/4, 3+3 in 3/4, 3+2+2 in 7/8',
    [SPARSE]: 'A hit or two a bar, sometimes none, on the beat, off it or a 16th early; a new chord is always struck'
  },
  drums: {},
  bass: {
    0: 'The Line pad decides: roots held, root and fifth, approach notes or walking',
    5: 'Each note of the line repeated as 8ths, driving',
    [DOTTED]: 'The line on dotted quarters, the bar closed by a shorter group: 3+3+2 8ths in 4/4, so root and fifth play root, root, fifth',
    2: 'Each chord’s first note an 8th early, tied over the 1',
    [BASS_OFFBEATS]: 'Each note on the beat, its octave on the &, bouncing (disco, funk)',
    [BASS_COMPING]: 'The line on the Charleston figures the chords’ Comping plays (1 and the & of 2, with variations per bar), so both hit together',
    [BASS_SPARSE]: 'A note where each chord comes in, then a note or two a bar anywhere, ringing about a beat (longer with Length)'
  }
};

/** The Rhythm dropdown's entries: the chords' rhythms, or the few a bass plays */
function rhythmOptions(part: ChordPart): string {
  return (part === 'bass' ? BASS_RHYTHM_ORDER : RHYTHM_ORDER)
    .map((i) => {
      const title = RHYTHM_TITLES[part][i];
      return `<option value="${i}"${title ? ` title="${escapeHTML(title)}"` : ''}>${escapeHTML(rhythmName(part, i))}</option>`;
    })
    .join('');
}

/** The card's one row: what it follows, its style and rhythm, Edit (Finish / Open end are on the followed zone's lane) */
function renderSummary(zone: Zone): void {
  const el = summaryOf(zone);
  if (!el || !zone.chords) return;
  const part = zone.chords.part;
  const line = lineZoneOf(zone);
  const s = zone.chordSet;
  const st = styleById(s.style);
  const style = st ? `${st.name}${differsFromStyle(s, part) ? ' •' : ''}` : '';
  const rhythm = part === 'chords' ? RHYTHMS[s.rhythm] : part === 'drums' ? BEATS[s.beat] : '';
  const key = [part, line ? lineLabel(line) : zone.chords.follows ? '!' : '', style, rhythm].join('|');
  if (el.dataset.key !== key) {
    el.dataset.key = key;
    // the zone it follows last and dim, no coloured box: it is set once and rarely changed, and the
    // followed zone's lane names its followers in their colours (Nov 25, the user's pick from mocks)
    const from = line
      ? `<span class="cs-from" title="Follows ${escapeHTML(lineLabel(line))}">from ${escapeHTML(lineLabel(line))}</span>`
      : `<span class="cs-none">${zone.chords.follows ? '⚠ The zone it follows is missing' : 'Follows no zone yet'}</span>`;
    const words = [style, rhythm].filter((x) => x).map((x) => `<span>${escapeHTML(x)}</span>`);
    el.innerHTML =
      // no "Chords" / "Bass" first: the switch above names it (Nov 21, the user's pick from mocks);
      // Edit right after the words, so the card's corner stays the zone number's (Nov 25, ditto)
      [...words, from].join('<span class="cs-sep">·</span>') +
      `<a class="lightButton cs-edit" title="Set up the ${part}: who it follows, style, ${part === 'drums' ? 'beat, pads and kit' : 'rhythm, pads and more'} (double-click the row)">Edit ${part}</a>`;
  }
  el.title = `${PART_NAME[part]} of this zone (double-click: edit)`;
}

let sheet: HTMLElement | null = null;
/** Zone.id of the zone the sheet shows (ids survive undo, the zone objects don't) */
let sheetZoneId = '';

export function isChordsSheetOpen(): boolean {
  return !!sheet?.classList.contains('open');
}

function sheetZone(): Zone | null {
  return hooks.zones().find((z) => z.id === sheetZoneId && z.chords) ?? null;
}

/** Opens the Chords sheet on a chords zone (cards only; the track view has its dock tab) */
export function openChordsSheet(zone: Zone): void {
  if (!sheet || !zone.chords) return;
  sheetZoneId = zone.id;
  sheet.classList.add('open');
  sheet.focus();
  refreshChordsSheet();
}

export function closeChordsSheet(): void {
  if (!sheet || !isChordsSheetOpen()) return;
  // a field being changed commits before the sheet goes away
  if (sheet.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  sheet.classList.remove('open');
  sheetZoneId = '';
  window.dispatchEvent(new CustomEvent('closeContextMenu'));
  // a kit's Learn ends with the sheet
  for (const z of hooks.zones()) z.midiLearnDrumSound = null;
}

/** After zones were re-rendered or changed: redraws the sheet, or closes it when its zone is gone */
export function refreshChordsSheet(): void {
  if (!isChordsSheetOpen()) return;
  const zone = sheetZone();
  if (!zone || document.body.classList.contains('track-view') || document.body.classList.contains('minimized')) {
    closeChordsSheet();
    return;
  }
  renderChordBlock(zone);
}

/** The sheet's header: the line's chords, bass and drums zones as chips, the shown one picked; zone colour, undo names */
function renderSheetBar(): void {
  const zone = sheetZone();
  if (!sheet || !zone) return;
  const zs = hooks.zones();
  const index = zs.indexOf(zone);
  const line = lineZoneOf(zone);
  const zones = line ? followersOf(line) : [zone];
  const colour = (z: Zone) => z.elements?.zoneElement?.dataset.colorindex ?? '0';
  sheet.dataset.colorindex = colour(zone);
  setSheetZone(sheet, zone, index);
  const chips = sheet.querySelector<HTMLElement>('.chs-zones')!;
  const key = zones.map((z) => `${z.id}:${zs.indexOf(z)}:${z.label}:${z.chords!.part}:${colour(z)}:${z === zone}`).join('|');
  if (chips.dataset.key === key) return;
  chips.dataset.key = key;
  chips.innerHTML = zones
    .map((z) => {
      const name = z.label ? `${zs.indexOf(z) + 1} ${z.label}` : `Zone ${zs.indexOf(z) + 1}`;
      const part = z.chords!.part;
      const title = z === zone ? `${name}: shown` : `Show ${name}'s ${part}`;
      // the part only when the name doesn't say it ("3 Chords", not "3 Chords chords")
      const tag = z.label.toLowerCase().includes(part) ? '' : `<small>${part}</small>`;
      return `<button class="chs-zchip${z === zone ? ' sel' : ''}" data-zone-id="${escapeHTML(z.id)}" data-colorindex="${escapeHTML(colour(z))}" title="${escapeHTML(title)}">${escapeHTML(name)}${tag}${z.chords?.part === 'drums' ? '' : '<span class="chs-now none">–</span>'}</button>`;
    })
    .join('');
  showSheetChords();
}

/** The sheet's zone chips: the chord each zone plays (stopped: its loop's first), a dim "–" while none */
function showSheetChords(): void {
  if (!sheet || !isChordsSheetOpen()) return;
  for (const chip of sheet.querySelectorAll<HTMLElement>('.chs-zchip')) {
    const z = hooks.zones().find((x) => x.id === chip.dataset.zoneId);
    const el = chip.querySelector<HTMLElement>('.chs-now');
    if (!z || !el) continue;
    const chord = chordNow(z);
    const text = chord || '–';
    if (el.textContent === text) continue;
    el.textContent = text;
    el.classList.toggle('none', !chord);
    el.title = chord ? `Plays ${chord}` : 'No chord sounding';
  }
}

function initSheet(): void {
  sheet = document.getElementById('chordsSheet');
  if (!sheet) return;
  initSheetHeader(sheet, closeChordsSheet);
  sheet.addEventListener('click', (ev) => {
    const fin = (ev.target as HTMLElement).closest<HTMLElement>('.chs-ends .cb-finish');
    if (fin) {
      const zone = sheetZone();
      const line = zone ? lineZoneOf(zone) : null;
      if (line) finishLine(line, fin.dataset.end as 'closed' | 'open' | 'on');
      return;
    }
    const chip = (ev.target as HTMLElement).closest<HTMLElement>('.chs-zchip');
    if (!chip || chip.dataset.zoneId === sheetZoneId) return;
    const zone = hooks.zones().find((z) => z.id === chip.dataset.zoneId && z.chords);
    if (!zone) return;
    if (sheet!.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    sheetZoneId = zone.id;
    sheet!.focus();
    refreshChordsSheet();
  });
  // a press outside closes (it still lands); menus, dialogs and toasts don't count
  document.addEventListener('mousedown', (ev) => {
    if (!isChordsSheetOpen()) return;
    const t = ev.target as Element;
    if (t.closest('#contextmenu')) {
      ev.preventDefault();
      return;
    }
    if (sheet!.contains(t) || t.closest('dialog, #toast, .valuebtn')) return;
    closeChordsSheet();
  });
  sheet.addEventListener('keyup', (ev) => ev.stopPropagation());
  // the Tracks view (its dock has the Chords tab) or the mini view: the sheet closes
  new MutationObserver(() => {
    if (isChordsSheetOpen()) refreshChordsSheet();
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
}

function zoneOfEl(el: Element): Zone | null {
  if (inSheet(el)) return sheetZone();
  const z = el.closest('.zone');
  if (!z) return null;
  const i = parseInt(z.id.replace('zone', ''));
  return hooks.zones()[i] ?? null;
}

function initBlockEvents(): void {
  document.addEventListener('pointerdown', (ev) => {
    const pad = (ev.target as HTMLElement).closest?.('.chords-block .cb-pad') as HTMLElement | null;
    if (!pad || ev.button !== 0) return;
    const zone = zoneOfEl(pad);
    if (!zone?.chords) return;
    ev.preventDefault();
    const spec = PADS[zone.chords.part][parseInt(pad.dataset.pad!)];
    const previous = { ...zone.chordSet };
    dragging = pad;
    pad.setPointerCapture(ev.pointerId);
    pad.classList.add('dragging');
    pad.closest('.cb-padbox')?.classList.add('drag');
    // grabbed by the dot (also where it stands out over the pad's edge): it moves from where it is, no jump
    let dx = 0;
    let dy = 0;
    const dot = (ev.target as HTMLElement).closest?.('.cb-dot') as HTMLElement | null;
    if (dot) {
      const d = dot.getBoundingClientRect();
      dx = d.left + d.width / 2 - ev.clientX;
      dy = d.top + d.height / 2 - ev.clientY;
      pad.classList.add('by-dot');
    }
    const at = (e: PointerEvent) => {
      const r = pad.getBoundingClientRect();
      const x = Math.max(0, Math.min(1, (e.clientX + dx - r.left) / r.width));
      const y = Math.max(0, Math.min(1, 1 - (e.clientY + dy - r.top) / r.height));
      return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
    };
    const move = (e: PointerEvent) => {
      const p = at(e);
      // live it plays with the next chord; the loop is redone on release
      (zone.chordSet as any)[spec.x] = p.x;
      (zone.chordSet as any)[spec.y] = p.y;
      placeDot(pad, p.x, p.y);
      showReadout(pad, spec, p.x, p.y);
    };
    move(ev);
    const up = (e: PointerEvent) => {
      pad.removeEventListener('pointermove', move);
      pad.removeEventListener('pointerup', up);
      pad.removeEventListener('pointercancel', up);
      pad.classList.remove('dragging', 'by-dot');
      pad.closest('.cb-padbox')?.classList.remove('drag');
      dragging = null;
      const p = at(e);
      const change = { [spec.x]: p.x, [spec.y]: p.y } as Partial<ChordSettings>;
      // back to where it was, so the undo step holds the change
      Object.assign(zone.chordSet, { [spec.x]: previous[spec.x], [spec.y]: previous[spec.y] });
      if (previous[spec.x] === p.x && previous[spec.y] === p.y) return;
      setSettings(zone, change);
    };
    pad.addEventListener('pointermove', move);
    pad.addEventListener('pointerup', up);
    pad.addEventListener('pointercancel', up);
  });
  document.addEventListener('dblclick', (ev) => {
    const t = ev.target as HTMLElement;
    const pad = t.closest?.('.chords-block .cb-pad') as HTMLElement | null;
    const zone = zoneOfEl(t);
    if (!zone?.chords) return;
    if (pad) {
      const spec = PADS[zone.chords.part][parseInt(pad.dataset.pad!)];
      setSettings(zone, { [spec.x]: MIDDLE[spec.x] ?? 0.5, [spec.y]: MIDDLE[spec.y] ?? 0.5 } as Partial<ChordSettings>);
    } else if (t.matches('.chords-block input[data-swing]')) {
      const zs = hooks.zones();
      hooks.commit([zs.indexOf(zone)], 'Swing', () => {
        zone.swingAmount = 0;
        chordsSwingChanged(zone);
      });
    } else if (t.matches('.chords-block .cb-more input[type=range][data-k]')) {
      const k = (t as HTMLInputElement).dataset.k as keyof ChordSettings;
      setSettings(zone, { [k]: MIDDLE[k] ?? 0.5 } as Partial<ChordSettings>);
    }
  });
  // the card's summary row: Edit, a double-click edits
  document.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    if (!t.closest?.('.chords-sum')) return;
    const zone = zoneOfEl(t);
    if (!zone?.chords) return;
    if (t.closest('.cs-edit')) openChordsSheet(zone);
  });
  // a followed zone's card: Clear on its lane, Finish / Open end / Play on in its switch row, for
  // all its chords, bass and drums zones
  document.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    const fin = t.closest?.<HTMLElement>('.card-ends .cb-finish');
    if (!fin && !t.closest?.('.card-follow .cf-startover')) return;
    const line = hooks.zones().find((z) => z.elements?.zoneElement?.contains(t));
    if (!line) return;
    if (fin) finishLine(line, fin.dataset.end as 'closed' | 'open' | 'on');
    else startOverLine(line);
  });
  document.addEventListener('dblclick', (ev) => {
    const t = ev.target as HTMLElement;
    if (!t.closest?.('.chords-sum') || t.closest('a')) return;
    const zone = zoneOfEl(t);
    if (zone?.chords) openChordsSheet(zone);
  });
  document.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    if (!t.closest?.('.chords-block')) return;
    const zone = zoneOfEl(t);
    if (!zone?.chords) return;
    const ko = t.closest<HTMLElement>('.cb-kit-on');
    if (ko) {
      const i = Number(ko.closest<HTMLElement>('.cb-kit-row')?.dataset.sound);
      if (!(i >= 0 && i < SOUNDS.length)) return;
      const sounds = zone.chordSet.sounds ^ (1 << i);
      setSettings(zone, { sounds }, `Drums: ${SOUNDS[i]} ${(sounds >> i) & 1 ? 'On' : 'Off'}`);
      return;
    }
    const to = t.closest<HTMLElement>('.cb-timeon a');
    if (to) {
      const i = Number(to.dataset.timeon);
      if (i !== (zone.chordSet.timeon || beatTimeOn(zone.chordSet.beat))) setSettings(zone, { timeon: i }, `Drums: Time on ${i === 2 ? 'Ride' : 'Hats'}`);
      return;
    }
    const fl = t.closest<HTMLElement>('.cb-flags a');
    if (fl) {
      const k = fl.dataset.flag === 'subs' ? 'subs' : 'blues';
      setSettings(zone, { [k]: zone.chordSet[k] === 1 ? 0 : 1 }, k === 'subs' ? 'Chords: Jazz subs' : 'Chords: Blues 7ths');
      return;
    }
    const pd = t.closest<HTMLElement>('.cb-pedal a');
    if (pd) {
      const i = Number(pd.dataset.pedal);
      if (i !== zone.chordSet.pedal) setSettings(zone, { pedal: i }, 'Bass: Pedal');
      return;
    }
    const wt = t.closest<HTMLElement>('.cb-wait a');
    if (wt) {
      const i = Number(wt.dataset.wait);
      if (i !== zone.chordSet.wait) setSettings(zone, { wait: i }, `${PART_NAME[zone.chords.part]}: ${i ? 'Wait' : 'Play on'} in rests`);
      return;
    }
    const su = t.closest<HTMLElement>('.cb-sustain a');
    if (su) {
      const i = Number(su.dataset.sustain);
      if (i !== zone.chordSet.sustain) setSettings(zone, { sustain: i }, `Chords: Sustain ${SUSTAINS[i]}`);
      return;
    }
    const st = t.closest<HTMLElement>('.cb-strum a');
    if (st) {
      const i = Number(st.dataset.strum);
      if (i !== zone.chordSet.strum) setSettings(zone, { strum: i });
      return;
    }
    if (kitClick(zone, t, () => renderChordBlock(zone))) return;
    if (t.closest('.cb-startover')) {
      startOver(zone);
      return;
    }
    const fin = t.closest<HTMLElement>('.cb-finish');
    if (fin) {
      const line = lineZoneOf(zone);
      if (line) finishLine(line, fin.dataset.end as 'closed' | 'open' | 'on');
      return;
    }
    if (t.closest('.cb-another')) {
      setSettings(zone, { seed: (zone.chordSet.seed % 9973) + 1 }, 'Other Chords');
      return;
    }
    if (t.closest('.cb-reset')) {
      resetToStyle(zone);
      return;
    }
    if (t.closest('.cb-best')) {
      if (zone.chordSet.seed) setSettings(zone, { seed: 0 }, 'Chords: Back to Best');
      return;
    }
  });
  document.addEventListener('change', (ev) => {
    const t = ev.target as HTMLElement;
    if (!t.closest?.('.chords-block')) return;
    const zone = zoneOfEl(t);
    if (!zone?.chords) return;
    if (t.matches('.cb-rhythm-sel')) {
      const i = Number((t as HTMLSelectElement).value);
      (t as HTMLSelectElement).blur();
      if (i !== zone.chordSet.rhythm) setSettings(zone, { rhythm: i });
      return;
    }
    if (t.matches('.cb-beat-sel')) {
      const i = Number((t as HTMLSelectElement).value);
      (t as HTMLSelectElement).blur();
      if (i !== zone.chordSet.beat) setSettings(zone, { beat: i }, `Drums: ${BEATS[i]}`);
      return;
    }
    if (t.matches('.cb-kit input')) {
      kitFieldChanged(zone, t as HTMLInputElement, commitZone);
      return;
    }
    if (t.matches('.cb-kit-sel')) {
      void kitSelectChanged(zone, t as HTMLSelectElement, commitZone, () => renderChordBlock(zone));
      return;
    }
    if (t.matches('.cb-style')) {
      const st = styleOrNone((t as HTMLSelectElement).value);
      (t as HTMLSelectElement).blur();
      applyStyle(zone, st.id);
      return;
    }
    if (t.matches('.cb-follows')) {
      const id = (t as HTMLSelectElement).value;
      const zs = hooks.zones();
      hooks.commit([zs.indexOf(zone)], 'Chords Follow', () => {
        zone.chords = { ...zone.chords!, follows: id };
      });
      const line = lineZoneOf(zone);
      if (line) freshStart(line);
      return;
    }
    if (t.matches('input[data-swing]')) {
      const v = parseFloat((t as HTMLInputElement).value);
      (t as HTMLInputElement).blur();
      const zs = hooks.zones();
      hooks.commit([zs.indexOf(zone)], 'Swing', () => {
        zone.swingAmount = v;
        chordsSwingChanged(zone);
      });
      return;
    }
    if (t.matches('.cb-more input[type=range]')) {
      const k = (t as HTMLInputElement).dataset.k as keyof ChordSettings;
      const v = parseFloat((t as HTMLInputElement).value);
      (t as HTMLInputElement).blur();
      setSettings(zone, { [k]: v } as Partial<ChordSettings>);
    }
  });
  // keys typed in the block's fields stay out of the app's shortcuts
  document.addEventListener(
    'keydown',
    (ev) => {
      const t = ev.target as HTMLElement;
      // the sheet: Esc closes, ⌘Z and Space (play/stop) reach the app, nothing else does
      if (isChordsSheetOpen()) {
        const mod = ev.metaKey || ev.ctrlKey;
        if (ev.key === 'Escape') {
          if (t.closest?.('#contextmenu')) return;
          ev.preventDefault();
          ev.stopPropagation();
          closeChordsSheet();
          return;
        }
        if (mod && ev.code === 'KeyZ') return;
        if (ev.code === 'Space' && !t.matches?.('input[type=text], input[type=number], textarea')) {
          // not a press of the focused button or select
          ev.preventDefault();
          return;
        }
        ev.stopPropagation();
        return;
      }
      if (t.closest?.('.chords-block') && ev.code !== 'KeyZ' && ev.code !== 'Space') ev.stopPropagation();
    },
    true
  );
  // the kit's Save as field: Enter saves, Esc cancels
  document.addEventListener('keydown', (ev) => {
    const t = ev.target as HTMLElement;
    if (!t.matches?.('.chords-block .cb-kit-save')) return;
    const zone = zoneOfEl(t);
    if (zone?.chords) void kitSaveKey(zone, t as HTMLInputElement, ev, commitZone, () => renderChordBlock(zone));
  });
}

/** One undo step changing a zone (gone meanwhile, e.g. by undo: nothing) */
const commitZone: CommitZone = (zone, label, change) => {
  const i = hooks.zones().indexOf(zone);
  if (i >= 0) hooks.commit([i], label, change);
};

/** A note came in while a drums zone's kit was learning (app.ts): that sound plays it from now on */
export function drumNoteLearned(zone: Zone, note: number): void {
  learnDrumNote(zone, note, commitZone);
  renderChordBlock(zone);
}

export function initChords(h: Hooks): void {
  hooks = h;
  // a drums zone's keys reach the drum machine while its kit shows (sheet, or the Tracks dock's tab)
  Zone.kitOnScreen = (zone) => blocksOf(zone).some((b) => (b.querySelector('.cb-kit-row')?.getClientRects().length ?? 0) > 0);
  Zone.drumHit = (zone) => lightKit(zone, () => blocksOf(zone));
  initBlockEvents();
  initSheet();
}
