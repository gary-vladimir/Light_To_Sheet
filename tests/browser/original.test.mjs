// The original video beside its song: a file, and a YouTube player that is made
// up. Nothing in here needs the network.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
const hosts = new Set();                 // whom the page has asked for anything
let browser, page;
before(async () => {
  browser = await launch();
  page = await browser.page({ width: 1280, height: 800 });
  page._hooks.push((method, { request }) => { if (method === "Network.requestWillBeSent" && /^http/.test(request.url)) hosts.add(new URL(request.url).host); });
  await openSong(page, BASE_URL, SONG_ID, { score: false });
});
after(() => browser.close());

/** Let the open song come from somewhere else, and open its video. */
async function open(source) {
  await page.eval((source) => {
    Object.assign(window.video2notes.state.job, source);
    if (document.querySelector("#original-open").getAttribute("aria-pressed") === "true") document.querySelector("#original-open").click();
    document.querySelector("#original-open").click();
  }, source);
}
const text = (selector) => page.eval((s) => { const el = document.querySelector(s); return el && el.offsetParent ? el.textContent : ""; }, selector);
const play = (code) => page.eval((code) => { new Function("player", code)(window.video2notes.player); }, code);

/** Note where both are with every picture, for so many seconds. What counts is how far apart they are at the end of that. */
const watch = (seconds, videoTime) => page.eval(async (seconds, videoTime) => {
  const { player } = window.video2notes, at = new Function(`return ${videoTime}`), seen = [], start = performance.now();
  while (performance.now() - start < seconds * 1000) {
    await new Promise(requestAnimationFrame);
    seen.push({ now: performance.now() / 1000, song: player.time, video: at(), stalled: player.stalled });
  }
  const last = seen.filter((f) => f.now > seen.at(-1).now - 0.5 && !f.stalled);
  return { apart: Math.max(...last.map((f) => Math.abs(f.song - f.video))), pictures: last.length, song: player.time,
    back: Math.max(0, ...seen.slice(1).map((f, i) => seen[i].song - f.song)), ran: seen.at(-1).song - seen[0].song };
}, seconds, videoTime);
const together = (seen, when) => assert.ok(seen.pictures > 3 && seen.apart < 0.08, `${when}: ${seen.apart} s apart in ${seen.pictures} pictures`);

/** Give the panel a file, as if somebody had chosen it. make() runs in the page and brings its content. */
const choose = (name, make) => page.eval(async (name, make) => {
  const files = new DataTransfer(), input = document.querySelector("#original .original-file");
  files.items.add(new File(await new Function(`return (${make})()`)(), name, { type: "video/mp4" }));
  input.files = files.files;
  input.dispatchEvent(new Event("change"));
}, name, String(make));

// ---- a file ------------------------------------------------------------------
const FILE = 'document.querySelector(".original-stage video").currentTime';
const SAMPLE = { source_type: "upload", source_url: null, source_filename: "Ode to Joy (sample).mp4" };

test("nothing is there before it is opened", async () => {
  assert.equal(await page.eval(() => document.querySelectorAll("video, iframe, #original").length), 0);
  await open(SAMPLE);
  await page.waitFor(() => document.querySelector(".original-outline:not([hidden])"));
  assert.match(await text(".original-title"), /no sound/, "there is nothing to choose what to hear from");
});

test("the keys of the video stand over those of the roll", async () => {
  const apart = await page.eval(() => {
    const { roll, state } = window.video2notes, { keyboard } = state.job.transcription, g = roll.geometry();
    const video = document.querySelector(".original-stage video").getBoundingClientRect(), left = document.querySelector("#roll").getBoundingClientRect().left;
    const at = (x) => video.left + (x / keyboard.frame_width) * video.width - left;
    const last = g.keyX(keyboard.midi_high + roll.transpose);
    return [at(keyboard.x_left) - g.keyX(keyboard.midi_low + roll.transpose)[0], at(keyboard.x_right) - last[0] - last[1]];
  });
  // Half a key at most: the picture is stretched a little rather than leaving a sliver beside it.
  assert.ok(apart.every((x) => Math.abs(x) < 9), `${apart}`);
});

