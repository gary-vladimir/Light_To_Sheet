// The original video and the song, kept in step (static/js/duet.js), tried with
// the app's real player and videos that are made up: exact ones, ones that say
// only now and then where they are, ones that load, lag and run unevenly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Player } from "../../static/js/player.js";
import { Duet, Reckoning, nudge, sameLength, steer, youtubeId } from "../../static/js/duet.js";

const FRAME = 1 / 60;
globalThis.setInterval = () => 0;            // time is turned by hand here: the player must not run by itself
const YOUTUBE_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

/**
 * A video that takes its time: `starts` and `jumps` are how long that takes,
 * `tells` how often it says where it is (0: always), `delay` how long a word
 * from it or to it is on its way, at times `uneven` longer. And with every new
 * speed it `stumbles` for so many seconds, unless it is just jumping.
 */
class MadeUpVideo {
  constructor(world, { starts = 0.08, jumps = 0.06, tells = 0, delay = 0, uneven = 0, extrapolates = false, rates = null, runs = 1, stumbles = 0 } = {}) {
    Object.assign(this, { world, starts, jumps, tells, delay, uneven, extrapolates, rates, runs, stumbles });
    this.stands = 0;                 // for how long it stands still, although it says that it plays
    this.exact = !tells;
    this.duration = 200;
    this.rate = 1;
    this.at = 0;                     // where it really is
    this.real = "paused";            // what it really does
    this.told = { time: 0, state: "paused", at: 0 };
    this.queue = [];                 // [when, what happens]
    this.playing = false;            // it has been asked to play
    this.log = [];
  }
  _later(seconds, fn) { this.queue.push([this.world.now + seconds, fn]); }
  get state() { return this.exact ? this.real : this.told.state; }
  get time() {
    if (this.exact) return this.at;
    // As YouTube's script does: it carries on by itself for up to a second.
    const extra = this.extrapolates && this.told.state === "playing" ? Math.min(this.world.now - this.told.at, 1) * this.rate : 0;
    return this.told.time + extra;
  }
  play() {
    this.playing = true;
    if (this.real === "playing") return;
    this._later(this.delay + this.starts, () => { if (this.playing && this.real === "paused") this._become("playing"); });
  }
  pause(fade) { this.playing = false; this.faded = fade; this._later(this.delay, () => { if (!this.playing) this._become("paused"); }); }
  seek(t) {
    this.log.push(["seek", t]);
    this.target = t;
    const go = () => {
      this.stands = 0;
      this._become("loading");
      this._later(this.jumps, () => { if (this.target === t) { this.at = t; this._become(this.playing ? "playing" : "paused"); } });
    };
    if (this.delay) this._later(this.delay, go); else go();
  }
  setRate(rate) {
    if (rate === this.rate) return;
    this.log.push(["rate", rate]);
    this.rate = rate;
    if (this.real === "playing") this.stands = this.stumbles;
  }
  /** Stop to load for so many seconds. */
  load(seconds) { this._become("loading"); this._later(seconds, () => this._become(this.playing ? "playing" : "paused")); }
  _become(state) {
    this.real = state;
    if (!this.exact) this._later(this.delay, () => this._tell());
    this.world.duet?.videoChanged();
  }
  _tell() {
    this.told = { time: this.at, state: this.real, at: this.world.now };
    this.world.duet?.videoChanged();
  }
  step(dt) {
    if (this.stands > 0) this.stands -= dt;
    else if (this.real === "playing") this.at += dt * this.rate * this.runs;
    const due = this.queue.filter(([when]) => when <= this.world.now + 1e-9);
    this.queue = this.queue.filter(([when]) => when > this.world.now + 1e-9);
    for (const [, fn] of due) fn();
    if (this.tells && this.real === "playing" && this.world.now >= (this.nextTold || 0)) {
      this.nextTold = this.world.now + this.tells;
      const time = this.at, at = this.world.now;
      this._later(this.delay + this.uneven * this.world.random(), () => {
        if (this.real === "playing" && at >= this.told.at) this.told = { time, state: "playing", at };
      });
    }
  }
}

