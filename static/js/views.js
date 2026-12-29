// Which panes the studio shows and how they share the room. Nothing in here
// touches the page (layout.js does).

import { clamp } from "./util.js";

/** The view after this one, round and round. */
export function nextView(view, views) {
  return views[(views.indexOf(view) + 1) % views.length];
}

/** The view to show: the one asked for, or where there is no room for both, the score. */
export function viewFor(wanted, views) {
  return views.includes(wanted) ? wanted : "sheet";
}

// The piano roll's share of the room, in percent.
export const SHARE = { usual: 45, least: 20, most: 75 };

/** The share when the divider is dragged to a point of a room this long. */
export function shareAt(point, length) {
  return length > 0 ? clamp(Math.round((point / length) * 1000) / 10, SHARE.least, SHARE.most) : SHARE.usual;
}

/** The share after a key was pressed on the divider, or null for a key that does nothing there. */
export function shareAfter(key, share) {
  const step = { ArrowLeft: -2, ArrowUp: -2, ArrowRight: 2, ArrowDown: 2, PageUp: -10, PageDown: 10 }[key];
  if (step) return clamp(share + step, SHARE.least, SHARE.most);
  return { Home: SHARE.least, End: SHARE.most, Enter: SHARE.usual }[key] ?? null;
}
