#!/usr/bin/env node
/**
 * Checks the drums engine (zone/drums.ts) for every Beat in a set of meters: hits stay in their span,
 * the same call gives the same hits, a bar rendered again from a later beat gives the same hits there,
 * no sound overlaps itself, the 1 has its kick, Busy only adds hits, fills come only at the end of a
 * phrase, the kick follows the bass, waiting thins, the ending is one strike. Prints a table of hits
 * per bar and the failures; exits 1 on any.
 *
 *   npm run check:drums        (builds first)
 *   node scripts/drums-check.mjs [--dist dir] [--show beat,meter]
 */
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dist = path.resolve(opt('--dist') ?? path.join(here, '..', 'dist', 'modules'));
const require = createRequire(import.meta.url);
const D = require(path.join(dist, 'zone', 'drums.js'));
const K = require(path.join(dist, 'zone', 'drum-kit.js'));
const { barTicks, beatOffsets, meterLabel } = require(path.join(dist, 'meter.js'));

const METERS = [
  { n: 4, d: 4 },
  { n: 3, d: 4 },
  { n: 5, d: 4 },
  { n: 6, d: 8 },
  { n: 7, d: 8, groups: [2, 2, 3] },
  { n: 12, d: 8 }
];
const BARS = 8;
const base = (beat, x = {}) => ({ beat, busy: 0.5, sync: 0, punch: 0.5, loose: 0, accents: 0, fills: 0, swing: 0, seed: 3, ...x });
const fails = [];
const fail = (what) => fails.length < 60 && fails.push(what);
const key = (h) => `${h.s}@${h.t.toFixed(3)}:${h.v}:${h.d.toFixed(3)}`;

const rows = [];
for (const meter of METERS) {
  const bar = barTicks(meter);
  const span = { t: 0, end: BARS * bar };
  const ml = meterLabel(meter);
  const row = [ml];
  D.BEATS.forEach((name, beat) => {
    const tag = `${name} ${ml}`;
    for (const x of [{}, { loose: 0.6, sync: 0.6, fills: 1, swing: 0.5 }]) {
      const o = base(beat, x);
      const hits = D.drumsOf(span, o, { meter });
      if (JSON.stringify(hits) !== JSON.stringify(D.drumsOf(span, o, { meter }))) fail(`${tag}: not the same twice`);
      for (const h of hits) if (h.t < span.t - 0.01 || h.t >= span.end + 2 || !(h.d >= 1) || h.v < 1 || h.v > 127 || h.s < 0 || h.s > 5) fail(`${tag}: bad hit ${key(h)}`);
      for (let i = 0; i < hits.length; i++)
        for (let j = i + 1; j < hits.length; j++) if (hits[j].s === hits[i].s && hits[j].t < hits[i].t + hits[i].d - 0.001) fail(`${tag}: ${K.SOUNDS[hits[i].s]} overlaps itself at ${hits[i].t}`);
      // a bar rendered again from its second beat: the same hits from there
      const from = 2 * bar + beatOffsets(meter)[Math.min(1, beatOffsets(meter).length - 1)];
      const again = D.drumsOf({ t: from, end: span.end }, o, { meter }).map(key);
      const whole = hits.filter((h) => h.t >= from - 0.01 - 2 && hits.indexOf(h) >= 0).map(key);
      const missing = again.filter((k) => !whole.includes(k));
      if (missing.length) fail(`${tag}: rendered from ${from} differs (${missing.slice(0, 3).join(' ')})`);
      if (!x.fills) {
        for (let b = 0; b < BARS; b++) {
          const kick = hits.some((h) => h.s === K.KICK && Math.abs(h.t - b * bar) < 0.01);
          if (!kick && beat !== 6) fail(`${tag}: no kick on bar ${b + 1}'s 1`);
        }
        row.push(String(Math.round(hits.length / BARS)).padStart(3));
      }
      // fills only on the last bar of a phrase (they're the only hits replacing the groove there)
      if (x.fills) {
        const plain = D.drumsOf(span, { ...o, fills: 0 }, { meter });
        for (let b = 0; b < BARS; b++) {
          if (b % 4 === 3 || b % 4 === 0) continue;
          const inBar = (hs) => hs.filter((h) => h.t >= b * bar && h.t < (b + 1) * bar).map(key).join();
          if (inBar(plain) !== inBar(hits)) fail(`${tag}: bar ${b + 1} changed by fills`);
        }
      }
    }
    // Busy only adds
    let last = -1;
    for (const busy of [0, 0.25, 0.5, 0.75, 1]) {
      const n = D.drumsOf(span, base(beat, { busy }), { meter }).length;
      if (n < last) fail(`${tag}: busy ${busy} plays fewer hits (${n} < ${last})`);
      last = n;
    }
    // waiting thins
    const all = D.drumsOf(span, base(beat), { meter }).length;
    const quiet = D.drumsOf(span, base(beat, { quiet: 1, salt: 11 }), { meter });
    if (quiet.length > all * 0.85 && all > BARS * 3) fail(`${tag}: waiting keeps ${quiet.length} of ${all}`);
    for (let b = 0; b < BARS; b++) if (beat !== 6 && !quiet.some((h) => h.s === K.KICK && Math.abs(h.t - b * bar) < 0.01)) fail(`${tag}: waiting lost bar ${b + 1}'s kick`);
    // the kick follows the bass: a bass on every 8th, kicks off the beat only where it plays
    // (straight; syncopated, the drums keep their own figure: checked below)
    const bass = [];
    for (let t = 0; t < span.end; t += 12) if ((t / 12) % 3 !== 2) bass.push({ t, d: 10, n: 40, v: 90 });
    const locked = D.drumsOf(span, base(beat, { busy: 0.7, sync: 0 }), { meter, bass });
    const offKicks = locked.filter((h) => h.s === K.KICK && !beatOffsets(meter).some((g) => Math.abs(((h.t % bar) + bar) % bar - g) < 0.01));
    const stray = offKicks.filter((h) => !bass.some((b) => Math.abs(b.t - h.t) <= 3));
    if (stray.length) fail(`${tag}: ${stray.length} kicks off the beat where the bass doesn't play`);
    // the ending
    const fin = D.drumsOf({ t: 3 * bar, end: 4 * bar }, base(beat), { meter, ending: 'final' });
    if (fin.length !== 3 || fin.some((h) => h.t !== 3 * bar)) fail(`${tag}: ending is ${fin.length} hits`);
    const fill = D.drumsOf({ t: 2 * bar, end: 3 * bar }, base(beat), { meter, ending: 'fill' });
    const lastBeat = 2 * bar + beatOffsets(meter)[beatOffsets(meter).length - 1];
    if (!fill.some((h) => h.s === K.SNARE && h.t >= lastBeat)) fail(`${tag}: Finish's bar has no fill`);
  });
  rows.push(row);
}

