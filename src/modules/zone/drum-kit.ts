/**
 * A drums zone's kit: which note (and channel) each of its six sounds plays on the drum machine.
 * Zone-global like a device preset; kits are also kept as files (modules/drum-maps.ts). The engine
 * (drums.ts) only knows sounds 0–5; the kit is looked up where a hit goes out (Zone.playDrum()).
 */

export const SOUNDS = ['Kick', 'Snare', 'Side stick', 'Closed hat', 'Open hat', 'Ride'] as const;
export const KICK = 0;
export const SNARE = 1;
export const STICK = 2;
export const HAT = 3;
export const OPEN_HAT = 4;
export const RIDE = 5;

/** How long each sound's hit is (ticks, before the next hit of it cuts it): an open hat rings, a ride a little */
export const SOUND_TICKS = [6, 6, 4, 4, 24, 12];

/** General MIDI's notes for the six sounds (the default kit; drum loops, planned, would keep these) */
export const GM_PITCH = [36, 38, 37, 42, 46, 51];

/** The beats, by saved index (append only; drums.ts plays them) */
export const BEATS = ['Backbeat', 'Straight 8ths', 'Half-time', 'Shuffle', 'Bossa', 'Ballad', 'Sparse', 'Four on the floor'] as const;
/** The Beat dropdown: calm to busy, then the swung and Latin ones */
export const BEAT_ORDER = [6, 5, 2, 0, 1, 7, 3, 4];

export interface DrumSound {
  note: number;
  /** 0–15, or -1: the zone's channel */
  ch: number;
}

export interface DrumKit {
  sounds: DrumSound[];
}

export const GM_KIT: DrumKit = { sounds: GM_PITCH.map((note) => ({ note, ch: -1 })) };

export function copyKit(k: DrumKit): DrumKit {
  return { sounds: k.sounds.map((s) => ({ ...s })) };
}

/** A kit from a scene, zone or preset file (untrusted): six sounds, a sound missing or broken takes GM's */
export function kitFrom(x: unknown): DrumKit {
  const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
  const list = Array.isArray(o.sounds) ? o.sounds : [];
  return {
    sounds: GM_PITCH.map((gm, i) => {
      const s = (list[i] && typeof list[i] === 'object' ? list[i] : {}) as Record<string, unknown>;
      const note = typeof s.note === 'number' && Number.isInteger(s.note) && s.note >= 0 && s.note <= 127 ? s.note : gm;
      const ch = typeof s.channel === 'number' && Number.isInteger(s.channel) && s.channel >= 1 && s.channel <= 16 ? s.channel - 1 : -1;
      return { note, ch };
    })
  };
}

/** A kit as saved: channels 1–16, left out for the zone's own */
export function kitJSON(k: DrumKit): { sounds: { note: number; channel?: number }[] } {
  return { sounds: k.sounds.map((s) => (s.ch >= 0 ? { note: s.note, channel: s.ch + 1 } : { note: s.note })) };
}

export function kitEquals(a: DrumKit, b: DrumKit): boolean {
  return a.sounds.every((s, i) => s.note === b.sounds[i]?.note && s.ch === b.sounds[i]?.ch);
}
