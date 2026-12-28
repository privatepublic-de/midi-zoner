/**
 * A drums zone's kit in its block (Chords sheet, the dock's tab): one row per sound with its note
 * (number and name), its channel (empty: the zone's), Learn (the next note played on any input, with a pad's channel)
 * and Play (a test hit), and a switch before its name: whether it plays (per arrangement, the
 * zone's chordSet.sounds; chords.ts handles the click); the Kit menu picks a kit file (modules/drum-maps.ts). Every change is one
 * undo step; fields are written only while not focused.
 */
import { ipcRenderer } from 'electron';
import { Zone } from '../zone/zone-class';
import { SOUNDS, DrumKit, copyKit, kitEquals } from '../zone/drum-kit';
import { Note } from '../zone/note';
import { escapeHTML } from '../domutils';
import { toast } from './toast';
import { findDrumMap, getDrumMaps, saveDrumMap, deleteDrumMap, importDrumMaps, exportDrumMap, revealDrumMapFolder } from '../drum-maps';

/** One undo step changing the zone */
export type CommitZone = (zone: Zone, label: string, change: () => void) => void;

/** The kit group: heading with the Kit menu, then a row per sound (values: syncKit()) */
export function kitHTML(): string {
  const rows = SOUNDS.map(
    (name, i) => `
    <div class="cb-sl cb-kit-row" data-sound="${i}"><span class="label"><a class="cb-kit-on" title="The ${name.toLowerCase()} plays on/off (in this arrangement; off: left out, nothing stands in)"></a>${name}<span class="cb-kit-hit" title="Lights up when the ${name.toLowerCase()} is struck"></span></span>
      <span class="cb-kit-ctl">
        <input type="number" class="cb-kit-note" min="0" max="127" step="1" tabindex="-1" title="The note the drum machine plays the ${name.toLowerCase()} on">
        <span class="cb-kit-name"></span>
        <input type="number" class="cb-kit-ch" min="1" max="16" step="1" tabindex="-1" placeholder="ch" title="Its channel; empty: the zone's own (machines with a channel per track)">
        <a class="cb-text cb-kit-learn" title="Learn: hit the pad on the drum machine and its note and channel are taken; a key on your keyboard sets the note only (click again: cancel)">Learn</a>
        <a class="cb-text cb-kit-play" title="Play the ${name.toLowerCase()} once">Play</a>
      </span></div>`
  ).join('');
  return `<div class="cb-head cb-kit-head">Drum kit
      <select class="cb-kit-sel" tabindex="-1" title="The kit for your drum machine: which note each sound plays (• : changed since); save this one, import, export"></select>
      <input type="text" class="cb-kit-save" placeholder="Name the kit, then Enter" spellcheck="false" hidden></div><div class="cb-kit">${rows}</div>`;
}

/** The kit's values into its rows (fields being typed in are left alone) */
export function syncKit(el: HTMLElement, zone: Zone): void {
  const kit = zone.drumKit;
  el.querySelectorAll<HTMLElement>('.cb-kit-row').forEach((row) => {
    const i = Number(row.dataset.sound);
    const s = kit.sounds[i];
    const note = row.querySelector<HTMLInputElement>('.cb-kit-note')!;
    const ch = row.querySelector<HTMLInputElement>('.cb-kit-ch')!;
    if (document.activeElement !== note && note.value !== String(s.note)) note.value = String(s.note);
    const want = s.ch >= 0 ? String(s.ch + 1) : '';
    if (document.activeElement !== ch && ch.value !== want) ch.value = want;
    const name = row.querySelector<HTMLElement>('.cb-kit-name')!;
    const text = Note.display(s.note);
    if (name.textContent !== text) name.textContent = text;
    row.querySelector<HTMLElement>('.cb-kit-learn')!.classList.toggle('on', zone.midiLearnDrumSound === i);
    const plays = ((zone.chordSet.sounds >> i) & 1) === 1;
    row.classList.toggle('off', !plays);
    row.querySelector<HTMLElement>('.cb-kit-on')!.classList.toggle('on', plays);
  });
  const sel = el.querySelector<HTMLSelectElement>('.cb-kit-sel');
  if (sel && document.activeElement !== sel) {
    const html = kitOptions(zone);
    if (sel.dataset.html !== html) {
      sel.dataset.html = html;
      sel.innerHTML = html;
    }
    sel.value = zone.drumMap && findDrumMap(zone.drumMap.id) ? zone.drumMap.id : '';
  }
}