// LiveChords: a line with chord changes mid-bar, a bass and loose, swung drums following it:
// no sound struck twice at once (a span rendered again), every hit ended, nothing left at Stop
{
  const { LiveChords } = require(path.join(dist, 'zone', 'live-chords.js'));
  const { harmonyOptions, chordSettingsFrom } = require(path.join(dist, 'zone', 'chord-settings.js'));
  const meter = { n: 4, d: 4 };
  const swing = 0.55;
  const set = chordSettingsFrom({ beat: 0, busy: 0.9, sync: 0.6, vary: 0.8, bark: 0.6, fills: 1 });
  const bassSet = chordSettingsFrom({ bass: 0.8, sync: 0.5 });
  const followers = [
    { id: 'b', part: 'bass', o: { ...harmonyOptions(bassSet), swing }, out: 'bass' },
    { id: 'd', part: 'drums', o: { ...harmonyOptions(set), swing }, out: 'drums', drums: D.drumOptions(set, swing) }
  ];
  // C, then F and G on the bar's 3 (a change mid-bar), 8ths that also lean off the beat
  const tones = [[60, 64, 67, 72], [65, 69, 72, 77], [67, 71, 74, 79], [60, 64, 67, 72]];
  const line = [];
  for (let bar = 0; bar < 12; bar++)
    for (let i = 0; i < 8; i++) {
      const chord = tones[(bar * 2 + (i >= 4 ? 1 : 0)) % tones.length];
      line.push({ s: bar * 96 + i * 12 + (i % 2 ? 1 : 0), d: 10, n: chord[i % 4], v: 90, held: false });
    }
  const sent = [];
  const send = (out, on, n, v, delay = 0) => out === 'drums' && sent.push({ on, n, at: pos + delay });
  const lc = new LiveChords();
  let pos = 0;
  for (; pos < 12 * 96; pos++) lc.tick(pos, () => line.filter((h) => h.s <= pos).map((h) => ({ ...h, held: h.s + h.d > pos })), followers, meter, send);
  lc.stop(send);
  const ons = sent.filter((e) => e.on);
  if (ons.length < 12 * 6) fail(`LiveChords: only ${ons.length} drum hits in 12 bars`);
  const twice = ons.filter((e, i) => ons.some((x, j) => j !== i && x.n === e.n && Math.abs(x.at - e.at) < 0.75));
  if (twice.length) fail(`LiveChords: ${twice.length} hits struck twice at once (${twice.slice(0, 3).map((e) => `${K.SOUNDS[e.n]}@${e.at.toFixed(2)}`).join(' ')})`);
  const open = new Map();
  for (const e of sent) open.set(e.n, Math.max(0, (open.get(e.n) ?? 0) + (e.on ? 1 : -1)));
  if ([...open.values()].some((c) => c > 0)) fail(`LiveChords: sounds left on after Stop (${[...open].filter(([, c]) => c > 0).map(([n]) => K.SOUNDS[n]).join(', ')})`);
  if (sent.some((e) => e.n < 0 || e.n > 5)) fail('LiveChords: a drums note that is not a sound 0–5');
  console.log(`LiveChords: ${ons.length} drum hits over 12 bars with chord changes mid-bar`);
}

