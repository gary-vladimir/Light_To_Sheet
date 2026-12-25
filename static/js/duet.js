// The song and a video of it, kept in step. One of the two is heard and leads,
// the other follows. Nothing in here touches the page, so that it can be tried
// with clocks that are made up (tests/js/original.test.mjs).
//
//   song    the app's player: playing, waiting, stalled, time, start, end, rate,
//           and play(), pause(), seek(t), sync(t), setStalled(on)
//   video   one of the players in videos.js: state, time, duration, rate, rates,
//           exact, stumbles, and play(), pause(fade), seek(t), setRate(rate)
//
// A video can't do what a score can: it takes a moment to start and to jump, it
// stops to load, and YouTube says only now and then where it is. So the song
// waits for the video whenever that isn't running, and what is off by a little
// is made up for by running a shade faster or slower, never by a jump back.
// Only a silent file in Safari does jump: there it stands still for up to a
// second whenever its speed changes.

const FAR = 0.4;            // seconds apart from which on it takes a jump to meet again …
const VERY_FAR = 1;         // … and where a jump costs more than hurrying: on YouTube
const CLOSE = 0.05;         // a silent video that is no further off than this is left alone
const GENTLY = 0.5;         // seconds in which most of a small error is made up for
const SPEEDS = [0.5, 0.75, 0.9, 1.1, 1.25, 1.5, 2];      // what a silent file is held back or hurried by: nobody hears it
const PATIENCE = 0.6;       // how long the song plays on while a silent video is loading
const UNHEARD = 0.7;        // seconds without a new time after which a video has stopped, whatever it says
const SETTLES = 0.4;        // how long YouTube takes to tell the right time after a change of speed
const LATEST = 0.2;         // an answer that is further behind isn't late: the video has been held up
const OWN_DOING = 1;        // for this long a change in the video is put down to what it was told

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Where a video is, for players that say so only now and then. Between two
 * answers its time is worked out, and an answer isn't taken at its word: it can
 * come late but never early. So one that is further on than expected is right,
 * and one that lags behind has mostly just been on its way for longer.
 */
export class Reckoning {
  /** @param exact  its answers are never late */
  constructor(exact = false) {
    this.exact = exact;
    this.rate = 1;
    this.forget();
  }

  forget() { this.said = this.first = this.time = null; this.at = this.saidAt = 0; }

  /** The video says this is its time now. Unless it can be trusted, that only shows that it is alive. */
  hear(now, time, trusted = true) {
    if (time === this.said) return;
    if (this.said === null) this.first = time;
    if (this.said === null || trusted) {
      const late = this.said === null ? 0 : this.when(now) - time;
      this.time = this.exact || late < 0 || late > LATEST ? time : time + late * 0.9;
      this.at = now;
    }
    this.said = time;
    this.saidAt = now;
  }

  /** From now on it runs at this rate. */
  turn(now, rate) {
    if (this.said !== null) { this.time = this.when(now); this.at = now; }
    this.rate = rate;
  }

  /** What time it shows now. */
  when(now) { return this.time + (now - this.at) * this.rate; }

  /** Whether its time has moved since it was first heard. */
  get moved() { return this.said !== this.first; }

  /** For how long it has said nothing new. */
  silence(now) { return now - this.saidAt; }
}

/**
 * How much of an error the song makes up for within the next dt seconds. It
 * runs at most two fifths faster or slower, so the playhead never turns back.
 */
export function nudge(error, dt, rate) {
  if (Math.abs(error) < 0.004) return 0;
  const most = 0.4 * rate * dt;
  return clamp((error * dt) / GENTLY, -most, most);
}

/**
 * How fast a silent video has to run to meet the song again when it is `late`
 * by so many seconds, or null when only a jump will do.
 * @param speed  how fast it runs now. If that isn't the song's rate it is being
 *               corrected, and goes on until it is really there
 * @param rates  the few speeds it can run at; null: any
 */
export function steer(late, rate, speed = rate, rates = null) {
  if (Math.abs(late) > (rates ? VERY_FAR : FAR)) return null;
  const hurrying = Math.sign(speed - rate);
  if (hurrying ? late * hurrying < CLOSE / 4 : Math.abs(late) < CLOSE) return rate;
  // Of the speeds on offer, the one that brings it there in a third of a second. YouTube is slow to react: half a second.
  const wanted = rate + late * (rates ? 2 : 3);
  const side = (rates || SPEEDS.map((s) => s * rate)).filter((r) => (late > 0 ? r > rate : r < rate));
  return side.reduce((best, r) => (best === null || Math.abs(r - wanted) < Math.abs(best - wanted) ? r : best), null) ?? rate;
}

