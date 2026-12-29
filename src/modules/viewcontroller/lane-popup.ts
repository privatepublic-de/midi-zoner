/**
 * A drum lane's popup (Dec 29, the user's pick from mocks; was a column pushing the steps out of
 * the card, locked while running): the lane's name in the grid opens it under its lane, so the
 * steps stay in view while it changes them. On top what the lane is on the device (name, note,
 * channel; lane-setup.ts), under the line its pattern (length, shift, Euclidean). One per zone, in
 * its `.seq` (so the step selection and the zone's styles hold), one open at a time; the lane is
 * written into its fields' actions when it opens.
 */
import { ZoneType, ZonesData } from './types';
import { Sequence } from '../zone/sequence';
import { Note } from '../zone/note';
import { LANE_LABEL_MAX } from '../zone/lane-setup';
import { setRangeValue } from '../domutils';

/** The open popup: the zone by id, so it stays open when undo replaces the zone objects */
let open: { zoneId: string; lane: number } | null = null;
let data: ZonesData | null = null;
let settle = 0;

const GAP = 5; // between the lane and its popup
const EDGE = 6; // least distance to the window's edges

/** For the zone template; `data-lane-*` get the lane's number on opening */
export function lanePopupHTML(index: number): string {
  const action = (name: string, more = '') => `data-lane-action="${index}:${name}:$${more}"`;
  const change = (name: string) => `data-change="" data-lane-change="${index}:${name}:$"`;
  return `
    <div class="lane-pop">
      <div class="lp-row">
        <span class="lp-l">Name</span>
        <input type="text" class="lp-name" maxlength="${LANE_LABEL_MAX}" title="Name this lane" spellcheck="false" ${change('seq_drum_lane_label')} tabindex="-1"/>
        <span class="lp-l lp-next">Note</span>
        <input type="number" class="lp-note" min="0" max="127" title="The note this lane plays (0–127)" ${change('seq_drumlane_note')} tabindex="-1"/>
        <span class="lp-l lp-note-name"></span>
        <span class="lp-l">Ch</span>
        <input type="number" class="lp-ch" min="1" max="16" title="The lane's channel; empty: the zone's (drum machines with a channel per track)" ${change('seq_drumlane_channel')} tabindex="-1"/>
        <span class="action lp-learn" data-action="" ${action('seq_drumlane_learn')} title="Learn: hit the pad on the drum machine and its note and channel are taken; a key on your keyboard sets the note only (click again: cancel)">Learn</span>
      </div>
      <div class="lp-row lp-pattern">
        <span class="lp-l">Length</span>
        <input type="number" class="lp-steps" min="1" max="${Sequence.MAX_STEPS_DRUMS}" title="Steps in this lane" ${change('seq_drum_lane_steps')} tabindex="-1"/>
        <span class="lp-l">steps</span>
        <span class="lp-l lp-next">Shift</span>
        <span class="lp-shift"
          ><span class="action" data-action="" ${action('seq_drumlane_move', ':-1')} title="Shift the lane's steps to the left">‹</span
          ><span class="action" data-action="" ${action('seq_drumlane_move', ':1')} title="Shift the lane's steps to the right">›</span
        ></span>
      </div>
      <div class="lp-row" title="Euclidean: spreads this many hits evenly over the lane, replacing the ones it has">
        <span class="lp-l">Euclidean</span>
        <input type="range" class="lp-hits" min="0" max="16" ${change('seq_euclid_lane')} tabindex="-1"/>
        <span class="lp-hits-now"></span>
      </div>
    </div>`;
}

const popOf = (zone: ZoneType): HTMLElement | null => zone.elements.sequencerElement?.querySelector<HTMLElement>('.lane-pop') ?? null;
const openZone = (): ZoneType | undefined => (open ? data?.list.find((z) => z.id === open!.zoneId) : undefined);

/** Opens the lane's popup, moves it there from another lane, or closes it */
export function toggleLanePopup(zone: ZoneType, lane: number): void {
  const was = open;
  closeLanePopup();
  if (was?.zoneId === zone.id && was.lane === lane) return;
  open = { zoneId: zone.id, lane };
  syncLanePopup(zone);
}

/** Closes the popup; false when none was open */
export function closeLanePopup(): boolean {
  if (!open) return false;
  const zone = openZone();
  // typing in progress is committed (the field's blur) before the lane goes
  const active = document.activeElement as HTMLElement | null;
  if (active?.closest('.lane-pop')) active.blur();
  open = null;
  if (zone) {
    zone.midiLearnDrumLaneIndex = null;
    syncLanePopup(zone);
  }
  return true;
}

