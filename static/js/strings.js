// The strings of the built-in piano, computed instead of recorded: how a key
// sounds, worked out from what is known about strings and hammers and from
// measurements of real grand pianos. Pure arithmetic: it runs in a worker
// (strings-worker.js) while the page goes on, and in the tests.
//
// A struck string rings in many partials at once. Stiffness pulls the high ones
// sharp, the spot the hammer hits decides which are strong, its felt takes the
// edge off. Each partial dies away in two stages, quickly while the strings of
// the key move together and slowly once they have drifted apart, and the high
// ones go first. Adding all of that up while playing would be far too much
// work, so every third key is worked out once; its neighbours play it a
// semitone faster or slower.

export const LOWEST = 21, HIGHEST = 108;

const STEP = 3;                 // semitones from one computed key to the next
const FLOOR = -70;              // dB below the note where a partial is given up

const fromDb = (db) => 10 ** (db / 20);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Read a row of numbers as a line: the value at x, with the first at x = 0. Past the last it goes on as before. */
function along(row, x) {
  const i = Math.min(Math.floor(x), row.length - 2);
  return row[i] + (row[i + 1] - row[i]) * (x - i);
}

/** Read a table with a row for every octave of keys (A0, A1, … A7, C8 and beyond). */
function voiced(table, midi, x) {
  const at = clamp((midi - LOWEST) / 12, 0, table.length - 1), i = Math.min(Math.floor(at), table.length - 2);
  const below = along(table[i], x);
  return below + (along(table[i + 1], x) - below) * (at - i);
}

// ---- pitch --------------------------------------------------------------

// Stiffness as measured on concert grands: it grows towards the treble, where
// strings are short, and a little towards the bass, where they are thick.
const thick = (midi) => Math.exp(-7.3 - 0.0847 * midi);
const short = (midi) => Math.exp(0.0926 * midi - 13.64);

/** Stiffness of a key's strings: partial n is out by a factor of about 1 + stiffness * n² / 2. */
export const stiffness = (midi) => thick(midi) + short(midi);

/**
 * How far a tuner sets a key from equal temperament, in cents. Octaves are
 * tuned until they stop beating, and since partials are sharp, that makes them
 * a trifle wide: the bass ends up a few cents low, the last octave high.
 */
export const stretch = (midi) => 1270 * (short(midi) - short(69)) - 40000 * (thick(midi) - thick(69));

/** The pitch of a key in Hz. */
export const pitch = (midi) => 440 * 2 ** ((midi - 69) / 12 + stretch(midi) / 1200);

/** The frequency of its nth partial. */
export function partial(midi, n) {
  const b = stiffness(midi);
  return pitch(midi) * n * Math.sqrt((1 + b * n * n) / (1 + b));
}

// ---- colour -------------------------------------------------------------

// How strong the partials are, in dB: a row for every A from A0 to A7, and in
// it the 1st, 2nd, 4th, 8th, 16th, 32nd and 64th partial. Read off recordings
// of grand pianos. The lowest strings hardly sound at their own pitch (the
// soundboard is too small for it); high up there is little but the fundamental.
const SPECTRUM = [
  [-30, -6, -6, -12, -22, -29, -43],
  [-10, 0, -16, -22, -30, -34, -54],
  [0, -3, -16, -19, -36, -54, -71],
  [0, -9, -27, -38, -56, -77, -86],
  [0, -18, -35, -50, -73, -93, -100],
  [0, -27, -49, -62, -88, -102, -109],
  [0, -26, -45, -69, -92, -103, -103],
  [0, -28, -50, -79, -98, -101, -101],
];
const STRUCK_AT = 1 / 8.5;      // where the hammer hits, as a part of the string's length

/** A number between -1 and 1 that is always the same for the same two numbers. */
function chance(a, b) {
  const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return 2 * (s - Math.floor(s)) - 1;
}