/** Whether a video of this length can be the one the notes were read from. */
export function sameLength(seconds, expected) {
  if (!(seconds > 0) || !isFinite(seconds) || !(expected > 0)) return true;      // nobody knows
  return Math.abs(seconds - expected) <= Math.max(1.5, expected * 0.01);
}

/** The id of the video behind a YouTube link, or null. */
export function youtubeId(link) {
  let url;
  try { url = new URL(link); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  const path = url.pathname.split("/").filter(Boolean);
  let id = null;
  if (host === "youtu.be") id = path[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = ["embed", "shorts", "live", "v"].includes(path[0]) ? path[1] : url.searchParams.get("v");
  }
  return /^[\w-]{11}$/.test(id || "") ? id : null;
}

export class Duet {
  /** now: a clock that only ever goes forward, in seconds. */
  constructor(song, video, now) {
    this.song = song;
    this.video = video;
    this.now = now;
    this.videoLeads = false;       // the original is heard: the song follows it
    this.reckoning = new Reckoning(video.exact);
    this.slack = video.stumbles ? 0.07 : video.exact ? 0.02 : 0.2;       // seconds apart that don't call for a jump
    this.asked = false;            // the video has been told to play
    this.toldAt = -Infinity;       // when it was last told anything
    this.aim = null;               // where it was told to go, until it says that it is there: { time, at }
    this.jumpedAt = -Infinity;     // when that was
    this.ahead = 0.1;              // how long a jump takes the video; learned from the last one
    this.landing = false;          // it has jumped and the song hasn't waited: see how late it comes
    this.lostAt = null;            // since when it isn't running although it should
    this.turnedAt = -Infinity;     // when it was last told to run faster or slower
    this._since = null;            // since when it says it runs
    this._last = 0;
  }

  /** For how many seconds the video has been awaited; 0 while all is well. */
  get waited() { return this.song.playing && this.lostAt !== null ? this.now() - this.lostAt : 0; }

  setLead(videoLeads) { this.videoLeads = videoLeads; }

  // ---- what happens to the song ----------------------------------------
  /** The song has started or stopped. */
  songChanged() {
    const { song, video } = this;
    if (song.playing) {
      // They start together: the song stands still until the video runs.
      song.setStalled(true);
      if (Math.abs(video.time - song.time) > this.slack) this._jump(song.time);
      this._play();
      return;
    }
    this.lostAt = null;
    this.landing = false;
    if (!this.asked) return;
    const now = this.now(), time = this._hears(now) ? this.reckoning.when(now) : null;
    const over = song.time >= song.end - 0.05;
    // At the end of the song the last chord of the original may ring on for a moment.
    this._pause(over && this.videoLeads ? 1.5 : 0);
    if (over) return;
    // Both rest on the same picture.
    if (this.videoLeads && time !== null) song.sync(video.exact ? video.time : time);
    else if (video.exact && Math.abs(video.time - song.time) > this.slack) this._jump(song.time);
  }

  /** The song has jumped. */
  songJumped() {
    const { song } = this;
    if (this._ownJump) return;
    if (!song.playing) { this._jump(song.time); return; }
    if (this.videoLeads) {
      song.setStalled(true);
      this._jump(song.time);
    } else {
      // The song goes on; the video aims for where it will be by then.
      this.landing = true;
      this._jump(song.time + this.ahead * song.rate);
    }
    this._play();                                       // it may have come to its end before
  }

  /** The song has skipped a little, for someone who plays ahead of it. A silent video just hurries after it. */
  songLeapt() { if (this.videoLeads) this.songJumped(); }

  // ---- what happens to the video ---------------------------------------
  /** The video has started, stopped, or begun or finished loading. */
  videoChanged() {
    const { song, video } = this;
    if (song.playing) {
      this.tick();
    } else if (video.state === "playing") {
      // Nobody here asked for it: it was started in the video itself. Unless it
      // is only now getting round to what it was told a moment ago.
      if (this.now() - this.toldAt < OWN_DOING) { video.pause(); return; }
      this._quietly(() => song.seek(video.time));
      song.play();
    }
  }

  // ---- while they play -------------------------------------------------
  /** To be called for every picture while the song plays. */
  tick() {
    const { song, video, reckoning } = this;
    const now = this.now(), dt = clamp(now - this._last, 0, 0.1);
    this._last = now;
    if (!song.playing) return;

    // Someone is practising and the song waits for the right notes: so does the video.
    if (song.waiting === this.asked) {
      if (this.asked) { this._pause(); this.lostAt = null; } else this._play();
    }
    if (!this.asked) return;
    // The video is over, or too short: the song plays on alone.
    if (video.state === "ended" || song.time > video.duration) {
      this.lostAt = null;
      song.setStalled(false);
      return;
    }
    // Nobody here asked it to stop: it was stopped in the video itself.
    if (video.state === "paused" && now - this.toldAt > OWN_DOING) { song.pause(); return; }

    // A new speed: with a jump at the same moment it doesn't stumble.
    if (video.stumbles && video.rate !== song.rate) {
      this._run(song.rate);
      this.songJumped();
    }

    if (!this._hears(now)) {
      if (this.lostAt === null) this.lostAt = now;
      if (this.videoLeads || now - this.lostAt > PATIENCE) song.setStalled(true);
      return;
    }
    if (this.videoLeads) this._followVideo(reckoning.when(now), dt); else this._steerVideo(reckoning.when(now), now);
  }

  _followVideo(time, dt) {
    const { song, video } = this;
    this._run(song.rate);
    this.lostAt = null;
    if (time < song.start - 0.1) { song.setStalled(true); return; }     // still in its introduction
    if (song.stalled) {
      song.setStalled(false);
      song.sync(time);
    } else if (Math.abs(time - song.time) > FAR) {
      this._quietly(() => song.seek(time));                              // the video was moved
    } else {
      const step = nudge(time - song.time, dt, song.rate);
      if (step) song.sync(song.time + step);
    }
  }

  _steerVideo(time, now) {
    const { song, video } = this;
    let late = song.time - time;
    if (song.stalled) {
      // The song had played on a little while the video was loading. That catches up first.
      if (late > 0.03 && late < 2 * PATIENCE) return;
      song.setStalled(false);
      // The video has been running for a moment: the song starts where it is by now.
      if (late < 0 && late > -FAR) { song.sync(time); late = 0; }
    }
    this.lostAt = null;
    if (this.landing) {
      this.landing = false;
      this.ahead = clamp(this.ahead + (late / song.rate) * 0.7, 0, 0.8);
    }
    if (video.stumbles) {
      // It can't be held back or hurried. It jumps again until it lands close enough: every jump learns from the last one.
      if (Math.abs(late) > this.slack && now - this.jumpedAt > 0.4) this.songJumped();
      return;
    }
    const speed = steer(late, song.rate, video.rate, video.rates);
    if (speed !== null) this._run(speed);
    else if (now - this.jumpedAt > 1.5) this.songJumped();
  }

  /** Whether the video is running (not starting, jumping or loading); if so, take down its time. */
  _hears(now) {
    const { video, reckoning, aim } = this;
    if (video.state !== "playing") {
      this._since = null;
      reckoning.forget();
      return false;
    }
    if (this._since === null) this._since = now;
    const time = video.time;
    if (aim) {
      // For a moment after a jump YouTube still tells the time from before it.
      const past = now - aim.at;
      if (past < 4 && (time < aim.time - 0.3 || time > aim.time + 0.3 + past * video.rate)) return false;
      this.aim = null;
    }
    // What YouTube says is only right again a while after a change of speed.
    reckoning.hear(now, time, video.exact || now - this.turnedAt > SETTLES);
    // Saying "playing" is one thing. A player that is exact can be seen to move.
    if (!reckoning.moved && now - this._since < (video.exact ? UNHEARD : 0.15)) return false;
    return reckoning.silence(now) < UNHEARD;
  }

  // ---- telling the video -----------------------------------------------
  _play() {
    this.asked = true;
    this.lostAt = this.toldAt = this.now();
    this._since = null;
    this.reckoning.forget();
    this._run(this.song.rate);
    this.video.play();
  }

  _pause(fade = 0) {
    this.asked = false;
    this.toldAt = this.now() + fade;
    this.video.pause(fade);
  }

  _jump(time) {
    time = Math.max(time, 0);                          // one can look at what comes before the song
    this.toldAt = this.jumpedAt = this.now();
    this.aim = { time, at: this.now() };
    this._since = null;
    this.reckoning.forget();
    this.video.seek(time);
  }

  _run(rate) {
    if (rate === this.video.rate) return;
    this.turnedAt = this.now();
    this.reckoning.turn(this.turnedAt, rate);
    this.video.setRate(rate);
  }

  /** Move the song without sending the video there: that is where it came from. */
  _quietly(fn) {
    this._ownJump = true;
    fn();
    this._ownJump = false;
  }
}
