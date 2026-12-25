// MIDI keyboards: what their messages mean, and keyboards that come and go.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { listen, read } from "../../static/js/midi.js";

test("messages, whatever channel they come on", () => {
  assert.deepEqual(read([0x90, 60, 80]), { down: 60, strength: 1 });
  assert.deepEqual(read([0x95, 60, 40]), { down: 60, strength: 0.5 });
  assert.deepEqual(read([0x80, 60, 64]), { up: 60 });
  assert.deepEqual(read([0x90, 60, 0]), { up: 60 });
  assert.deepEqual([read([0xb0, 64, 127]), read([0xb0, 64, 10])], [{ pedal: true }, { pedal: false }]);
  assert.deepEqual(read([0xb0, 123, 0]), { quiet: true });
  assert.deepEqual([[0xfe], [0xf8], [0xb0, 1, 60], [0xe0, 0, 64]].map(read), [null, null, null, null]);
});

let inputs, access;
const port = (id, name) => ({ id, name, state: "connected", closed: 0, close() { this.closed++; } });
const plug = (input) => { inputs.set(input.id, input); access.onstatechange?.({ port: input }); };
beforeEach(() => {
  inputs = new Map();
  access = { inputs, onstatechange: null };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { requestMIDIAccess: async () => access } });
});

test("keyboards come and go", async () => {
  const heard = [], names = [];
  plug(port("a", "Midi Through Port-0"));
  const stop = await listen((message, from) => heard.push([from, message]), (now) => names.push(now));
  const piano = port("b", "Digital Piano");
  plug(piano);
  plug(piano);                                     // it has been opened: no news
  piano.onmidimessage({ data: new Uint8Array([0x90, 60, 80]) });
  piano.onmidimessage({ data: new Uint8Array([0xfe]) });
  const second = port("c", "Small One");
  plug(second);
  second.onmidimessage({ data: new Uint8Array([0x80, 62, 0]) });
  piano.state = "disconnected";
  plug(piano);
  assert.deepEqual(names, [[], ["Digital Piano"], ["Digital Piano", "Small One"], ["Small One"]]);
  assert.deepEqual(heard, [["b", { down: 60, strength: 1 }], ["c", { up: 62 }], [undefined, { quiet: true }]]);

  stop();
  assert.equal(access.onstatechange, null);
  assert.deepEqual([second.onmidimessage, second.closed], [null, 1]);
});
