// The Worker in front of the app: what it passes on, and what it answers itself.
// Node knows the same Request, Response and fetch as Cloudflare does.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";
import edge from "../../edge/worker.mjs";

let app, asked, answer, env;             // the app behind it, what it was asked, how it answers
before(async () => {
  app = http.createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    asked.push({ line: `${request.method} ${request.url}`, headers: request.headers, body: Buffer.concat(parts) });
    await answer(response);
  });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  env = { ORIGIN: `http://127.0.0.1:${app.address().port}` };
});
after(() => { app.closeAllConnections(); app.close(); });
beforeEach(() => { asked = []; answer = (response) => response.end("{}"); });

const visit = (path, { headers = {}, ...options } = {}) =>
  edge.fetch(new Request(`https://video2notes.app${path}`, { ...options, headers: { "CF-Connecting-IP": "203.0.113.9", ...headers } }), env);

test("a request goes on as it is", async () => {
  answer = (response) => response.writeHead(201, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Its-Own": "yes" }).end('{"ok":true}');
  const got = await visit("/api/jobs/1?part=a%20b&x=1", { method: "PATCH", body: '{"title":"New"}',
    headers: { Authorization: "Bearer token", "Content-Type": "application/json" } });
  assert.equal(got.status, 201);
  assert.equal(got.headers.get("X-Its-Own"), "yes");
  assert.equal(got.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await got.json(), { ok: true });
  const [{ line, headers, body }] = asked;
  assert.equal(line, "PATCH /api/jobs/1?part=a%20b&x=1");
  assert.equal(headers.authorization, "Bearer token");
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers.host, env.ORIGIN.slice("http://".length), "Google finds the app by its own name");
  assert.equal(body.toString(), '{"title":"New"}');
});

test("the visitor's address is the one Cloudflare sees", async () => {
  await visit("/api/config", { headers: { "X-Forwarded-For": "198.51.100.1" } });
  assert.equal(asked[0].headers["x-forwarded-for"], "203.0.113.9");
});

test("a piece of an upload arrives whole", async () => {
  const piece = Buffer.alloc(8 * 1024 * 1024, "notes ");
  const got = await visit("/api/uploads/1?offset=0", { method: "PUT", body: piece, headers: { "Content-Type": "application/octet-stream" } });
  assert.equal(got.status, 200);
  assert.ok(asked[0].body.equals(piece));
});

test("progress comes through while the work is still going on", async () => {
  let finish;
  const finished = new Promise((r) => { finish = r; });
  answer = async (response) => {
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.write('{"event":"started"}\n');
    await finished;
    response.end('{"event":"done"}\n');
  };
  const got = await visit("/api/process", { method: "POST", body: "{}" });
  const reader = got.body.getReader(), read = async () => new TextDecoder().decode((await reader.read()).value);
  assert.equal(await read(), '{"event":"started"}\n');
  finish();
  assert.equal(await read(), '{"event":"done"}\n');
});

test("when somebody leaves, the app hears about it and can stop working", async () => {
  let left;
  const gone = new Promise((r) => { left = r; });
  answer = (response) => { response.write("{}\n"); response.on("close", left); return gone; };
  const got = await visit("/api/process", { method: "POST", body: "{}" });
  await got.body.cancel();
  await gone;
});

test("errors and detours of the app are handed over, not followed or hidden", async () => {
  answer = (response) => response.writeHead(302, { Location: "/elsewhere" }).end();
  assert.equal((await visit("/api/jobs")).status, 302);
  answer = (response) => response.writeHead(429, { "Content-Type": "text/html" }).end("Rate exceeded.");
  assert.equal((await visit("/api/jobs")).status, 429);
  assert.equal(asked.length, 2);
});

test("without the app there is an answer that the page takes for a reason to try again", async () => {
  const got = await edge.fetch(new Request("https://video2notes.app/api/jobs"), { ORIGIN: "http://127.0.0.1:1" });
  assert.equal(got.status, 502);
  assert.equal(got.headers.get("Cache-Control"), "no-store");
  const { notOurs } = await import("../../static/js/server.js");
  assert.ok(notOurs(got));
});

test("Google can go on renewing its certificate for the domain", async (t) => {
  const real = t.mock.method(globalThis, "fetch", async () => new Response("the answer"));
  const request = new Request("http://video2notes.app/.well-known/acme-challenge/token");
  assert.equal(await (await edge.fetch(request, env)).text(), "the answer");
  assert.deepEqual(real.mock.calls.map((call) => call.arguments), [[request]], "unchanged, so it goes to where the domain points");
});

test("everything else doesn't exist, and doesn't wake the app up", async () => {
  for (const path of ["/wp-login.php", "/api", "/apis/x", "/static/0123456789/js/main.js", "//api/jobs", "/x/../api"]) {
    const got = await visit(path);
    assert.equal(got.status, 404, path);
  }
  assert.deepEqual(asked, []);
});

test("its configuration can be read, and sends to the app what belongs to the app", async () => {
  const text = await readFile(new URL("../../edge/wrangler.jsonc", import.meta.url), "utf8");
  const { main, assets, vars } = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "").replace(/,(?=\s*[}\]])/g, ""));
  assert.equal(main, "worker.mjs");
  assert.deepEqual(assets, { directory: "dist", run_worker_first: ["/api/*"] });
  assert.match(vars.ORIGIN, /^https:\/\/[^/]+\.run\.app$/);
});
