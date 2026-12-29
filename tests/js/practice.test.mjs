// Practising without a page: what is asked for, what counts, when the song goes on, and what is said afterwards.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { barsOf, describeBar, momentsOf, nameBars, pack, recapOf, Steps, summaryOf, unpack } from "../../static/js/practice-steps.js";

const [C, D, E, F, G, A] = [60, 62, 64, 65, 67, 69], LOW = 48;
const NOTHING = { hand: null, note: null, wrong: false, done: null, leap: false };        // what a key says that doesn't count

/** A song in bars of two seconds. notes: [start, midi, hand, end]; heads: which are printed where, [note, bar, tick]. */
function song(notes, heads = []) {
  const last = Math.max(...notes.map((n) => n[0]));
  return {
    notes: notes.map(([start, midi, hand = "R", end = start + 0.4], id) => ({ id, midi, hand, start, end })),
    music: {
      measure_times: Array.from({ length: Math.floor(last / 2) + 2 }, (_, i) => i * 2),
      noteheads: heads.map(([id, bar, tick, tied = 0]) => [id, bar, 1, tick, notes[id][1], tied]),
    },
  };
}
const melody = (midis, every = 0.5) => song(midis.map((midi, i) => [1 + i * every, midi]));
const keysOf = (moments) => moments.map((m) => [...m.keys.keys()]);

/** Stands in for the player: a clock that stands still at steps.hold and goes round with the loop. */
function play(steps, { from = 0, rate = 1 } = {}) {
  steps.seek(from);
  return {
    time: from,
    waited: 0,
    running: false,
    run(seconds) {
      this.running = true;
      for (let i = 0; i < Math.round(seconds * 100); i++) {
        const next = this.time + rate / 100, { hold, loop } = steps;
        if (hold !== null && next > hold) {
          this.time = hold;
          this.waited += 0.01;
        } else if (loop && next >= loop[1]) {
          this.time = loop[0];
          steps.goRound();
        } else {
          this.time = next;
        }
        steps.pass(this.time, rate);
      }
      return this;
    },
    press(...midis) {
      let result;
      for (const midi of midis) {
        result = steps.press(midi, this.time, { rate, waited: this.waited, running: this.running });
        if (result.done) this.waited = 0;
        if (result.leap) { this.time = result.done.t; this.running = true; }
      }
      return result;
    },
  };
}
const near = (a, b, by = 0.03) => assert.ok(Math.abs(a - b) <= by, `${a} is not about ${b}`);

describe("what is struck together", () => {
  test("notes that begin at almost the same time are one moment", () => {
    const moments = momentsOf(song([[1, C], [1.02, E], [1.06, G], [1.5, D]]), "R");
    assert.deepEqual(keysOf(moments), [[C, E, G], [D]]);
    assert.equal(moments[0].t, 1);
  });

  test("so is a chord that the score prints as one, however slowly it was rolled", () => {
    const notes = [[2, C], [2.1, E], [2.25, G], [2.4, A]];
    assert.deepEqual(keysOf(momentsOf(song(notes), "R")), [[C], [E], [G], [A]]);
    const [chord, after] = momentsOf(song(notes, [[0, 1, 0], [1, 1, 0], [2, 1, 0], [3, 1, 6]]), "R");
    assert.deepEqual([...chord.keys.keys()], [C, E, G]);
    assert.deepEqual([...after.keys.keys()], [A]);
  });

  test("one hand is asked for on its own, but waits where the whole chord begins", () => {
    const doc = song([[0.98, LOW, "L"], [1, C], [1.02, E], [1.5, LOW, "L"], [2, D]]);
    assert.deepEqual(keysOf(momentsOf(doc, "R")), [[C, E], [D]]);
    assert.deepEqual(keysOf(momentsOf(doc, "L")), [[LOW], [LOW]]);
    assert.deepEqual(keysOf(momentsOf(doc, "LR")), [[LOW, C, E], [LOW], [D]]);
    assert.equal(momentsOf(doc, "R")[0].t, 0.98, "the other hand's bass note comes in with the chord, not before");
    assert.deepEqual([...momentsOf(doc, "LR")[0].keys.values()], ["L", "R", "R"]);
  });

  test("a moment knows its bar, also when it is struck before the bar line or tied over it", () => {
    const doc = song([[1, C], [1.97, D], [3.5, E], [4.1, F]], [[0, 0, 24], [1, 1, 0], [2, 1, 36], [2, 2, 0, 1], [3, 2, 2]]);
    assert.deepEqual(momentsOf(doc, "R").map((m) => m.bar), [0, 1, 1, 2]);
    assert.deepEqual(momentsOf(song([[1, C], [2.5, D], [5, E]]), "R").map((m) => m.bar), [0, 1, 2], "not printed: by the time");
  });
});

