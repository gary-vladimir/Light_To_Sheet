// The built-in piano, so that a transcription can be heard without downloading
// a single recording. Its strings are computed (strings.js) in the background,
// once for the whole page; playing a key then costs next to nothing: the right
// sample, a filter for the touch, a damper, and one soundboard for all keys.

import { LAST_DAMPER, SAMPLES, damper, decay, modes, pitch, place, room, sampleFor, speed, strike, touch } from "./strings.js";

const MAX_VOICES = 64;
const RATE = 44100;             // what all samples are labelled with: browsers need not take the real rates
const SHORTEST = 0.06;          // seconds a key sounds at least
const HEADROOM = 4;             // how high the strings of a chord may add up before the ceiling below

// ============================================================
// Working out the strings
// ============================================================
const shelf = [];               // samples by number: as computed, and as an AudioBuffer from their first use on
let work = null;

/** Work out the strings, unless that has begun already. Resolves when all of them are there. */
export function prepare() {
  if (!work) {
    // From the middle of the keyboard outwards: that is where music mostly is.
    const middle = sampleFor(60);
    const order = SAMPLES.map((_, i) => i).sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
    work = inWorker(order).catch(() => inSlices(order));
  }
  return work;
}

function inWorker(order) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./strings-worker.js", import.meta.url), { type: "module" });
    let left = order.length;
    worker.onmessage = ({ data }) => {
      shelf[data.index] = data.samples;
      if (--left) return;
      worker.terminate();
      resolve();
    };
    worker.onerror = reject;
    worker.postMessage(order);
  });
}

/** The same without a worker: a few milliseconds at a time, between everything else the page does. */
async function inSlices(order) {
  for (const index of order.filter((i) => !shelf[i])) {
    const job = strike(SAMPLES[index]);
    let step;
    do {
      const until = performance.now() + 5;
      do step = job.next(); while (!step.done && performance.now() < until);
      await new Promise((rest) => setTimeout(rest));
    } while (!step.done);
    shelf[index] = step.value;
  }
}

// ============================================================
// Playing
// ============================================================
/**
 * The first moments of a great many loud notes would go beyond what a
 * loudspeaker gets (1). This curve, for levels from -HEADROOM to HEADROOM,
 * leaves everything up to 0.7 alone and rounds off what is above.
 */
function ceiling() {
  const curve = new Float32Array(4097);
  for (let i = 0; i < curve.length; i++) {
    const x = (i / 2048 - 1) * HEADROOM, loud = Math.abs(x);
    curve[i] = loud < 0.7 ? x : Math.sign(x) * (0.7 + 0.3 * Math.tanh((loud - 0.7) / 0.3));
  }
  return curve;
}

export class Piano {
  /** ctx: the AudioContext; out: the node everything is played into. */
  constructor(ctx, out) {
    this.ctx = ctx;
    this.voices = new Set();
    this._keys = new Map();     // the last voice of each key
    this._places = new Map();
    // One soundboard, in a small room, for all strings.
    this._board = ctx.createConvolver();
    const response = room(ctx.sampleRate), buffer = ctx.createBuffer(2, response[0].length, ctx.sampleRate);
    response.forEach((ear, i) => buffer.copyToChannel(ear.map((x) => x / HEADROOM), i));      // a curve takes -1 to 1
    this._board.normalize = false;
    this._board.buffer = buffer;
    const limit = ctx.createWaveShaper();
    limit.curve = ceiling();
    this._board.connect(limit).connect(out);
    prepare();
  }

  /** Where the strings of a key are, from left to right (neighbours share a place). */
  _place(midi) {
    const at = place(midi);
    if (!this._places.has(at)) {
      const panner = this.ctx.createStereoPanner();
      panner.pan.value = at;
      panner.connect(this._board);
      this._places.set(at, panner);
    }
    return this._places.get(at);
  }

  /** Set off the string of a key. Null while neither its sample nor one close by is there. */
  _string(midi, when) {
    const index = sampleFor(midi);
    const ready = [index, index - 1, index + 1, index - 2, index + 2].find((i) => shelf[i]);
    if (ready === undefined) return null;
    if (shelf[ready] instanceof Float32Array) {
      const samples = shelf[ready];
      shelf[ready] = this.ctx.createBuffer(1, samples.length, RATE);
      shelf[ready].copyToChannel(samples, 0);
    }
    const source = this.ctx.createBufferSource();
    source.buffer = shelf[ready];
    source.playbackRate.value = speed(ready, midi) * SAMPLES[ready].rate / RATE;
    source.start(when);
    return source;
  }

  /** The same partials as one steady wave, faded by fade: plainer, but there at once. */
  _tone(midi, when, fade) {
    const parts = modes({ midi, rate: 22050 }).filter((_, i) => i % 4 === 0), sines = Float32Array.of(0, ...parts.map((m) => m.size));
    const source = this.ctx.createOscillator();
    source.setPeriodicWave(this.ctx.createPeriodicWave(new Float32Array(sines.length), sines, { disableNormalization: true }));
    source.frequency.value = pitch(midi);
    fade.gain.setValueAtTime(0, when);
    fade.gain.linearRampToValueAtTime(1, when + 0.004);
    fade.gain.setTargetAtTime(0, when + 0.004, 8.7 / decay(midi, 1).fast);
    source.start(when);
    source.stop(when + 60 / decay(midi, 1).fast);        // 60 dB down
    return source;
  }

  /**
   * Strike a key. when is on the audio clock, length in seconds until the key
   * is let go, strength 1 for a normal touch. Returns the voice: its stop(at)
   * lets the key go early, or keeps it from being struck at all.
   */
  play(midi, when, length, strength = 1) {
    const ctx = this.ctx, { gain, edge, corner } = touch(midi, strength);
    const held = [...this.voices].filter((v) => v.until > when);
    if (held.length >= MAX_VOICES) held[0].stop(when);                  // the oldest makes room
    const felt = ctx.createBiquadFilter();
    felt.type = "highshelf";
    felt.frequency.value = corner;
    felt.gain.value = edge;
    const amp = ctx.createGain();
    amp.gain.value = gain;
    felt.connect(amp).connect(this._place(midi));
    let source = this._string(midi, when);
    if (source) source.connect(felt);
    else {
      const fade = ctx.createGain();
      source = this._tone(midi, when, fade);
      source.connect(fade).connect(felt);
    }

    const damp = (at, time) => {
      amp.gain.cancelScheduledValues(at);
      amp.gain.setTargetAtTime(0, at, time);
      source.stop(at + 9 * time);
      voice.until = Math.min(voice.until, at);
    };
    const voice = {
      when,
      until: Infinity,                  // when it is let go: from then on it fades, and takes nobody's place
      damp,
      stop: (at = ctx.currentTime) => {
        if (at < when) source.stop(at); else damp(Math.max(at, when + SHORTEST), damper(midi));
        voice.until = Math.min(voice.until, at);
        if (at <= ctx.currentTime) this.voices.delete(voice);           // otherwise it can still be stopped sooner
      },
    };
    if (midi <= LAST_DAMPER) damp(when + Math.max(length, SHORTEST), damper(midi));
    const before = this._keys.get(midi);
    if (before && before.when < when) before.damp(when, 0.008);        // the hammer stops the string before it sets it off again
    this._keys.set(midi, voice);
    this.voices.add(voice);
    source.onended = () => {
      this.voices.delete(voice);
      if (this._keys.get(midi) === voice) this._keys.delete(midi);
      amp.disconnect();
    };
    return voice;
  }
}