/** The app's own player on a clock that is turned by hand, with a video beside it. */
function world({ videoLeads = false, notes = 400, ...habits } = {}) {
  let seed = 7;
  const w = { now: 0, frames: [], struck: [], random: () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; } };
  const song = w.song = new Player();
  song._ctx = { get currentTime() { return w.now; }, state: "running" };
  song._piano = { voices: new Set(), play(midi, when) {
    // One that is taken back, or cut off as soon as it has begun, is struck again.
    const voice = { midi, when, stop() { if (when > w.now - 0.05) voice.unheard = true; song._piano.voices.delete(voice); } };
    song._piano.voices.add(voice);
    w.struck.push(voice);
    return voice;
  } };
  song.load(Array.from({ length: notes }, (_, i) => ({ midi: 60, start: 1 + i * 0.25, end: 1.2 + i * 0.25, hand: "R" })), 0.6, 1 + notes * 0.25);
  const video = w.video = new MadeUpVideo(w, habits);
  const duet = w.duet = new Duet(song, video, () => w.now);
  duet.setLead(videoLeads);
  song.addEventListener("state", () => duet.songChanged());
  song.addEventListener("seek", () => duet.songJumped());
  song.addEventListener("leap", () => duet.songLeapt());
  duet.songJumped();
  w.run = (seconds) => {
    const end = w.now + seconds;
    while (w.now < end - 1e-9) {
      w.now += FRAME;
      video.step(FRAME);
      if (song.playing) song._schedule();
      duet.tick();
      w.frames.push({ now: w.now, song: song.time, video: video.at, stalled: song.stalled, state: video.real });
    }
    return w;
  };
  /** How far apart the two were, at worst, over the last so many seconds. */
  w.apart = (seconds) => Math.max(...w.frames.filter((f) => f.now > w.now - seconds).map((f) => Math.abs(f.song - f.video)));
  /** The largest step back of the playhead over the last so many seconds. */
  w.back = (seconds) => {
    const f = w.frames.filter((x) => x.now > w.now - seconds);
    return Math.max(0, ...f.slice(1).map((x, i) => f[i].song - x.song));
  };
  /** By how much the speed of the playhead was off, at worst, over the last so many seconds. */
  w.uneven = (seconds) => {
    const f = w.frames.filter((x) => x.now > w.now - seconds);
    return Math.max(...f.slice(1).map((x, i) => Math.abs((x.song - f[i].song) / (x.now - f[i].now) - song.rate)));
  };
  w.run(0.5);
  return w;
}

const KINDS = {
  "a file": {},
  "a file on a clock of its own": { runs: 1.004 },
  "a file in Safari": { stumbles: 0.6, jumps: 0.12 },
  "YouTube": { tells: 0.25, delay: 0.03, uneven: 0.1, extrapolates: true, starts: 0.25, jumps: 0.2, rates: YOUTUBE_RATES },
  "a player that only takes steps, some late": { tells: 0.25, delay: 0.01, uneven: 0.06, starts: 0.25, jumps: 0.2, rates: YOUTUBE_RATES },
};