describe("the song waits", () => {
  test("it runs up to the next notes, stands still, and goes on when they are found", () => {
    const steps = new Steps(momentsOf(melody([C, D]), "R")), it = play(steps);
    assert.equal(steps.hold, 1);
    it.run(3);
    assert.equal(it.time, 1);
    const found = it.press(C);
    assert.equal(found.hand, "R");
    assert.equal(found.done.t, 1);
    assert.equal(found.leap, false);
    assert.equal(steps.hold, 1.5);
    it.run(2).press(D);
    assert.equal(steps.hold, null);
    it.run(1);
    near(it.time, 2.5);
    assert.equal(it.press(E).wrong, false, "after the last note there is nothing to get wrong");
  });

  test("the keys of a chord may come in any order and one by one", () => {
    const chord = song([[1, C], [1, E], [1, G], [2, D]]);
    for (const order of [[C, E, G], [G, C, E], [E, G, C]]) {
      const steps = new Steps(momentsOf(chord, "R")), it = play(steps).run(1.2);
      assert.equal(it.press(order[0]).done, null);
      it.run(0.7);
      assert.equal(it.press(order[1]).done, null);
      assert.deepEqual([...steps.next.found].sort(), order.slice(0, 2).sort());
      assert.equal(it.time, 1);
      assert.ok(it.press(order[2]).done);
      assert.equal(steps.hold, 2);
    }
  });

  test("striking a key of the chord twice does no harm and finds nothing new", () => {
    const steps = new Steps(momentsOf(song([[1, C], [1, E]]), "R")), it = play(steps).run(1.5);
    it.press(C);
    assert.deepEqual([it.press(C).hand, it.press(C).done, it.press(C).wrong], ["R", null, false]);
    assert.ok(it.press(E).done);
  });

  test("a repeated note has to be struck again", () => {
    const steps = new Steps(momentsOf(melody([C, C, C]), "R")), it = play(steps).run(2);
    it.press(C);                               // and the key stays down
    it.run(3);
    assert.equal(it.time, 1.5);
    it.press(C);
    it.run(3);
    assert.equal(it.time, 2);
  });

  test("both hands are waited for, each in its colour", () => {
    const steps = new Steps(momentsOf(song([[1, LOW, "L"], [1, C], [1.5, LOW + 7, "L"], [2, D]]), "LR")), it = play(steps).run(1.5);
    assert.equal(it.press(C).hand, "R");
    const both = it.press(LOW);
    assert.equal(both.hand, "L");
    assert.ok(both.done);
    it.run(1);
    assert.equal(it.time, 1.5);
  });

  test("the keys the app plays are neither asked for nor wrong", () => {
    const doc = song([[1, LOW, "L", 3], [1, C], [2, D]]);
    const steps = new Steps(momentsOf(doc, "R"), { rest: doc.notes.filter((n) => n.hand === "L") }), it = play(steps).run(2);
    assert.deepEqual(it.press(LOW), { ...NOTHING, hand: "L" });
    assert.equal(it.time, 1);
    assert.equal(it.press(LOW + 1).wrong, true);
  });
});

