// Keeping the screen on: asked for, asked for again, and given back.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { keepAwake } from "../../static/js/awake.js";

let locks, answer;
const turn = () => new Promise((r) => setTimeout(r));
const set = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true });

beforeEach(() => {
  locks = [];
  answer = async () => {
    const lock = { on: true, release: async () => { lock.on = false; } };
    locks.push(lock);
    return lock;
  };
  set("navigator", { wakeLock: { request: (what) => { assert.equal(what, "screen"); return answer(); } } });
  set("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
});
const look = (state) => { document.visibilityState = state; document.dispatchEvent(new Event("visibilitychange")); };

test("the screen stays on until it is no longer needed", async () => {
  const stop = keepAwake();
  await turn();
  assert.deepEqual(locks.map((l) => l.on), [true]);
  stop();
  assert.deepEqual(locks.map((l) => l.on), [false]);
});

test("back from another page it asks once more, afterwards never again", async () => {
  const stop = keepAwake();
  await turn();
  locks[0].on = false;                            // what the system does when the page is out of sight
  look("hidden");
  look("visible");
  await turn();
  assert.deepEqual(locks.map((l) => l.on), [false, true]);
  stop();
  look("visible");
  await turn();
  assert.deepEqual(locks.map((l) => l.on), [false, false]);
});

test("a late answer is given back at once", async () => {
  const stop = keepAwake();
  stop();
  await turn();
  assert.deepEqual(locks.map((l) => l.on), [false]);
});

test("refused because nobody has clicked yet, as in Safari, it asks again with the next click", async () => {
  const grant = answer, click = async () => { document.dispatchEvent(new Event("click")); await turn(); };
  answer = async () => { throw new Error("NotAllowedError"); };
  const stop = keepAwake(), other = keepAwake();
  await turn();
  other();
  answer = grant;
  await click();
  assert.deepEqual(locks.map((l) => l.on), [true], "but not for what is over");
  await click();
  assert.equal(locks.length, 1, "one is enough");
  stop();
  assert.deepEqual(locks.map((l) => l.on), [false]);
});

test("a browser that can't or won't is left alone", async () => {
  answer = async () => { throw new Error("NotAllowedError"); };
  keepAwake()();
  await turn();
  set("navigator", {});
  keepAwake()();
});
