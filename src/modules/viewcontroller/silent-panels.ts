import type { Zone } from '../zone/zone-class';

type Panel = 'seq' | 'arp' | 'chords';

/**
 * Cards: a silent card (muted or silenced by solo, nothing playing by itself) folds its panels
 * away. The › of its Seq, Arp or Chords opens one all the same, e.g. to set up an arp before bringing the
 * zone in; the next time the card falls silent it folds again. Kept by zone id, so an undo, which
 * replaces the zone objects, doesn't close it. Not saved
 */
const opened = new Set<string>();

const flagOf = (panel: Panel) => (`show_${panel}_panel` as const);

/** Whether the card shows this panel; `folded`: the card is silent and folded */
export function panelShown(zone: Zone, panel: Panel, folded: boolean): boolean {
  const key = `${panel}:${zone.id}`;
  if (!folded) opened.delete(key);
  return zone[flagOf(panel)] && (!folded || opened.has(key));
}

/** The › of a switch: opens the panel when it isn't showing, else closes it */
export function togglePanel(zone: Zone, panel: Panel): void {
  const folded = !!zone.elements.zoneElement?.classList.contains('disabled');
  const show = !panelShown(zone, panel, folded);
  zone[flagOf(panel)] = show;
  if (show && folded) opened.add(`${panel}:${zone.id}`);
  else opened.delete(`${panel}:${zone.id}`);
}