describe("a little early is fine", () => {
  test("a key just ahead of the song counts, and the song runs on without stopping", () => {
    const steps = new Steps(momentsOf(melody([C, D, E]), "R")), it = play(steps).run(1.5);
    it.press(C);
    it.run(0.42);
    const early = it.press(D);
    assert.deepEqual([early.hand, early.leap], ["R", false]);
    near(it.time, 1.42);
    it.run(0.3);
    near(it.time, 1.72);
  });

  test("whoever plays faster than the song takes it along", () => {
    const steps = new Steps(momentsOf(melody([C, D, E, F]), "R")), it = play(steps).run(1.5);
    it.press(C);
    for (const [midi, t] of [[D, 1.5], [E, 2], [F, 2.5]]) {
      it.run(0.25);
      assert.equal(it.press(midi).leap, true);
      assert.equal(it.time, t);
    }
  });

  test("much too early does not count, and is not wrong either", () => {
    const steps = new Steps(momentsOf(song([[1, C, "R", 4.8], [5, D]]), "R")), it = play(steps).run(1.5);
    it.press(C);
    it.run(1);
    assert.deepEqual(it.press(D), NOTHING);
    it.run(5);
    assert.equal(it.time, 5, "it is waited for all the same");
    assert.ok(it.press(D).done);
  });

  test("once the song runs, the first notes may not come at any time either", () => {
    const steps = new Steps(momentsOf(song([[6, C], [6.5, D]]), "R")), it = play(steps).run(2);
    assert.deepEqual([it.press(C).done, it.press(D).wrong], [null, false]);
    it.run(3.2);
    assert.equal(it.press(C).leap, true);
    assert.equal(it.time, 6);
  });

  test("how early is a matter of real time, at half speed too", () => {
    const steps = new Steps(momentsOf(melody([C, D]), "R")), it = play(steps, { rate: 0.5 }).run(3);
    it.press(C);
    it.run(0.3);                               // of the second that lies between them at this speed
    assert.equal(it.press(D).done, null);
    it.run(0.3);
    assert.equal(it.press(D).leap, true);
  });
});

describe("starting by playing", () => {
  test("the song starts where the first notes are, as soon as they are all pressed", () => {
    const steps = new Steps(momentsOf(song([[6, C], [6, E], [6.5, D]]), "R")), it = play(steps);
    const first = it.press(E);
    assert.deepEqual([first.hand, first.note.midi, first.done, first.leap], ["R", E, null, false]);
    assert.equal(it.press(C).leap, true);
    assert.equal(it.time, 6);
    it.run(2);
    assert.equal(it.time, 6.5);
  });

  test("other keys are only for warming up", () => {
    const steps = new Steps(momentsOf(melody([C, D]), "R")), it = play(steps);
    assert.deepEqual(it.press(D), NOTHING);
    it.press(C);
    assert.equal(steps.results.get(1000).wrong, 0);
  });

  test("so it is when the song doesn't wait", () => {
    const doc = song([[1, C], [1.29, E], [2, D]], [[0, 0, 24], [1, 0, 24], [2, 1, 0]]);
    const steps = new Steps(momentsOf(doc, "R"), { wait: false }), it = play(steps);
    it.press(C);
    assert.equal(it.press(E).leap, true);
    it.run(1).press(D);
    it.run(1);
    assert.deepEqual([1000, 2000].map((ms) => steps.results.get(ms).missed), [0, 0]);
  });

  test("stopped at the end of a loop, it starts at its beginning", () => {
    const steps = new Steps(momentsOf(melody([C, D, E, F]), "R"));
    steps.setLoop([1.49, 2.49], 0);
    const it = play(steps, { from: 1.49 }).run(1);
    it.press(D);
    it.run(1).press(E);
    steps.stop(0);
    it.running = false;
    assert.equal(it.press(D).leap, true);
    assert.equal(it.time, 1.5);
    assert.equal(steps.hold, 2);
  });
});

describe("what comes next", () => {
  test("the keys that are still to be pressed, chord by chord", () => {
    const steps = new Steps(momentsOf(song([[1, C], [1, E], [1.5, D], [2, F]]), "R")), it = play(steps).run(1);
    assert.deepEqual(steps.ahead(9), [[C, E], [D], [F]]);
    assert.deepEqual(steps.ahead(2), [[C, E], [D]]);
    it.press(E);
    assert.deepEqual(steps.ahead(9), [[C], [D], [F]]);
    it.press(C);
    assert.deepEqual(steps.ahead(9), [[D], [F]]);
  });

  test("a loop goes on with its first notes", () => {
    const steps = new Steps(momentsOf(melody([C, D, E, F]), "R"));
    steps.setLoop([1.49, 2.49], 0);
    assert.deepEqual(steps.ahead(4), [[C], [D], [E], [D]], "once it is reached");
    steps.seek(1.49);
    assert.deepEqual(steps.ahead(3), [[D], [E], [D]]);
  });
});

