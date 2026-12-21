// Playback: a clock that follows the audio hardware, and a small synthesised
// piano so the transcription can be heard, not just seen. For practising it
// can repeat a passage and tick on the detected beats.

const LOOKAHEAD = 0.18;        // seconds of music scheduled ahead of the clock
const MAX_VOICES = 64;

export class Player extends EventTarget {
  constructor() {
    super();
    this.notes = [];
    this.start = 0;
    this.end = 0;
    this.rate = 1;
    this.volume = 0.8;
    this.hands = { L: true, R: true };
    this.loop = null;              // [start, end] in seconds, or null
    this.beats = [];               // beat times; the first one is a downbeat
    this.beatsPerBar = 4;
    this.metronome = false;
    this.playing = false;
    this._time = 0;
    this._ctx = null;
    this._anchorCtx = 0;
    this._anchorSong = 0;
    this._next = 0;
    this._nextBeat = 0;
    this._timer = 0;
    this._voices = new Set();
  }

  /** notes: [{midi, start, end, hand}] sorted or not; times in seconds. */
  load(notes, start, end) {
    this.pause();
    this.notes = [...notes].sort((a, b) => a.start - b.start);
    this.start = start;
    this.end = end;
    this._time = start;
    this.loop = null;
    this._emit("seek");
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

  get time() {
    if (!this.playing) return this._time;
    return this._anchorSong + (this._ctx.currentTime - this._anchorCtx) * this.rate;
  }

  get duration() { return Math.max(this.end - this.start, 0); }

  _emit(type) { this.dispatchEvent(new Event(type)); }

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
    }
    return this._ctx;
  }

  async play() {
    if (this.playing || !this.notes.length) return;
    const ctx = this._audio();
    if (ctx.state === "suspended") await ctx.resume();
    if (this._time >= this.end - 0.05) this._time = this.start;
    if (this.loop && this._time >= this.loop[1] - 0.05) this._time = this.loop[0];
    this._anchorCtx = ctx.currentTime + 0.06;
    this._anchorSong = this._time;
    this._rewind(this._time);
    this.playing = true;
    this._timer = setInterval(() => this._schedule(), 30);
    this._schedule();
    this._emit("state");
  }

  pause() {
    if (!this.playing) return;
    this._time = Math.min(this.time, this.end);
    this.playing = false;
    clearInterval(this._timer);
    this._silence();
    this._emit("state");
  }

  toggle() { return this.playing ? this.pause() : this.play(); }

  seek(t) {
    t = Math.min(Math.max(t, this.start), this.end);
    if (this.playing) {
      this._silence();
      this._anchorCtx = this._ctx.currentTime + 0.03;
      this._anchorSong = t;
      this._rewind(t);
    } else {
      this._time = t;
    }
    this._emit("seek");
  }

  setRate(rate) {
    if (this.playing) {
      const now = this.time;
      this._anchorCtx = this._ctx.currentTime;
      this._anchorSong = now;
      this._silence();
      this._rewind(now);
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
    this._next = this._firstAt(t);
    this._nextBeat = this._firstBeatAt(t);
  }

  _schedule() {
    const now = this.time;
    if (this.loop && now >= this.loop[1]) {
      this.seek(this.loop[0]);
      return this._schedule();
    }
    if (now >= this.end) {
      this.pause();
      this._time = this.end;
      this._emit("ended");
      return;
    }
    let horizon = now + LOOKAHEAD * this.rate;
    if (this.loop) horizon = Math.min(horizon, this.loop[1]);    // nothing from past the repeat
    const whenOf = (t) => this._anchorCtx + (t - this._anchorSong) / this.rate;
    while (this._next < this.notes.length && this.notes[this._next].start < horizon) {
      const note = this.notes[this._next++];
      if (!this.hands[note.hand]) continue;
      // As long as it sounded, pedal included, and as loud as it was played.
      const length = (note.end + (note.ring || 0) - note.start) / this.rate;
      this._voice(note.midi, Math.max(whenOf(note.start), this._ctx.currentTime), length, (note.velocity || 80) / 80);
    }
    while (this._nextBeat < this.beats.length && this.beats[this._nextBeat] < horizon) {
      const index = this._nextBeat++;
      const beat = this.beats[index];
      if (!this.metronome || beat < this.start || beat > this.end) continue;
      const when = whenOf(beat);
      if (when > this._ctx.currentTime - 0.02) this._tick(Math.max(when, this._ctx.currentTime), index % this.beatsPerBar === 0);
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
    osc.onended = () => amp.disconnect();
  }

  // One struck string: bright attack that mellows, long decay, quick damp on release.
  _voice(midi, when, length, strength = 1) {
    if (this._voices.size >= MAX_VOICES) return;
    const ctx = this._ctx;
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    const loud = 0.16 * Math.pow(2, (60 - midi) / 48) * Math.pow(strength, 1.4);    // tame the treble a little
    const ring = Math.min(Math.max(2.6 - (midi - 36) * 0.028, 0.5), 3.2);
    const stop = when + Math.max(length, 0.06);

    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0, when);
    amp.gain.linearRampToValueAtTime(loud, when + 0.006);
    amp.gain.exponentialRampToValueAtTime(loud * 0.42, when + 0.22);
    amp.gain.setTargetAtTime(0.0001, when + 0.22, ring);
    amp.gain.cancelScheduledValues(stop);
    amp.gain.setTargetAtTime(0.0001, stop, 0.07);

    const tone = ctx.createBiquadFilter();
    tone.type = "lowpass";
    tone.Q.value = 0.6;
    tone.frequency.setValueAtTime(Math.min(freq * 7, 14000), when);
    tone.frequency.exponentialRampToValueAtTime(Math.min(freq * 2.6, 9000), when + 0.4);

    const parts = [["triangle", 1, 1], ["sine", 2, 0.34], ["sine", 3.01, 0.12]];
    const oscillators = parts.map(([type, multiple, gain]) => {
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.value = freq * multiple;
      const g = ctx.createGain();
      g.gain.value = gain;
      osc.connect(g).connect(tone);
      osc.start(when);
      osc.stop(stop + 0.5);
      return osc;
    });
    tone.connect(amp).connect(this._master);

    const voice = { amp, oscillators };
    this._voices.add(voice);
    oscillators[0].onended = () => {
      this._voices.delete(voice);
      amp.disconnect();
    };
  }

  _silence() {
    if (!this._ctx) return;
    const now = this._ctx.currentTime;
    for (const voice of this._voices) {
      voice.amp.gain.cancelScheduledValues(now);
      voice.amp.gain.setTargetAtTime(0.0001, now, 0.015);
      for (const osc of voice.oscillators) {
        try { osc.stop(now + 0.1); } catch { /* already stopped */ }
      }
    }
    this._voices.clear();
  }
}
