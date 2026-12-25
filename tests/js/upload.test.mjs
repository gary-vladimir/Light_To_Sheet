// Sending a video in pieces, with a server and a file that are made up. How it gets
// through a bad connection is tried in a browser (tests/browser/broken.test.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadFile } from "../../static/js/api.js";

test("a file that is gone is noticed before its next piece", async () => {
  const sent = [], dropped = [];
  let gone = false;
  globalThis.fetch = async (path, { method } = {}) => {
    if (method === "DELETE") dropped.push(path);
    return Object.defineProperty(Response.json({ upload_id: "7", chunk_bytes: 4 }), "url", { value: `https://example.org${path}` });
  };
  globalThis.XMLHttpRequest = class {                  // as in Safari: without the file nothing is sent, and nothing is heard of it
    upload = {};
    open(method, path) { this.path = path; }
    setRequestHeader() {}
    abort() {}
    send() {
      sent.push(this.path);
      if (gone) return;
      gone = true;                                     // from now on
      Object.assign(this, { status: 200, responseText: '{"received": 4}' });
      this.onload();
      this.onloadend();
    }
  };
  const file = { name: "Long.mp4", size: 12, slice: () => ({ arrayBuffer: async () => { if (gone) throw new DOMException("It is gone.", "NotFoundError"); } }) };
  await assert.rejects(uploadFile(file, () => {}), (error) => /can't be read any more/.test(error.message) && /Choose it once more/.test(error.detail));
  assert.deepEqual(sent, ["/api/uploads/7?offset=0"]);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(dropped, ["/api/uploads/7"], "and the server needn't keep what it has");
});
