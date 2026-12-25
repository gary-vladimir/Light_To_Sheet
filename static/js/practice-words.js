// What practising says to somebody who hasn't played a key yet, and to somebody
// who plays and isn't heard. Most people sit at a piano that no page can hear,
// so this depends on what there is to play on. No page in here.
//
// "What there is to play on" is an object with these four (Keys is one):
//   touch   the keys on the screen are played with fingers, not with a mouse
//   piano   how far listening to digital pianos has got: "impossible" in this
//           browser, "" (nobody has asked for it), "asking" the browser, "refused" or "open"
//   names   the digital pianos that are connected
//   lost    those that were a moment ago, and then nothing has been played since

/** "C4", "C4 and E4", "C4, E4 and G4" */
export const listOf = (words) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : words[0]);

/** What to do so that the song starts, with "to begin" or something like it to follow. */
export function howToStart({ touch, names }, wait) {
  if (names.length) return "Play the marked keys";
  return !wait ? "Press play" : touch ? "Tap the marked keys" : "Click the marked keys";
}

/** What to do before the first key; wait says whether the song will wait for the next ones. */
export function howToBegin(on, wait) {
  const { touch, piano, names, lost } = on;
  const start = howToStart(on, wait), goesOn = wait ? "" : " The song won't wait.";
  if (names.length) return `Listening to ${listOf(names)}. ${start} to begin.${goesOn}`;
  if (piano === "asking") return "If the browser asks, let this page listen to your digital piano.";
  const begin = wait ? `${start} to begin.` : `${start} and play along.${goesOn}`;
  if (piano === "refused") {
    return `The browser doesn't let this page listen to a digital piano; you can allow it in its settings for this page. ${begin}`;
  }
  if (lost.length) return `${listOf(lost)} isn't connected any more. ${begin}`;
  if (!wait) return begin;
  if (piano === "open") return `${start} to begin, or connect a digital piano by USB.`;
  // On a phone there is no room for what most people there don't need to know.
  if (piano === "impossible" && !touch) return `${begin} This browser can't listen to a digital piano; Chrome, Edge and Firefox can.`;
  return begin;
}

/** The song waits, and for a while nothing has come: why that may be, and the ways on. */
export function howToGoOn({ touch, names, lost }) {
  const tap = touch ? "tap" : "click";
  if (names.length) return `Nothing has come from ${listOf(names)} so far. Is it switched on? You can also ${tap} the marked keys.`;
  if (lost.length) return `${listOf(lost)} isn't connected any more. Connect it again, or ${tap} the marked keys.`;
  return `This page can't hear your piano. ${touch ? "Tap" : "Click"} the marked keys, or switch off Wait for me and play along.`;
}
