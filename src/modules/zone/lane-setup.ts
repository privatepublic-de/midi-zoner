import { DrumLane } from './drum-lane';
import type { ZoneArrangementJSON } from './interfaces';

/**
 * What the lanes of a drum sequence are on the device: name, note and channel. It is the zone's,
 * shared by the arrangements A–D (the patterns, lengths, mutes and solos are each arrangement's
 * own). An arrangement that had other lanes when the setup became shared (scenes from before), or
 * got them pasted or made from a take, keeps its own (`Sequence.ownLanes`) until a kit makes them
 * the same.
 */
export interface LaneSetup {
  label: string;
  note: number;
  /** 0–15, or -1: the zone's channel */
  channel: number;
}

/** As many as Sequence.MAX_LANES_DRUMS */
export const LANE_COUNT = 12;
/** A lane's name is at most this long */
export const LANE_LABEL_MAX = 5;

export function defaultLane(i: number): LaneSetup {
  return { label: '', note: 36 + i, channel: -1 };
}

/** One lane from a file (untrusted): what is missing or broken is the default's */
export function laneSetupFrom(x: unknown, i: number): LaneSetup {
  const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
  const d = defaultLane(i);
  const int = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
  return {
    label: typeof o.label === 'string' ? o.label.slice(0, LANE_LABEL_MAX) : d.label,
    note: int(o.note, 0, 127) ? o.note : d.note,
    channel: int(o.channel, 1, 16) ? o.channel - 1 : -1
  };
}

export function lanesFrom(list: unknown): LaneSetup[] {
  const l = Array.isArray(list) ? list : [];
  return Array.from({ length: LANE_COUNT }, (_, i) => laneSetupFrom(l[i], i));
}

/** As saved: the channel 1–16, left out for the zone's own */
export function laneJSON(s: LaneSetup): { label: string; note: number; channel?: number } {
  return { label: s.label, note: s.note, ...(s.channel >= 0 ? { channel: s.channel + 1 } : {}) };
}

export const setupOf = (l: LaneSetup): LaneSetup => ({ label: l.label, note: l.note, channel: l.channel });

export const sameLane = (a: LaneSetup, b: LaneSetup): boolean => a.note === b.note && a.channel === b.channel && a.label === b.label;

/** Whether a lane has hits or locks (saved or live) */
export const laneUsed = (l: { steps?: unknown[] } | null | undefined): boolean =>
  !!l?.steps?.some((st) => {
    const s = st as { notesArray?: unknown[]; locks?: unknown[] } | null;
    return !!s && (!!s.notesArray?.length || !!s.locks?.length);
  });

/** The used lanes agree with the setup */
export function lanesAgree(lanes: (DrumLane | null | undefined)[], setup: LaneSetup[]): boolean {
  return setup.every((s, i) => !lanes[i] || !laneUsed(lanes[i]) || sameLane(lanes[i]!, s));
}

/**
 * The shared setup of a zone saved before there was one: the arrangements' lanes put together,
 * the first arrangement with hits on a lane deciding it. An arrangement whose lanes don't fit
 * keeps its own (`own_lanes` is set on it). Lanes without hits count last, so a name given to an
 * empty lane is kept
 */
export function sharedLanes(arrangements: ZoneArrangementJSON[]): LaneSetup[] {
  const setup: (LaneSetup | null)[] = Array(LANE_COUNT).fill(null);
  const lanesOf = (a: ZoneArrangementJSON): (DrumLane | null)[] =>
    (a?.sequence?.drum_lanes ?? []).slice(0, LANE_COUNT).map((l, i) => (l ? Object.assign(new DrumLane(), setupOf(laneSetupFrom(l, i)), { steps: l.steps ?? [] }) : null));
  const joined: (DrumLane | null)[][] = [];
  for (const a of arrangements) {
    if (!a?.sequence || a.sequence.own_lanes) continue;
    const lanes = lanesOf(a);
    if (lanes.some((l, i) => l && laneUsed(l) && setup[i] && !sameLane(l, setup[i]!))) {
      // (a copy: the list may be the scene's own data)
      a.sequence = { ...a.sequence, own_lanes: true };
      continue;
    }
    joined.push(lanes);
    lanes.forEach((l, i) => {
      if (l && laneUsed(l)) setup[i] ??= setupOf(l);
    });
  }
  return setup.map((s, i) => {
    if (s) return s;
    const named = joined.map((lanes) => lanes[i]).find((l) => l && !sameLane(l, defaultLane(i)));
    return named ? setupOf(named) : defaultLane(i);
  });
}