test("it covers nothing, at any size", async () => {
  for (const size of [{ width: 1280, height: 800 }, { width: 768, height: 1024 }, { width: 375, height: 812, mobile: true }, { width: 812, height: 375, mobile: true }]) {
    await page.size(size);
    for (const view of ["roll", "both", "sheet"]) {
      if (await page.eval((view) => { const tab = document.querySelector(`#tab-${view}`); if (tab.hidden) return true; tab.click(); return false; }, view)) continue;
      await page.sleep(120);
      const [stage, picture, close, video, ...panes] = await page.eval(() => [".original-stage", ".original-stage video", ".original-close", "#original", "#roll-pane", "#sheet-pane"]
        .map((s) => document.querySelector(s)).filter((el) => el.offsetParent)
        .map((el) => { const b = el.getBoundingClientRect(); return { name: el.id, l: b.left, t: b.top, r: b.right, b: b.bottom }; }));
      const where = `${size.width} × ${size.height}, ${view}`;
      const high = Math.min(stage.b, picture.b) - Math.max(stage.t, picture.t);
      assert.ok(high >= 120 && stage.r - stage.l >= 200 && stage.b <= size.height, `${where}: ${stage.r - stage.l} × ${high} of the picture show`);
      assert.ok(close.r <= video.r && close.b - video.t <= 48, `${where}: the bar is one line`);
      for (const p of panes) {
        assert.ok(p.r <= video.l + 1 || p.l >= video.r - 1 || p.b <= video.t + 1 || p.t >= video.b - 1, `${where}: it covers the ${p.name}`);
        assert.ok(p.b - p.t >= 150 && p.b <= size.height + 1, `${where}: ${p.b - p.t} pixels are left for the ${p.name}`);
      }
    }
  }
  await page.size({ width: 1280, height: 800 });
  await page.click("#tab-both");
  await page.media({ print: true });
  assert.equal(await page.eval(() => getComputedStyle(document.querySelector("#original")).display), "none", "it isn't printed");
  await page.media();
});

test("it plays in step, after a jump and at half speed too", async () => {
  await page.eval(() => document.activeElement.blur());
  await page.key(" ");
  together(await watch(1.2, FILE), "after a second");
  await page.key("ArrowRight");
  together(await watch(0.9, FILE), "after a jump");
  await play("player.setRate(0.5)");
  const slow = await watch(1, FILE);
  together(slow, "at half speed");
  assert.ok(slow.ran > 0.35 && slow.ran < 0.65 && slow.back === 0, `it ran for ${slow.ran} s and went back ${slow.back} s`);
  await play("player.setRate(1)");
});

test("a loop takes the video along", async () => {
  await play("player.setLoop([5, 6]); player.seek(5)");
  const seen = await watch(2.2, FILE);
  assert.ok(seen.back > 0.8 && seen.song >= 4.95 && seen.song < 6.1, `at ${seen.song}`);
  await play("player.setLoop(null)");
  together(await watch(0.6, FILE), "after the loop");
});

test("a click on the picture stops both, dragging it moves the notes along", async () => {
  await page.click(".original-stage video");
  await page.waitFor(() => !window.video2notes.player.playing && document.querySelector(".original-stage video").paused);
  const before = await page.eval(() => window.video2notes.player.time);
  const from = await page.eval(() => { const b = document.querySelector(".original-stage").getBoundingClientRect(); return { x: b.left + b.width / 3, y: b.top + 20 }; });
  await page.drag(from, { x: from.x, y: from.y + 60 });
  const moved = await page.eval(() => window.video2notes.player.time) - before;
  assert.ok(moved > 0.1 && moved < 3, `${moved} s further on`);
  await page.waitFor(() => { const video = document.querySelector(".original-stage video"); return !video.seeking && Math.abs(video.currentTime - window.video2notes.player.time) < 0.03; });
});

test("closed, it leaves nothing behind", async () => {
  await page.key("o");
  await page.key(" ");
  await page.waitFor(() => window.video2notes.player.playing);
  assert.deepEqual(await page.eval(() => [document.querySelector("#original").hidden, document.querySelectorAll("video").length, window.video2notes.player.muted,
    document.querySelector("#original-open").getAttribute("aria-pressed"), document.querySelector(".benches").classList.contains("with-original")]), [true, 0, false, "false", false]);
  await page.key(" ");
});