describe("wrong keys", () => {
  test("are counted for the moment they were meant for, and change nothing else", () => {
    const steps = new Steps(momentsOf(melody([C, D]), "R")), it = play(steps).run(1.5);
    assert.deepEqual(it.press(C + 1), { ...NOTHING, wrong: true });
    assert.equal(it.press(A).wrong, true);
    assert.equal(it.time, 1);
    it.press(C);
    assert.equal(steps.results.get(1000).wrong, 2);
    it.run(1).press(D);
    assert.equal(steps.results.get(1500).wrong, 0);
  });

  test("a chord that is struck once more after it was found is not held against anyone", () => {
    const steps = new Steps(momentsOf(song([[1, C], [1, E], [1.5, D]]), "R")), it = play(steps).run(1.5);
    it.press(C, E);
    it.run(1);
    assert.deepEqual([it.press(C).wrong, it.press(E).wrong, it.press(F).wrong], [false, false, true]);
  });

  test("playing on after a missed key is one slip, not one for every note", () => {
    const steps = new Steps(momentsOf(melody([C, D, E, F, G, A]), "R")), it = play(steps).run(1.5);
    it.press(C);
    it.run(1);
    assert.deepEqual([E, F, G].map((midi) => it.press(midi).wrong), [true, false, false]);
    assert.equal(it.press(C + 1).wrong, true);
    assert.equal(it.time, 1.5);
  });
});

describe("jumping and repeating", () => {
  test("after a jump back the notes are asked for again", () => {
    const steps = new Steps(momentsOf(melody([C, D, E]), "R")), it = play(steps).run(2);
    it.press(C);
    it.run(1).press(D);
    steps.seek(1.52);                          // a click on a note is rarely exact
    assert.deepEqual([...steps.next.moment.keys.keys()], [D]);
    steps.seek(0);
    it.time = 0;
    assert.equal(steps.hold, 1);
    it.run(2);
    assert.equal(it.time, 1);
    assert.ok(it.press(C).done);
  });

  test("a jump forgets half a chord", () => {
    const steps = new Steps(momentsOf(song([[1, C], [1, E]]), "R")), it = play(steps).run(2);
    it.press(C);
    steps.seek(0);
    assert.equal(steps.next.found.size, 0);
  });

  test("the loop comes round to its first note", () => {
    const steps = new Steps(momentsOf(melody([C, D, E, F, G]), "R"));
    steps.setLoop([1.49, 2.49], 0);            // D and E
    const it = play(steps, { from: 1.49 }).run(1);
    for (let lap = 0; lap < 3; lap++) {
      assert.equal(it.time, 1.5);
      it.press(D);
      it.run(1);
      assert.equal(it.time, 2);
      it.press(E);
      assert.equal(steps.hold, null, "nothing holds the song back until it has gone round");
      assert.deepEqual([...steps.next.moment.keys.keys()], [D]);
      it.run(1);
    }
  });

  test("its first note may be early as well, before the song has gone round", () => {
    const steps = new Steps(momentsOf(melody([C, D, E, F]), "R"));
    steps.setLoop([1.49, 2.49], 0);
    const it = play(steps, { from: 1.49 }).run(1);
    it.press(D);
    it.run(1).press(E);
    it.run(0.42);
    near(it.time, 2.42);
    assert.deepEqual([it.press(D).wrong, steps.next.moment.t], [false, 2]);
    it.run(0.2);
    near(it.time, 1.62);
    it.run(1);
    assert.equal(it.time, 2);
    it.press(E);
    it.run(0.25);
    assert.equal(it.press(D).leap, true);
    assert.equal(it.time, 1.5);
    assert.equal(steps.hold, 2);
  });

  test("how much there is to play", () => {
    const steps = new Steps(momentsOf(song([[1, C], [1, E], [1.5, D], [2, F]]), "R"));
    assert.equal(steps.size, 4);
    steps.setLoop([0.99, 1.99], 0);
    assert.equal(steps.size, 3);
  });

  test("a loop in which the part rests asks for nothing", () => {
    const steps = new Steps(momentsOf(song([[1, C], [3, LOW, "L"], [9, D]]), "R"));
    steps.seek(2);
    steps.setLoop([2, 4], 2);
    assert.equal(steps.hold, null);
    assert.equal(steps.next, null);
    steps.setLoop(null, 2);
    assert.equal(steps.hold, 9);
  });

  test("switching the loop on or off keeps what has been found of a chord", () => {
    const steps = new Steps(momentsOf(song([[1, C], [1, E], [1.5, D], [3, F]]), "R")), it = play(steps).run(2);
    it.press(C);
    steps.setLoop([0.9, 2], it.time);
    assert.deepEqual([...steps.next.found], [C]);
    steps.setLoop(null, it.time);
    assert.ok(it.press(E).done);
  });
});

