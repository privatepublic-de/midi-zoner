/**
 * The waiting chip: floats at the bottom centre only while something waits for its boundary
 * (a zone's M, S, Seq, Arp, Loop or Chords switch, or an A–D switch), naming what waits and
 * where it lands ("Arrangement B, Mute 2 Bass · bar 5", past three "+2"), with Now (they land
 * on the next tick) and × (cancel them all). The zones' blinking chips and the lanes' landing
 * marks show the same in place. In the cards it shares the bottom bar with the lines chords
 * zones follow live (`.wc-lines`: key, Clear, Finish / Open end; chords.ts updateLineBar()).
 */
import DOM, { escapeHTML } from '../domutils';
import { ZoneType } from './types';
import { pendingList, toggleBoundary } from './pending-toggles';
import { landingAt } from './track-view';
import { timeline } from '../timeline';
import { barTicks, beatNumberAt } from '../meter';
import { ARRANGEMENT_LETTERS } from './action-labels';

export interface WaitState {
  /** Song position now (ticks since the arrangement's bar 1), null while stopped */
  head: number | null;
  /** The arrangement waiting to come in, if one is */
  nextArrangement: number | null;
  /** Its boundary: 2 bar, 8 beat, 14 16th */
  arrangementQuant: number;
  zones: ZoneType[];
}

/** How many waiting switches are named before "+n" */
const NAMED = 3;

let lastKey = '';

/** Where something waiting for `quant` lands, in words */
function landingWords(head: number, quant: number): { at: number; words: string } {
  const at = landingAt(head, quant);
  if (quant === 14) return { at, words: 'next 16th' };
  const bar = Math.floor(at / barTicks(timeline.meter)) + 1;
  return { at, words: quant === 8 ? `bar ${bar} beat ${beatNumberAt(timeline.meter, at) + 1}` : `bar ${bar}` };
}

function updateWaitChip(state: WaitState): void {
  const chip = DOM.get('#waitChip .wc-wait') as HTMLElement | null;
  if (!chip) return;
  const toggles = state.head === null ? [] : pendingList();
  const arr = state.head === null ? null : state.nextArrangement;
  if (toggles.length === 0 && arr === null) {
    if (lastKey !== '') {
      lastKey = '';
      chip.hidden = true;
    }
    return;
  }
  const head = state.head!;
  // the earliest landing, when A–D and the zones wait for different boundaries
  const when = [
    ...(arr !== null ? [landingWords(head, state.arrangementQuant)] : []),
    ...(toggles.length > 0 ? [landingWords(head, toggleBoundary())] : [])
  ].sort((a, b) => a.at - b.at)[0].words;
  const names = [
    ...(arr !== null ? [`Arrangement ${ARRANGEMENT_LETTERS[arr]}`] : []),
    ...toggles.map(({ zone, tag }) => `${tag} ${state.zones.indexOf(zone) + 1}${zone.label ? ' ' + zone.label : ''}`)
  ];
  const key = `${when}|${names.join(',')}`;
  if (key === lastKey) return;
  lastKey = key;
  chip.hidden = false;
  chip.querySelector('.wc-text')!.textContent =
    names.length > NAMED + 1 ? `${names.slice(0, NAMED).join(', ')} +${names.length - NAMED}` : names.join(', ');
  chip.querySelector('.wc-when')!.innerHTML = `· ${escapeHTML(when)}`;
  chip.querySelector<HTMLElement>('.wc-info')!.title = `Waiting for ${when}: ${names.join(', ')}`;
  chip.querySelector<HTMLElement>('.wc-now')!.title = `Switch them now, not at ${when}`;
}

/** Wires Now and ×; `now` lands everything on the next tick, `cancel` forgets it */
function initWaitChip(now: () => void, cancel: () => void): void {
  DOM.on('#waitChip .wc-now', 'click', now);
  DOM.on('#waitChip .wc-cancel', 'click', cancel);
}

export { initWaitChip, updateWaitChip };
