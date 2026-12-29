// Checks the external clock's smoothing (src/modules/clock-smoother.ts) in simulated time, on
// ticks recorded from a Bento (uneven) and a Digitakt (even), and on made up tempo changes,
// pauses and stops. Run: npm run check:clock
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { ClockSmoother } = createRequire(import.meta.url)(path.join(HERE, '../dist/modules/clock-smoother.js'));
const recorded = JSON.parse(fs.readFileSync(path.join(HERE, 'clock-ticks.json'), 'utf8'));

let failed = 0;
const check = (ok, what) => {
  if (!ok) failed++;
  console.log(ok ? '  ok ' : 'FAIL ', what);
};

/** Plays events [{t, do}] and the smoother's timers in time order; returns when each tick was played */
function run(events) {
  let now = 0;
  let timers = [];
  const out = [];
  const s = new ClockSmoother((due) => out.push({ t: now, due }), {
    now: () => now,
    set: (fn, ms) => {
      const timer = { fn, t: now + ms };
      timers.push(timer);
      return timer;
    },
    clear: (timer) => (timers = timers.filter((x) => x !== timer))
  });
  const queue = [...events];
  while (queue.length || timers.length) {
    timers.sort((a, b) => a.t - b.t);
    if (timers.length && (!queue.length || timers[0].t <= queue[0].t)) {
      const timer = timers.shift();
      now = Math.max(now, timer.t);
      timer.fn();
    } else {
      const e = queue.shift();
      now = e.t;
      e.do(s, out);
    }
  }
  return { out: out.map((o) => o.t), s };
}
const ticks = (times) => times.map((t) => ({ t: t + 5000, do: (s) => s.arrive(t + 5000) }));
/** Each 16th's length against the one before the last beat: worst and typical difference */
function sixteenths(x, from = 0) {
  const l = [];
  for (let i = from; i + 6 < x.length; i++) l.push(x[i + 6] - x[i]);
  const mean = l.reduce((a, b) => a + b, 0) / l.length;
  return { worst: Math.max(...l.map((v) => Math.abs(v - mean))), typical: Math.sqrt(l.reduce((a, v) => a + (v - mean) ** 2, 0) / l.length) };
}
const f = (n) => n.toFixed(1);

for (const [name, worst] of [['bento', 5], ['digitakt', 1.5]]) {
  console.log(name);
  const times = recorded[name];
  const { out, s } = run(ticks(times));
  const raw = sixteenths(times);
  const all = sixteenths(out);
  const later = sixteenths(out, 96);
  console.log(`      16ths off by at most ${f(raw.worst)} ms as sent, ${f(all.worst)} smoothed, ${f(later.worst)} after a bar (typical ${f(raw.typical)} → ${f(all.typical)})`);
  check(later.worst < worst, `16ths even to ${worst} ms after a bar`);
  check(all.worst <= Math.max(raw.worst, 2), 'never less even than what was sent');
  // the tick after the last one that arrived may play, no more
  check(out.length === times.length || out.length === times.length + 1, `every tick once (${times.length} in, ${out.length} out)`);
  check(out[0] === times[0] + 5000, 'the first tick at once');
  const offs = out.slice(0, times.length).map((t, i) => t - 5000 - times[i]);
  console.log(`      played ${f(Math.min(...offs))} … ${f(Math.max(...offs))} ms against its arrival, ${f(60000 / s.interval / 24)} BPM`);
}

console.log('tempo changes');
const steady = (bpm, n, from = 0) => Array.from({ length: n }, (_, i) => from + ((i + 1) * 2500) / bpm);
for (const [a, b] of [[120, 121], [120, 125], [120, 90], [90, 150], [120, 60], [60, 180]]) {
  const first = steady(a, 192);
  const times = [...first, ...steady(b, 192, first.at(-1))];
  const { out, s } = run(ticks(times));
  const offs = out.slice(0, times.length).map((t, i) => Math.abs(t - 5000 - times[i]));
  let settled = 0;
  for (let i = 192; i < times.length; i++) if (offs[i] > 5) settled = i - 191;
  console.log(`      ${a} → ${b}: at most ${f(Math.max(...offs.slice(192)))} ms off, within 5 ms after ${settled} ticks, ${f(60000 / s.interval / 24)} BPM`);
  check(settled <= 24 && Math.abs(60000 / s.interval / 24 - b) < 0.3, `${a} → ${b} followed within a beat`);
}
{
  // a tempo knob turned slowly: 120 → 140 over 4 bars
  const times = [];
  let t = 0;
  for (let i = 0; i < 768; i++) times.push((t += 2500 / (120 + 20 * Math.min(1, Math.max(0, (i - 192) / 384)))));
  const { out } = run(ticks(times));
  const most = Math.max(...out.slice(0, 768).map((x, i) => Math.abs(x - 5000 - times[i])));
  check(most < 8, `120 → 140 over 4 bars: at most ${f(most)} ms off`);
}

console.log('transport');
{
  // the clock halts without a Stop and goes on after 700 ms, then after 5 s
  for (const pause of [700, 5000]) {
    const a = steady(120, 100);
    const b = steady(120, 100, a.at(-1) + pause);
    const { out } = run(ticks([...a, ...b]));
    const during = out.filter((t) => t > a.at(-1) + 5000 && t < b[0] + 5000 - 1).length;
    check(during <= 1, `clock halts for ${pause} ms: ${during} tick more, then silence`);
    check(out.length === 200 || out.length === 201, `positions kept (200 in, ${out.length} out)`);
  }
  // Start between two ticks of a running clock: ticks after it count from the next arrival
  for (const at of [0.1, 0.5, 0.9]) {
    const times = steady(120, 200);
    let before = 0;
    let startAt = 0;
    const ev = ticks(times);
    startAt = 5000 + times[99] + at * 20.8;
    ev.splice(100, 0, { t: startAt, do: (s, out) => { s.restart(); before = out.length; } });
    const { out } = run(ev);
    const after = out.slice(before);
    check(Math.abs(after[0] - (times[100] + 5000)) < 0.01 && (after.length === 100 || after.length === 101), `Start ${at} of a tick after one: bar 1 is the next tick, ${after.length} played of 100`);
  }
  // Stop: nothing plays after it
  const times = steady(120, 100);
  const ev = [...ticks(times), { t: 5000 + times.at(-1) + 2, do: (s) => s.restart() }];
  const { out } = run(ev);
  check(out.length === 100 && out.at(-1) <= ev.at(-1).t, 'Stop: every tick before it played, none after');
}
console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