/** The Kit dropdown: the kit files (the zone's marked • once changed since), then what can be done */
function kitOptions(zone: Zone): string {
  const link = zone.drumMap;
  const linked = link ? findDrumMap(link.id) : undefined;
  const changed = !linked || !kitEquals(linked.kit, zone.drumKit);
  const opt = (id: string, name: string) => `<option value="${escapeHTML(id)}">${escapeHTML(name)}${id === linked?.id && changed ? ' •' : ''}</option>`;
  const maps = getDrumMaps();
  const factory = maps.filter((m) => m.source === 'factory');
  const user = maps.filter((m) => m.source === 'user');
  return (
    (linked ? '' : `<option value="">${link ? `${escapeHTML(link.name)} •` : 'Own kit'}</option>`) +
    `<optgroup label="Kits">${factory.map((m) => opt(m.id, m.name)).join('')}</optgroup>` +
    (user.length ? `<optgroup label="Yours">${user.map((m) => opt(m.id, m.name)).join('')}</optgroup>` : '') +
    `<optgroup label="Kit files"><option value="*save">Save as a new kit…</option>` +
    (linked?.source === 'user' ? `<option value="*delete">Delete “${escapeHTML(linked.name)}”</option>` : '') +
    `<option value="*import">Import kits…</option><option value="*export">Export this kit…</option><option value="*folder">Show the kits folder</option></optgroup>`
  );
}

/** The Kit dropdown changed: a kit picked (one undo step), or a file action */
export async function kitSelectChanged(zone: Zone, sel: HTMLSelectElement, commit: CommitZone, rerender: () => void): Promise<void> {
  const v = sel.value;
  sel.blur();
  if (!v.startsWith('*')) {
    const map = findDrumMap(v);
    if (map) setKit(zone, map.kit, `Drum Kit: ${map.name}`, commit, { id: map.id, name: map.name });
    rerender();
    return;
  }
  rerender();
  const block = sel.closest('.chords-block');
  if (v === '*save') {
    const inp = block?.querySelector<HTMLInputElement>('.cb-kit-save');
    if (!inp) return;
    inp.hidden = false;
    inp.value = zone.drumMap?.name ?? '';
    inp.focus();
    inp.select();
  } else if (v === '*delete') {
    const link = zone.drumMap;
    if (!link || !(await ipcRenderer.invoke('open-confirm', 'Delete kit', `Delete the kit “${link.name}”? Zones keep their copy of it.`))) return;
    await deleteDrumMap(link.id);
    toast(`Kit “${escapeHTML(link.name)}” deleted`);
    rerender();
  } else if (v === '*import') {
    const { imported, skipped } = await importDrumMaps();
    if (imported) toast(`${imported} kit${imported > 1 ? 's' : ''} imported`);
    if (skipped.length) toast(`Not a midi-zoner drum kit: ${skipped.map(escapeHTML).join(', ')}`, { warning: true });
    rerender();
  } else if (v === '*export') {
    await exportDrumMap(zone.drumMap?.name ?? 'Drum kit', zone.drumKit);
  } else if (v === '*folder') {
    await revealDrumMapFolder();
  }
}

/** Save as: Enter saves the zone's kit as a new kit file (and links the zone to it), Esc cancels */
export async function kitSaveKey(zone: Zone, inp: HTMLInputElement, ev: KeyboardEvent, commit: CommitZone, rerender: () => void): Promise<void> {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    inp.hidden = true;
    return;
  }
  if (ev.key !== 'Enter') return;
  ev.preventDefault();
  const name = inp.value.trim();
  if (!name) return;
  inp.hidden = true;
  const map = await saveDrumMap(name, zone.drumKit);
  if (!map) return;
  toast(`Kit “${escapeHTML(map.name)}” saved`);
  commit(zone, `Drum Kit: ${map.name}`, () => (zone.drumMap = { id: map.id, name: map.name }));
  rerender();
}

