// When the connection breaks in the middle of something: a phone is locked for
// a minute, a train goes through a tunnel. Nothing has to be done twice.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { launch } from "./chrome.mjs";
import { openGate } from "./gate.mjs";

const { BASE_URL } = process.env;
const PIECE = 8 * 1024 * 1024;
const folder = mkdtempSync(join(tmpdir(), "broken-")), video = join(folder, "Long.mp4");
let browser, gate, page;
before(async () => {
  // It begins like a video. That it isn't one turns out when all of it has arrived.
  writeFileSync(video, Buffer.concat([Buffer.from("\0\0\0\x18ftypmp42"), Buffer.alloc(2.5 * PIECE)]));
  browser = await launch();
  gate = await openGate(BASE_URL);
});
after(async () => { await browser.close(); await gate.close(); rmSync(folder, { recursive: true }); });
beforeEach(async () => {
  gate.awake(); gate.forget();
  page = await browser.page();
  await page.goto(gate.url);
  await page.waitFor(() => window.video2notes);
});
afterEach(async () => { await page.close(); });

const shown = (selector) => page.waitFor((s) => document.querySelector(s).getClientRects().length && document.querySelector(s).textContent.trim(), { args: [selector] });
const offsets = () => gate.took("PUT /api/uploads/").map((line) => Number(line.split("offset=")[1]));

test("an upload waits for the end of the tunnel and goes on from what has arrived", async () => {
  await page.upload("#file-input", [video]);
  gate.cut(`?offset=${PIECE}`, PIECE / 2);
  await page.click("#go");
  await shown("#work-waiting");
  assert.deepEqual(offsets(), [0, PIECE]);
  gate.forget();
  gate.awake();
  assert.match(await shown("#start-error"), /video/);
  const [next] = offsets();
  assert.ok(next > PIECE && next < 2 * PIECE, `half of a piece isn't sent again: ${next}`);
  assert.equal(gate.took("POST /api/uploads").length, 0);
});

/** Send a small file with the page's own function; resolves to how much of it the server has in the end. */
async function send(more = {}) {
  return page.eval(async (address, options) => {
    const { uploadFile } = await import(address);
    const id = await uploadFile(new File([new Uint8Array(100000)], "Short.mp4"), () => {}, undefined, options);
    return (await (await fetch(`/api/uploads/${id}`)).json()).received;
  }, await page.module("api.js"), more);
}

test("a connection that dies without a word is given up for a new one", async () => {
  gate.sleep(Infinity, { of: (path) => path.includes("?offset=") });
  const done = send({ patience: 300 });
  await gate.took.soon("?offset=", 2);
  gate.awake();
  assert.equal(await done, 100000);
});

test("a server that was started anew in the meantime gets the video again", async () => {
  gate.fail(400, 1, { of: (path) => path.includes("?offset="), says: { error_type: "upload_gone", error: "It is gone." } });
  assert.equal(await send(), 100000);
  assert.equal(gate.took("POST /api/uploads").length, 2);
});