for (const [kind, habits] of Object.entries(KINDS)) {
  for (const videoLeads of [true, false]) {
    const who = `${kind}, ${videoLeads ? "the original is heard" : "the piano is heard"}`;

    test(`${who}: together within a second, and for good`, () => {
      const w = world({ videoLeads, ...habits });
      w.song.play();
      w.run(1);
      assert.ok(!w.frames.some((f) => f.state !== "playing" && f.song > 0.65), "the song doesn't start without the video");
      w.run(30);
      assert.ok(w.apart(30) < 0.08, `${w.apart(30).toFixed(3)} s apart`);
      assert.ok(w.apart(20) < 0.055, `${w.apart(20).toFixed(3)} s apart later on`);
      assert.equal(w.back(30), 0, "the playhead never turns back");
      assert.ok(w.uneven(20) < 0.1, `the playhead runs evenly, not ${w.uneven(20).toFixed(2)} faster or slower`);
      const changes = w.video.log.filter(([what]) => what === "rate").length;
      assert.ok(changes < 15, `the video isn't told to change its speed ${changes} times`);
      assert.ok(w.song.time > 30);
    });

    test(`${who}: together after a jump`, () => {
      const w = world({ videoLeads, ...habits });
      w.song.play();
      w.run(3);
      for (const t of [40, 12.3, 12.8, 12.1]) {
        w.song.seek(t);
        w.run(1.6);
        assert.ok(w.apart(0.5) < 0.08, `${w.apart(0.5).toFixed(3)} s apart after going to ${t}`);
        assert.ok(Math.abs(w.song.time - t - 1.6) < 0.7, `it went on from ${t}, not from ${w.song.time - 1.6}`);
      }
    });

    test(`${who}: together at half speed, also when that changes on the way`, () => {
      const w = world({ videoLeads, ...habits });
      w.song.setRate(0.5);
      w.song.play();
      w.run(2.5);
      w.run(10);
      assert.ok(w.apart(10) < 0.065, `${w.apart(10).toFixed(3)} s apart`);
      assert.equal(w.back(10), 0);
      w.song.setRate(1);
      w.run(1);
      w.run(5);
      assert.ok(w.apart(5) < 0.08, `${w.apart(5).toFixed(3)} s apart at full speed again`);
    });

    test(`${who}: another speed right after a jump`, () => {
      const w = world({ videoLeads, ...habits });
      w.song.play();
      w.run(3);
      w.song.seek(20);
      w.run(1);
      w.song.setRate(0.5);
      w.run(4);
      assert.ok(w.song.time > 22, `it goes on, and isn't still at ${w.song.time.toFixed(2)}`);
      assert.ok(w.apart(2) < 0.08, `${w.apart(2).toFixed(3)} s apart`);
      assert.equal(w.frames.filter((f) => f.now > w.now - 3.5 && f.stalled).length, 0);
    });

    test(`${who}: a loop comes round again and again`, () => {
      const w = world({ videoLeads, ...habits });
      w.song.setLoop([10, 13]);
      w.song.seek(10);
      w.song.play();
      w.run(16);
      const played = w.frames.filter((f) => f.now > 1);
      const rounds = played.slice(1).filter((f, i) => f.song < played[i].song - 1).length;
      assert.ok(rounds >= 4, `${rounds} rounds`);
      assert.ok(Math.max(...played.map((f) => f.song)) < 13.1 && Math.min(...played.map((f) => f.song)) >= 10 - 0.05);
      // Once they have met again, the rest of every round is in step.
      const apart = played.filter((f) => f.song > 11.2 && f.song < 12.95).map((f) => Math.abs(f.song - f.video));
      assert.ok(Math.max(...apart) < 0.08, `${Math.max(...apart).toFixed(3)} s apart`);
    });

    test(`${who}: when the video loads the song waits, and goes on where it was`, () => {
      const w = world({ videoLeads, ...habits });
      w.song.play();
      w.run(5);
      const before = w.song.time, jumps = w.video.log.filter(([what]) => what === "seek").length;
      w.video.load(3);
      w.run(2.5);
      assert.ok(w.song.playing && w.song.stalled, "it stands still but means to go on");
      assert.ok(w.duet.waited > 1.5);
      assert.ok(w.song.time - before < 0.9, "it hasn't played on for long");
      w.run(3);
      assert.equal(w.song.stalled, false);
      assert.equal(w.duet.waited, 0);
      assert.ok(w.apart(0.5) < 0.08, `${w.apart(0.5).toFixed(3)} s apart`);
      assert.equal(w.video.log.filter(([what]) => what === "seek").length, jumps, "without making the video load anew");
    });
  }
}

test("a hiccup of a silent video doesn't interrupt the music", () => {
  const w = world({});
  w.song.play();
  w.run(5);
  w.video.load(0.3);
  w.run(4);
  assert.equal(w.frames.filter((f) => f.now > 2 && f.stalled).length, 0);
  assert.ok(w.apart(1) < 0.05);
});

test("the piano starts where the video already is", () => {
  const w = world({ jumps: 0.05 });
  // A busy computer: it takes a while to notice that the video runs.
  w.song.play();
  while (w.video.real !== "playing") w.run(FRAME);
  for (let i = 0; i < 8; i++) { w.now += FRAME; w.video.step(FRAME); }
  w.run(0.1);
  assert.ok(!w.song.stalled && w.apart(0.05) < 0.02, `${w.apart(0.05).toFixed(3)} s apart`);
  assert.equal(w.video.log.filter(([what]) => what === "rate").length, 0);
});