/** How long a struck sound's light takes to fade in the kit (ms) */
const HIT_FADE_MS = 220;
/** The drums zones whose kits have lights fading, with the blocks showing them */
const lit = new Map<Zone, () => HTMLElement[]>();
let frame = 0;

/** A sound was struck: light its row in every kit showing the zone, fading over HIT_FADE_MS */
export function lightKit(zone: Zone, blocks: () => HTMLElement[]): void {
  lit.set(zone, blocks);
  if (!frame) frame = requestAnimationFrame(drawLights);
}

function drawLights(): void {
  frame = 0;
  const now = performance.now();
  for (const [zone, blocks] of lit) {
    let fading = false;
    const levels = zone.drumLights.map((h) => {
      const f = Math.max(0, 1 - (now - h.at) / HIT_FADE_MS);
      if (f > 0) fading = true;
      return f * (0.6 + (0.4 * h.v) / 127);
    });
    for (const b of blocks())
      b.querySelectorAll<HTMLElement>('.cb-kit-row').forEach((row) => {
        const level = levels[Number(row.dataset.sound)] ?? 0;
        const dot = row.querySelector<HTMLElement>('.cb-kit-hit');
        if (dot) dot.style.setProperty('--hit', level.toFixed(3));
      });
    if (!fading) lit.delete(zone);
  }
  if (lit.size) frame = requestAnimationFrame(drawLights);
}

/** A note or channel field changed */
export function kitFieldChanged(zone: Zone, inp: HTMLInputElement, commit: CommitZone): void {
  const row = inp.closest<HTMLElement>('.cb-kit-row');
  if (!row) return;
  const i = Number(row.dataset.sound);
  const v = inp.value.trim() === '' ? NaN : Math.round(Number(inp.value));
  const kit = copyKit(zone.drumKit);
  if (inp.classList.contains('cb-kit-note')) {
    if (!(v >= 0 && v <= 127)) return;
    kit.sounds[i].note = v;
  } else {
    kit.sounds[i].ch = v >= 1 && v <= 16 ? v - 1 : -1;
  }
  setKit(zone, kit, `Drum Kit: ${SOUNDS[i]}`, commit);
}

/** Learn and Play; true when the click was the kit's */
export function kitClick(zone: Zone, t: HTMLElement, rerender: () => void): boolean {
  const row = t.closest<HTMLElement>('.cb-kit-row');
  if (!row) return false;
  const i = Number(row.dataset.sound);
  if (t.closest('.cb-kit-play')) {
    zone.testDrum(i);
    return true;
  }
  if (t.closest('.cb-kit-learn')) {
    zone.midiLearnDrumSound = zone.midiLearnDrumSound === i ? null : i;
    rerender();
    return true;
  }
  return false;
}

/** A note came in while a sound was learning: it plays that sound from now on, on channel `ch` (0–15, null: as set; one undo step) */
export function learnDrumNote(zone: Zone, note: number, ch: number | null, commit: CommitZone): void {
  const i = zone.midiLearnDrumSound;
  zone.midiLearnDrumSound = null;
  if (i === null || note < 0 || note > 127) return;
  const kit = copyKit(zone.drumKit);
  kit.sounds[i].note = note;
  // the zone's own channel stays "the zone's" (an empty field), so it follows the zone
  if (ch !== null) kit.sounds[i].ch = ch === zone.channel ? -1 : ch;
  setKit(zone, kit, `Drum Kit: ${SOUNDS[i]} Learned`, commit);
}

/** The zone's kit replaced (one undo step); `link`: the kit file it now is, else it keeps its link (shown "•" when it differs) */
export function setKit(zone: Zone, kit: DrumKit, label: string, commit: CommitZone, link?: { id: string; name: string }): void {
  if (kitEquals(kit, zone.drumKit) && !link) return;
  commit(zone, label, () => {
    zone.drumKit = copyKit(kit);
    if (link) zone.drumMap = { ...link };
  });
}
