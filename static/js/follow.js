// Following the playhead through the score: when to scroll and where to, how to
// get there, and how to find the place again when the score is laid out anew.
// First the arithmetic, which knows nothing of the page; then the Follower,
// which does the scrolling.
//
//   line   { top, bottom, first, last }: one line of the score (a system), where
//          it is in the scrolled paper, and its first and last bar
//   view   { top, height, end }: how far it is scrolled, how much of it can be
//          seen, and how far it can be scrolled at most

import { clamp, reducedMotion } from "./util.js";

const AIR = 12;                // left free above the line that is being read

/**
 * Where to scroll for line i to be read, or null when it can stay as it is.
 * With ahead (the song plays) the line after it has to be in view as well: a
 * player's eyes are always a little further than the music. If both don't fit,
 * the line goes to the top, with as much of the next one as there is room for.
 */
export function scrollFor(lines, i, view, ahead = false) {
  const line = lines[i];
  if (!line) return null;
  const needed = (ahead && lines[i + 1]) || line;
  if (line.top >= view.top && needed.bottom <= view.top + view.height) return null;
  // The first line comes with the title above it, if there is room.
  const top = i === 0 && line.bottom <= view.height ? 0 : line.top - AIR;
  const target = clamp(top, 0, Math.max(0, view.end));
  return Math.abs(target - view.top) < 2 ? null : target;
}

/** Whether to glide there. Farther than this one would only see notes rushing by. */
export function isNear(target, view) {
  return Math.abs(target - view.top) <= view.height * 1.5;
}

const BRISK = 14 / 1000;       // how quickly a glide gets there: about half a second in all

/**
 * The next stop on the way to a target, this many milliseconds later: sets off
 * and arrives gently, and can be sent elsewhere halfway without a jerk.
 * place and result are { at, speed }.
 */
export function glide({ at, speed }, target, ms) {
  const off = at - target, pull = speed + BRISK * off, fade = Math.exp(-BRISK * ms);
  const next = target + (off + pull * ms) * fade;
  if (Math.abs(next - target) < 0.5) return { at: target, speed: 0 };
  return { at: next, speed: (pull - BRISK * (off + pull * ms)) * fade };
}

/** On which side a line is out of sight, "above" or "below"; "" while a good part of it can be seen. */
export function outOfSight(line, view) {
  if (!line) return "";
  const part = Math.min(line.bottom - line.top, view.height) * 0.35;
  if (line.bottom - part < view.top) return "above";
  return line.top + part > view.top + view.height ? "below" : "";
}

/**
 * The line the eyes are on, to be found again after engraving: the playhead's,
 * if it can be seen, or else the first one that shows completely.
 */
export function lineInView(lines, current, view) {
  if (lines[current] && !outOfSight(lines[current], view)) return current;
  const whole = lines.findIndex((line) => line.top >= view.top - 2);
  return whole < 0 ? lines.length - 1 : whole;
}

/** Where to scroll for a line to be as far down as before, and in view as a whole if it fits. */
export function sameSpot(line, offset, view) {
  const lowest = Math.max(0, view.height - (line.bottom - line.top));
  return clamp(line.top - clamp(offset, Math.min(0, offset), lowest), 0, Math.max(0, view.end));
}

const SLACK = 1.5;             // browsers round how far something is scrolled

/**
 * Keeps the line that is being played in view. Whoever scrolls by hand is left
 * alone until they jump somewhere, press play, or take the button that leads
 * back to the playhead.
 */
export class Follower {
  /** @param wrap what is scrolled  @param back the button that leads back to the playhead */
  constructor(wrap, back) {
    this.wrap = wrap;
    this.back = back;
    this.following = true;
    this.covered = 0;              // so much at the lower end lies under something
    this._held = false;            // a finger is on the paper
    this._target = null;           // where a glide is on its way to
    this._reset();
    wrap.addEventListener("scroll", () => this._scrolled(), { passive: true });
    wrap.addEventListener("touchstart", () => { this._held = true; this._target = null; }, { passive: true });
    for (const type of ["touchend", "touchcancel"]) wrap.addEventListener(type, () => { this._held = false; }, { passive: true });
    back.addEventListener("click", () => {
      if (document.activeElement === back) wrap.focus({ preventScroll: true });      // the button is about to go
      this.jump();
    });
  }