test("it learns how long the jumps of a silent video take", () => {
  const w = world({ jumps: 0.45 });
  w.song.play();
  w.run(2);
  const hurried = () => w.video.log.filter(([what]) => what === "rate").length;
  for (const t of [20, 30, 40, 50, 60]) { w.song.seek(t); w.run(2.5); }
  const before = hurried();
  w.song.seek(70);
  w.run(2.5);
  assert.equal(hurried(), before, "it lands where the song is by then");
  assert.ok(w.apart(1.9) < 0.05, `${w.apart(1.9).toFixed(3)} s apart`);
});

test("a silent video that lands late has soon caught up", () => {
  const w = world({ starts: 0.05 });
  w.song.play();
  w.run(3);
  // A busy computer: now a jump is quick, now it takes almost half a second.
  for (const jumps of [0.05, 0.45, 0.1, 0.35, 0.05, 0.3]) {
    w.video.jumps = jumps;
    w.song.seek(w.song.time > 30 ? 5 : w.song.time + 9);
    w.run(1.4);
    assert.ok(w.apart(0.1) < 0.05, `${w.apart(0.1).toFixed(3)} s apart 1.4 s after a jump that took ${jumps} s`);
  }
  const changes = w.video.log.filter(([what]) => what === "rate").length;
  assert.ok(changes < 40, `${changes} changes of speed`);
});

test("a video that stumbles with every new speed isn't hurried, but moved until it is there", () => {
  const w = world({ stumbles: 0.6 });
  const rates = () => w.video.log.filter(([what]) => what === "rate").map(([, rate]) => rate);
  w.song.play();
  w.run(3);
  for (const jumps of [0.05, 0.45, 0.1, 0.35, 0.05, 0.3]) {
    w.video.jumps = jumps;
    w.song.seek(w.song.time > 30 ? 5 : w.song.time + 9);
    w.run(2.5);
    assert.ok(w.apart(0.5) < 0.08, `${w.apart(0.5).toFixed(3)} s apart 2 s after a jump that took ${jumps} s`);
  }
  assert.deepEqual(rates(), []);
  for (const rate of [0.5, 1.25, 1]) {
    w.song.setRate(rate);
    w.run(2.5);
    assert.ok(w.apart(1) < 0.08, `${w.apart(1).toFixed(3)} s apart at ${rate} times the speed`);
  }
  assert.deepEqual(rates(), [0.5, 1.25, 1], "every speed of the song once, and no other");
});

test("a video that runs unevenly isn't told a new speed all the time", () => {
  const w = world({ ...KINDS.YouTube, runs: 0.97 });
  w.song.play();
  w.run(31);
  assert.ok(w.apart(29) < 0.075, `${w.apart(29).toFixed(3)} s apart`);
  const changes = w.video.log.filter(([what]) => what === "rate").length;
  assert.ok(changes < 60, `${changes} changes`);
});

for (const [where, lag] of [["through a loudspeaker", 0], ["through wireless headphones", 0.2]]) {
  test(`${where} every note of the piano is heard once, at its moment in the video`, () => {
    for (const videoLeads of [true, false]) {
      const w = world({ videoLeads, ...KINDS.YouTube });
      w.song._ctx.outputLatency = lag;               // how long a sound takes to get out
      w.song.play();
      w.run(10);
      w.song.setRate(0.5);
      w.run(10);
      w.song.setRate(1);
      w.run(6);
      const heard = w.struck.filter((v) => !v.unheard && v.when + lag <= w.now);
      const last = w.song.notes.filter((n) => n.start < w.song.time - 0.05).length;
      assert.ok(Math.abs(heard.length - last) <= 1, `${heard.length} of ${last} notes`);
      // Where the video was when each of them was heard. The first ones are allowed to find their place.
      heard.forEach((voice, i) => {
        const frame = w.frames.find((f) => f.now >= voice.when + lag - 1e-6);
        const off = frame.video - w.song.notes[i].start;
        if (i > 4) assert.ok(Math.abs(off) < 0.09, `${videoLeads ? "original" : "piano"} leading, note ${i}: ${off.toFixed(3)} s`);
      });
      assert.ok(w.apart(5) < 0.03 && w.back(25) < 1e-6, `${w.apart(5).toFixed(3)} s apart, ${w.back(25).toFixed(3)} s back`);
    }
  });
}

