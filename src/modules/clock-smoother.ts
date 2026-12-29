/**
 * Plays an external clock's ticks on an even beat. Some devices send them unevenly: a Bento's
 * come 18 or 22 ms apart, fall behind by up to 20 ms over 11 beats and catch up with two ticks
 * 3 ms apart. A line is fitted through the ticks as they arrive (all of them at first, then a
 * fading memory of about three beats), and each arriving tick plans the next one on that line.
 *
 * - The first tick after Start (and after a pause) plays as it arrives.
 * - Never more than one tick ahead of the device: when it stops, so do we.
 * - Every tick is played once and in order, so song positions stay the device's.
 * - Ticks off the line by more than their usual unevenness are a tempo change: it's fitted anew.
 */

/** Steady gains (phase, period) of the fading memory */
const GAIN = 0.03;
const PERIOD_GAIN = 0.000225;
/** Ticks the shown tempo is averaged over */
const SHOWN_TICKS = 240;
/** This many ticks in a row off the line are a tempo change */
const OFF_TICKS = 3;
/** Ticks the line is fitted through again after a tempo change */
const REFIT_TICKS = 6;
/** Without ticks for this long the tempo is measured anew */
const FORGET_MS = 1000;

export interface SmootherClock {
  now: () => number;
  set: (fn: () => void, ms: number) => unknown;
  clear: (timer: unknown) => void;
}

const realClock: SmootherClock = {
  now: () => performance.now(),
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>)
};

export class ClockSmoother {
  /** ms per tick, null until two ticks have arrived */
  interval: number | null = null;
  /** The same over about ten beats, for the tempo shown */
  private shown = 0;
  /** The last tick's place on the line */
  private at = 0;
  private lastArrival = -Infinity;
  /** Ticks the tempo is known from / the line's position is anchored on */
  private tempoTicks = 0;
  private phaseTicks = 0;
  /** How uneven the ticks usually are (ms) */
  private unevenness = 0;
  private offTicks = 0;
  private arrived = 0;
  private played = 0;
  private planned: { tick: number; due: number }[] = [];
  private lastDue = -Infinity;
  private timer: unknown = null;
  /** The tick the timer is set for */
  private timerTick = -1;

  /** `play` gets when the tick was due (performance.now() time) */
  constructor(
    private play: (atMs: number) => void,
    private clock: SmootherClock = realClock
  ) {}

  /** The tempo to show, in ms per tick: null until it's known well enough */
  get shownInterval(): number | null {
    return this.tempoTicks >= 24 ? this.shown : null;
  }

  /** Another clock source: forget everything, play nothing more */
  reset(): void {
    this.dropPlanned();
    this.interval = null;
    this.tempoTicks = this.phaseTicks = this.offTicks = 0;
    this.unevenness = 0;
    this.lastArrival = -Infinity;
    this.arrived = this.played = 0;
  }

  /** Start or Stop: ticks that arrived before it play now, the next one plays as it arrives */
  restart(): void {
    const due = this.planned.filter((p) => p.tick <= this.arrived);
    this.dropPlanned();
    due.forEach((p) => this.play(p.due));
    this.played = this.arrived;
    this.phaseTicks = 0;
    this.offTicks = 0;
  }

  /** A tick arrived at `ts` (performance.now() time) */
  arrive(ts: number): void {
    const gap = ts - this.lastArrival;
    this.lastArrival = ts;
    this.arrived++;
    this.fit(ts, gap);
    if (this.played < this.arrived && !this.planned.some((p) => p.tick === this.arrived)) {
      this.playPlanned(Infinity);
      this.played = this.arrived;
      this.lastDue = ts;
      this.play(ts);
    }
    if (this.interval !== null) {
      this.planned.push({
        tick: this.arrived + 1,
        due: (this.lastDue = Math.max(this.at + this.interval, this.lastDue + this.interval / 4))
      });
    }
    this.playPlanned(this.clock.now());
  }

  private fit(ts: number, gap: number): void {
    const known = this.interval;
    if (gap > FORGET_MS || (known !== null && gap > Math.max(4 * known, 100))) {
      // the first tick, or the first after a pause
      if (gap > FORGET_MS) {
        this.interval = null;
        this.tempoTicks = 1;
        this.unevenness = 0;
      }
      return this.anchor(ts);
    }
    if (known === null) {
      this.interval = gap;
      this.tempoTicks = 2;
      return this.anchor(ts, 2);
    }
    if (this.phaseTicks === 0) return this.anchor(ts);
    const off = ts - (this.at + known);
    if (Math.abs(off) > 2.5 * known) {
      this.interval = gap;
      this.tempoTicks = 2;
      return this.anchor(ts, 2);
    }
    this.unevenness += 0.05 * (Math.abs(gap - known) - this.unevenness);
    const tolerance = Math.min(3 + 8 * this.unevenness, 20);
    const sameSide = Math.abs(off) > tolerance && (this.offTicks === 0 || Math.sign(this.offTicks) === Math.sign(off));
    this.offTicks = sameSide ? this.offTicks + Math.sign(off) : 0;
    if (Math.abs(this.offTicks) >= OFF_TICKS) {
      this.tempoTicks = Math.min(this.tempoTicks, REFIT_TICKS);
      this.offTicks = 0;
    }
    this.phaseTicks++;
    this.tempoTicks++;
    // least squares over all ticks so far, until the fading memory takes over
    const k = this.tempoTicks;
    const gain = Math.max((2 * (2 * k - 1)) / (k * (k + 1)), 1 / this.phaseTicks, GAIN);
    this.at += known + gain * off;
    this.interval = known + Math.max(6 / (k * (k + 1)), PERIOD_GAIN) * off;
    this.shown = k <= 24 ? this.interval : this.shown + (this.interval - this.shown) / Math.min(k, SHOWN_TICKS);
  }

  private anchor(ts: number, ticks = 1): void {
    this.at = ts;
    this.phaseTicks = ticks;
    this.offTicks = 0;
  }

  /** Plays the planned ticks due by `until` and sets the timer for the next one */
  private playPlanned(until: number): void {
    while (this.planned.length > 0 && this.planned[0].due <= until) {
      const next = this.planned.shift()!;
      this.played = next.tick;
      this.play(next.due);
    }
    // a timer already set for the next tick stays: the browser draws out short waits set anew
    if (this.timer !== null && this.planned[0]?.tick === this.timerTick) return;
    if (this.timer !== null) this.clock.clear(this.timer);
    this.timer = null;
    if (this.planned.length === 0) return;
    this.timerTick = this.planned[0].tick;
    this.timer = this.clock.set(() => {
      this.timer = null;
      // timers may come a fraction of a ms early
      this.playPlanned(this.clock.now() + 0.5);
    }, Math.max(0, this.planned[0].due - this.clock.now()));
  }

  private dropPlanned(): void {
    this.planned = [];
    this.lastDue = -Infinity;
    if (this.timer !== null) this.clock.clear(this.timer);
    this.timer = null;
  }
}