/** Level of the nth partial in dB, for a normal touch. */
export function level(midi, n) {
  // A hammer cannot set off a partial that stands still where it hits; as it is
  // soft and wide, some of it comes through all the same.
  const reach = Math.sin(Math.PI * n * STRUCK_AT) ** 2;
  const uneven = n > 1 ? 2.5 * chance(midi, n) : 0;          // no soundboard answers evenly
  return voiced(SPECTRUM, midi, Math.log2(n)) + 10 * Math.log10((reach + 1) / 1.5) + uneven;
}

/** How a partial dies away: { fast, slow } in dB per second and the share (0 to 1) that is slow. */
export function decay(midi, n) {
  const fast = 6 + 0.55 * Math.max(0, midi - 39) + 25 * (partial(midi, n) / 5000) ** 1.8;
  return { fast, slow: fast * 0.22, share: fromDb(Math.min(-19 + 2 * n, -12)) };
}

// ---- loudness -----------------------------------------------------------

/** How well the ear hears a frequency (A-weighting), as a factor for the amplitude. */
export function heard(hz) {
  const f = hz * hz, top = 12194 ** 2;
  return 1.2589 * top * f * f / ((f + 20.6 ** 2) * Math.sqrt((f + 107.7 ** 2) * (f + 737.9 ** 2)) * (f + top));
}

// The loudness the keys are brought to, in dB(A) over the first 0.3 s, again
// from A0 to A7: fullest where melodies are, like a real piano.
const LOUDNESS = [-37, -35, -33, -29.5, -24.5, -22, -23.5, -26.5];
const loudness = (midi) => voiced(LOUDNESS.map((v) => [v, v]), midi, 0);
const MOMENTS = [0.025, 0.075, 0.125, 0.175, 0.225, 0.275];              // when it is measured, in seconds

// ---- one key, worked out ------------------------------------------------

/** The computed keys: { midi, rate (samples per second), seconds }. */
export const SAMPLES = [];
for (let midi = LOWEST + 1; midi <= HIGHEST + 1; midi += STEP) {
  // No string has much to say above 10 kHz, so 22050 samples a second would do.
  // But browsers draw a straight line from one sample to the next, which adds a
  // false tone at rate - f to every partial f, (f / rate)² as strong. The higher
  // the key, the more samples it takes to keep that 60 dB below the note.
  const rate = 22050 * 2 ** Math.max(0, Math.ceil(Math.log2(pitch(midi) * 32 / 22050)));
  SAMPLES.push({ midi, rate, seconds: clamp(14 - (midi - LOWEST) * 0.155, 1.2, 12) });
}

/** Which of them plays a key: the closest. */
export const sampleFor = (midi) => clamp(Math.round((midi - LOWEST - 1) / STEP), 0, SAMPLES.length - 1);

/** How much faster it has to be played to sound as that key. */
export const speed = (index, midi) => pitch(midi) / pitch(SAMPLES[index].midi);

/**
 * The sines a key is made of: { hz, size, fall (dB per second) }. All of them
 * start together, from zero. The first four belong to the first partial, and so on.
 */