test("the video stands still while someone practises, and goes on with the song", () => {
  for (const videoLeads of [true, false]) {
    const w = world({ videoLeads });
    w.song.setHold(5);
    w.song.play();
    w.run(8);
    assert.ok(w.song.waiting && Math.abs(w.song.time - 5) < 1e-6);
    assert.equal(w.video.real, "paused");
    assert.ok(Math.abs(w.video.at - 5) < 0.1);
    assert.equal(w.duet.waited, 0, "nobody is told that the video is loading");
    w.song.setHold(6);
    w.run(0.5);
    assert.ok(w.song.time > 5.2 && w.apart(0.1) < 0.08);
    w.song.setHold(null);
    w.run(3);
    assert.ok(w.song.time > 7 && w.apart(1) < 0.08);
  }
});

test("whoever plays ahead of the song takes both along", () => {
  for (const videoLeads of [true, false]) {
    const w = world({ videoLeads });
    w.song.setHold(5);
    w.song.play();
    w.run(4);
    assert.ok(w.song.time < 4.6);
    w.song.leap(5);                                  // the note at 5 has been played already
    w.song.setHold(7);
    w.run(1);
    assert.ok(w.song.time > 5.7 && w.song.time < 6.1, `at ${w.song.time.toFixed(2)}`);
    assert.equal(w.back(0.99), 0);
    assert.ok(w.apart(0.2) < 0.06, `${w.apart(0.2).toFixed(3)} s apart`);
  }
});

test("stopping and starting in the video itself does the same to the song", () => {
  const w = world({ videoLeads: true });
  w.song.play();
  w.run(5);
  w.video.playing = false;
  w.video._become("paused");
  w.run(0.1);
  assert.equal(w.song.playing, false);
  assert.ok(Math.abs(w.song.time - w.video.at) < 0.03);
  w.run(2);
  w.video.playing = true;
  w.video.at = 20;
  w.video._become("playing");
  w.run(1);
  assert.ok(w.song.playing && w.song.time > 20.5 && w.apart(0.3) < 0.05);
});

test("a video that is shorter than the song leaves it to play on alone", () => {
  const w = world({ videoLeads: true });
  w.video.duration = 10;
  w.song.seek(8);
  w.song.play();
  w.run(1.5);
  w.video._become("ended");
  w.run(5);
  assert.ok(w.song.time > 13 && !w.song.stalled);
  w.song.seek(4);                                    // and is there again after a jump back
  w.run(2);
  assert.ok(w.song.time > 5 && w.apart(0.5) < 0.05);
});

test("at the end the original fades away, and starts from the top again", () => {
  const w = world({ videoLeads: true, notes: 20 });
  w.song.play();
  w.run(9);
  assert.equal(w.song.playing, false);
  assert.ok(w.video.faded > 0);
  w.song.play();
  w.run(1);
  assert.ok(w.song.time < 2 && w.apart(0.3) < 0.05);
});

test("jumping about while it is paused takes the video along", () => {
  const w = world({ videoLeads: true });
  for (const t of [12, 14, 33]) w.song.seek(t);
  w.run(0.5);
  assert.equal(w.video.at, 33);
  assert.equal(w.song.playing, false);
});

test("what comes before the song isn't in the video", () => {
  const w = world({ videoLeads: true });
  w.duet._jump(-0.7);
  w.run(0.5);
  assert.equal(w.video.at, 0);
  w.song.play();
  w.run(2);
  assert.ok(w.apart(1) < 0.02);
});

