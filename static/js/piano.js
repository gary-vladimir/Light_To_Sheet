// The built-in piano: a small synthesiser, so a transcription can be heard
// without downloading any samples.

const MAX_VOICES = 64;

export class Piano {
  /** ctx: the AudioContext; out: the node everything is played into. */
  constructor(ctx, out) {
    this.ctx = ctx;
    this.out = out;
    this.voices = new Set();
  }

  /**
   * Strike a key. when is on the audio clock, length in seconds until the key
   * is let go, strength 1 for a normal touch. Returns the voice, whose
   * stop(at) lets go early, or null when too many strings sound already.
   */
  play(midi, when, length, strength = 1) {
    if (this.voices.size >= MAX_VOICES) return null;
    // One struck string: bright attack that mellows, long decay, quick damp on release.
    const ctx = this.ctx;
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
    tone.connect(amp).connect(this.out);

    const voice = {
      stop: (at = ctx.currentTime) => {
        amp.gain.cancelScheduledValues(at);
        amp.gain.setTargetAtTime(0.0001, at, 0.015);
        for (const osc of oscillators) {
          try { osc.stop(at + 0.1); } catch { /* already stopped */ }
        }
        this.voices.delete(voice);
      },
    };
    this.voices.add(voice);
    oscillators[0].onended = () => {
      this.voices.delete(voice);
      amp.disconnect();
    };
    return voice;
  }
}