export function modes({ midi, rate }) {
  const list = [];
  const apart = Math.min(1.5, 900 / pitch(midi)) / 1731;       // the strings of a key are a cent or so out with each other
  let power = 0;
  for (let n = 1; ; n++) {
    const hz = partial(midi, n);
    if (hz > rate * 0.44) break;
    const { fast, slow, share } = decay(midi, n);
    // Up or down at first: that depends on where the hammer hits, and even partials pull the other end of the string the other way.
    const size = ((Math.sin(Math.PI * n * STRUCK_AT) < 0) !== (n % 2 === 0) ? -1 : 1) * fromDb(level(midi, n));
    const drift = (k) => chance(n, midi + k), either = (k) => (chance(midi + k, n) < 0 ? -1 : 1);
    const four = [{ hz, size, fall: fast },
      { hz, size: -size, fall: 8.7 / rise(midi, hz) },         // taken away at first: no partial is there at once
      { hz: hz * (1 + apart * (0.7 + 0.4 * drift(0.2))), size: size * share * 0.6 * either(0.2), fall: slow },
      { hz: hz * (1 - apart * (0.7 + 0.4 * drift(0.7))), size: size * share * 0.4 * either(0.7), fall: slow }];
    for (const t of MOMENTS) {
      const sum = four.reduce((all, m) => all + m.size * fromDb(-m.fall * t), 0);
      power += (sum * heard(hz)) ** 2 / 2 / MOMENTS.length;
    }
    list.push(...four);
  }
  // Every other sample starts downwards: otherwise the first moments of a chord would all add up to one spike.
  const gain = (midi % 2 ? -1 : 1) * fromDb(loudness(midi)) / Math.sqrt(power);
  for (const mode of list) mode.size *= gain;
  return list;
}

/**
 * How long a partial takes to build up, as a time constant in seconds. The heavy
 * hammers of low keys stay on the string for longer than the small ones up high,
 * and the soundboard takes its time with low sounds.
 */
const rise = (midi, hz) => 0.001 + 0.0032 * clamp((80 - midi) / 32, 0, 1) + 0.0045 / (1 + hz / 300);

/** The knock of hammer and key: what the soundboard answers to the blow itself, whatever the string does. */
function knock({ midi }, loudest) {
  const list = [], high = clamp((midi - 72) / 36, 0, 1), edge = 350 * 3 ** high, size = loudest * fromDb(-21 + 14 * high);
  for (let hz = 60, i = 0; hz < 4 * edge; hz += 30 * (1 + 0.6 * chance(i, midi)), i++) {
    list.push({ hz, size: size * Math.sign(chance(midi, i)) / Math.sqrt((1 + (hz / edge) ** 4) * (1 + (90 / hz) ** 4)), fall: 45 + 55 * Math.log10(hz / 30) });
  }
  return list;
}

/**
 * Work out one of SAMPLES. A generator, so that it can be done in small
 * portions: it pauses now and then and returns the samples at the end.
 */
export function* strike(sample) {
  const { rate, seconds } = sample, out = new Float32Array(Math.round(rate * seconds));
  const all = modes(sample), loudest = Math.max(...all.map((m) => Math.abs(m.size)));
  all.push(...knock(sample, loudest));
  // Each mode only for as long as it can be heard.
  for (const m of all) m.length = Math.min(Math.round((20 * Math.log10(Math.abs(m.size) / loudest) - FLOOR) / m.fall * rate), out.length);
  const audible = all.filter((m) => m.length > 0).sort((a, b) => b.length - a.length);
  while (audible.length % 4) audible.push({ hz: 0, size: 0, fall: 0, length: 0 });
  for (let i = 0; i < audible.length; i += 4) {
    ring(out, audible.slice(i, i + 4), rate);
    yield;
  }
  // Hardly anyone holds a key for that long; if so, it fades instead of breaking off.
  const tail = out.length >> 2;
  for (let i = 0; i < tail; i++) out[out.length - 1 - i] *= i / tail;
  return out;
}

/** Add four fading sines to out, each { hz, size, fall }, for as long as the first one lasts. */
function ring(out, four, rate) {
  // y[i] = a y[i-1] - b y[i-2] is a fading sine, for two products a sample.
  const waves = new Float64Array(16);
  four.forEach(({ hz, size, fall }, k) => {
    const w = 2 * Math.PI * hz / rate, shrink = 10 ** (-fall / 20 / rate);
    const a = 2 * shrink * Math.cos(w), b = shrink * shrink;
    const before = -size * Math.sin(w) / shrink;             // so that it starts from zero
    waves.set([a, b, before, a * before / b], 4 * k);
  });
  // In portions: a browser speeds up a function that is called often, but hardly one that runs for long.
  for (let from = 0, end = four[0].length; from < end; from += 2048) carryOn(out, waves, from, Math.min(from + 2048, end));
}

