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
const FLOOR = -80;              // dB below the note where a partial is given up

const fromDb = (db) => 10 ** (db / 20);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Read a row of numbers as a line: the value at x, with the first at x = 0. */
function along(row, x) {
  const at = clamp(x, 0, row.length - 1), i = Math.min(Math.floor(at), row.length - 2);
  return row[i] + (row[i + 1] - row[i]) * (at - i);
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
  [-30, -8, -7, -12, -19, -28, -44],
  [-8, 0, -13, -18, -25, -33, -54],
  [0, -4, -20, -21, -38, -56, -70],
  [0, -11, -28, -39, -59, -73, -84],
  [0, -19, -36, -50, -74, -89, -97],
  [0, -27, -51, -61, -86, -98, -106],
  [0, -28, -50, -71, -93, -103, -103],
  [0, -29, -54, -81, -100, -101, -101],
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
  return voiced(SPECTRUM, midi, Math.log2(n)) + 10 * Math.log10((reach + 0.35) / 0.85) + uneven;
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

/** The loudness every key is brought to, in dB(A) over its first 0.3 s: fuller in the middle, like a real one. */
const LOUDNESS = [-38, -36, -33, -30.5, -28, -26.5, -27, -29];
const loudness = (midi) => voiced(LOUDNESS.map((v) => [v, v]), midi, 0);

// ---- one key, worked out ------------------------------------------------

/** The computed keys: { midi, rate (samples per second), seconds }. */
export const SAMPLES = [];
for (let midi = LOWEST + 1; midi <= HIGHEST + 1; midi += STEP) {
  // Low strings have nothing to say above 10 kHz, so half the samples do.
  SAMPLES.push({ midi, rate: midi < 56 ? 22050 : 44100, seconds: clamp(11 - (midi - 21) * 0.115, 1.2, 9) });
}

/** Which computed key plays a key, and how much faster. */
export function sampleFor(midi) {
  const index = clamp(Math.round((midi - LOWEST - 1) / STEP), 0, SAMPLES.length - 1);
  return { index, ratio: pitch(midi) / pitch(SAMPLES[index].midi) };
}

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
    const size = (Math.sin(Math.PI * n * STRUCK_AT) < 0 !== (n % 2 === 0) ? -1 : 1) * fromDb(level(midi, n));
    const drift = (k) => chance(n, midi + k), either = (k) => (chance(midi + k, n) < 0 ? -1 : 1);
    power += (size * heard(hz)) ** 2 / 2 * (1 - 10 ** (-fast * 0.03)) / (fast * 0.03 * Math.LN10);
    list.push({ hz, size, fall: fast },
      { hz, size: -size, fall: 8.7 / rise(hz) },               // taken away at first, as the soundboard needs a moment to get going
      { hz: hz * (1 + apart * (0.7 + 0.4 * drift(0.2))), size: size * share * 0.6 * either(0.2), fall: slow },
      { hz: hz * (1 - apart * (0.7 + 0.4 * drift(0.7))), size: size * share * 0.4 * either(0.7), fall: slow });
  }
  const gain = fromDb(loudness(midi)) / Math.sqrt(power);
  for (const mode of list) mode.size *= gain;
  return list;
}

/** How long the soundboard takes to answer, as a time constant in seconds: longer for low sounds. */
const rise = (hz) => 0.002 + 0.006 / (1 + hz / 400);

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
  return out;
}

/**
 * Add four fading sines. y[i] = a y[i-1] - b y[i-2] is one, for two products a
 * sample; four side by side keep a small processor from waiting for itself.
 */
function ring(out, four, rate) {
  const [p, q, r, s] = four.map(({ hz, size, fall }) => {
    const w = 2 * Math.PI * hz / rate, shrink = 10 ** (-fall / 20 / rate);
    // y[0] = 0 and y[1] = size * shrink * sin(w): what came before follows from it.
    return { a: 2 * shrink * Math.cos(w), b: shrink * shrink, before: -size * Math.sin(w) / shrink };
  });
  const { a: pa, b: pb } = p, { a: qa, b: qb } = q, { a: ra, b: rb } = r, { a: sa, b: sb } = s;
  let p1 = p.before, q1 = q.before, r1 = r.before, s1 = s.before, p2 = 2 * p.before * 0, q2 = 0, r2 = 0, s2 = 0;
  p2 = pa * p1 / pb; q2 = qa * q1 / qb; r2 = ra * r1 / rb; s2 = sa * s1 / sb;
  for (let i = 0, end = four[0].length; i < end; i++) {
    const p0 = pa * p1 - pb * p2, q0 = qa * q1 - qb * q2, r0 = ra * r1 - rb * r2, s0 = sa * s1 - sb * s2;
    out[i] += p0 + q0 + r0 + s0;
    p2 = p1; p1 = p0; q2 = q1; q1 = q0; r2 = r1; r1 = r0; s2 = s1; s1 = s0;
  }
}

// ---- playing it ---------------------------------------------------------

/**
 * What a touch does (strength 1 is a normal one). A harder one is louder, and a
 * fast hammer is also a hard one that brings out the high partials: gain is a
 * factor, edge what everything above corner (Hz) is raised by, in dB.
 */
export function touch(midi, strength) {
  const louder = 20 * Math.log10(Math.max(strength, 0.05));
  return { gain: fromDb(1.7 * louder), edge: 1.6 * louder, corner: clamp(2.2 * pitch(midi), 1400, 9000) };
}

/** How fast the damper stops the string: the time constant in seconds. The top keys have none. */
export const damper = (midi) => (midi >= 90 ? 0 : 0.06 - 0.03 * clamp((midi - 36) / 36, 0, 1));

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
  let random = 1;
  return [1, -1].map((ear) => {
    const out = new Float32Array(Math.round(rate * 0.9));
    out[0] = 1;
    for (const [ms, strength] of board) {
      const g = ear * strength, line = new Float32Array(Math.round(ms * rate / 1000));
      out.forEach((x, i) => {
        const kept = line[i % line.length], y = kept - g * x;
        line[i % line.length] = x + g * y;
        out[i] = y;
      });
    }
    // The room: noise that dies away, first quickly and then slowly, and gets duller as it does.
    let dull = 0;
    for (let i = Math.round(rate * 0.004); i < out.length; i++) {
      const t = i / rate;
      random = random * 16807 % 2147483647;
      dull += (0.1 + 0.5 * Math.exp(-t * 12)) * (random / 1073741823.5 - 1 - dull);
      out[i] += dull * (0.017 * Math.exp(-t / 0.02) + 0.008 * 10 ** (-3 * t / 0.8)) * Math.sqrt(48000 / rate);
    }
    return out;
  });
}
