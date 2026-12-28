/**
 * The drum sequence's Kit menu: names, notes and channels for all lanes at once, from a kit file
 * (modules/drum-maps.ts, the drums zones' files too) or one channel per lane; saves the lanes as a
 * kit file. What the lanes are is shared by the arrangements (zone/lane-setup.ts).
 */
import { ipcRenderer } from 'electron';
import { Zone } from '../zone/zone-class';
import { LaneSetup, LANE_COUNT, sameLane, setupOf } from '../zone/lane-setup';
import { escapeHTML } from '../domutils';
import { deleteDrumMap, DrumMap, getLaneMaps, importDrumMaps, lanesOf, revealDrumMapFolder, saveLaneMap } from '../drum-maps';
import { toast } from './toast';

const CHANNELS_ID = '*channels';
const CHANNELS_NAME = 'One channel per lane';

interface Hooks {
  zones: () => Zone[];
  /** One undo step changing a zone */
  commit: (zoneindex: number, label: string, change: () => void) => void;
  refresh: (zoneindex: number) => void;
}
let hooks: Hooks;

export function initLaneKit(h: Hooks): void {
  hooks = h;
}

/** What a kit makes of the lanes, by lane; a lane it doesn't have stays (null) */
function kitLanes(id: string): (Partial<LaneSetup> | null)[] | null {
  if (id === CHANNELS_ID) return Array.from({ length: LANE_COUNT }, (_, i) => ({ note: 60, channel: i }));
  const map = getLaneMaps().find((m) => m.id === id);
  return map ? Array.from({ length: LANE_COUNT }, (_, i) => lanesOf(map)[i] ?? null) : null;
}

/** The kit's name on the menu button, "•" once a lane shown differs from it */
function kitLabel(zone: Zone): string {
  const kit = zone.laneKit;
  if (!kit) return 'Choose…';
  const lanes = kitLanes(kit.id);
  const changed =
    !lanes ||
    lanes.some((l, i) => {
      if (!l || i >= zone.sequence.drumLanes) return false;
      const lane = zone.sequence.getDrumLane(i);
      return !sameLane(lane, { ...setupOf(lane), ...l });
    });
  return kit.name + (changed ? ' •' : '');
}

export function showLaneKit(zone: Zone): void {
  const el = zone._$('.lane-kit .lane-kit-name');
  const text = kitLabel(zone);
  if (el && el.textContent !== text) el.textContent = text;
}

/** The menu's entries ("lanekit:<zone>" in data-contextmenu) */
export function laneKitMenu(zoneindex: number): string[] {
  const zone = hooks.zones()[zoneindex];
  const item = (action: string, text: string, on = false): string =>
    `html:<li data-action="${zoneindex}:${action}"><i class="material-icons">${on ? 'check' : ''}</i> ${escapeHTML(text)}</li>`;
  const maps = getLaneMaps();
  const kit = (m: DrumMap): string => item(`seq_lane_kit:${maps.indexOf(m)}`, m.name, zone.laneKit?.id === m.id);
  const user = maps.filter((m) => m.source === 'user');
  const linked = user.find((m) => m.id === zone.laneKit?.id);
  return [
    'label:Names, notes and channels',
    ...maps.filter((m) => m.source === 'factory').map(kit),
    ...(user.length ? ['-', ...user.map(kit)] : []),
    '-',
    item('seq_lane_kit:-1', 'One channel per lane, all on C4', zone.laneKit?.id === CHANNELS_ID),
    '-',
    item('seq_lane_kit_file:save', 'Save as a new kit…'),
    ...(linked ? [item('seq_lane_kit_file:delete', `Delete “${linked.name}”`)] : []),
    item('seq_lane_kit_file:import', 'Import kits…'),
    item('seq_lane_kit_file:folder', 'Show the kits folder')
  ];
}

/** A kit chosen: `n` its place in the menu, -1 one channel per lane */
export function applyLaneKit(zone: Zone, n: number): void {
  const map = getLaneMaps()[n];
  const link = n < 0 ? { id: CHANNELS_ID, name: CHANNELS_NAME } : map && { id: map.id, name: map.name };
  const lanes = link && kitLanes(link.id);
  if (!link || !lanes) return;
  zone.setLanes(lanes);
  zone.laneKit = link;
}

export async function laneKitFile(zone: Zone, what: string): Promise<void> {
  if (what === 'save') {
    const inp = zone._$('.lane-kit-save') as HTMLInputElement | null;
    if (!inp) return;
    inp.hidden = false;
    inp.value = zone.laneKit && zone.laneKit.id !== CHANNELS_ID ? zone.laneKit.name : '';
    inp.focus();
    inp.select();
    return;
  }
  if (what === 'delete') {
    const link = zone.laneKit;
    if (!link || !(await ipcRenderer.invoke('open-confirm', 'Delete kit', `Delete the kit “${link.name}”? Zones keep their copy of it.`))) return;
    await deleteDrumMap(link.id);
    toast(`Kit “${escapeHTML(link.name)}” deleted`);
  } else if (what === 'import') {
    const { imported, skipped } = await importDrumMaps();
    if (imported) toast(`${imported} kit${imported > 1 ? 's' : ''} imported`);
    if (skipped.length) toast(`Not a midi-zoner drum kit: ${skipped.map(escapeHTML).join(', ')}`, { warning: true });
  } else if (what === 'folder') {
    await revealDrumMapFolder();
  }
  hooks.zones().forEach((_, i) => hooks.refresh(i));
}

/** The name field: Enter saves the lanes shown as a new kit file and links the zone to it, Esc cancels */
export function initLaneKitName(zone: Zone): void {
  const inp = zone._$('.lane-kit-save') as HTMLInputElement | null;
  if (!inp) return;
  inp.addEventListener('blur', () => (inp.hidden = true));
  inp.addEventListener('keydown', async (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') inp.blur();
    if (ev.key !== 'Enter') return;
    const name = inp.value.trim();
    if (!name) return;
    const seq = zone.sequence;
    const lanes = Array.from({ length: seq.drumLanes }, (_, i) => setupOf(seq.getDrumLane(i)));
    inp.blur();
    const map = await saveLaneMap(name, lanes);
    const index = hooks.zones().indexOf(zone);
    if (!map || index < 0) return;
    toast(`Kit “${escapeHTML(map.name)}” saved`);
    hooks.commit(index, `Lane Kit: ${map.name}`, () => (zone.laneKit = { id: map.id, name: map.name }));
  });
}