/** The next samples of four sines, side by side because a processor can work on them at the same time. */
function carryOn(out, waves, from, to) {
  const pa = waves[0], pb = waves[1], qa = waves[4], qb = waves[5], ra = waves[8], rb = waves[9], sa = waves[12], sb = waves[13];
  let p1 = waves[2], p2 = waves[3], q1 = waves[6], q2 = waves[7], r1 = waves[10], r2 = waves[11], s1 = waves[14], s2 = waves[15];
  for (let i = from; i < to; i++) {
    const p = pa * p1 - pb * p2, q = qa * q1 - qb * q2, r = ra * r1 - rb * r2, s = sa * s1 - sb * s2;
    out[i] += p + q + r + s;
    p2 = p1; p1 = p; q2 = q1; q1 = q; r2 = r1; r1 = r; s2 = s1; s1 = s;
  }
  waves[2] = p1; waves[3] = p2; waves[6] = q1; waves[7] = q2; waves[10] = r1; waves[11] = r2; waves[14] = s1; waves[15] = s2;
}

// ---- playing it ---------------------------------------------------------

/**
 * What a touch does (strength 1 is a normal one). A harder one is louder, and a
 * fast hammer is also a hard one that brings out the high partials: gain is a
 * factor, edge what everything above corner (Hz) is raised by, in dB.
 */
export function touch(midi, strength) {
  const louder = 20 * Math.log10(Math.max(strength, 0.05));
  return { gain: fromDb(1.7 * louder), edge: louder, corner: clamp(2 * pitch(midi), 800, 8000) };
}

/** How fast the damper stops a string: the time constant in seconds. Heavy strings take longer. */
export const damper = (midi) => 0.06 - 0.03 * clamp((midi - 36) / 36, 0, 1);

/** The strings above this key are so short that a piano leaves them without a damper. */
export const LAST_DAMPER = 89;

/** Where a key sounds from: -1 is left, 1 is right. */
export const place = (midi) => clamp(Math.round((midi - 62) / 6) * 6 / 75, -0.45, 0.35);

/**
 * What the soundboard and a small room make of a click, for the left and the
 * right ear. The board is a chain of all-pass filters: every partial keeps its
 * level but reaches the two ears out of step, which is what makes a piano
 * sound wide and not like a point. The ears get opposite signs; that keeps
 * them less than half a wave apart, so that nothing cancels out when a small
 * loudspeaker plays both.
 */
export function room(rate) {
  const board = [[0.45, -0.18], [0.42, 0.58]];               // delay in ms, strength
  const [nearer, farther, duller] = [0.02, 0.116, 0.083].map((seconds) => Math.exp(-1 / (rate * seconds)));      // from one sample to the next
  let random = 204;                                          // a draw that favours no key
  return [1, -1].map((ear) => {
    const out = new Float32Array(Math.round(rate * 0.9));
    out[0] = 1;
    for (const [ms, strength] of board) {
      const g = ear * strength, line = new Float32Array(Math.round(ms * rate / 1000));
      for (let i = 0; i < rate * 0.02; i++) {
        const k = i % line.length, y = line[k] - g * out[i];
        line[k] = out[i] + g * y;
        out[i] = y;
      }
    }
    // The room: noise that dies away, first quickly and then slowly, and gets duller as it does.
    const even = Math.sqrt(48000 / rate);                    // as loud at every rate
    let near = 0.006 * even, far = 0.004 * even, bright = 0.5, dull = 0;
    for (let i = Math.round(rate * 0.004); i < out.length; i++) {
      random ^= random << 13; random ^= random >>> 17; random ^= random << 5;
      dull += (0.1 + bright) * (random / 2 ** 31 - dull);
      out[i] += dull * (near + far);
      near *= nearer; far *= farther; bright *= duller;
    }
    return out;
  });
}
