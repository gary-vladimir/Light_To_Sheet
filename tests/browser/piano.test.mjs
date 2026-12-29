// The built-in piano in a real browser: in tune, without clicks, loud but not too loud, and quiet when the song is over.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
const RATE = 48000;
let browser, page;
before(async () => {
  browser = await launch();
  page = await browser.page({ width: 1280, height: 800 });
  await page.before(() => Object.defineProperty(navigator, "audioSession", { value: { type: "auto" } }));      // as Safari has it
  await openSong(page, BASE_URL, SONG_ID, { score: false });
  // window.hear renders strokes [midi, when, length, strength, stopped at] in no time and measures what comes out.
  await page.eval(async (piano, strings, player, rate) => {
    const { Piano, prepare } = await import(piano), { pitch } = await import(strings), { Player } = await import(player);
    await prepare();
    const measure = (sound) => {
      const [left, right] = [sound.getChannelData(0), sound.getChannelData(1)], at = (t) => Math.round(t * rate);
      const over = (from, to, fn, start = 0) => { let v = start; for (let i = Math.max(at(from), 1); i < Math.min(at(to), left.length); i++) v = fn(v, i); return v; };
      return {
        peak: (from, to) => over(from, to, (v, i) => Math.max(v, Math.abs(left[i]), Math.abs(right[i]))),
        level: (from, to) => Math.sqrt(over(from, to, (v, i) => v + left[i] ** 2 + right[i] ** 2) / (at(to) - at(from)) / 2),
        jump: (from, to) => over(from, to, (v, i) => Math.max(v, Math.abs(left[i] - left[i - 1]), Math.abs(right[i] - right[i - 1]))),
        /** How many cents the strongest tone near a frequency is off. */
        off: (hz, from, to) => {
          const start = at(from), span = at(to) - start;
          const strength = (cents) => {
            const w = 2 * Math.PI * hz * 2 ** (cents / 1200) / rate, c = Math.cos(w), s = Math.sin(w);
            let re = 0, im = 0, x = 1, y = 0;                      // x, y: a hand that turns at this frequency
            for (let i = 0; i < span; i++) {
              const now = (left[start + i] + right[start + i]) * (1 - Math.cos(2 * Math.PI * i / span));
              re += now * x;
              im += now * y;
              [x, y] = [x * c - y * s, x * s + y * c];
            }
            return Math.hypot(re, im);
          };
          const all = Array.from({ length: 13 }, (_, i) => i - 6).map((cents) => [strength(cents), cents]);
          return all.sort((a, b) => b[0] - a[0])[0][1];
        },
      };
    };
    window.pitchOf = pitch;
    window.hear = async (strokes, seconds, stopAll = false) => {
      const ctx = new OfflineAudioContext(2, seconds * rate, rate), piano = new Piano(ctx, ctx.destination);
      for (const [midi, when, length, strength, stopped] of strokes) {
        const voice = piano.play(midi, when, length, strength);
        if (stopped !== undefined) voice.stop(stopped);
      }
      if (stopAll) for (const voice of [...piano.voices]) voice.stop();
      const sound = measure(await ctx.startRendering());
      await new Promise((rest) => setTimeout(rest, 100));          // the last strings report that they have ended
      return Object.assign(sound, { left: piano.voices.size });
    };
    // The same through everything the player puts behind the piano.
    window.hearPlayer = async (keys, strength, volume) => {
      const ctx = new OfflineAudioContext(2, rate, rate), usual = window.AudioContext;
      ctx.resume = async () => {};                                 // it runs once it is rendered
      window.AudioContext = function () { return ctx; };
      const player = new Player();
      player.volume = volume;
      for (const midi of keys) player.strike(midi, strength);
      window.AudioContext = usual;
      return measure(await ctx.startRendering());
    };
  }, await page.module("piano.js"), await page.module("strings.js"), await page.module("player.js"), RATE);
});
after(() => browser.close());