describe("keeping time", () => {
  const quick = () => new Steps(momentsOf(melody([C, D, E, F]), "R"), { wait: false });

  test("the song never stops, and what was not hit has been missed", () => {
    const steps = quick(), it = play(steps);
    assert.equal(steps.hold, null);
    it.run(1.1).press(C);
    it.run(0.3);                               // D, a little early
    assert.ok(it.press(D).done);
    it.run(1.1).press(F);
    it.run(2);
    near(it.time, 4.5);
    assert.deepEqual([1000, 1500, 2000, 2500].map((ms) => steps.results.get(ms).missed), [0, 0, 1, 0]);
  });

  test("what was missed counts even if nothing but the keys told the time: a covered window draws no pictures", () => {
    const steps = new Steps(momentsOf(melody([C, D, E, F, G]), "R"), { wait: false });
    steps.seek(0);
    for (const [midi, now] of [[C, 1], [F, 2.5], [G, 3]]) assert.ok(steps.press(midi, now).done);
    steps.stop();
    assert.deepEqual([1000, 1500, 2000, 2500, 3000].map((ms) => steps.results.get(ms)?.missed), [0, 1, 1, 0, 0]);
  });

  test("before the first key and after the last one nothing has been missed", () => {
    const steps = new Steps(momentsOf(melody([C, D, E, F, G, A, C, D]), "R"), { wait: false }), it = play(steps);
    it.run(2).press(E);                        // the third note
    it.run(1).press(G);                        // the fifth
    it.run(5);
    steps.stop();
    assert.deepEqual([...steps.results.keys()].sort(), [2000, 2500, 3000]);
    assert.equal(steps.results.get(2500).missed, 1);
    steps.seek(0);
    it.time = 0;
    it.run(5);
    steps.stop();
    assert.equal(steps.results.size, 3, "to listen only is fine as well");
  });

  test("whoever comes too late every time has played all the same", () => {
    for (const every of [0.5, 2]) {
      const steps = new Steps(momentsOf(melody([C, D, E, F, G, A], every), "R"), { wait: false }), it = play(steps).run(1.35);
      for (const midi of [C, D, E, F, G]) {
        assert.equal(it.press(midi).note, null);
        it.run(every);
      }
      it.press(A);
      steps.stop();
      const missed = [1, 2, 3, 4, 5].map((i) => steps.results.get(1000 + i * every * 1000)?.missed);
      assert.deepEqual(missed, [1, 1, 1, 1, 1], `a note every ${every} seconds`);
    }
  });

  test("what is hit right before stopping counts", () => {
    const steps = quick(), it = play(steps).run(1);
    it.press(C);
    it.run(0.98).press(E);
    steps.stop();
    assert.deepEqual([1000, 1500, 2000].map((ms) => steps.results.get(ms).missed), [0, 1, 0]);
    it.run(0.5).press(F);
    it.run(1);
    assert.deepEqual([...steps.results.values()].map((r) => r.missed), [0, 1, 0, 0]);
  });

  test("a key counts for the closest note it can be meant for", () => {
    const steps = new Steps(momentsOf(melody([C, C, C, C, C], 0.3), "R"), { wait: false }), it = play(steps);
    it.run(1).press(C);
    it.run(0.55).press(C);                     // 1.55: the third C (1.6), not the second (1.3)
    it.run(0.67).press(C);                     // 2.22: the fifth (2.2), not the fourth (1.9)
    it.run(2);
    assert.deepEqual([1000, 1300, 1600, 1900, 2200].map((ms) => steps.results.get(ms).missed), [0, 1, 0, 1, 0]);
  });

  test("a rolled chord may be rolled or struck at once", () => {
    const doc = song([[1, C], [1.2, E], [2, D]], [[0, 0, 24], [1, 0, 24], [2, 1, 0]]);
    for (const [pause, count] of [[0, 0], [0.2, 0], [0.6, 1]]) {
      const steps = new Steps(momentsOf(doc, "R"), { wait: false }), it = play(steps).run(1);
      it.press(C);
      it.run(pause).press(E);
      it.run(1);
      assert.equal(steps.results.get(1000).missed, count);
    }
  });

  test("wrong keys are counted, striking a hit note again is not wrong", () => {
    const steps = quick(), it = play(steps).run(1);
    it.press(C);
    assert.deepEqual([it.press(C).wrong, it.press(A).wrong], [false, true]);
    it.run(1);
    assert.equal(steps.results.get(1000).wrong, 1);
  });

  test("in a loop the last note may be late and the first one early", () => {
    const steps = quick();
    steps.setLoop([1.49, 2.49], 0);
    const it = play(steps, { from: 1.49 }).run(0.01);
    it.press(D);
    it.run(0.5).press(E);
    it.run(0.4);                               // 2.4
    assert.equal(it.press(D).hand, "R");
    it.run(0.75);                              // 2.15 in the second round, E is due
    assert.equal(it.press(E).hand, "R");
    it.run(0.3);
    assert.deepEqual([1500, 2000].map((ms) => steps.results.get(ms).missed), [0, 0]);
  });
});

