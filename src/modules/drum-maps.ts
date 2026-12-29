import { ipcRenderer } from 'electron';
import { DrumKit, kitFrom, kitJSON } from './zone/drum-kit';
import { LaneSetup, LANE_COUNT, laneJSON, laneSetupFrom } from './zone/lane-setup';

/**
 * Drum kits as files: which note (and channel) a drum machine plays each of a drums zone's six
 * sounds on, stored by the main process like device presets (main/device-presets.ts, folder
 * drum-maps): factory kits read-only in res/drum-maps, the user's in <userData>/drum-maps.
 * A drum sequence's lanes are set from them too (viewcontroller/lane-kit.ts); a kit saved from lanes
 * has `lanes` (name, note, channel) instead of `sounds` and isn't offered to drums zones.
 * A zone keeps a copy of the kit and {id, name} of the file. Kit files are untrusted input:
 * everything goes through sanitizeDrumMap().
 */

export const DRUM_MAP_FORMAT = 'midi-zoner-drum-map';

export interface DrumMap {
  id: string;
  source: 'factory' | 'user';
  name: string;
  /** The six sounds; a kit saved from lanes has none (General MIDI's here) */
  kit: DrumKit;
  lanes?: LaneSetup[];
}

/** The six sounds as lanes (a lane's name has five characters) */
const SOUND_LANES = ['Kick', 'Snare', 'Stick', 'Hat', 'Open', 'Ride'];

/** What a kit makes of a drum sequence's lanes */
export function lanesOf(map: DrumMap): LaneSetup[] {
  return map.lanes ?? map.kit.sounds.map((s, i) => ({ label: SOUND_LANES[i], note: s.note, channel: s.ch }));
}

interface MapFile {
  id: string;
  source: 'factory' | 'user';
  json: string;
}

let maps: DrumMap[] = [];

/** A kit file's content (untrusted); null if it isn't one */
export function sanitizeDrumMap(raw: unknown, id: string, source: DrumMap['source']): DrumMap | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.format !== DRUM_MAP_FORMAT || !(Array.isArray(o.sounds) || Array.isArray(o.lanes))) return null;
  const name = typeof o.name === 'string' ? o.name.trim().slice(0, 80) : '';
  if (!name) return null;
  const lanes = Array.isArray(o.sounds) ? undefined : (o.lanes as unknown[]).slice(0, LANE_COUNT).map(laneSetupFrom);
  return { id, source, name, kit: kitFrom(o), ...(lanes ? { lanes } : {}) };
}

/** (Re)reads all kit files. Returns the ids of files that could not be used */
export async function loadDrumMaps(): Promise<string[]> {
  const files: MapFile[] = await ipcRenderer.invoke('drummaps-list');
  const broken: string[] = [];
  maps = [];
  for (const f of files) {
    let map: DrumMap | null = null;
    try {
      map = sanitizeDrumMap(JSON.parse(f.json), f.id, f.source);
    } catch {
      // reported below
    }
    if (map) maps.push(map);
    else broken.push(f.id);
  }
  maps.sort((a, b) => (a.source === b.source ? a.name.localeCompare(b.name) : a.source === 'factory' ? -1 : 1));
  return broken;
}

/** The kits for a drums zone (six sounds) */
export function getDrumMaps(): DrumMap[] {
  return maps.filter((m) => !m.lanes);
}

/** The kits for a drum sequence's lanes: all of them */
export function getLaneMaps(): DrumMap[] {
  return maps;
}

export function findDrumMap(id: string | undefined): DrumMap | undefined {
  return maps.find((m) => m.id === id);
}

function mapJSON(name: string, kit: DrumKit, lanes?: LaneSetup[]): string {
  const content = lanes ? { lanes: lanes.map(laneJSON) } : kitJSON(kit);
  return JSON.stringify({ format: DRUM_MAP_FORMAT, version: 1, name: name.trim().slice(0, 80), ...content }, null, 2);
}

/** Saves a kit as a new user kit file; returns it after reloading the list */
export async function saveDrumMap(name: string, kit: DrumKit): Promise<DrumMap | undefined> {
  const id: string = await ipcRenderer.invoke('drummaps-save', mapJSON(name, kit), null, name);
  await loadDrumMaps();
  return findDrumMap(id);
}

/** Saves a drum sequence's lanes as a new user kit file; returns it after reloading the list */
export async function saveLaneMap(name: string, lanes: LaneSetup[]): Promise<DrumMap | undefined> {
  const id: string = await ipcRenderer.invoke('drummaps-save', mapJSON(name, kitFrom(null), lanes), null, name);
  await loadDrumMaps();
  return findDrumMap(id);
}

export async function deleteDrumMap(id: string): Promise<void> {
  await ipcRenderer.invoke('drummaps-delete', id);
  await loadDrumMaps();
}

/** Lets the user pick kit files; valid ones become new user kits */
export async function importDrumMaps(): Promise<{ imported: number; skipped: string[] }> {
  const files: { name: string; json: string }[] = await ipcRenderer.invoke('drummaps-import');
  const skipped: string[] = [];
  let imported = 0;
  for (const f of files) {
    let map: DrumMap | null = null;
    try {
      map = sanitizeDrumMap(JSON.parse(f.json), '', 'user');
    } catch {
      // reported below
    }
    if (map) {
      await ipcRenderer.invoke('drummaps-save', mapJSON(map.name, map.kit, map.lanes), null, map.name);
      imported++;
    } else {
      skipped.push(f.name);
    }
  }
  if (files.length > 0) await loadDrumMaps();
  return { imported, skipped };
}

/** Exports a kit as a file (save dialog); true when written */
export async function exportDrumMap(name: string, kit: DrumKit): Promise<boolean> {
  return (await ipcRenderer.invoke('drummaps-export', [{ name, json: mapJSON(name, kit) }])) > 0;
}

export function revealDrumMapFolder(): Promise<void> {
  return ipcRenderer.invoke('drummaps-reveal');
}
