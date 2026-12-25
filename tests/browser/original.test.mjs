// The original video beside its song: a file, and a YouTube player that is made
// up. Nothing in here needs the network.
import assert from "node:assert/strict";
import { join } from "node:path";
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

/** Turn the open song into another one, which comes from somewhere else, from a video as long as the sample. Open that. */
let songs = 0;
async function open(source, id = `song ${++songs}`) {
  await page.eval((source) => {
    const { job } = window.video2notes.state;
    Object.assign(job, source);
    job.transcription.video.duration = 36.2;
    if (document.querySelector("#original-open").getAttribute("aria-pressed") === "true") document.querySelector("#original-open").click();
    document.querySelector("#original-open").click();
  }, { ...source, job_id: id });
}
const text = (selector) => page.eval((s) => { const el = document.querySelector(s); return el && el.offsetParent ? el.textContent : ""; }, selector);
const play = (code) => page.eval((code) => { new Function("player", code)(window.video2notes.player); }, code);

/** Note where both are with every picture, for so many seconds from when they run. What counts is how far apart they are at the end of that. */
const watch = (seconds, videoTime) => page.eval(async (seconds, videoTime) => {
  const { player } = window.video2notes, at = new Function(`return ${videoTime}`), seen = [];
  const running = () => player.playing && !player.stalled;
  for (const since = performance.now(); !running() && performance.now() - since < 5000;) await new Promise(requestAnimationFrame);
  const start = performance.now();
  while (performance.now() - start < seconds * 1000) {
    await new Promise(requestAnimationFrame);
    seen.push({ now: performance.now() / 1000, song: player.time, video: at(), stalled: player.stalled });
  }
  const last = seen.filter((f) => f.now > seen.at(-1).now - 0.3 && !f.stalled);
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
  // What is wrong with the way things lie, in words.
  const complaints = () => page.eval(() => {
    const box = (selector) => { const el = document.querySelector(selector); return el && el.offsetParent ? el.getBoundingClientRect() : null; };
    const [panel, stage, picture, close] = ["#original", ".original-stage", ".original-stage video", ".original-close"].map(box), found = [];
    const high = Math.min(stage.bottom, picture.bottom) - Math.max(stage.top, picture.top);
    if (high < 120 || stage.width < 200 || stage.bottom > innerHeight + 1) found.push(`${stage.width} × ${high} of the picture show`);
    if (close.right > panel.right || close.bottom - panel.top > 48) found.push("the bar is more than one line");
    if (panel.right - close.right > 24) found.push("the close button isn't in the corner");
    for (const name of ["#roll-pane", "#sheet-pane"]) {
      const pane = box(name);
      if (!pane) continue;
      if (pane.right > panel.left + 1 && pane.left < panel.right - 1 && pane.bottom > panel.top + 1 && pane.top < panel.bottom - 1) found.push(`it covers ${name}`);
      if (pane.height < 150 || pane.bottom > innerHeight + 1) found.push(`${pane.height} pixels are left for ${name}`);
    }
    return found.join(", ");
  });
  for (const size of [{ width: 1280, height: 800 }, { width: 768, height: 1024 }, { width: 375, height: 812, mobile: true }, { width: 812, height: 375, mobile: true },
    { width: 932, height: 430, mobile: true }]) {
    await page.size(size);
    for (const view of ["roll", "both", "sheet"]) {
      if (await page.eval((view) => { const tab = document.querySelector(`#tab-${view}`); if (tab.hidden) return true; tab.click(); return false; }, view)) continue;
      let wrong;
      for (let i = 0; i < 20; i++) { await page.sleep(50); wrong = await complaints(); if (!wrong) break; }
      assert.equal(wrong, "", `${size.width} × ${size.height}, ${view}`);
    }
  }
  await page.size({ width: 1280, height: 800 });
  await page.waitFor(() => !document.querySelector("#tab-both").hidden);         // a phone on its side hasn't got it
  await page.click("#tab-both");
  await page.media({ print: true });
  assert.equal(await page.eval(() => getComputedStyle(document.querySelector("#original")).display), "none", "it isn't printed");
  await page.media();
});

test("it plays in step, after a jump and at half speed too", async () => {
  await page.eval(() => document.activeElement.blur());
  await page.key(" ");
  together(await watch(1.1, FILE), "after a second");
  await page.key("ArrowRight");
  together(await watch(0.9, FILE), "after a jump");
  await play("player.setRate(0.5)");
  const slow = await watch(1, FILE);
  together(slow, "at half speed");
  assert.ok(slow.ran > 0.35 && slow.ran < 0.65 && slow.back === 0, `it ran for ${slow.ran} s and went back ${slow.back} s`);
  await play("player.setRate(1)");
});

