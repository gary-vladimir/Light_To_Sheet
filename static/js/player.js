// Playback: a clock that follows the audio hardware and strikes the built-in
// piano, so the transcription can be heard, not just seen. For practising it
// can repeat a passage, tick on the detected beats and wait at a moment.

import { Piano, prepare } from "./piano.js";

const LOOKAHEAD = 0.18;        // seconds of music scheduled ahead of the clock
const JUST_NOW = 0.05;         // a chord is never struck all at once: starting here, this much before counts in

let listening = false;         // through the microphone

/**
 * The page is about to use the microphone, or has just let go of it. Safari has to
 * know that before: it opens none for a page whose sound is only for playing.
 */
export function setListening(on) {
  listening = on;
  sayWhatFor();
}

/** An iPhone set to silent keeps quiet about the piano, too, unless Safari is told that people came to hear it. */
function sayWhatFor() {
  if (navigator.audioSession) navigator.audioSession.type = listening ? "play-and-record" : "playback";
}

export class Player extends EventTarget {
  constructor() {
    super();
    this.notes = [];
    this.start = 0;
    this.end = 0;
    this.rate = 1;
    this.volume = 0.8;
    this.hands = { L: true, R: true };
    this.mine = { L: false, R: false };       // hands the person plays along with: left to them
    this.loop = null;              // [start, end] in seconds, or null
    this.holdAt = null;            // stand still at this moment (see setHold)
    this.stalled = false;          // standing still right now (see setStalled)
    this.muted = false;            // the piano leaves the song to someone else (see setMuted)
    this.beats = [];               // beat times; the first one is a downbeat
    this.beatsPerBar = 4;
    this.metronome = false;
    this.playing = false;
    this._time = 0;
    this._ctx = null;
    this._anchorCtx = 0;
    this._anchorSong = 0;
    this.margin = null;            // [from, to]: how far one may look beyond the song (see seek)
    this._late = 0;                // see _lag
    this._next = 0;
    this._struck = 0;              // everything before this moment has been struck
    this._nextBeat = 0;
    this._ticks = new Set();       // of the metronome, under way or to come
    this._timer = 0;
  }

  /** notes: [{midi, start, end, hand}] sorted or not; times in seconds. */
  load(notes, start, end) {
    this.pause();
    this.notes = [...notes].sort((a, b) => a.start - b.start);
    this.start = start;
    this.end = end;
    this._time = start;
    this.loop = null;
    this.holdAt = null;
    if (notes.length) prepare();   // so that the piano is ready when play is pressed
    this._emit("seek");
  }

  /** The same song with other notes, such as corrected ones: it goes on where it is, playing or not. */
  setNotes(notes, start, end) {
    this.notes = [...notes].sort((a, b) => a.start - b.start);
    this.start = start;
    this.end = end;
    this._next = this._firstAt(this._struck);
  }

  /** Beat times for the metronome; every beatsPerBar-th one is accented. */
  setBeats(beats, beatsPerBar) {
    this.beats = beats || [];
    this.beatsPerBar = Math.max(1, beatsPerBar || 4);
    this._nextBeat = this._firstBeatAt(this.time);
  }

  setMetronome(on) {
    this.metronome = on;
    this._nextBeat = this._firstBeatAt(this.time);
  }

  /** Repeat [start, end] (seconds) until told otherwise; null plays through. */
  setLoop(range) {
    this.loop = range && range[1] - range[0] > 0.2 ? [range[0], range[1]] : null;
    this._emit("loop");
  }

  /**
   * Play up to this moment (seconds) and stand still there until told
   * otherwise: a later moment, or null to play on. The song is still
   * "playing" while it waits.
   */
  setHold(t) {
    if (this.waiting) this._anchor(this.holdAt);      // carry on from here, not from where the clock has got to
    this.holdAt = t;
    if (this.playing) this._schedule();               // what comes in now comes in at once
  }

  /** Whether the song is standing still at the moment set with setHold. */
  get waiting() { return this.playing && !this.stalled && this.holdAt != null && this._running() >= this.holdAt; }

  /** For how long it has been standing still, in seconds. */
  get waited() { return this.waiting ? (this._running() - this.holdAt) / this.rate : 0; }

  /** Go on from t at once, leaving out what lies between. Unlike with seek, what sounds rings on. */
  leap(t) {
    if (this.playing && !this.stalled) {
      this._silence(this._ctx.currentTime);
      this._anchor(t);
      this._struck = t;
      this._next = this._firstAt(t);
      this._nextBeat = this._firstBeatAt(t - JUST_NOW);
    } else {
      this._time = t;
    }
    this._emit("leap");
  }