test("a file that was moved away since it was chosen isn't taken for a broken connection", async () => {
  const moved = join(folder, "Moved.mp4");
  writeFileSync(moved, "\0\0\0\x18ftypmp42");
  await page.upload("#file-input", [moved]);
  rmSync(moved);
  await page.click("#go");
  assert.match(await shown("#start-error"), /^This file can't be read any more/);
  await gate.took.soon("DELETE /api/uploads/");
});

test("an upload that is called off leaves nothing on the server", async () => {
  await page.upload("#file-input", [video]);
  gate.sleep(Infinity, { of: (path) => path.includes(`?offset=${PIECE}`) });
  await page.click("#go");
  await gate.took.soon(`?offset=${PIECE}`);
  await page.click("#cancel");
  const [line] = await gate.took.soon("DELETE /api/uploads/");
  gate.awake();
  const gone = await page.waitFor(async (path) => {
    const answer = await (await fetch(path)).json();
    return answer.error_type;
  }, { args: [line.split(" ")[1]] });
  assert.equal(gone, "upload_gone");
  assert.equal(await page.eval(() => document.querySelector("#start-error").hidden), true);
  // Also when that is pressed between two pieces.
  gate.forget();
  assert.equal(await page.eval(async (address, size) => {
    const { uploadFile } = await import(address);
    const calling = new AbortController();
    const parts = (f) => { if (f >= 0.5) calling.abort(); };
    return uploadFile(new File([new Uint8Array(size)], "Long.mp4"), parts, calling.signal).catch((err) => err.name);
  }, await page.module("api.js"), 2 * PIECE), "AbortError");
  assert.ok(offsets().length <= 2);
});

test("a transcription survives a server that is busy, one that forgets, a tunnel, a reload and a late cancel", async () => {
  const slow = { timeout: 120000 };
  const scene = (name) => page.waitFor((n) => document.querySelector("#app").dataset.scene === n, { args: [name], ...slow });
  const asked = () => gate.took("POST /api/process").length;
  await page.upload("#file-input", [join(import.meta.dirname, "../../static/sample/ode-to-joy.mp4")]);
  await page.click("#go");
  await scene("align");
  // Only the beginning of the video, and a key more on the left.
  await page.eval(() => {
    document.querySelector("#align-scrub").value = "8";
    document.querySelector("#align-scrub").dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.click("#align-to");
  await page.click("[data-align-key='low:1']");
  const settings = () => page.eval(() => [document.querySelector("#align-part").textContent, document.querySelector("#align-low").value].join(", from "));
  const mine = await settings();

  // Whatever goes wrong, all that stays as it is.
  const busy = { error_type: "busy", error: "The server is busy. Please try again in a minute." };
  for (const says of [[busy], [{ error_type: "upload_gone", error: "It is gone." }, { ...busy, error: "And now it is busy." }]]) {
    gate.fail(400, says.length, { of: (path) => path === "/api/process", says: [...says] });
    await page.click("#align-go");
    await page.waitFor((text) => document.querySelector("#align-status").innerText === text, { args: [says.at(-1).error], ...slow });
    assert.equal(await settings(), mine);
    assert.equal(await page.eval(() => document.querySelector("#align-title").textContent), "Check the keyboard");
  }
  assert.equal(gate.took("POST /api/uploads").length, 2, "the one that was forgotten was sent again");

  // Pressed too soon after the last time: the page waits by itself. Then the connection breaks.
  gate.forget();
  gate.fail(429, 1, { of: (path) => path === "/api/process", says: { error_type: "rate_limited", error: "Give it 1 more second.", wait: 1 } });
  await page.click("#align-go");
  assert.equal((await gate.took.soon("POST /api/process", 2)).length, 2);
  gate.away();
  await shown("#work-waiting");
  gate.forget();                                       // (Chrome may have tried once more by itself)
  gate.awake();
  await gate.took.soon("POST /api/process");
  // Then the phone puts the page away. It comes back to the same work.
  const work = await page.eval(() => sessionStorage.getItem("video2notes.work"));
  await page.reload();
  await scene("studio");
  assert.equal(await page.eval(() => document.querySelector("#song-title").textContent), "ode-to-joy");
  assert.deepEqual([asked(), gate.took("POST /api/uploads").length], [2, 0]);
  assert.equal(await page.eval(() => sessionStorage.getItem("video2notes.work")), null, "it is over, and doesn't come back a second time");
  // Somebody cancels in the moment in which it is finished, before the page has heard of that.
  gate.sleep(Infinity, { of: (path) => path === "/api/process" });
  const song = await page.eval((order) => {
    const id = location.hash.slice(1);
    history.replaceState(null, "", "/");
    sessionStorage.setItem("video2notes.work", order);
    return id;
  }, work);
  await page.reload();
  await shown("#work-title");
  gate.forget();
  await page.click("#cancel");
  assert.match(await shown("#start-error"), /^The song was finished already/);
  await gate.took.soon("GET /api/jobs");                // so that it is in the list
  await page.eval((id) => fetch(`/api/jobs/${id}`, { method: "DELETE" }), song);
});

test("a video that the server didn't keep is missed at the alignment, and brought back by Transcribe", async () => {
  const slow = { timeout: 120000 }, busy = { error_type: "busy", error: "The server is busy. Please try again in a minute." };
  const says = (part) => page.waitFor((part) => document.querySelector("#align-status").textContent.includes(part), { args: [part], ...slow });
  const lost = async () => {
    const [last] = gate.took("PUT /api/uploads/").slice(-1);
    await fetch(`${BASE_URL}${last.split(" ")[1].split("?")[0]}`, { method: "DELETE" });
  };
  await page.upload("#file-input", [join(import.meta.dirname, "../../static/sample/ode-to-joy.mp4")]);
  await page.click("#go");
  await page.waitFor(() => document.querySelector("#app").dataset.scene === "align", slow);
  await lost();
  await page.eval(() => {
    document.querySelector("#align-scrub").value = "8";
    document.querySelector("#align-scrub").dispatchEvent(new Event("input", { bubbles: true }));
  });
  await says("isn't on the server any more. “Transcribe” brings it back");
  await page.click("[data-align-key='low:1']");
  await says("fits");
  await page.click("#align-find");
  await says("isn't on the server any more. “Transcribe” brings it back");

  // It does, and then the picture is the one that was asked for.
  gate.forget();
  let asked = 0;
  gate.fail(400, 1, { of: (path) => path === "/api/process" && ++asked === 2, says: busy });
  await page.click("#align-go");
  await says(busy.error);
  assert.equal(gate.took("POST /api/uploads").length, 1);
  await gate.took.soon("/frame?t=8.00");
  await page.click("#align-back");
});

test("a page that was put away comes back to its work, which may be called off or gone by now", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const back = async () => {
    await page.eval((upload_id) => sessionStorage.setItem("video2notes.work", JSON.stringify({ order: { work_id: upload_id, upload_id } })), id);
    await page.reload();
  };
  gate.sleep(20000, { of: (path) => path === "/api/process" });
  await back();
  await shown("#work-title");
  await page.click("#cancel");
  await gate.took.soon(`DELETE /api/uploads/${id}`);
  await page.reload();
  await page.waitFor(() => window.video2notes);
  assert.equal(await page.eval(() => document.querySelector("#app").dataset.scene), "idle", "it doesn't come back a second time");
  gate.awake();
  await back();
  assert.match(await shown("#start-error"), /isn't on the server any more|is no longer/);
});