test("a loop takes the video along", async () => {
  await play('window.rounds = 0; player.addEventListener("seek", ({ round }) => { if (round) window.rounds++; })');
  await play("player.setLoop([5, 6]); player.seek(5)");
  const seen = await watch(2.2, FILE), rounds = await page.eval(() => window.rounds);
  assert.ok(rounds && seen.song >= 4.95 && seen.song < 6.1, `at ${seen.song} after ${rounds} rounds`);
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

const high = () => page.eval(() => document.querySelector(".original-stage").getBoundingClientRect().height);
const notes = () => page.eval(() => window.video2notes.roll.notes.length);

test("its edge keeps the arrows and Enter to itself", async () => {
  await page.click("#add-notes");                      // now Enter elsewhere puts in a note
  const before = [await high(), await notes()], time = await page.eval(() => window.video2notes.player.time);
  await page.eval(() => document.querySelector(".original-edge").focus());
  await page.key("ArrowUp");
  assert.ok(await high() < before[0], "an arrow makes the picture lower");
  assert.equal(await page.eval(() => window.video2notes.player.time), time);
  await page.key("Enter");
  assert.deepEqual([await high(), await notes()], before, "Enter gives it its usual height, and does nothing else");
  await page.click("#add-notes");
});

test("a finger finds the edge, and a tap there is one on the picture", async () => {
  await page.size({ width: 375, height: 812, mobile: true });
  await page.waitFor(() => document.querySelector(".original-stage").clientWidth === 375 && document.querySelector(".original-edge:not([hidden])"));
  const [first, last] = await page.eval(() => {
    const line = document.querySelector("#original").getBoundingClientRect().bottom, mine = [];
    for (let y = Math.round(line) - 60; y < line + 20; y++) if (document.elementFromPoint(100, y)?.className === "original-edge") mine.push(y);
    return [mine[0], mine.at(-1)];
  });
  assert.ok(last - first >= 39, `it is ${last - first + 1} pixels high`);
  const playing = () => page.eval(() => window.video2notes.player.playing);
  const was = await playing(), before = await high();
  await page.tap({ x: 100, y: first + 4 });
  await page.waitFor((was) => window.video2notes.player.playing !== was, { args: [was] });
  await page.tap({ x: 100, y: first + 4 });
  await page.waitFor((was) => window.video2notes.player.playing === was, { args: [was] });
  assert.equal(await high(), before);
  // Pulled, it goes along with the finger from where it is, and the song stays as it is.
  await page.swipe({ x: 100, y: first + 4 }, { x: 100, y: first - 26 });
  const way = before - await high();
  assert.ok(Math.abs(way - 30) < 3, `it went ${way} pixels with the finger's 30`);
  assert.equal(await playing(), was);
  await page.eval(() => document.querySelector(".original-edge").focus());
  await page.key("Enter");
  await page.eval(() => document.activeElement.blur());
  await page.size({ width: 1280, height: 800 });
  await page.waitFor(() => document.querySelector(".original-stage").clientWidth > 375);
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
  await page.waitFor(() => document.querySelector(".original-ask"));
  assert.match(await text(".original-ask"), /“Something else\.mp4”.*isn't uploaded/s);
  // The sample, but as if the song had been read from a longer video.
  await page.eval(() => { window.video2notes.state.job.transcription.video.duration = 200; });
  await choose("other.mp4", () => fetch("/static/sample/ode-to-joy.mp4").then((r) => r.arrayBuffer()).then((all) => [all]));
  await page.waitFor(() => document.querySelector(".original-note:not([hidden])"));
  assert.match(await text(".original-note"), /0:36 long.*3:20/);
  await page.eval(() => [...document.querySelectorAll(".original-note button")].find((b) => /anyway/.test(b.textContent)).click());
  assert.equal(await text(".original-note"), "");
  await choose("notes.mp4", () => ["this is no video"]);
  await page.waitFor(() => document.querySelector(".original-ask"));
  assert.match(await text(".original-ask"), /can't play that file/);
});

test("it finds the chosen file again the next time", async () => {
  // A real file, in a folder that only the page sees. It stands in for what the browser's own dialogue brings.
  await page.eval(async () => {
    const folder = await navigator.storage.getDirectory(), place = await folder.getFileHandle("mine.mp4", { create: true });
    const out = await place.createWritable(), sample = await fetch("/static/sample/ode-to-joy.mp4");
    await out.write(await sample.blob());
    await out.close();
    window.showOpenFilePicker = async () => [place];
    window.video2notes.state.job.transcription.video.duration = 36.2;
  });
  await page.click(".original-ask .quiet-btn");
  await page.waitFor(() => document.querySelector(".original-stage video") && document.querySelector(".original-outline:not([hidden])"));
  const id = await page.eval(() => window.video2notes.state.job.job_id);
  const again = async () => {
    await page.reload();
    await page.waitFor(() => window.video2notes?.state.job && !document.querySelector("#original-open").hidden);
    await open({ source_type: "upload", source_url: null, source_filename: "Something else.mp4" }, id);
  };
  await again();
  await page.waitFor(() => document.querySelector(".original-outline:not([hidden])"));
  await page.eval(async () => (await navigator.storage.getDirectory()).removeEntry("mine.mp4"));
  await again();
  await page.waitFor(() => document.querySelector(".original-ask"));
  assert.match(await text(".original-ask"), /Choose that video/, "it was deleted, so it is asked for again");
});

test("a file can be dropped there, too", async () => {
  await page.drop(".original-ask", [join(import.meta.dirname, "../../static/sample/ode-to-joy.mp4")]);
  await page.waitFor(() => document.querySelector(".original-stage video") && document.querySelector(".original-outline:not([hidden])"));
  assert.equal(await page.eval(() => document.querySelector("#original").classList.contains("dropping")), false);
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

test("a loop goes on in the background, where no pictures are drawn", async () => {
  await page.click('[data-sound="original"]');
  const furthest = await page.eval(async () => {
    const { player } = window.video2notes, draw = window.requestAnimationFrame, waiting = [];
    player.setLoop([12, 12.8]);
    player.seek(12);
    window.requestAnimationFrame = (fn) => waiting.push(fn);
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    let furthest = 0;
    for (let i = 0; i < 25; i++) { await new Promise((r) => setTimeout(r, 100)); furthest = Math.max(furthest, window.youtube.at); }
    delete document.hidden;
    window.requestAnimationFrame = draw;
    for (const fn of waiting) draw(fn);
    player.setLoop(null);
    return furthest;
  });
  assert.ok(furthest > 12.5 && furthest < 13.2, `the video got to ${furthest}`);
});

test("the hands are said to belong to the piano", async () => {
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

test("YouTube doesn't play on behind the music stand: the piano takes over until it is back", async () => {
  const cover = (covered) => page.eval((covered) => { Object.assign(window.video2notes.state, { covered, dirty: true }); }, covered);
  await cover(true);
  await page.waitFor(() => !document.querySelector("#original iframe"));
  assert.deepEqual(await page.eval(() => { const { player } = window.video2notes; return [player.playing, player.stalled, player.muted]; }), [true, false, false]);
  await cover(false);
  await page.waitFor(() => document.querySelector("#original iframe") && document.querySelector(".original-hear:not([hidden])"));
  together(await watch(1, TUBE), "back again");
  assert.equal(await page.eval(() => window.video2notes.player.muted), true, "and the original is heard again");
});

test("when YouTube can't be reached it can be tried again", async () => {
  await page.eval(() => { window.YT = { Player: class { constructor() { throw new Error("no connection"); } } }; });
  await open(LINK);
  await page.waitFor(() => document.querySelector(".original-ask"));
  assert.match(await text(".original-ask"), /couldn't be reached/);
  await page.eval(madeUpYouTube, 0);
  await page.eval(() => [...document.querySelectorAll(".original-ask button")].find((b) => b.textContent === "Try again").click());
  await page.waitFor(() => document.querySelector(".original-hear:not([hidden])"));
  const [high, corner] = await page.eval(() => {
    const [player, button, panel] = ["#original iframe", ".original-close", "#original"].map((s) => document.querySelector(s).getBoundingClientRect());
    return [player.height, panel.right - button.right];
  });
  assert.ok(high >= 200, `YouTube's player is ${high} pixels high`);
  assert.ok(corner < 24, `the close button is ${corner} pixels from the corner`);
});

test("nothing lies over YouTube's player, for a finger either", async () => {
  await page.size({ width: 375, height: 812, mobile: true });
  await page.waitFor(() => document.querySelector("#original iframe").clientWidth === 375);
  const [grip, free] = await page.eval(() => {
    const { bottom } = document.querySelector("#original iframe").getBoundingClientRect(), edge = document.querySelector(".original-edge");
    return [edge.getBoundingClientRect().top + parseFloat(getComputedStyle(edge, "::after").top) - 3 - bottom, edge.getBoundingClientRect().height];
  });
  assert.ok(grip > 0, `the grip begins ${grip} pixels below the player`);
  assert.ok(free >= 40, `the edge is ${free} pixels high`);
  await page.size({ width: 1280, height: 800 });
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