  _reset() {
    this.lines = [];
    this.line = -1;                // the one with the playhead; before the first bar -1
    this.playing = false;
    this.view = { top: 0, height: 0, end: 0 };
  }

  /** Another song: it is read from the top. */
  start() {
    this._reset();
    this.following = true;
    this._scrollTo(0);
    this._offer();
  }

  /** The playhead is on this line. Called with every frame, so it only counts and compares. */
  look(line, playing) {
    const moved = line !== this.line;
    this.line = line;
    this.playing = playing;
    if (this.following && (moved || playing)) this._follow();
    this._offer();
  }

  /** Somebody has gone to another moment of the song, or wants to hear it: they want to see it, too. */
  jump() {
    this.following = true;
    this._follow();
    this._offer();
  }

  /** How far there still is to scroll; 0 when it has come to rest. */
  get ahead() { return this._target === null ? 0 : this._target - this.view.top; }

  /** Something lies over the lower end, so many pixels of it: what is being read stays above that. */
  cover(pixels) {
    if (pixels === this.covered) return;
    this.covered = pixels;
    this.wrap.style.setProperty("--covered", `${pixels}px`);     // the last line has to get above it, too (edit.css)
    if (this.view.height) this._measure();
  }

  /** What is being read, before the score is laid out anew. bar is the one with the playhead. */
  mark(bar) {
    const view = this.view, i = lineInView(this.lines, this.line, view), line = this.lines[i];
    if (!line || view.top <= SLACK) return null;                 // the top stays the top
    return { bar: i === this.line ? bar : line.first, offset: line.top - view.top };
  }

  /** The score has been laid out anew: back to what was being read. */
  relaid(lines, mark) {
    this.lines = lines;
    this.line = -1;                                              // the next frame says which
    this._measure();
    const line = mark && lines.find((l) => l.last >= mark.bar);
    this._scrollTo(line ? sameSpot(line, mark.offset, this.view) : 0);
  }

  /** Nobody can see the score, or it is on its way to the printer. */
  hide() {
    this._target = null;
    this.view.height = 0;
  }

  /** There is more or less room than before, or the score is showing again. */
  resized() {
    const { top } = this.view, shown = !this.view.height;
    this._measure();
    if (shown) this._scrollTo(top);                              // not every browser remembers it
    else this.view.top = this.wrap.scrollTop;                    // the end may have come closer
    // A panel that opens may cover some of the line, but not all of it.
    if (this.following && (shown || outOfSight(this.lines[this.line], this.view))) this._follow(!shown);
    this._offer();
  }

  _measure() {
    this.view.height = Math.max(0, this.wrap.clientHeight - this.covered);
    this.view.end = Math.max(0, this.wrap.scrollHeight - this.wrap.clientHeight);
  }

  _follow(gently = true) {
    if (this._held || !this.view.height) return;
    // While it is on its way, what counts is what will be seen on arrival.
    const view = { ...this.view, top: this._target ?? this.view.top };
    const target = scrollFor(this.lines, Math.max(this.line, 0), view, this.playing);
    if (target === null) return;
    if (gently && isNear(target, this.view) && !reducedMotion()) this._glideTo(target); else this._scrollTo(target);
  }

  _scrollTo(top) {
    this._target = null;
    this._set(top);
  }

  _set(top) {
    this.wrap.scrollTop = top;
    this.view.top = this.wrap.scrollTop;
  }

  _glideTo(target) {
    const underWay = this._target !== null;
    this._target = target;
    if (underWay) return;
    let place = { at: this.view.top, speed: 0 }, before = performance.now();
    const step = (now) => {
      if (this._target === null) return;                         // somebody has scrolled, or it went there at once
      place = glide(place, this._target, clamp(now - before, 0, 50));
      before = now;
      this._set(place.at);
      if (place.at === this._target) this._target = null; else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  _scrolled() {
    if (!this.view.height || !this.wrap.clientHeight) return;    // put away on its way: that is no scrolling by hand
    const top = this.wrap.scrollTop;
    if (Math.abs(top - this.view.top) <= SLACK) return;
    this.view.top = top;
    this._target = null;
    this.following = false;
    this._offer();
  }

  /** Show the way back to the playhead while it is out of sight. */
  _offer() {
    const side = this.following ? "" : outOfSight(this.lines[this.line], this.view);
    if (side === this._side) return;
    this._side = side;
    this.back.hidden = !side;
    this.back.classList.toggle("below", side === "below");
  }
}