test("Safari is told what the sound is for once there is some, and also when the page listens", async () => {
  const types = await page.eval(async (player) => {
    const { setListening } = await import(player), types = [navigator.audioSession.type];
    const strike = () => { window.video2notes.player.strike(60, 0.1, 0.1); types.push(navigator.audioSession.type); };
    strike();
    setListening(true);
    types.push(navigator.audioSession.type);
    strike();
    setListening(false);
    strike();
    return types;
  }, await page.module("player.js"));
  assert.deepEqual(types, ["auto", "playback", "play-and-record", "play-and-record", "playback"]);
});

test("every register is in tune", async () => {
  const keys = [28, 45, 60, 74, 97, 108];
  const off = await page.eval(async (keys) => {
    const sound = await window.hear(keys.map((midi, i) => [midi, 0.05 + i, 0.9, 1]), keys.length + 0.1);
    return keys.map((midi, i) => sound.off(window.pitchOf(midi), 0.1 + i, 0.9 + i));
  }, keys);
  off.forEach((cents, i) => assert.ok(Math.abs(cents) <= 2, `key ${keys[i]} is ${cents} cents off`));
});

test("it starts, stops and starts again without a click, and then there is silence", async () => {
  for (const midi of [36, 60, 84]) {
    const heard = await page.eval(async (midi) => {
      // Stopped by hand at 0.8, struck again at 1.7 while it still sounds, let go at 2.1.
      const sound = await window.hear([[midi, 0.1, 2, 1.2, 0.8], [midi, 1.3, 2, 1.2], [midi, 1.7, 0.4, 1.2]], 4);
      const peak = sound.peak(0, 4), jump = (from, to) => sound.jump(from, to) / peak;
      return { peak, all: jump(0, 4), stopping: [jump(0.75, 0.8), jump(0.8, 0.9)], releasing: [jump(2.05, 2.1), jump(2.1, 2.2)],
        before: sound.peak(0, 0.1), quiet: sound.peak(0.75, 0.8) / sound.peak(1.1, 1.2), end: sound.peak(3.9, 4), left: sound.left };
    }, midi);
    assert.ok(heard.peak > 0.05 && heard.peak < 0.7, `peak ${heard.peak}`);
    assert.ok(heard.all < 0.2, `the largest step from one sample to the next is ${heard.all} of the peak`);
    for (const [ringing, dying] of [heard.stopping, heard.releasing]) assert.ok(dying < ringing * 1.3, `${midi}: ${dying} after ${ringing}`);
    assert.equal(heard.before, 0);
    assert.ok(heard.quiet > 10, "the damper stops the string");
    assert.equal(heard.end, 0);
    assert.equal(heard.left, 0);
  }
});

test("a key that is stopped before it was struck stays silent", async () => {
  assert.deepEqual(await page.eval(async () => {
    const sound = await window.hear([[60, 0.3, 1, 1, 0.2]], 1);
    return [sound.peak(0, 1), sound.left];
  }), [0, 0]);
});

test("a key struck again and again gets no louder", async () => {
  const { once, last } = await page.eval(async () => {
    const often = Array.from({ length: 12 }, (_, i) => [55, 0.1 + i * 0.1, 2, 1]);
    const sound = await window.hear(often, 3), single = await window.hear([[55, 0.1, 2, 1]], 1);
    return { once: single.level(0.1, 0.2), last: sound.level(1.2, 1.3) };
  });
  assert.ok(last < once * 1.2, `${last} after ${once}`);
});

test("the greatest chord stays within what a loudspeaker gets, and many voices are no trouble", async () => {
  for (const keys of [[28, 33, 40, 45, 52, 57, 61, 64, 69, 73], [60, 64, 67, 72, 76, 79, 84, 88, 91, 96]]) {
    const peak = await page.eval(async (keys) => (await window.hearPlayer(keys, 1.6, 1)).peak(0, 1), keys);
    assert.ok(peak > 0.4 && peak < 1, `peak ${peak}`);
  }
  const { left, peak } = await page.eval(async () => {
    const sound = await window.hear(Array.from({ length: 80 }, (_, i) => [24 + i, 0.05 + i * 0.01, 0.8, 0.5]), 9);
    return { left: sound.left, peak: sound.peak(0, 9) };
  });
  assert.equal(left, 0);
  assert.ok(peak <= 1);
});

