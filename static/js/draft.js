// The corrections of one song as they are here, and their way to the server:
// what is in force, undo and redo, what the server had when it was last heard,
// and sending what it doesn't have yet. Several changes go out together, a
// moment after the last one.
//
// What isn't on the server yet is kept on this device as well, so neither a
// lost connection nor a closed page loses it. It is only forgotten when it can
// never be saved: a correction that the server refuses even by itself, or all of
// them once the song was deleted. Whatever else the server says, they are kept and
// sent again. And when the song has been corrected on another device in the
// meantime, the server says so and both are put together (merge.js).
//
// Nothing in here knows the page: corrections.js shows what it says, and
// tests/js/draft.test.mjs lets two devices and an unreliable line loose on it.

import { forget, recall, remember, remembered } from "./util.js";
import { FIRST_ADDED, History, copyOf, difference, sameEdits, takenApart, taking, unlike } from "./edits.js";
import { fitting } from "./merge.js";

const SETTLE_MS = 900;                                   // of quiet before changes are sent
const TOGETHER_MS = 1200;                                // between small steps that count as one
const RETRY_MS = [3000, 6000, 12000, 30000];             // after the first failure, the second, …

// On this device every visit has a place of its own, or two tabs with the same song would get in each
// other's way. In order they are from the oldest to the newest.
const VISIT = `${Date.now()} ${Math.random()}`;
// And numbers for added notes begin somewhere else each time, so that two devices don't give the same one.
let lastId = FIRST_ADDED + Math.floor(Math.random() * 998e6);

export class Draft {
  /** ask(id, body, options) changes the song on the server, as updateJob in api.js does. */
  constructor(id, ask, { visit = VISIT, shelf = { recall, remember, forget, remembered } } = {}) {
    Object.assign(this, { id, ask, visit, shelf });
    this.edits = copyOf(null);           // in force
    this.history = new History();
    this.at = -Infinity;                 // when something was last changed (performance.now)
    this.made = 0;                       // how many changes there were,
    this.sent = 0;                       // and how many of them the server has
    // What the server had when it was last heard: { edits, version, history }, with
    // its own name for that state, and the history of that moment.
    this.agreed = null;
    // What it has been sent since then without an answer: { made, edits, history }.
    this.asked = null;
    this.tried = [];                     // every set that may have reached it since then, or still will
    // Whoever shows it: renewed(job, both) hears of every newer version of the song,
    // and whether something from another device came with it; say(text, ms) passes on
    // what happened.
    this.follower = null;
    this._under = null;                  // the request that is under way: a promise
    this._most = Infinity;               // how many new corrections go out at once: fewer while one that is refused is looked for
    this._failures = 0;
    this._collisions = 0;
  }

  /** Whether the server has everything. */
  get saved() { return this.made === this.sent; }

  // ---- changing something ---------------------------------------------------
  /**
   * Put a new set in force. Small steps that belong together (the same words in
   * one breath, such as "pitch 12") are undone together. Returns false if there is
   * nothing new in it.
   */
  change(edits, together = "") {
    if (sameEdits(edits, this.edits)) return false;
    if (!together || together !== this._together || performance.now() - this.at > TOGETHER_MS) this.history.push(this.edits);
    this._together = together;
    this._put(edits);
    return true;
  }

  /** One step back, or forth again. Returns the ids of the notes that are different, or null if there is no such step. */
  undo() { return this._step(this.history.undo(this.edits)); }
  redo() { return this._step(this.history.redo(this.edits)); }
  _step(edits) {
    this._together = "";
    if (!edits) return null;
    const ids = difference(this.edits, edits);
    this._put(edits);
    return ids;
  }

  _put(edits) {
    this.edits = edits;
    this.made++;
    this.at = performance.now();
    this._keep();
    this._plan(SETTLE_MS);
  }

  /** An id for a note to add; each is given only once, so that undoing never mixes two notes up. */
  freeId() {
    do lastId++; while (this.edits.added.some((n) => n.id === lastId));
    return lastId;
  }

  // ---- what the server has ----------------------------------------------------
  /**
   * The server has said how the song is by now (its document). What was changed
   * elsewhere since it was last heard is laid into what is in force here. Returns
   * whether there was anything like that.
   */
  agree(doc) {
    if (this._under) return false;       // the answer that is under way will say more
    const theirs = copyOf(doc.edits), version = doc.edits_version;
    const both = this.agreed ? this._layInto(theirs, version) : this._pickUp(theirs, version);
    if (!sameEdits(this.edits, theirs)) {
      if (this.saved) this.made++;
      this._keep();
      if (this.follower) this._plan(SETTLE_MS);
    } else if (!this.tried.length) {
      this.sent = this.made;
      this._drop();
    }
    return both;
  }