describe("what is remembered", () => {
  test("how long the song stood still, but not the blink that nobody can help", () => {
    const steps = new Steps(momentsOf(melody([C, D, E, F]), "R")), it = play(steps).run(1.1);
    it.press(C);
    it.run(2.5).press(D);                      // two seconds late
    it.run(0.6).press(E);                      // a tenth late
    it.run(60).press(F);                       // somebody was at the door
    const waited = [1500, 2000, 2500].map((ms) => steps.results.get(ms).waited);
    near(waited[0], 2, 0.05);
    assert.deepEqual(waited.slice(1), [0, 10]);
  });

  test("getting one's hands to the keys is no hesitation", () => {
    const steps = new Steps(momentsOf(melody([C, D, E]), "R")), it = play(steps).run(5);
    it.press(C);
    it.run(1).press(D);
    steps.stop(it.waited);                     // and later on again
    it.run(5).press(E);
    assert.deepEqual([1000, 2000].map((ms) => steps.results.get(ms).waited), [0, 0]);
  });

  test("the last go is the one that counts", () => {
    const steps = new Steps(momentsOf(melody([C, D]), "R")), it = play(steps).run(4);
    it.press(A);
    it.press(C);
    steps.seek(0);
    it.time = 0;
    it.run(0.95).press(C);
    assert.deepEqual(steps.results.get(1000), { waited: 0, wrong: 0, missed: 0 });
  });

  test("a moment somebody gave up on", () => {
    const steps = new Steps(momentsOf(melody([C, D]), "R")), it = play(steps).run(4);
    steps.stop(it.waited);
    assert.equal(steps.results.size, 0, "to stop before having begun is not to give up");
    it.press(C);
    it.run(0.6);
    steps.stop(it.waited);
    assert.equal(steps.results.size, 1, "nor is it to stop soon");
    steps.seek(1);
    it.time = 1;
    it.run(0.1).press(C);
    it.run(4.5);
    steps.stop(it.waited);
    near(steps.results.get(1500).waited, 4, 0.05);
  });

  test("it can be stored and read again", () => {
    const results = new Map([[1500, { waited: 1.24, wrong: 2, missed: 0 }], [1000, { waited: 0, wrong: 0, missed: 1 }]]);
    const rows = JSON.parse(JSON.stringify(pack(results)));
    assert.deepEqual(rows, [[1000, 0, 0, 1], [1500, 12, 2, 0]]);
    assert.deepEqual(unpack(rows).get(1500), { waited: 1.2, wrong: 2, missed: 0 });
    assert.equal(unpack(undefined).size, 0);
  });
});