// the pads change what plays, not only how loud (drum machines that ignore velocity hear them too)
{
  const meter = { n: 4, d: 4 };
  const span = { t: 0, end: BARS * barTicks(meter) };
  const bass = [];
  for (let t = 0; t < span.end; t += 24) bass.push({ t, d: 20, n: 40, v: 90 });
  const notes = (x, ctx = {}) => D.drumsOf(span, base(0, x), { meter, ...ctx }).map((h) => `${h.s}@${Math.round(h.t)}`);
  const count = (x, s, ctx) => D.drumsOf(span, base(0, x), { meter, ...ctx }).filter((h) => h.s === s).length;
  const offBeatKicks = (x, ctx) => D.drumsOf(span, base(0, x), { meter, ...ctx }).filter((h) => h.s === K.KICK && Math.round(h.t) % 24 !== 0).length;
  const differ = (a, b) => { const A = new Set(a), B = new Set(b); return [...A].filter((k) => !B.has(k)).length + [...B].filter((k) => !A.has(k)).length; };
  if (count({ busy: 1 }, K.HAT) < 2 * count({ busy: 0 }, K.HAT)) fail('Busy: the hats do not double from Sparse to Busy');
  if (offBeatKicks({ sync: 1 }) < BARS * 2) fail(`Syncopated: only ${offBeatKicks({ sync: 1 })} kicks off the beat in ${BARS} bars`);
  if (offBeatKicks({ sync: 1 }, { bass }) < BARS * 2) fail('Syncopated with a bass on the beats: its own kick figure is gone');
  if (count({ punch: 0 }, K.STICK) < BARS * 2 || count({ punch: 0 }, K.OPEN_HAT) > 0) fail('Soft: no side stick on the backbeat, or open hats');
  if (count({ punch: 1 }, K.OPEN_HAT) < BARS || count({ punch: 1 }, K.KICK) <= count({}, K.KICK)) fail('Punchy: no more open hats and kicks');
  const looseBars = new Set();
  const hits = D.drumsOf(span, base(0, { loose: 1 }), { meter });
  for (let b = 0; b < BARS; b++) looseBars.add(hits.filter((h) => h.t >= b * 96 - 3 && h.t < (b + 1) * 96 - 3).map((h) => `${h.s}@${Math.round(h.t - b * 96)}`).join());
  if (looseBars.size < BARS / 2) fail(`Loose: only ${looseBars.size} different bars in ${BARS}`);
  if (differ(notes({ beat: 1 }).map((k) => k), D.drumsOf(span, base(1), { meter }).map((h) => `${h.s}@${Math.round(h.t)}`)) !== 0) fail('not the same twice');
  const straight = D.drumsOf(span, base(1), { meter }).map((h) => `${h.s}@${Math.round(h.t)}`);
  if (differ(straight, notes({})) < BARS * 2) fail('Straight 8ths sounds like Backbeat');
  // a bar has no kicks a 16th apart (a push into the next 1 is fine)
  for (const x of [{ busy: 1, sync: 1 }, { busy: 1, sync: 1, punch: 1 }]) {
    const k = D.drumsOf(span, base(0, x), { meter }).filter((h) => h.s === K.KICK).map((h) => h.t);
    for (let i = 1; i < k.length; i++) if (k[i] - k[i - 1] < 6.5 && Math.floor(k[i] / 96) === Math.floor(k[i - 1] / 96)) { fail(`kicks a 16th apart at ${k[i - 1].toFixed(1)}`); break; }
  }
}

