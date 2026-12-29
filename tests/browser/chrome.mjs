// Drives a real Chrome through its DevTools protocol, with nothing to install:
// Node (22 or later) brings the WebSocket client, the machine brings Chrome.
//
//   const browser = await launch();
//   const page = await browser.page({ width: 1280, height: 800 });
//   await page.goto(`${BASE}/#${SONG}`);
//   await page.waitFor(() => document.querySelector("#scene-studio:not([hidden])"));
//   await page.click("#play");
//   await page.shot("studio.png");
//   await browser.close();
//
// Targets are CSS selectors or points ({x, y} in CSS pixels). Whatever goes
// wrong on the page (exceptions, console errors, failed requests) is collected
// in page.problems.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Where Chrome is on this machine, or null. The CHROME variable overrules the search. */
export function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const known = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium"];
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];
  for (const folder of (process.env.PATH || "").split(delimiter)) known.push(...names.map((n) => join(folder, n)));
  return known.find((path) => existsSync(path)) || null;
}

/** Start a headless Chrome with an empty profile of its own. */
export async function launch({ args = [] } = {}) {
  const path = findChrome();
  if (!path) throw new Error("No Chrome found. Set CHROME to its path.");
  const profile = mkdtempSync(join(tmpdir(), "v2n-chrome-"));
  const child = spawn(path, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--force-color-profile=srgb",
    ...(process.env.CI ? ["--no-sandbox"] : []), ...args, "about:blank",
  ], { stdio: "ignore" });
  // A test that is stopped halfway takes its Chrome along.
  const tidy = () => {
    child.kill("SIGKILL");
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* the system tidies up */ }
  };
  const stopped = () => process.exit(1), signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  process.once("exit", tidy);
  for (const signal of signals) process.once(signal, stopped);

  const portFile = join(profile, "DevToolsActivePort");
  let address = null;
  for (let i = 0; i < 400 && !address; i++) {
    await sleep(50);
    if (child.exitCode !== null) throw new Error(`Chrome stopped at once (exit code ${child.exitCode}).`);
    const lines = existsSync(portFile) ? readFileSync(portFile, "utf8").split("\n") : [];
    if (lines.length >= 2 && lines[1]) address = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
  }
  if (!address) { child.kill(); throw new Error("Chrome did not open its control port."); }

  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("No connection to Chrome.")); });
  const waiting = new Map(), listeners = new Map();        // answers by id, events by session
  let next = 1;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const { resolve, reject, method } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`)); else resolve(message.result);
    } else {
      listeners.get(message.sessionId || "")?.(message.method, message.params);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject, method });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });

  return {
    async page(size = {}) {
      const { targetId } = await send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      const page = new Page((method, params) => send(method, params, sessionId), targetId);
      listeners.set(sessionId, (method, params) => page._event(method, params));
      await page._start(size);
      return page;
    },
    async close() {
      const gone = new Promise((r) => child.once("exit", r));
      try { await Promise.race([send("Browser.close"), sleep(2000)]); } catch { /* already gone */ }
      await Promise.race([gone, sleep(3000)]);
      try { socket.close(); } catch { /* closed */ }
      process.off("exit", tidy);
      for (const signal of signals) process.off(signal, stopped);
      tidy();
    },
  };
}

const KEYS = {
  Enter: [13, "\r"], Escape: [27], Tab: [9], Backspace: [8], Delete: [46], " ": [32, " ", "Space"],
  ArrowLeft: [37], ArrowUp: [38], ArrowRight: [39], ArrowDown: [40], Home: [36], End: [35], PageUp: [33], PageDown: [34],
};

export class Page {
  constructor(cdp, targetId) {
    this.cdp = cdp;                  // send any DevTools command: page.cdp("Page.reload")
    this.targetId = targetId;
    this.problems = [];
    this._hooks = [];
    this._requests = new Map();
    this._mouse = { x: 0, y: 0 };
  }

  async _start(size) {
    await Promise.all([this.cdp("Page.enable"), this.cdp("Runtime.enable"), this.cdp("Network.enable"), this.cdp("Log.enable")]);
    await this.size({ width: 1280, height: 800, ...size });
  }

  _event(method, params) {
    if (method === "Runtime.exceptionThrown") {
      const { exception, text } = params.exceptionDetails;
      this.problems.push(`exception: ${(exception && exception.description) || text}`);
    } else if (method === "Runtime.consoleAPICalled" && params.type === "error") {
      this.problems.push(`console: ${params.args.map((a) => a.value ?? a.description).join(" ")}`);
    } else if (method === "Network.requestWillBeSent") {
      this._requests.set(params.requestId, params.request.url);
    } else if (method === "Network.loadingFailed" && !params.canceled) {
      this.problems.push(`request: ${this._requests.get(params.requestId)} ${params.errorText}`);
    } else if (method === "Network.responseReceived" && params.response.status >= 400) {
      this.problems.push(`request: ${params.response.url} answered ${params.response.status}`);
    } else if (method === "Page.javascriptDialogOpening") {
      this.dialogs = [...(this.dialogs || []), params.message];
      this.cdp("Page.handleJavaScriptDialog", { accept: this.acceptDialogs !== false }).catch(() => {});
    }
    for (const hook of [...this._hooks]) hook(method, params);
  }

  /** Resolves with the parameters of the next event of this name (that passes the test). */
  next(name, test = () => true, timeout = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { done(); reject(new Error(`No ${name} within ${timeout} ms.`)); }, timeout);
      const hook = (method, params) => { if (method === name && test(params)) { done(); resolve(params); } };
      const done = () => { clearTimeout(timer); this._hooks.splice(this._hooks.indexOf(hook), 1); };
      this._hooks.push(hook);
    });
  }

  async goto(url) {
    // Only the part after the # changed: the page stays, and no load event comes.
    const here = await this.eval(() => location.href.split("#")[0]);
    if (url.split("#")[0] === here && url.includes("#")) { await this.eval((u) => { location.href = u; }, url); return; }
    const loaded = this.next("Page.loadEventFired");
    const { errorText } = await this.cdp("Page.navigate", { url });
    if (errorText) { loaded.catch(() => {}); throw new Error(`${url}: ${errorText}`); }
    await loaded;
  }

  async reload() {
    const loaded = this.next("Page.loadEventFired");
    await this.cdp("Page.reload");
    await loaded;
  }

  /** Run something before any script of the pages opened from now on (to stand in for hardware, say). */
  before(fn, ...args) {
    return this.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(${fn})(...${JSON.stringify(args)})` });
  }

  /** Run a function (or an expression) in the page and bring back its result. */
  async eval(fn, ...args) {
    const expression = typeof fn === "function" ? `(${fn})(...${JSON.stringify(args)})` : String(fn);
    const { result, exceptionDetails } = await this.cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }

  /** The address of one of the page's own modules, to import() in eval: another address would load a second copy. */
  module(name) {
    return this.eval((n) => new URL(n, document.querySelector("script[type=module][src]").src).href, name);
  }

  /** Wait until something in the page is true; resolves with it. */
  async waitFor(fn, { timeout = 15000, every = 50, args = [] } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await this.eval(fn, ...args);
      if (value) return value;
      if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain for ${String(fn).slice(0, 160)}`);
      await sleep(every);
    }
  }

  sleep(ms) { return sleep(ms); }

  /** The window: { width, height, dpr, mobile }. mobile also makes it a touch screen. */
  async size({ width, height, dpr = 1, mobile = false }) {
    await this.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile });
    await this.cdp("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 });
    // Until the page has arranged itself anew: whatever is measured before may be somewhere else when it is clicked.
    await this.eval(() => new Promise((done) => {
      requestAnimationFrame(() => requestAnimationFrame(done));
      setTimeout(done, 1000);
    }));
  }

  /** { print: true } shows the page as it prints; { reducedMotion: true } asks for calm. */
  media({ print = false, reducedMotion = false } = {}) {
    return this.cdp("Emulation.setEmulatedMedia", { media: print ? "print" : "", features: [
      { name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "" }] });
  }

  /** { offline: true }, or a slow line: { latency: 400 } (ms before every answer). */
  network({ offline = false, latency = 0 } = {}) {
    return this.cdp("Network.emulateNetworkConditions", { offline, latency, downloadThroughput: -1, uploadThroughput: -1 });
  }

  /** The rectangle of an element: { x, y, w, h }, or null when it is not displayed. */
  box(selector) {
    return this.eval((s) => {
      const el = document.querySelector(s);
      if (!el) throw new Error(`Nothing matches ${s}`);
      const r = el.getBoundingClientRect();
      return r.width && r.height ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
    }, selector);
  }

  async _point(target) {
    if (typeof target !== "string") return target;
    await this.eval((s) => document.querySelector(s)?.scrollIntoView({ block: "nearest", inline: "nearest" }), target);
    const box = await this.box(target);
    if (!box) throw new Error(`${target} is not visible`);
    return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  }

  _mouseEvent(type, point, more = {}) {
    this._mouse = point;
    return this.cdp("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...more });
  }

  async move(target) { await this._mouseEvent("mouseMoved", await this._point(target)); }

  async click(target, { count = 1, ...keys } = {}) {
    const point = await this._point(target);
    const more = { button: "left", clickCount: count, modifiers: modifiers(keys) };
    await this._mouseEvent("mouseMoved", point);
    await this._mouseEvent("mousePressed", point, { ...more, buttons: 1 });
    await this._mouseEvent("mouseReleased", point, more);
  }

  /** Press at one point, move to the other, let go. */
  async drag(from, to, { steps = 10, ...keys } = {}) {
    const a = await this._point(from), b = await this._point(to), held = { button: "left", modifiers: modifiers(keys) };
    await this._mouseEvent("mouseMoved", a);
    await this._mouseEvent("mousePressed", a, { ...held, buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      await this._mouseEvent("mouseMoved", { x: a.x + (b.x - a.x) * i / steps, y: a.y + (b.y - a.y) * i / steps }, { ...held, buttons: 1 });
    }
    await this._mouseEvent("mouseReleased", b, { ...held, clickCount: 1 });
  }

  async wheel(target, deltaX, deltaY) { await this._mouseEvent("mouseWheel", await this._point(target), { deltaX, deltaY }); }

  async tap(target, { hold = 0 } = {}) {
    const point = await this._point(target);
    await this.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    if (hold) await sleep(hold);
    await this.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  /** One finger, from here to there. */
  async swipe(from, to, { steps = 10 } = {}) {
    const a = await this._point(from), b = await this._point(to);
    await this.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [a] });
    for (let i = 1; i <= steps; i++) {
      await this.cdp("Input.dispatchTouchEvent", { type: "touchMove",
        touchPoints: [{ x: a.x + (b.x - a.x) * i / steps, y: a.y + (b.y - a.y) * i / steps }] });
      await sleep(12);
    }
    await this.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  /** One key: page.key("ArrowLeft"), page.key("z", { meta: true }). */
  async key(key, keys = {}) {
    const [code, special, name] = KEYS[key] || [key.toUpperCase().charCodeAt(0)];
    const bits = modifiers(keys);
    const text = KEYS[key] ? special : bits & ~8 ? undefined : key;       // a shortcut types nothing
    const event = { key, code: name || (KEYS[key] ? key : /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : ""),
      windowsVirtualKeyCode: code, modifiers: bits };
    await this.cdp("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", text, ...event });
    await this.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  }

  type(text) { return this.cdp("Input.insertText", { text }); }

  /** Put files into a file input. */
  async upload(selector, files) {
    const { root } = await this.cdp("DOM.getDocument");
    const { nodeId } = await this.cdp("DOM.querySelector", { nodeId: root.nodeId, selector });
    await this.cdp("DOM.setFileInputFiles", { nodeId, files });
  }

  /** Drag files from another window onto something, and let them go there. */
  async drop(target, files) {
    const point = await this._point(target), data = { items: [], files, dragOperationsMask: 1 };
    for (const type of ["dragEnter", "dragOver", "drop"]) await this.cdp("Input.dispatchDragEvent", { type, ...point, data });
  }

  /** A PNG of the window, or of one element or area of it ({ of: selector } or { clip: { x, y, w, h } }). */
  async shot(path, { of, clip, scale = 1 } = {}) {
    const area = of ? await this.box(of) : clip;
    const { data } = await this.cdp("Page.captureScreenshot", { format: "png",
      ...(area ? { clip: { x: area.x, y: area.y, width: area.w, height: area.h, scale } } : {}) });
    const image = Buffer.from(data, "base64");
    if (path) writeFileSync(path, image);
    return image;
  }

  /** The page as it comes out of the printer (fires the page's own print events). */
  async pdf(path) {
    const { data } = await this.cdp("Page.printToPDF", { preferCSSPageSize: true, printBackground: true });
    writeFileSync(path, Buffer.from(data, "base64"));
  }

  close() { return this.cdp("Target.closeTarget", { targetId: this.targetId }).catch(() => {}); }
}

const modifiers = ({ alt, ctrl, meta, shift } = {}) => (alt ? 1 : 0) | (ctrl ? 2 : 0) | (meta ? 4 : 0) | (shift ? 8 : 0);

/** Open a song in the studio and wait until its score is engraved. */
export async function openSong(page, base, id, { score = true } = {}) {
  await page.goto(`${base}/#${id}`);
  await page.waitFor(() => document.querySelector("#scene-studio:not([hidden])") && document.querySelector("#song-title").textContent);
  if (score) {
    await page.waitFor(() => document.querySelector("#osmd svg") && document.querySelector("#paper-status").hidden, { timeout: 40000 });
    await page.sleep(80);
  }
}

/** Wait for a drawing of the score that is as wide as the paper is now. */
export const engraved = (page) => page.waitFor(() => {
  const { drawing } = window.video2notes.sheet, spare = drawing && document.querySelector("#osmd").clientWidth - drawing.width;
  return drawing && spare >= 0 && spare < 12 && document.querySelector("#paper-status").hidden;
}, { timeout: 40000 });
