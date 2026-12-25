// A stand-in for what is between the page and the app in production: a platform
// that lets the app sleep, wakes it up on the first request, and now and then
// answers in its place. It also passes for a server with another version of the
// page on it.
//
//   const gate = await openGate(BASE_URL);
//   await page.goto(gate.url);
//   gate.sleep(7000);                  // the next request wakes the app up; all wait until it is there
//   gate.sleep();                      // the same, until gate.awake()
//   gate.fail(503, 4);                 // the next four requests are answered by the platform
//   gate.fail(503, 4, { says: {…} });  // … or by the app, whose errors are JSON (a list: one after the other)
//   gate.away();                       // no connection at all
//   gate.cut("/api/process", 2000);    // … from the moment on that this many bytes of a request have passed
//   gate.awake();                      // back to normal
//   gate.deploy("aaaaaaaaaa");         // from now on the page is served as this version
//   gate.took("/api/");                // the requests that got here, "GET /api/config"
//   await gate.took.soon("/api/", 2);  // the same, once there are two
//
// With gate.settings.worker = "" it is a server from before there was a service worker.
//
// Every module says which version it came with: in the page, `editions` lists
// "aaaaaaaaaa js/main.js" and so on.

import http from "node:http";

const PLATFORM = (status) => `<html><head><title>${status}</title></head><body><h1>Error: Server Error</h1></body></html>`;

export async function openGate(target) {
  const app = new URL(target);
  const inner = (await (await fetch(target)).text()).match(/\/static\/([0-9a-f]{10})\//)[1];
  const log = [];
  let version = inner;
  let asleep = 0, wakes = null, wake = () => {};   // how long waking up takes; the promise of it; ends it
  let failures = 0, status = 503, words = null, gone = false;
  let only = () => true;                           // which requests all this applies to
  let cut = null;                                  // the request in whose middle the connection breaks: { part, bytes }
  const settings = {};                             // written over those in the page

  const server = http.createServer(async (request, answer) => {
    const path = request.url;
    log.push(`${request.method} ${path}`);
    if (only(path)) {
      if (gone) { request.socket.destroy(); return; }
      if (asleep) {
        wakes ||= new Promise((there) => {
          const timer = asleep < Infinity ? setTimeout(() => wake(), asleep) : 0;
          wake = () => { clearTimeout(timer); asleep = 0; wakes = null; wake = () => {}; there(); };
        });
        await wakes;
      }
      if (failures > 0) {
        failures--;
        const now = Array.isArray(words) ? words.shift() : words;
        answer.writeHead(status, { "Content-Type": now ? "application/json" : "text/html; charset=UTF-8" });
        answer.end(now ? JSON.stringify(now) : PLATFORM(status));
        return;
      }
    }
    if (request.destroyed) return;                 // nobody is waiting for this any more
    let breaks = Infinity;
    if (cut && path.includes(cut.part)) { breaks = cut.bytes; cut = null; }
    const passing = (part) => { if ((breaks -= part.length) <= 0) away(); };
    if (settings.worker === "" && (path === "/" || path === "/sw.js")) {
      if (path === "/") answer.writeHead(200, { "Content-Type": "text/html" }).end("<title>The page of yesterday</title>");
      else answer.writeHead(404, { "Content-Type": "text/html" }).end("<title>404 Not Found</title>");
      return;
    }
    const [, asked, file] = path.match(/^\/static\/([0-9a-f]{10})\/(.*)$/) || [];
    if (asked && asked !== version) {
      answer.writeHead(404, { "Cache-Control": "no-store" }).end("This version is gone.");
      return;
    }
    // The switched-off service worker comes in place of the real one, as in src/page.py.
    const inside = asked ? `/static/${inner}/${file}` : path === "/sw.js" && settings.worker === "off" ? "/static/sw-off.js" : path;
    const headers = { ...request.headers, host: app.host };
    delete headers["accept-encoding"];             // texts are looked into below
    delete headers["if-none-match"];
    const onward = http.request({ host: app.hostname, port: app.port, method: request.method, headers, path: inside }, (back) => {
      const kind = back.headers["content-type"] || "";
      const own = path.startsWith("/static/") || path === "/sw.js" || path === "/" || path.startsWith("/?");
      const kept = { ...back.headers };
      if (asked) kept["cache-control"] = "public, max-age=31536000, immutable";   // as in production
      if (!own || !/text|json/.test(kind) || back.statusCode !== 200) {
        answer.writeHead(back.statusCode, kept);
        back.on("data", passing).pipe(answer);
        return;
      }
      const parts = [];
      back.on("data", (part) => parts.push(part)).on("end", () => {
        let text = Buffer.concat(parts).toString().replaceAll(inner, version);
        if (asked && kind.includes("javascript")) text = `(globalThis.editions ||= []).push("${version} ${file}");\n${text}`;
        if (kind.includes("html")) {
          text = text.replace(/https:\/\/fonts\.g[^"]*/g, "data:text/css,");      // these tests get by without the internet
          text = text.replace(/id="settings">(\{.*?\})</, (_, told) => `id="settings">${JSON.stringify({ ...JSON.parse(told), ...settings })}<`);
        }
        kept["content-length"] = Buffer.byteLength(text);
        delete kept.etag;
        answer.writeHead(200, kept).end(text);
      });
    });
    onward.on("error", () => request.socket.destroy());
    answer.on("close", () => onward.destroy());
    request.on("data", passing).pipe(onward);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  const took = (part = "") => log.filter((line) => line.includes(part));
  took.soon = async (part, number = 1) => {
    for (let i = 0; i < 200 && took(part).length < number; i++) await new Promise((r) => setTimeout(r, 50));
    return took(part);
  };

  const calm = () => { wake(); asleep = 0; failures = 0; gone = false; cut = null; only = () => true; };
  const away = ({ of = () => true } = {}) => { calm(); gone = true; only = of; server.closeAllConnections(); };
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    settings,
    sleep(ms = Infinity, { of = () => true } = {}) { calm(); asleep = ms; only = of; },
    fail(code, times = Infinity, { of = () => true, says = null } = {}) { calm(); status = code; words = says; failures = times; only = of; },
    away,
    cut(part, bytes) { calm(); cut = { part, bytes }; },
    awake: calm,
    deploy(next) { version = next; },
    get version() { return version; },
    took,
    forget() { log.length = 0; },
    async close() { server.closeAllConnections(); await new Promise((r) => server.close(r)); },
  };
}