test("without a source it asks for the file, and tells when it is another one", async () => {
  await open({ source_type: "upload", source_url: null, source_filename: "Something else.mp4" });
  assert.match(await text(".original-ask"), /“Something else\.mp4”.*isn't uploaded/s);
  // The sample, but as if the song had been read from a longer video.
  const length = await page.eval(() => { const { video } = window.video2notes.state.job.transcription, was = video.duration; video.duration = 200; return was; });
  await choose("other.mp4", () => fetch("/static/sample/ode-to-joy.mp4").then((r) => r.arrayBuffer()).then((all) => [all]));
  await page.waitFor(() => document.querySelector(".original-note:not([hidden])"));
  assert.match(await text(".original-note"), /0:36 long.*3:20/);
  await page.eval((length) => { window.video2notes.state.job.transcription.video.duration = length; }, length);
  await choose("notes.mp4", () => ["this is no video"]);
  await page.waitFor(() => document.querySelector(".original-ask"));
  assert.match(await text(".original-ask"), /can't play that file/);
});

// ---- YouTube -------------------------------------------------------------------
/** Stands in for YouTube's player: slow to start and to jump, and it says four times a second where it is. */
function madeUpYouTube(refuses) {
  const loads = window.youtubeCalls = [];
  class Player {
    constructor(el, { videoId, host, events }) {
      loads.push([videoId, host]);
      Object.assign(this, { events, at: 0, state: 5, rate: 1, muted: false, volume: 100, said: 0, saidAt: performance.now(), wants: false });
      this.frame = document.createElement("iframe");
      el.replaceWith(this.frame);
      window.youtube = this;
      setTimeout(() => (refuses ? events.onError({ data: refuses }) : events.onReady({})), 120);
      this.timer = setInterval(() => this.tell(), 250);
      this.last = performance.now();
      this.clock = setInterval(() => { const now = performance.now(); if (this.state === 1) this.at += ((now - this.last) / 1000) * this.rate; this.last = now; }, 4);
    }
    tell() { this.said = this.at; this.saidAt = performance.now(); }
    become(state) { this.state = state; this.tell(); this.events.onStateChange({ data: state }); }
    playVideo() { this.wants = true; if (this.state !== 1) { this.become(3); setTimeout(() => { if (this.wants) this.become(1); }, 180); } }
    pauseVideo() { this.wants = false; if (this.state !== 5) this.become(2); }
    seekTo(t) { this.become(3); setTimeout(() => { this.at = t; this.become(this.wants || this.state === 5 ? 1 : 2); }, 150); }
    getPlayerState() { return this.state; }
    getCurrentTime() { return this.said + (this.state === 1 ? Math.min((performance.now() - this.saidAt) / 1000, 1) * this.rate : 0); }
    getDuration() { return 36.2; }
    getAvailablePlaybackRates() { return [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]; }
    setPlaybackRate(rate) { this.rate = rate; this.tell(); }
    setVolume(volume) { this.volume = volume; }
    mute() { this.muted = true; }
    unMute() { this.muted = false; }
    destroy() { clearInterval(this.timer); clearInterval(this.clock); this.frame.remove(); }
  }
  window.YT = { Player };
}
const LINK = { source_type: "youtube", source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3s", source_filename: null };
const TUBE = "window.youtube.at";

test("a song from YouTube plays there, in step whoever leads", async () => {
  await page.eval(madeUpYouTube, 0);
  await open(LINK);
  await page.waitFor(() => document.querySelector(".original-hear:not([hidden])"));
  assert.deepEqual(await page.eval(() => window.youtubeCalls), [["dQw4w9WgXcQ", "https://www.youtube-nocookie.com"]]);
  await play("player.seek(4)");
  await page.click("#play");
  const seen = await watch(1.4, TUBE);
  together(seen, "the original is heard");
  assert.equal(seen.back, 0);
  assert.deepEqual(await page.eval(() => [window.youtube.muted, window.video2notes.player.muted]), [false, true]);
  await page.click('[data-sound="piano"]');
  assert.deepEqual(await page.eval(() => [window.youtube.muted, window.video2notes.player.muted]), [true, false]);
  await play("player.seek(12)");
  together(await watch(1.4, TUBE), "the piano is heard, after a jump");
  await play("player.setRate(0.5)");
  together(await watch(1.2, TUBE), "at half speed");
});

test("through wireless headphones the piano is struck earlier, and so heard with the original", async () => {
  await play("player.setRate(1); player.seek(4)");
  await page.click('[data-sound="both"]');
  const off = await page.eval(async () => {
    const { player } = window.video2notes, piano = player._piano, strike = piano.play, off = [], lag = 0.2;
    const real = Object.getOwnPropertyDescriptor(AudioContext.prototype, "outputLatency");
    Object.defineProperty(AudioContext.prototype, "outputLatency", { configurable: true, get: () => lag });
    await new Promise((r) => setTimeout(r, 600));
    piano.play = function (midi, when, ...how) {
      const note = player.notes[player._next - 1];
      off.push(when + lag - player._ctx.currentTime - (note.start - window.youtube.at));
      return strike.call(this, midi, when, ...how);
    };
    await new Promise((r) => setTimeout(r, 1200));
    piano.play = strike;
    Object.defineProperty(AudioContext.prototype, "outputLatency", real);
    return off;
  });
  assert.ok(off.length && off.every((s) => Math.abs(s) < 0.05), `heard ${off.map((s) => s.toFixed(3))} s after the original`);
});

test("the hands are said to belong to the piano", async () => {
  await page.click('[data-sound="original"]');
  await page.click("#hand-L");
  assert.match(await text(".original-note"), /only change the piano/);
  await page.click("#hand-L");
  assert.equal(await text(".original-note"), "");
});

test("stopping it in YouTube's player stops the song, and starting it goes on", async () => {
  await page.sleep(1050);
  await page.eval(() => window.youtube.pauseVideo());
  await page.waitFor(() => !window.video2notes.player.playing);
  await page.sleep(1050);
  await page.eval(() => window.youtube.playVideo());
  await page.waitFor(() => window.video2notes.player.playing);
  together(await watch(0.9, TUBE), "on again");
});

test("a video that may not be shown here gets a link", async () => {
  await page.eval(madeUpYouTube, 101);
  await open(LINK);
  await page.waitFor(() => document.querySelector(".original-ask"));
  assert.match(await text(".original-ask"), /only be watched on YouTube/);
  assert.equal(await page.eval(() => document.querySelector(".original-ask a").href), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(await page.eval(() => document.querySelectorAll("iframe").length), 0);
});

test("leaving the song closes it", async () => {
  await page.click("#new-video");
  await page.waitFor(() => document.querySelector("#original").hidden);
  assert.ok(![...hosts].some((host) => /youtube/.test(host)), "nobody else has asked YouTube for anything");
  assert.deepEqual(page.problems, []);
});
