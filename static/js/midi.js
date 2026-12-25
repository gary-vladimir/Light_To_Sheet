// MIDI keyboards: which ones are connected, and what is played on them. They
// may come and go while the page is open. Not every browser lets a page hear
// them (Safari doesn't), and the others ask first.

export const canListen = () => Boolean(navigator.requestMIDIAccess);

// Ports that programs use among themselves; nobody plays on these.
const PLUMBING = /midi through|iac driver/i;

/**
 * What a message says: { down: midi, strength }, { up: midi }, { pedal: held },
 * { quiet: true } when everything should stop, or null for all the rest.
 */
export function read([status, a, b]) {
  switch (status & 0xf0) {
    case 0x90: return b ? { down: a, strength: b / 80 } : { up: a };       // struck with no force means let go
    case 0x80: return { up: a };
    case 0xb0: return a === 64 ? { pedal: b >= 64 } : a === 120 || a === 123 ? { quiet: true } : null;
    default: return null;
  }
}

/**
 * Listen to all keyboards, those plugged in later too. hear(message, from) gets
 * what read() makes of a message and the id of the keyboard; changed(names) the
 * names of those connected, at once and whenever they change. Resolves to a
 * function that stops listening; rejects when the browser won't allow it.
 */
export async function listen(hear, changed) {
  const access = await navigator.requestMIDIAccess();
  let names = null;
  const look = () => {
    const connected = [...access.inputs.values()].filter((input) => input.state !== "disconnected");
    for (const input of connected) {
      input.onmidimessage = (e) => {
        const message = e.data && read(e.data);
        if (message) hear(message, input.id);
      };
    }
    const now = connected.map((input) => input.name || "your digital piano").filter((name) => !PLUMBING.test(name));
    if (names && now.join("\n") === names.join("\n")) return;       // ports also report being opened and closed
    if (names && now.length < names.length) hear({ quiet: true });  // its keys can't be let go any more
    names = now;
    changed(names);
  };
  access.onstatechange = look;
  look();
  return () => {
    access.onstatechange = null;
    for (const input of access.inputs.values()) {
      input.onmidimessage = null;
      if (input.close) input.close();                  // on Windows only one program at a time can have it
    }
  };
}
