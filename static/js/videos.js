// A video to play along with the song, from a file or from YouTube. Both have
// the same face, the one the Duet works with (duet.js):
//
//   state      "playing", "paused", "loading", "ended", or "idle" before the first picture
//   time       where it is, and duration, in seconds
//   rate       how fast it has been told to run; rates: the speeds it can run at, null for any
//   exact      its time is right at every moment, not just now and then
//   stumbles   whenever its speed changes, the picture stands still for a moment
//   silent     it has no sound
//   play(), pause(fade), seek(t), setRate(rate), setVolume(0…1), setMuted(on), close()
//
// It says "ready" when it can be played, "change" when its state has changed,
// "blocked" when the browser wants a click before it plays, and "refused" when
// there is nothing to be had; why then tells the reason.

class Video extends EventTarget {
  constructor() {
    super();
    this.why = null;
    this._volume = 1;
    this._fading = 0;
    this._gone = new AbortController();              // its listeners go with it
  }

  _listen(target, type, fn) { target.addEventListener(type, fn, { signal: this._gone.signal }); }
  _emit(type) { if (!this._gone.signal.aborted) this.dispatchEvent(new Event(type)); }
  _refuse(why) { this.why = why; this._emit("refused"); }

  setVolume(volume) { this._volume = volume; this._loud(volume); }

  /** Stop, at once or fading away over so many seconds. */
  pause(fade = 0) {
    this._stopFading();
    if (!fade) { this._halt(); return; }
    const from = performance.now();
    this._fading = setInterval(() => {
      const left = 1 - (performance.now() - from) / 1000 / fade;
      if (left > 0) { this._loud(this._volume * left); return; }
      this._halt();
      this._stopFading();
    }, 50);
  }

  _stopFading() {
    if (!this._fading) return;
    clearInterval(this._fading);
    this._fading = 0;
    this._loud(this._volume);
  }

  close() {
    this._stopFading();
    this._gone.abort();
  }
}

/** A video file, played by the browser itself. It stays on this device. */
export class FileVideo extends Video {
  constructor(blob) {
    super();
    this.exact = true;
    this.rates = null;
    this.stumbles = "GestureEvent" in window;        // that is Safari, and it can take a second (WebKit bug 163433)
    this._next = null;                               // where to go once the jump under way has landed
    const el = this.el = document.createElement("video");
    el.playsInline = true;
    el.preload = "auto";
    el.disablePictureInPicture = true;
    for (const type of ["playing", "pause", "waiting", "seeking", "ended"]) this._listen(el, type, () => this._emit("change"));
    this._listen(el, "seeked", () => {
      if (this._next === null) { this._emit("change"); return; }
      el.currentTime = this._next;
      this._next = null;
    });
    this._listen(el, "canplay", () => {
      if (this._ready || this.why) return;
      this._ready = true;
      // Sound without a picture: the browser knows the box but not what is in it.
      if (el.videoWidth) this._emit("ready"); else this._refuse("unplayable");
    });
    this._listen(el, "error", () => this._refuse("unplayable"));
    this._address = URL.createObjectURL(blob);
    el.src = this._address;
    el.load();                                       // within a click, which lets Safari play it with sound later
  }

  get state() {
    const { el } = this;
    if (el.ended) return "ended";
    if (el.paused) return "paused";
    return el.seeking || el.readyState < 3 ? "loading" : "playing";
  }
  get time() { return this._next ?? this.el.currentTime; }
  get duration() { return this.el.duration; }
  get rate() { return this.el.playbackRate; }

  /** Every browser has its own way of telling this, and some don't. */
  get silent() {
    const { audioTracks, mozHasAudio, webkitAudioDecodedByteCount } = this.el;
    if (audioTracks) return audioTracks.length === 0;
    return mozHasAudio === false || webkitAudioDecodedByteCount === 0;
  }

  play() {
    this._stopFading();
    this.el.play().catch((err) => { if (err.name === "NotAllowedError") this._emit("blocked"); });
  }
  _halt() { this.el.pause(); }

  /** One jump at a time: while somebody drags, a new one every moment would never let a picture through. */
  seek(t) {
    if (this._fading) this.pause();
    if (this.el.seeking) this._next = t; else this.el.currentTime = t;
  }

  setRate(rate) { this.el.playbackRate = rate; }
  setMuted(on) { this.el.muted = on; }
  _loud(volume) { this.el.volume = volume; }