  _layInto(theirs, version) {
    const before = this.edits;
    // It may have what it was sent last, and only the answer got lost.
    const last = this.asked && sameEdits(theirs, this.asked.edits) ? this.asked : this.agreed;
    const { tried } = this;
    let { history } = last;
    this._settled();
    if (!sameEdits(theirs, last.edits)) {
      const fit = this._fitting(theirs, last.edits, tried);
      const older = new Set([...history.past, ...history.future]), fitted = new Map();
      const refit = (set) => {
        if (!fitted.has(set)) fitted.set(set, fit(set, older.has(set)));
        return fitted.get(set);
      };
      this.edits = fit(before);
      this.tried = this.tried.map((set) => fit(set));
      this.history = this.history.fitted(refit, this.edits);
      history = history.fitted(refit, theirs);
    }
    this.agreed = { edits: theirs, version, history };
    return !sameEdits(this.edits, before);
  }

  /** What was sent has arrived by now or never will, except what went past the queue after it (see hurry). */
  _settled() {
    if (this.asked) this.tried = this.tried.slice(this.tried.indexOf(this.asked.edits) + 1);
    this.asked = null;
  }

  _fitting(theirs, agreed, sent) {
    // Two notes with the same number: one gets another, and the same one in every step of the history.
    const renamed = new Map();
    const another = (id) => {
      if (!renamed.has(id)) renamed.set(id, this.freeId());
      return renamed.get(id);
    };
    return fitting(theirs, agreed, { sent, another });
  }