describe("how it went", () => {
  test("a bar in a few words", () => {
    assert.equal(describeBar({ waited: 0, wrong: 0, missed: 0 }), "no trouble");
    assert.equal(describeBar({ waited: 2.4, wrong: 1, missed: 0 }), "2.5 seconds of waiting, 1 wrong key");
    assert.equal(describeBar({ waited: 0.9, wrong: 2, missed: 0 }), "1 second of waiting, 2 wrong keys");
    assert.equal(describeBar({ waited: 0, wrong: 0, missed: 3 }), "3 notes missed");
  });

  /** Four notes in every bar; what the first of them cost. */
  const moments = momentsOf(song(Array.from({ length: 64 }, (_, i) => [i / 2, C + (i % 5)])), "R");
  const went = (costs, wrong = {}) => new Map(moments.filter((m) => m.bar < costs.length && costs[m.bar] !== null).map((m, i, all) => {
    const first = !i || all[i - 1].bar !== m.bar;
    return [m.ms, { waited: first ? costs[m.bar] : 0, wrong: first ? wrong[m.bar] || 0 : 0, missed: 0 }];
  }));
  const say = (costs, { before, wrong } = {}) => summaryOf(barsOf(moments, went(costs, wrong), before ? went(before) : undefined));

  test("bars are named the way people do", () => {
    assert.deepEqual([nameBars(11, 11), nameBars(11, 12), nameBars(11, 14)], ["bar 12", "bars 12 and 13", "bars 12 to 15"]);
  });

  test("the bars that held it up the longest, as a passage worth repeating", () => {
    const { text, from, to } = say([0, 0.3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 2.5, 4, 3, 0.5]);
    assert.equal(text, "Bars 12 to 15 held you up the longest.");
    assert.deepEqual([from, to], [11, 14]);
    assert.equal(say([0, 5, 0, 0, 0.4, 0]).text, "Bar 2 held you up the longest.");
    assert.equal(say([0, 0, 3, 0, 0, 2, 2, 2, 2]).text, "Bars 6 to 9 held you up the longest.");
  });

  test("a passage is short enough to practise", () => {
    const { from, to } = say(Array(12).fill(2));
    assert.equal(to - from + 1, 4);
  });

  test("wrong keys weigh in", () => {
    assert.equal(say([0, 0, 1, 0, 0], { wrong: { 4: 6 } }).text, "Bar 5 held you up the longest.");
  });

  test("no trouble", () => {
    assert.deepEqual(say([0, 0.2, 0, 0.3]), { text: "Bars 1 to 4 went without a stop.", from: null, to: null });
    assert.equal(say([null, null, 0, 0, null, 0]).text, "What you played went without a stop.");
  });

  test("a single bar", () => {
    assert.equal(say([null, null, 4.2]).text, "Bar 3 held you up for 4 seconds.");
    assert.equal(say([null, null, 0.1]).text, "Bar 3 went without a stop.");
  });

  test("what has improved", () => {
    assert.equal(say([0, 0, 0.2, 0, 0, 3], { before: [0, 0, 5, 6, 0, 3] }).text,
      "Bar 6 held you up the longest. Bars 3 and 4 went better than last time.");
    assert.equal(say([0, 0, 2, 2], { before: [0, 0, 5, 6] }).text, "Bars 3 and 4 held you up the longest, but less than last time.");
    assert.equal(say([0, 0, 0, 0], { before: [0, 0, 5, 6] }).text,
      "Bars 1 to 4 went without a stop. Bars 3 and 4 went better than last time.");
    assert.equal(say([0, 4, 0, 0], { before: [0, 1, 0, 0] }).text, "Bar 2 held you up the longest.", "what got worse goes unsaid");
  });

  test("what to begin with the next time", () => {
    const tell = (costs, options) => recapOf(barsOf(moments, went(costs)), options);
    assert.deepEqual(tell([0, 0.2, 3, 4, 0]), { text: "Last time bars 3 and 4 held you up the longest.", from: 2, to: 3 });
    assert.equal(tell([0, 0, 4], { wait: false }).text, "Last time bar 3 gave you the most trouble.");
    assert.equal(tell([0, 0.2, 0, 0.3]), null);
    assert.equal(recapOf([]), null);
  });

  test("too little to go by", () => {
    assert.equal(summaryOf([]), null);
    assert.equal(summaryOf(barsOf(moments, new Map([[0, { waited: 9, wrong: 0, missed: 0 }]]))), null);
  });

  test("when the song ran on, it is hits that count", () => {
    const missed = (n) => new Map(moments.filter((m) => m.bar < 4).map((m) => [m.ms, { waited: 0, wrong: 0, missed: m.bar === 2 && n-- > 0 ? 1 : 0 }]));
    const tell = (n) => summaryOf(barsOf(moments, missed(n)), { wait: false }).text;
    assert.equal(tell(0), "You hit all notes.");
    assert.equal(tell(1), "You hit 15 of 16 notes.");
    assert.equal(tell(3), "You hit 13 of 16 notes. Bar 3 gave you the most trouble.");
  });
});
