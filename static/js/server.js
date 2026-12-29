// Is the server there? It sleeps while nobody uses it and needs some seconds to
// wake up, and a phone loses its connection now and then. The page is there
// long before, so:
//
//   server.wake()                         somebody is here: have it ready before it is needed
//   await server.ready(signal)            before anything that changes something
//   await server.patiently(send, signal)  for requests that only read: they are
//                                         repeated until the server answers
//   server.disconnected()                 when a connection broke in the middle of something
//   server.follow((state, held) => …)     to tell people what they are waiting for;
//                                         held: something is waiting right now
//
// The states are "unknown" (asked a moment ago), "waking", "lost" (no answer for
// a long while; it keeps asking), "broken" (it was there a moment ago),
// "offline" and "awake". There is nothing of the page in here, so that it can be
// tested by itself.

const SLOW = 1500;                       // an answer that takes longer than this comes from a sleeper
const LOST = 45000;                      // and after this long something else must be wrong
const NAP = 10 * 60 * 1000;              // Google puts an idle server to sleep after about 15 minutes
const THOROUGH = 5000;                   // if our server needs this long to say "not now", it has tried again itself

/** Was this answered by a platform in front of our server? Their errors are web pages, ours are JSON. */
export const notOurs = (response) => (response.status === 429 || response.status >= 500)
  && !/json/.test(response.headers.get("Content-Type") || "");

/** Files may come from the browser, or from the edge (edge/): only what is under /api/ proves that our server is there. */
const isFromServer = (response) => /^[^/]+\/\/[^/]+\/api\//.test(response.url);

/** How long to wait before the next try: soon at first, and hardly ever in a page that was left open for days. */
const backOff = (tries) => Math.min(300 * 1.7 ** tries, tries < 20 ? 5000 : 60000);

export class Server {
  /**
   * ask() puts one harmless question to the server and resolves to whether it was
   * answered. online() says whether there is a network. It only explains a failure:
   * an app on this very computer answers without one.
   */
  constructor({ ask, online = () => navigator.onLine !== false }) {
    this.ask = ask;
    this.online = online;
    this.state = "unknown";
    this.heard = -Infinity;              // when it last answered
    this._broken = false;                // the connection was cut off, and it hasn't answered since
    this._followers = [];
    this._held = 0;                      // how many wait for it
    this._pauses = new Set();            // ends every wait there is at the moment
    this._asking = false;
  }

  /** It answered not long ago, so it won't have gone to sleep. */
  get awake() { return Date.now() - this.heard < NAP; }

  follow(fn) { this._followers.push(fn); }

  /** Something came back from it. */
  answered() {
    this.heard = Date.now();
    this._broken = false;
    this._tell("awake");
    this.nudge();
  }

  /** The connection to it broke: what was known doesn't count any more. */
  disconnected() {
    this.heard = -Infinity;
    this._broken = true;
    this._tell("unknown");
  }

  /** Try again now instead of later: the connection is back, or someone else got through. */
  nudge() { for (const go of [...this._pauses]) go(); }

  /** Keep asking until it answers, unless that is known or going on already. */
  async wake() {
    if (this.awake || this._asking) return;
    this._asking = true;
    let since = Date.now(), failed = false;
    const judge = () => {
      if (this.awake) return;                                // someone else got through while this question is still open
      const offline = failed && !this.online();
      if (offline) since = Date.now();                       // that isn't the server's fault
      const waited = Date.now() - since;
      this._tell(offline ? "offline" : waited < SLOW ? "unknown" : this._broken ? "broken" : waited < LOST ? "waking" : "lost");
    };
    judge();
    const watch = setInterval(judge, 250);
    for (let tries = 0; !this.awake; tries++) {
      if (await this.ask().catch(() => false)) {
        this.answered();
      } else if (!this.awake) {
        failed = true;
        judge();
        await this._pause(backOff(tries));
      }
    }
    clearInterval(watch);
    this._asking = false;
  }

  /** Resolves as soon as the server answers. */
  ready(signal) {
    if (this._asking) this.nudge();                          // now it matters: don't wait for the next turn
    this.wake();
    return this._hold(async () => { while (!this.awake) await this._pause(Infinity, signal); });
  }

  /**
   * Send a request that only reads something: send() is called until our server
   * answers, for as long as it isn't there. One that is known to be awake gets
   * three chances, and the last answer, or failure, is passed on. A 503 doesn't
   * count as an answer, whoever says it: something isn't there at the moment.
   * (If our server has tried for a while itself, it isn't sent to look again.)
   */
  patiently(send, signal) {
    return this._hold(async () => {
      for (let tries = 0, left = 3; ; tries++) {
        const awake = this.awake, began = Date.now();
        if (!awake) this.wake();                             // so that people are told
        let answer = null, failure = null;
        try {
          answer = await send();
        } catch (err) {
          if (!(err instanceof TypeError)) throw err;        // not the connection: called off, or no sign-in
          failure = err;
        }
        if (answer && answer.status !== 503 && !notOurs(answer)) {
          if (isFromServer(answer)) this.answered();
          return answer;
        }
        const thorough = answer && !notOurs(answer) && Date.now() - began > THOROUGH;
        if (awake && (!--left || thorough)) {
          if (failure) throw failure;
          return answer;
        }
        await this._pause(backOff(tries), signal);
      }
    });
  }

  async _hold(work) {
    if (++this._held === 1) this._spread();
    try { return await work(); } finally { if (--this._held === 0) this._spread(); }
  }

  _tell(state) {
    if (state === this.state) return;
    this.state = state;
    this._spread();
  }

  _spread() { for (const fn of this._followers) fn(this.state, this._held > 0); }

  /** Resolves after a while or with the next nudge(); rejects when the signal calls it off. */
  _pause(ms, signal) {
    return new Promise((resolve, reject) => {
      const done = (settle) => () => {
        clearTimeout(timer);
        this._pauses.delete(go);
        if (signal) signal.removeEventListener("abort", stop);
        settle();
      };
      const go = done(resolve), stop = done(() => reject(new DOMException("Aborted", "AbortError")));
      const timer = ms < Infinity ? setTimeout(go, ms) : 0;
      this._pauses.add(go);
      if (!signal) return;
      if (signal.aborted) stop(); else signal.addEventListener("abort", stop);
    });
  }
}

export const server = new Server({
  // The settings are in the page already: this only wakes the server up.
  async ask() {
    // Not for long: a question that got lost in a tunnel stays lost, and the next one gets through.
    const response = await fetch("/api/config", { cache: "no-store", signal: AbortSignal.timeout?.(10000) });
    return response.ok;
  },
});