  /** Follow another clock, such as a video playing alongside: now is t. What sounds is left alone. */
  sync(t) {
    t = Math.min(Math.max(t, this.start), this.end);
    if (this.playing && !this.stalled) this._anchor(t, -this._lag()); else this._time = t;
  }

  /**
   * Stand still right here, silently, while something playing alongside isn't
   * running: a video that is starting, jumping or loading. As with a hold the
   * song still counts as "playing". Pausing it ends this too.
   */
  setStalled(on) {
    if (!this.playing || on === this.stalled) return;
    if (on) {
      this._time = this.time;
      this._silence();
    } else {
      this._anchor(this._time);
      this._rewind(this._time);
    }
    this.stalled = on;
  }

  /** Whether the piano plays the song; without it the metronome and strike() still sound. */
  setMuted(on) {
    if (on === this.muted) return;
    this.muted = on;
    if (on) { this._silence(); return; }
    this._struck = this._clock();
    this._next = this._firstAt(this._struck);
  }

  /** Get the sound going. Browsers want a click, a tap or a key on the page for that. */
  wake() {
    const ctx = this._audio();
    if (ctx.state !== "running") ctx.resume();
    return ctx;
  }

  /** Sound a key right now, whatever the song is doing. Returns a function that lets it go. */
  strike(midi, strength = 1, length = 8) {
    const ctx = this.wake();
    const voice = this._piano.play(midi, ctx.currentTime, length, strength);
    return () => voice && voice.stop();
  }

  /** The page is about to stand still for so many seconds: have the song sound on meanwhile. */
  bridge(seconds) { if (this.playing) this._schedule(seconds); }

  /** Where the song is: as far as one hears it, which is a little behind what is being struck. */
  get time() {
    if (!this.playing || this.stalled) return this._time;
    const heard = Math.max(this._running() - this._lag() * this.rate, this._anchorSong);
    return this.holdAt != null ? Math.min(heard, this.holdAt) : heard;
  }

  // How long a sound takes to get out: next to nothing through the computer's
  // own speakers, up to a third of a second through wireless headphones.
  _lag() {
    const lag = Math.min(this._ctx.outputLatency || 0, 0.5);
    if (Math.abs(lag - this._late) > 0.02) this._late = lag;       // it wavers a little; the playhead shouldn't
    return this._late;
  }

  // Where the striking of the notes has got to …
  _clock() {
    if (!this.playing || this.stalled) return this._time;
    return this.holdAt != null ? Math.min(this._running(), this.holdAt) : this._running();
  }

  // … and where it would be without a hold.
  _running() { return this._anchorSong + (this._ctx.currentTime - this._anchorCtx) * this.rate; }

  // From now on the song goes on from t (after a moment's delay).
  _anchor(t, delay = 0) {
    this._anchorCtx = this._ctx.currentTime + delay;
    this._anchorSong = t;
  }

  get duration() { return Math.max(this.end - this.start, 0); }

  _emit(type, more = {}) { this.dispatchEvent(Object.assign(new Event(type), more)); }

  _audio() {
    if (!this._ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this._ctx = new Ctx({ latencyHint: "interactive" });
      this._master = this._ctx.createGain();
      this._master.gain.value = this.volume;
      const squash = this._ctx.createDynamicsCompressor();
      squash.threshold.value = -16;
      squash.ratio.value = 5;
      this._master.connect(squash).connect(this._ctx.destination);
      this._piano = new Piano(this._ctx, this._master);
      // An iPhone or iPad takes the sound away, for a call or when somebody looks at another
      // app, and doesn't always give it back. The song stops then, and goes on with a press.
      this._ctx.addEventListener("statechange", () => { if (this._ctx.state === "interrupted") this.pause(); });
    }
    sayWhatFor();
    return this._ctx;
  }

  async play() {
    if (this.playing || !this.notes.length) return;
    const ctx = this._audio();
    if (ctx.state !== "running") await ctx.resume();          // "suspended", or in Safari also "interrupted"
    if (this.playing) return;                                 // asked twice while the sound was waking up
    if (this._time >= this.end - 0.05) this.seek(this.start);
    if (this.loop && this._time >= this.loop[1] - 0.05) this.seek(this.loop[0]);
    this._anchor(this._time, 0.06);
    this._rewind(this._time);
    this.playing = true;
    this._timer = setInterval(() => this._schedule(), 30);
    this._schedule();
    this._emit("state");
  }

  pause() {
    if (!this.playing) return;
    this._time = Math.min(this.time, this.end);
    this.playing = this.stalled = false;
    clearInterval(this._timer);
    this._silence();
    this._emit("state");
  }