// ---- the small parts --------------------------------------------------
test("between two answers the time is worked out", () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a}, not ${b}`);
  const r = new Reckoning();
  r.hear(10, 3);
  assert.equal(r.moved, false);
  r.hear(10.1, 3);                                   // nothing new
  near(r.when(10.2), 3.2);
  r.turn(10.2, 0.5);
  near(r.when(10.4), 3.3);
  r.hear(10.4, 3.35);                                // further on than thought: that is so
  assert.ok(r.moved);
  near(r.when(10.4), 3.35);
  near(r.silence(10.65), 0.25);
});

test("an answer that comes late doesn't put the video back", () => {
  const r = new Reckoning();
  r.hear(10, 3);
  r.hear(10.3, 3.25);                                // on its way for 50 ms
  assert.ok(r.when(10.3) > 3.29);
  for (let t = 10.55; t < 15; t += 0.25) r.hear(t, t - 7 - 0.05);
  assert.ok(Math.abs(r.when(15) - 7.95) < 0.02, "but if they all say so, they are right");
  r.hear(15.25, 7.9);
  assert.ok(Math.abs(r.when(15.25) - 7.9) < 1e-9, "and so is one that is far off: the video was held up");
  r.hear(15.5, 9, false);
  assert.ok(Math.abs(r.when(15.5) - 8.15) < 1e-9 && r.silence(15.6) < 0.11, "what can't be trusted is only a sign of life");
  r.hear(15.9, 9);
  assert.ok(Math.abs(r.when(15.9) - 8.55) < 1e-9, "and is no news later on either");
  const exact = new Reckoning(true);
  exact.hear(10, 3);
  exact.hear(10.3, 3.25);
  assert.equal(exact.when(10.3), 3.25);
});

test("small errors are made up for gently", () => {
  assert.equal(nudge(0.003, FRAME, 1), 0);
  assert.ok(nudge(0.1, FRAME, 1) > 0 && nudge(0.1, FRAME, 1) < FRAME * 0.4);
  assert.ok(nudge(-5, FRAME, 1) > -FRAME, "never backwards");
  assert.ok(nudge(-5, FRAME, 0.5) > -FRAME * 0.5, "not at half speed either");
});

test("a silent video is left alone, hurried or sent on", () => {
  assert.equal(steer(0.03, 1), 1);
  assert.ok(steer(0.03, 1, 1.2) > 1, "once it is being corrected, all the way");
  assert.equal(steer(-0.03, 1, 1.2), 1, "but not to the other side");
  assert.ok(steer(0.1, 1) > 1 && steer(0.1, 1) <= 1.25);
  assert.ok(steer(-0.1, 0.5) < 0.5);
  assert.equal(steer(0.6, 1), null);
  assert.equal(steer(0.08, 1, 1, YOUTUBE_RATES), 1.25);
  assert.equal(steer(-0.08, 0.5, 0.5, YOUTUBE_RATES), 0.25);
  assert.equal(steer(0.6, 1, 1, YOUTUBE_RATES), 2);
  assert.equal(steer(1.4, 1, 1, YOUTUBE_RATES), null);
  assert.equal(steer(0.2, 1, 1, [1]), 1, "nothing to choose from");
});

test("a video of another length is noticed, a different copy of the same one isn't", () => {
  assert.ok(sameLength(133.33, 133.422) && sameLength(134.5, 133.4) && sameLength(3602, 3590));
  assert.ok(!sameLength(209, 133.4) && !sameLength(120, 133.4));
  assert.ok(sameLength(NaN, 100) && sameLength(Infinity, 100) && sameLength(100, undefined), "no verdict without knowing");
});

test("YouTube links", () => {
  for (const link of ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s", "https://youtu.be/dQw4w9WgXcQ?si=abc", "http://m.youtube.com/watch?list=x&v=dQw4w9WgXcQ",
    "https://music.youtube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/shorts/dQw4w9WgXcQ", "https://www.youtube.com/live/dQw4w9WgXcQ?feature=share",
    "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"]) assert.equal(youtubeId(link), "dQw4w9WgXcQ", link);
  for (const link of [null, "", "nonsense", "https://example.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/@someone", "https://youtu.be/short",
    "https://youtu.be/dQw4w9WgXcQ%22onload"]) assert.equal(youtubeId(link), null, String(link));
});
