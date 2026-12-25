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
