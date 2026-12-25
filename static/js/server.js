// Is the server there? It sleeps while nobody uses it and needs some seconds to
// wake up, and a phone loses its connection now and then. The page is there
// long before, so:
//
//   await server.ready(signal)            before anything that changes something
//   await server.patiently(send, signal)  for requests that only read: they are
//                                         repeated until the server answers
//   server.follow((state) => …)           to tell people what they are waiting for
//
// The states are "unknown" (asked a moment ago), "waking", "offline", "lost"
// (no answer for a long while; it keeps asking) and "awake". There is nothing of
// the page in here, so that it can be tested by itself.

const SLOW = 1500;                       // an answer that takes longer than this comes from a sleeper
const LOST = 45000;                      // and after this long something else must be wrong
const NAP = 10 * 60 * 1000;              // Google puts an idle server to sleep after about 15 minutes

/** Was this answered by the platform in front of our server? Its errors are web pages, ours are JSON. */
export const notOurs = (response) => [429, 500, 502, 503, 504].includes(response.status)
  && !/json/.test(response.headers.get("Content-Type") || "");

const backOff = (tries) => Math.min(300 * 1.7 ** tries, 5000);

export class Server {
  /** ask() puts one harmless question to the server and resolves to whether it was answered. */
  constructor({ ask, online = () => navigator.onLine !== false }) {
    this.ask = ask;
    this.online = online;
    this.state = "unknown";
    this.heard = -Infinity;              // when it last answered
    this._followers = [];
    this._pauses = new Set();            // ends every wait there is at the moment
    this._asking = false;
  }

  /** It answered not long ago, so it won't have gone to sleep. */
  get awake() { return Date.now() - this.heard < NAP; }

  follow(fn) { this._followers.push(fn); }

  /** Something came back from it. */
  answered() {
    this.heard = Date.now();
    this._tell("awake");
    this.nudge();
  }

  /** Try again now instead of later: the connection is back, or someone else got through. */
  nudge() { for (const go of [...this._pauses]) go(); }

  /** Resolves as soon as the server answers, and keeps asking until then. */
  async ready(signal) {
    if (!this.awake && !this._asking) this._keepAsking();
    while (!this.awake) await this._pause(Infinity, signal);
  }

  /**
   * Send a request that only reads something: send() is called until our server
   * answers. One that is known to be awake gets two more chances, one that may be
   * waking up as many as it takes. The last answer, or failure, is passed on.
   */
  async patiently(send, signal) {
    let since = Date.now();
    for (let tries = 0; ; tries++) {
      const awake = this.awake;
      let answer = null, failure = null;
      try {
        answer = await send();
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;          // not the connection: called off, or no sign-in
        failure = err;
      }
      if (answer && !notOurs(answer)) { this.answered(); return answer; }
      if (!this.online() && !awake) since = Date.now();      // being offline doesn't count
      if (awake ? tries >= 2 : Date.now() - since > LOST) {
        if (failure) throw failure;
        return answer;
      }
      if (!awake) this.ready();                              // so that people are told
      await this._pause(this.online() || awake ? backOff(tries) : Infinity, signal);
    }
  }

  async _keepAsking() {
    this._asking = true;
    let since = Date.now();
    const judge = () => {
      const waited = Date.now() - since;
      this._tell(!this.online() ? "offline" : waited >= LOST ? "lost" : waited >= SLOW ? "waking" : "unknown");
    };
    judge();
    const watch = setInterval(judge, 250);
    for (let tries = 0; !this.awake; tries++) {
      if (!this.online()) {
        await this._pause(Infinity);
        since = Date.now();
        tries = -1;
      } else if (await this.ask().catch(() => false)) {
        this.answered();
      } else if (!this.awake) {
        await this._pause(backOff(tries));
      }
    }
    clearInterval(watch);
    this._asking = false;
  }

  _tell(state) {
    if (state === this.state) return;
    this.state = state;
    for (const fn of this._followers) fn(state);
  }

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
    const response = await fetch("/api/config", { cache: "no-store", signal: AbortSignal.timeout?.(30000) });
    return response.ok;
  },
});