/** The popup and the lanes' names as the zone is now (with every update of its sequencer) */
export function syncLanePopup(zone: ZoneType): void {
  const seqEl = zone.elements.sequencerElement;
  const pop = popOf(zone);
  if (!seqEl || !pop) return;
  const { sequence } = zone;
  if (open?.zoneId === zone.id && (!sequence.isDrumSequence || open.lane >= sequence.drumLanes)) {
    open = null;
    zone.midiLearnDrumLaneIndex = null;
  }
  const ln = open?.zoneId === zone.id ? open.lane : -1;
  seqEl.querySelectorAll<HTMLElement>('.lane-name').forEach((el, i) => {
    el.classList.toggle('open', i === ln);
    const text = sequence.getDrumLane(i).label || String(i + 1);
    const name = el.firstElementChild!;
    if (name.textContent !== text) name.textContent = text;
  });
  pop.classList.toggle('open', ln >= 0);
  if (ln < 0) return;

  if (pop.dataset.lane !== String(ln)) {
    pop.dataset.lane = String(ln);
    pop.querySelectorAll<HTMLElement>('[data-lane-action]').forEach((el) => (el.dataset.action = el.dataset.laneAction!.replace('$', String(ln))));
    pop.querySelectorAll<HTMLElement>('[data-lane-change]').forEach((el) => (el.dataset.change = el.dataset.laneChange!.replace('$', String(ln))));
  }
  const lane = sequence.getDrumLane(ln);
  const field = (sel: string, value: string): HTMLInputElement => {
    const el = pop.querySelector<HTMLInputElement>(sel)!;
    // (never while typing in it)
    if (document.activeElement !== el && el.value !== value) el.value = value;
    return el;
  };
  field('.lp-steps', String(lane.length));
  field('.lp-name', lane.label).placeholder = String(ln + 1);
  field('.lp-note', String(lane.note));
  field('.lp-ch', lane.channel >= 0 ? String(lane.channel + 1) : '').placeholder = String(zone.channel + 1);
  pop.querySelector('.lp-note-name')!.textContent = Note.display(lane.note);
  pop.querySelector('.lp-learn')!.classList.toggle('selected', zone.midiLearnDrumLaneIndex === ln);
  const hits = lane.steps.slice(0, lane.length).filter((st) => st && st.notesArray.length > 0).length;
  const slider = pop.querySelector<HTMLInputElement>('.lp-hits')!;
  slider.max = String(lane.length);
  setRangeValue(slider, hits);
  pop.querySelector('.lp-hits-now')!.textContent = hits === 1 ? '1 hit' : `${hits} hits`;
  place(zone, pop, ln);
  // undo builds the zones anew, and they get their layout (the Tracks panel, the scroll) only
  // after this: placed again before the next frame is painted
  cancelAnimationFrame(settle);
  settle = requestAnimationFrame(() => {
    if (open?.zoneId === zone.id && open.lane === ln) place(zone, pop, ln);
  });
}

/**
 * Under its lane, from where the steps begin (the names stay free for going to another lane);
 * over it where it would stick out less, or the window ends. Fixed: the grid and the Tracks
 * panel scroll and would cut it off
 */
function place(zone: ZoneType, pop: HTMLElement, ln: number): void {
  const seqEl = zone.elements.sequencerElement!;
  const row = seqEl.querySelector(`.lane${ln}`)?.getBoundingClientRect();
  const grid = zone.elements.sequencerGridElement?.getBoundingClientRect();
  const header = seqEl.querySelector<HTMLElement>(`.lane${ln} .lane-header`);
  if (!row || !row.height || !grid || !header) return;
  const h = pop.offsetHeight;
  const under = row.bottom + GAP;
  const over = row.top - GAP - h;
  // (by the lanes, not the panel: the step editor opening under them mustn't flip it)
  const outUnder = under + h - (grid.bottom + 12);
  const outOver = grid.top - over;
  const fitsUnder = under + h <= window.innerHeight - EDGE;
  const top = (outUnder <= 0 || outUnder <= outOver) && fitsUnder ? under : over >= EDGE ? over : window.innerHeight - EDGE - h;
  const left = Math.min(header.getBoundingClientRect().right, window.innerWidth - EDGE - pop.offsetWidth);
  // the name's chevron points to it
  header.querySelector('.lane-name')!.classList.toggle('over', top < row.top);
  pop.style.top = `${Math.round(top)}px`;
  pop.style.left = `${Math.round(left)}px`;
}

/** Listeners for closing and following; `redraw` after a close brings the zone up to date */
export function initLanePopup(zones: ZonesData): void {
  data = zones;
  // a press outside closes it and still lands. The lane itself, the lanes' names, M and S and the
  // transport don't count: its steps can be set and the sequence started with it open
  document.addEventListener(
    'mousedown',
    (ev) => {
      if (!open) return;
      const t = ev.target as Element;
      if (t.closest('.lane-pop, .valuebtn, #contextmenu, #midisettings, #toast')) return;
      const seqEl = openZone()?.elements.sequencerElement;
      if (seqEl?.contains(t) && t.closest(`.lane-header, .lane${open.lane}`)) return;
      closeLanePopup();
    },
    true
  );
  let frame = 0;
  const follow = (): void => {
    if (!open || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const zone = openZone();
      if (!zone || !open) return;
      // its panel was folded, or another view or tab shown
      if (!zone.elements.sequencerElement?.querySelector(`.lane${open.lane}`)?.getClientRects().length) closeLanePopup();
      else place(zone, popOf(zone)!, open.lane);
    });
  };
  window.addEventListener('scroll', follow, true);
  window.addEventListener('resize', follow);
}