// sounds switched off are left out (nothing else changes), and the time moves to the other cymbal
for (const meter of METERS) {
  const span = { t: 0, end: BARS * barTicks(meter) };
  D.BEATS.forEach((name, beat) => {
    const tag = `${name} ${meterLabel(meter)}`;
    const all = D.drumsOf(span, base(beat, { fills: 1 }), { meter });
    const noHats = D.drumsOf(span, base(beat, { fills: 1, sounds: 63 & ~(1 << K.HAT) & ~(1 << K.RIDE) }), { meter });
    const want = all.filter((h) => h.s !== K.HAT && h.s !== K.RIDE).map(key).join();
    if (noHats.map(key).join() !== want) fail(`${tag}: switching hat and ride off changes other sounds`);
    const own = D.beatTimeOn(beat);
    const other = own === 1 ? 2 : 1;
    const moved = D.drumsOf(span, base(beat, { timeOn: other }), { meter });
    const from = other === 2 ? K.HAT : K.RIDE;
    const to = other === 2 ? K.RIDE : K.HAT;
    if (moved.some((h) => h.s === from)) fail(`${tag}: time on ${other === 2 ? 'ride' : 'hats'} still plays the other cymbal`);
    if (!moved.some((h) => h.s === to)) fail(`${tag}: time on ${other === 2 ? 'ride' : 'hats'} plays none`);
    if (D.drumsOf(span, base(beat, { timeOn: own }), { meter }).map(key).join() !== D.drumsOf(span, base(beat), { meter }).map(key).join()) fail(`${tag}: its own cymbal chosen changes the beat`);
  });
}

// the kit
const kit = K.kitFrom({ sounds: [{ note: 36 }, { note: 300 }, { note: 37, channel: 10 }, 'x', { note: 42, channel: 0 }] });
if (kit.sounds[1].note !== 38 || kit.sounds[2].ch !== 9 || kit.sounds[3].note !== 42 || kit.sounds[4].ch !== -1 || kit.sounds[5].note !== 51) fail(`kitFrom: ${JSON.stringify(kit)}`);
if (!K.kitEquals(K.kitFrom(K.kitJSON(kit)), kit)) fail('kitJSON round trip');

console.log('hits per bar (busy 0.5)');
console.log(['meter'.padEnd(10), ...D.BEATS.map((b) => b.slice(0, 6).padStart(7))].join(''));
for (const r of rows) console.log([r[0].padEnd(10), ...r.slice(1).map((c) => c.padStart(7))].join(''));

const show = opt('--show');
if (show) {
  const [b, m] = show.split(',');
  const beat = D.BEATS.findIndex((x) => x.toLowerCase().startsWith(b.toLowerCase()));
  const meter = METERS.find((x) => meterLabel(x) === (m ?? '4/4')) ?? METERS[0];
  const bar = barTicks(meter);
  const hits = D.drumsOf({ t: 0, end: 4 * bar }, base(beat, { fills: 1 }), { meter });
  for (let s = 5; s >= 0; s--) {
    let line = K.SOUNDS[s].padEnd(11);
    for (let t = 0; t < 4 * bar; t += 6) {
      if (t % bar === 0) line += '|';
      const h = hits.find((x) => x.s === s && Math.abs(x.t - t) < 3);
      line += h ? (h.v > 90 ? 'X' : h.v > 55 ? 'x' : '.') : '-';
    }
    console.log(line);
  }
}

if (fails.length) {
  console.log(`\n${fails.length} failed:`);
  for (const f of fails) console.log('  ' + f);
  process.exit(1);
}
console.log('\nall good');
