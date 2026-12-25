// The cards beside a note: its menu, and the question about a doubtful place.
// First where a card goes, which knows nothing of the page; then the Card, which
// stands there.
//
// Where it stands it stays: whoever presses "+" three times has to hit it three
// times, whatever the note does meanwhile. It goes along when the picture is
// moved by hand, and makes way for its note once the pointer has left it. Where
// there is little room it lies at the bottom of the window instead.
//
// Places are rectangles in the window: { left, top, right, bottom }.

import { clamp, reducedMotion } from "./util.js";

const EDGE = 8;                // so far it stays from the edge of what it lies over
const NEAR = 260;              // and no further from its note than this, when it could also stay for another one
const QUIET_MS = 1500;         // a finger that hasn't pressed for so long is done pressing

/** The nearest place to this one that is wholly inside. */
function inside({ left, top }, { w, h }, area) {
  const from = { left: area.left + EDGE, top: area.top + EDGE };
  return {
    left: clamp(left, from.left, Math.max(from.left, area.right - EDGE - w)),
    top: clamp(top, from.top, Math.max(from.top, area.bottom - EDGE - h)),
  };
}

/** Beside a note and this far from it: on its right, or on its left if only there is room, or more. */
export function beside(note, size, area, gap) {
  const right = note.right + gap, left = note.left - gap - size.w;
  const fits = { right: right + size.w <= area.right - EDGE, left: left >= area.left + EDGE };
  const roomier = area.right - note.right >= note.left - area.left;
  const onRight = fits.right || (!fits.left && roomier);
  return inside({ left: onRight ? right : left, top: (note.top + note.bottom - size.h) / 2 }, size, area);
}

/**
 * Off the line of the score that a note is in, so that the music around it can still be
 * read: below the line, or above it. Beside the note, where neither has room.
 */
export function offLine(note, line, size, area, gap) {
  const left = (note.left + note.right - size.w) / 2, below = line.bottom + EDGE, above = line.top - EDGE - size.h;
  if (below + size.h <= area.bottom - EDGE) return inside({ left, top: below }, size, area);
  if (above >= area.top + EDGE) return inside({ left, top: above }, size, area);
  return beside(note, size, area, gap);
}

/** Whether one lies over the other. */
export const meets = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/**
 * What a card lies over is a pane: the piano roll, or the score. It says
 *
 *   area()             the part of the window the card stays in
 *   boxOf(note)        where a note is, as much of it as can be seen, or will be once the picture has
 *                      come to rest; null when it is out of sight
 *   spotFor(box, size, note)   where a card of this size ({ w, h }) goes: { left, top }
 *   origin()           { x, y, scale }, by which one can tell that the picture has moved
 *   moving()           whether it is moving by itself just now
 *   cover(top)         something lies over it from here down (Infinity: nothing does)
 */
export class Card {
  /**
   * @param el       the element
   * @param docked   says whether there is so little room that it lies at the bottom
   * @param under    what it hides then: nobody should get there with the Tab key
   */
  constructor(el, { docked, under = [] }) {
    this.el = el;
    this.docked = docked;
    this.under = under;
    this.pane = null;
    this.find = null;            // says what it stands beside, as that is by now
    this.at = null;              // where it stands, were there room for it
    this.origin = null;          // where the picture was then
    this.still = false;          // what moves now moves because of something pressed on the card
    el.addEventListener("pointerdown", () => clearTimeout(this._timer));
    el.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse") { this._makeWay(); return; }
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this._makeWay(), QUIET_MS);
    });
  }

  get open() { return !this.el.hidden; }

  /**
   * Show it beside a note; find() returns the note, now and later. With stay a card
   * that is open already stays where it is, if that is near enough and leaves the note
   * free: then the same button can be pressed again for the next one.
   */
  show(find, pane, { stay = false } = {}) {
    if (this.pane && this.pane !== pane) this.pane.cover(Infinity);
    const stood = this.open && this.at;
    this.find = find;
    this.pane = pane;
    this.el.hidden = false;
    if (stay && stood && !this.docked() && this._suits()) { this.stay(); return; }
    this.place();
  }

  /** Whether it can stay where it is for this note. */
  _suits() {
    const box = this.pane.boxOf(this.find()), { left, right, top, bottom } = this.el.getBoundingClientRect();
    if (!box) return false;
    const away = Math.max(box.left - right, left - box.right, 0);
    return away < NEAR && !meets(box, { left: left - EDGE, right: right + EDGE, top: top - EDGE, bottom: bottom + EDGE });
  }

  hide() {
    if (this.el.hidden) return;
    this.el.hidden = true;
    clearTimeout(this._timer);
    this.pane.cover(Infinity);
    for (const other of this.under) other.inert = false;
  }

  /** Put it where it belongs, as if it had just been opened. */
  place() {
    if (this.el.hidden) return;
    this.origin = this.pane.origin();
    this.still = this.pane.moving();
    if (this.docked()) { this._dock(); return; }
    this._freeOthers();
    const note = this.find(), box = this.pane.boxOf(note), size = this._size(), { left, right, top } = this.pane.area();
    if (box) this.at = this.pane.spotFor(box, size, note);
    else this.at ||= { left: (left + right - size.w) / 2, top };        // it isn't there to be seen, or not yet
    this._put();
  }

  /** The note is being changed: whatever moves because of that, the card doesn't. */
  stay() { this.still = true; }

  /** To be called when the picture may have moved. */
  follow() {
    if (this.el.hidden) return;
    const was = this.origin, now = this.pane.origin();
    this.origin = now;
    if (this.docked()) { this._dock(); return; }
    if (!this.at) { this.place(); return; }                    // it was at the bottom until now
    if (this.still) {
      this.still = this.pane.moving();
      if (!this.still && !this.el.matches(":hover")) this._makeWay();
    } else if (was.scale !== now.scale) {
      this.place();
    } else if (was.x !== now.x || was.y !== now.y) {
      this.at.left += now.x - was.x;
      this.at.top += now.y - was.y;
      this._put();
    }
  }

  /** Step aside if it hides its note. */
  _makeWay() {
    if (this.el.hidden || this.docked()) return;
    const box = this.pane.boxOf(this.find()), before = this.el.getBoundingClientRect();
    if (!box || !meets(box, before)) return;
    this.place();
    if (!this.el.animate || reducedMotion()) return;
    const now = this.el.getBoundingClientRect();
    this.el.animate([{ transform: `translate(${before.left - now.left}px, ${before.top - now.top}px)` }, { transform: "none" }],
      { duration: 200, easing: "ease-out" });
  }

  _size() { return { w: this.el.offsetWidth, h: this.el.offsetHeight }; }

  _put() {
    const { left, top } = inside(this.at, this._size(), this.pane.area());
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
  }

  _dock() {
    this.at = null;
    this.el.style.left = this.el.style.top = "";
    const { top } = this.el.getBoundingClientRect();
    this.pane.cover(top);
    for (const other of this.under) other.inert = other.getBoundingClientRect().top > top - 4;
  }

  _freeOthers() {
    this.pane.cover(Infinity);
    for (const other of this.under) other.inert = false;
  }
}