  toggle() { return this.playing ? this.pause() : this.play(); }

  /** The nearest moment one can go to: in the song, or as far beyond its ends as margin lets one look. */
  within(t) {
    const [from, to] = this.margin || [this.start, this.end];
    return Math.min(Math.max(t, Math.min(from, this.start)), Math.max(to, this.end));
  }

  /**
   * Go to a moment of the song, or as far beyond its ends as margin lets one look.
   * The "seek" that follows says { round } when it was the loop coming round by itself.
   */
  seek(t, round = false) {
    t = this.within(t);
    if (this.holdAt != null && this.holdAt < t) this.holdAt = null;       // that moment has been skipped
    if (this.playing && !this.stalled) {
      this._silence();
      this._anchor(t, 0.03);
      this._rewind(t);
    } else {
      this._time = t;
    }
    this._emit("seek", { round });
  }

  setRate(rate) {
    if (this.playing) {
      const heard = this.time, struck = this._clock();
      this._anchor(heard, -this._lag());
      this._silence();
      this._rewind(struck);
    }
    this.rate = rate;
  }

  setVolume(v) {
    this.volume = v;
    if (this._master) this._master.gain.setTargetAtTime(v, this._ctx.currentTime, 0.02);
  }

  setHand(hand, on) {
    this.hands[hand] = on;
    this._emit("hands");
  }

  _firstAt(t) {
    let lo = 0, hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].start < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  _firstBeatAt(t) {
    let i = 0;
    while (i < this.beats.length && this.beats[i] < t - 0.005) i++;
    return i;
  }

  // Point the note and beat cursors at the first events from time t on.
  _rewind(t) {
    this._struck = t - JUST_NOW;
    this._next = this._firstAt(this._struck);
    this._nextBeat = this._firstBeatAt(t);
  }

  _schedule(ahead = 0) {
    if (this.stalled) return;
    const now = this._clock();
    if (this.loop && now >= this.loop[1]) {
      this.seek(this.loop[0], true);
      return this._schedule(ahead);
    }
    if (now >= this.end) {
      this.pause();
      this._time = this.end;
      this._emit("ended");
      return;
    }
    let horizon = now + Math.max(LOOKAHEAD, ahead) * this.rate;
    if (this.loop) horizon = Math.min(horizon, this.loop[1]);    // nothing from past the repeat
    if (this.holdAt != null) horizon = Math.min(horizon, this.holdAt);
    const whenOf = (t) => this._anchorCtx + (t - this._anchorSong) / this.rate;
    while (this._next < this.notes.length && this.notes[this._next].start < horizon) {
      const note = this.notes[this._next++];
      if (this.muted || !this.hands[note.hand] || this.mine[note.hand]) continue;
      // As long as it sounded, pedal included, and as loud as it was played.
      const length = (note.end + (note.ring || 0) - note.start) / this.rate;
      const when = Math.max(whenOf(note.start), this._ctx.currentTime);
      const voice = this._piano.play(note.midi, when, length, (note.velocity || 80) / 80);
      if (voice) Object.assign(voice, { song: true, from: when });
    }
    this._struck = Math.max(this._struck, horizon);
    while (this._nextBeat < this.beats.length && this.beats[this._nextBeat] < horizon) {
      const index = this._nextBeat++;
      const beat = this.beats[index];
      if (!this.metronome || beat < this.start || beat > this.end) continue;
      const when = whenOf(beat);
      if (when > this._ctx.currentTime - JUST_NOW / this.rate) this._tick(Math.max(when, this._ctx.currentTime), index % this.beatsPerBar === 0);
    }
  }

  // The metronome: a short woody tick, higher on the first beat of the bar.
  _tick(when, accent) {
    const ctx = this._ctx;
    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(accent ? 1760 : 1175, when);
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.0001, when);
    amp.gain.exponentialRampToValueAtTime(accent ? 0.5 : 0.3, when + 0.002);
    amp.gain.exponentialRampToValueAtTime(0.0001, when + 0.05);
    osc.connect(amp).connect(this._master);
    osc.start(when);
    osc.stop(when + 0.07);
    const voice = { song: true, from: when, stop: () => osc.stop() };
    osc.onended = () => { this._ticks.delete(voice); amp.disconnect(); };
    this._ticks.add(voice);
  }

  // The song falls silent (or just what was to begin after a moment of the
  // audio clock); keys struck by hand (see strike) sound on.
  _silence(after = -1) {
    if (!this._piano) return;
    for (const voice of [...this._piano.voices, ...this._ticks]) if (voice.song && voice.from > after) voice.stop();
  }
}