test("when there are too many strings, the oldest make room, every one of them", async () => {
  // Loud strings first, then as many soft ones as may sound at once: it must end up as if the loud ones had never been struck.
  for (const [loud, apart] of [[1, 0.01], [16, 0.01], [16, 0.0005]]) {
    const [crowded, soft] = await page.eval(async (loud, apart) => {
      const strokes = Array.from({ length: 80 }, (_, i) => [24 + i, 0.05 + i * apart, 5, i < 16 ? 1.5 : 0.2]);
      return [(await window.hear(strokes.slice(16 - loud), 3)).level(2, 3), (await window.hear(strokes.slice(16), 3)).level(2, 3)];
    }, loud, apart);
    assert.ok(Math.abs(crowded / soft - 1) < 0.02, `${loud} loud ones, ${apart} s apart: ${crowded} instead of ${soft}`);
  }
});

test("stopping everything stops everything, also what was to begin much later and what had to make room", async () => {
  assert.deepEqual(await page.eval(async () => {
    const sound = await window.hear(Array.from({ length: 90 }, (_, i) => [24 + i % 80, 0.05 + i * 0.03, 5, 1]), 4, true);
    return [sound.peak(0, 4), sound.left];
  }), [0, 0]);
});

test("the first note sounds at once, even when no string has been worked out yet", async () => {
  const heard = await page.eval(async (piano) => {
    const { Piano } = await import(`${piano}?again`);             // a second copy, with nothing ready
    const ctx = new OfflineAudioContext(1, 24000, 24000), fresh = new Piano(ctx, ctx.destination);
    fresh.play(60, 0.05, 0.3, 1);
    const sound = (await ctx.startRendering()).getChannelData(0);
    await new Promise((rest) => setTimeout(rest, 100));
    return { peak: sound.reduce((most, x) => Math.max(most, Math.abs(x)), 0), left: fresh.voices.size };
  }, await page.module("piano.js"));
  assert.ok(heard.peak > 0.02 && heard.peak < 0.5, `peak ${heard.peak}`);
  assert.equal(heard.left, 0);
});

test("a song plays to its end and leaves no voice behind", async () => {
  await page.eval(() => {
    const { player } = window.video2notes;
    player.seek(player.notes.at(-1).start - 0.4);
    document.activeElement.blur();
  });
  await page.key(" ");
  await page.waitFor(() => window.video2notes.player._piano?.voices.size > 0);
  await page.waitFor(() => !window.video2notes.player.playing);
  assert.equal(await page.eval(() => window.video2notes.player.time === window.video2notes.player.end), true);
  await page.waitFor(() => window.video2notes.player._piano.voices.size === 0, { timeout: 3000 });
});

test("when the sound is taken away the song stops, and a press gets both going again", async () => {
  await page.eval(async () => {
    const { player } = window.video2notes, ctx = player._ctx, { get } = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, "state");
    // Chrome has no other way to say it: as Safari does after a call, for example.
    Object.defineProperty(ctx, "state", { get: () => (get.call(ctx) === "running" ? "running" : "interrupted") });
    player.seek(player.start);
    await player.play();
    await ctx.suspend();
  });
  await page.waitFor(() => !window.video2notes.player.playing);
  assert.equal(await page.eval(() => document.querySelector("#play").getAttribute("aria-label")), "Play");
  const { time } = await page.eval(() => ({ time: window.video2notes.player.time }));
  await page.key(" ");
  await page.waitFor((t) => window.video2notes.player.time > t + 0.2, { args: [time] });
  assert.equal(await page.eval(() => window.video2notes.player._ctx.state), "running");
  await page.key(" ");
});

test("nothing went wrong on the way", () => assert.deepEqual(page.problems, []));