  close() {
    super.close();
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();                                  // lets go of the file
    this.el.remove();
    URL.revokeObjectURL(this._address);
  }
}

const SCRIPT = "https://www.youtube.com/iframe_api";
const PATIENCE = 15;                                 // seconds for YouTube to answer
const STATES = { "-1": "idle", 0: "ended", 1: "playing", 2: "paused", 3: "loading", 5: "idle" };
const REASONS = { 100: "gone", 101: "elsewhere", 150: "elsewhere" };

let script = null;
/** YouTube's script. It is asked for when somebody wants to see a video from there, and not before. */
function youtube() {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (!script) {
    script = new Promise((resolve, reject) => {
      const tag = Object.assign(document.createElement("script"), { src: SCRIPT });
      window.onYouTubeIframeAPIReady = () => resolve(window.YT);
      tag.onerror = reject;
      setTimeout(reject, PATIENCE * 1000);
      document.head.append(tag);
    });
    script.catch(() => { script = null; });          // so that it can be tried again
  }
  return script;
}

/** A video on YouTube, in YouTube's own player: whole, and with nothing on top of it. */
export class YouTubeVideo extends Video {
  constructor(id, at) {
    super();
    this.exact = false;
    this.silent = false;
    this.rate = 1;
    this._start = at;                                // where to begin; null once it has been played
    this._next = null;                               // where to go next, while the last jump is still fresh
    this._resting = 0;
    this.el = document.createElement("div");
    this.el.className = "original-youtube";
    this._keepKeyboard();
    this._open(id);
  }

  async _open(id) {
    const late = setTimeout(() => this._refuse("unreachable"), PATIENCE * 1000);
    try {
      const YT = await youtube();
      if (this._gone.signal.aborted) return;
      this.player = new YT.Player(this.el.appendChild(document.createElement("div")), {
        host: "https://www.youtube-nocookie.com",
        videoId: id,
        width: "100%",
        height: "100%",
        // The studio has the buttons, and a second set of them would only disagree with it.
        playerVars: { controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, playsinline: 1, rel: 0, start: Math.floor(this._start) },
        events: {
          onReady: () => { clearTimeout(late); this.setVolume(this._volume); this._emit("ready"); },
          onStateChange: () => this._emit("change"),
          onAutoplayBlocked: () => this._emit("blocked"),
          onError: ({ data }) => { clearTimeout(late); this._refuse(REASONS[data] || "broken"); },
        },
      });
    } catch {
      clearTimeout(late);
      this._refuse("unreachable");
    }
  }

  /**
   * A click into the video would take the keyboard along, and with it the space
   * bar and all the shortcuts. Who got there with the Tab key may stay.
   */
  _keepKeyboard() {
    let tabbed = false;
    this._listen(document, "keydown", (e) => { tabbed = e.key === "Tab"; });
    this._listen(document, "pointerdown", () => { tabbed = false; });
    this._listen(window, "blur", () => setTimeout(() => {
      if (!tabbed && this.el.contains(document.activeElement)) { document.activeElement.blur(); window.focus(); }
    }));
  }

  get state() { return STATES[this.player.getPlayerState()] || "idle"; }
  get time() { return this._start ?? this._next ?? this.player.getCurrentTime(); }
  get duration() { return this.player.getDuration() || NaN; }
  get rates() { return this.player.getAvailablePlaybackRates(); }

  play() {
    this._stopFading();
    if (this._start !== null) {
      this.player.seekTo(this._start, true);
      this._start = null;
    }
    this.player.playVideo();
  }
  _halt() { this.player.pauseVideo(); }

  seek(t) {
    if (this._fading) this.pause();
    // Before the first picture a jump would start it.
    if (this._start !== null) { this._start = t; return; }
    this._next = t;
    if (!this._resting) this._jump();
  }

  /** While somebody drags, a few jumps a second are plenty. */
  _jump() {
    this.player.seekTo(this._next, true);
    this._next = null;
    this._resting = setTimeout(() => {
      this._resting = 0;
      if (this._next !== null) this._jump();
    }, 200);
  }

  setRate(rate) { this.rate = rate; this.player.setPlaybackRate(rate); }
  setMuted(on) { if (on) this.player.mute(); else this.player.unMute(); }
  _loud(volume) { this.player?.setVolume?.(Math.round(volume * 100)); }

  close() {
    super.close();
    clearTimeout(this._resting);
    this.player?.destroy?.();
    this.el.remove();
  }
}