  _plan(ms) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._send(), ms);
  }

  /** Send what the server doesn't have. Resolves when it has answered, or it is clear that it doesn't. */
  async _send() {
    clearTimeout(this._timer);
    if (!this._under && !this.saved) this._under = this._exchange();
    await this._under;
  }

  async _exchange() {
    // What went out before without an answer goes first, just as it was: perhaps it did arrive.
    const asked = this.asked || this._next();
    this.asked = asked;
    if (!this.tried.includes(asked.edits)) this.tried.push(asked.edits);
    this._keep();
    let job = null, err = null;
    try { job = await this.ask(this.id, { edits: asked.edits, edits_version: this.agreed.version }); } catch (e) { err = e; }
    this._under = null;
    if (job) this._accepted(asked, job);
    else if (err.type === "changed_elsewhere" && err.job) this._collided(err.job);
    else if (err.type === "validation") this._refused(asked, err);
    else if (err.type === "not_found") this._deleted(err);
    else this._failed(err);
  }

  /** What goes out next: everything or, while one that is refused is looked for, only some of what is new. */
  _next() {
    const { agreed, edits } = this, news = unlike(agreed.edits, edits);
    if (news.length <= this._most) return { made: this.made, edits, history: this.history.copy() };
    return { made: this.sent, edits: taking(agreed.edits, edits, news.slice(0, this._most)), history: agreed.history };
  }

  _accepted(asked, job) {
    const { edits, edits_version: version } = job.transcription, failed = this._failures;
    this.agreed = { edits: copyOf(edits), version, history: asked.history };
    this._settled();
    this.sent = asked.made;
    this._most = Infinity;
    this._failures = this._collisions = 0;
    if (this.saved) {
      this.edits = this.agreed.edits;
      this._drop();
    } else {                                             // there was more in the meantime
      this._keep();
      this._plan(this.follower ? SETTLE_MS : 0);
    }
    if (failed) this._say("Saved.", 3000);
    if (this.follower) this.follower.renewed(job, false);
  }

  _collided(job) {
    const both = this.agree(job.transcription);
    if (this.follower) this.follower.renewed(job, both);
    if (!this.saved) this._plan(this._collisions++ ? RETRY_MS[0] : 0);
  }

  /**
   * The server will never take that. One correction is enough for it, and the others
   * mustn't suffer: it is sent half of them, and half of those, until it has refused
   * one by itself. Only this one is taken back, and out of every step of the history.
   */
  _refused(asked, err) {
    this._settled();
    const { agreed } = this, news = unlike(agreed.edits, asked.edits), [about] = news;
    if (news.length > 1) {
      this._most = Math.floor(news.length / 2);
      this._plan(0);
      return;
    }
    if (!this.follower) return;                          // said when the song is opened again
    const refused = takenApart(asked.edits).get(about);
    const without = (set) => (takenApart(set).get(about) === refused ? taking(set, agreed.edits, [about]) : set);
    this.edits = without(this.edits);
    this.history = this.history.fitted(without, this.edits);
    this._most = Infinity;
    if (this.tried.length || !sameEdits(this.edits, agreed.edits)) {
      this._keep();
      this._plan(0);
    } else {
      this.sent = this.made;
      this._drop();
    }
    this._takenBack(err);
  }

  /** The song isn't there any more, and so there is nothing left to correct. */
  _deleted(err) {
    this.asked = null;
    this.tried = [];
    this.edits = this.agreed.edits;
    this.history = this.agreed.history.copy();
    this.sent = this.made;
    this._drop();
    this._takenBack(err);
  }

  _takenBack(err) {
    this._failures = 0;                                  // the server is there: no need to say that later
    if (this.follower) this.follower.renewed(null, false);
    this._say(`That couldn't be saved, so it is back as it was. ${err.message}`, 12000);
  }

  _failed(err) {
    this._say(err.status ? "The server can't save your corrections just now. They are kept here, and it is tried again."
      : "No connection. Your corrections are kept here and saved once it is back.");
    this._plan(RETRY_MS[Math.min(this._failures++, RETRY_MS.length - 1)]);
  }

  _say(text, ms) { if (this.follower) this.follower.say(text, ms); }

  // ---- coming and going ---------------------------------------------------------
  /** The song is open, and this is who shows it. */
  follow(follower) {
    this.follower = follower;
    if (!this.saved) this._plan(0);
  }

  /** The song is left. What the server doesn't have yet goes out now, and nobody waits for it. */
  leave() {
    this.follower = null;
    this._send();
  }

  /** The connection is back. */
  retry() { if (this._failures) this._plan(0); }

  /**
   * Somebody needs the server to have everything now, to print it or to save a file.
   * Resolves to whether it has. Without a connection nobody is kept waiting.
   */
  async settle() {
    while (!this.saved && this.follower) {
      const failed = this._failures;
      await this._send();
      if (this._failures > failed) break;
    }
    return this.saved;
  }

  /**
   * The page is put aside or closed: out with what is left. If something older is
   * under way, there is no time to wait for the answer. The server is told what was
   * in that, or it would take it for somebody else's.
   */
  hurry() {
    if (this.saved) return;
    const { asked, edits } = this;
    if (!asked || (asked.made === this.made && !this._under)) {
      this._send();
    } else if (asked.made !== this.made && this._hurried !== this.made) {
      this._hurried = this.made;
      const [before] = this.tried.slice(-1);
      this.tried.push(edits);
      this._keep();
      this.ask(this.id, { edits, edits_version: this.agreed.version, edits_sent: before }, { atOnce: true }).catch(() => {});
    }
  }

  // ---- on this device --------------------------------------------------------------
  _keep() { this.shelf.remember(this._place + this.visit, { based: this.agreed.edits, tried: this.tried, edits: this.edits }); }

  /** The server has it all. */
  _drop() { this.shelf.forget(this._place + this.visit); }

  /** What the places of all visits to this song begin with. */
  get _place() { return `corrections.${this.id}.`; }

  /** What earlier visits had left goes on top, and is this one's from now on. Returns whether the song has changed since then. */
  _pickUp(theirs, version) {
    this.agreed = { edits: theirs, version, history: new History() };
    this.edits = theirs;
    const places = this.shelf.remembered(this._place).sort();
    const left = places.map((place) => this.shelf.recall(place, null)).filter((kept) => kept && kept.based && kept.tried && kept.edits);
    for (const place of places) this.shelf.forget(place);
    let changed = false;
    for (const { based, tried, edits } of left) {
      const fit = this._fitting(this.edits, based, tried), both = copyOf(fit(edits));
      changed = changed || !sameEdits(both, edits);
      this.edits = both;
      // If one of the sets it was sent has arrived, only those after it may still be on their way.
      const arrived = tried.map((set) => sameEdits(set, theirs)).lastIndexOf(true);
      this.tried.push(...tried.slice(arrived + 1).map((set) => fit(set)));
    }
    return changed;
  }
}
