# Light to Sheet

Turn a Synthesia-style piano video — notes falling onto a keyboard — into
**sheet music**, a **MIDI file**, and a **piano roll you can play back**.

**Live app:** [video2notes.app](https://video2notes.app)

![The studio: piano roll on the left, engraved score on the right](docs/screenshot.jpg)

It reads the *picture*: every falling block is a note, its column says which
key, its length says how long, and its colour says which hand. That makes it
exact where audio transcription guesses. Then it *listens*, for what a picture
can't show: the pedal, the dynamics, and the octave of a keyboard that is only
partly in view.

## What you get

| File | What it is |
|---|---|
| `sheet.musicxml` | The score: grand staff, key and time signature, tempo, beams, ties, triplets, two voices per hand, rolled chords, fermatas, key changes, chord names. Opens in MuseScore, Sibelius, Dorico, Finale, flat.io. The web app renders and prints it. |
| `song.mid` | The performance, timed exactly as in the video, with a tempo map so bar lines fall in the right place in a DAW. Right hand on track 1, left hand on track 2. |
| `transcription.json` | Everything, in one document: every note with start, end, hand and colour, the beat grid, the keyboard that was found, and any warnings. |
| `roll.jpg` | The whole video unrolled into one strip — what the decoder actually saw. |
| `keyboard.jpg` | The video's background with the detected keys and scan lines drawn in. |

Before transcribing, the web app shows the video with the keys it found drawn
over it. Usually that's a glance and a click. When a video is cropped, tilted,
or shows only a few octaves, drag the edges onto the keyboard (**Snap to keys**
does the last millimetre), straighten the picture, name the first key, and pick
the part of the video to use. While the video is being read, the page says how far
it has got (0:12 of 0:36).

In the web app the result opens in a studio: the piano roll and the score, side
by side or one of them alone (<kbd>V</kbd>), with one playhead through both and a
built-in piano. On a phone, one of them fills the screen.

- **Practise.** Connect a digital piano or tap the keys on the screen, choose a
  hand, and the song waits at every chord until you have found it. Afterwards it
  says which bars held you up and repeats them more slowly. Or play along: slow
  it down, mute a hand, loop a few bars (the score marks them), switch on a
  metronome that ticks on the detected beats.
- **Read.** The *music stand* shows the score alone on the whole screen, in pages
  that turn by themselves while the song plays, and otherwise with a tap or a
  page-turning pedal. Notes can be larger or smaller, the paper light or dark, and
  both are remembered on the device.
  Point at any note, in the score or the piano roll, and its name appears ("F♯,
  octave 4, right hand").
- **Fingering, dynamics, pedal.** Switched on, the piano roll says which finger
  plays each note, and the score says it where a reader needs to know. Dynamics
  and pedal marks come from the video's sound.
- **Watch.** *Original video* plays the recording in step with the score, from
  YouTube or from a file that never leaves your device. Outlines over its falling
  notes show what was read, so a missed one stands out.
- **Correct.** *Add notes* shows the video under the piano roll, and a click puts
  in what was missed. A note that is picked, in the piano roll or in the score, has
  a menu for its pitch, start, length and hand; in the roll it can be dragged, too.
  A click where the score lacks a note offers *Add a note here*, which leads to that
  moment in the piano roll and back.
  Where smoke or other effects hid something, the app asks: "Is this a note?" The
  score is engraved again around every change (rests, stems, beams, ties and ledger
  lines included). Every change can be undone, and corrections made on two devices
  come together.
- **Re-notate.** Tempo, time signature, key, bar-line position, octave and hand
  split can be changed. Where two readings of the bars fit almost equally well (a
  freely played piece), the other one is offered as a single click. The score,
  the MIDI file and playback follow, and a loop stays with its music.
- **Print.** *Print or save PDF* lays the score out on pages, with the notes sized to
  fill them. What you changed a second ago is in it.

When you come back, the page and your list of songs open at once, even while the
server is still waking up or you are offline. It can be installed as an app. The
**?** in the studio says in a few sentences what can be done there, and lists the keys.

No video to hand? **Try it with a sample** on the start page runs a short
bundled video through the whole pipeline.

## Quick start

You need **Python 3.11+** and **FFmpeg** (`brew install ffmpeg` / `apt install ffmpeg`).
For YouTube links you also need **Deno ≥ 2** (yt-dlp uses it).

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
```

The repo's devcontainer (`.devcontainer/`) has all of this preinstalled.

### Web app

```bash
DEBUG=1 python app.py
```

Open <http://localhost:5000>. `DEBUG=1` turns sign-in off and keeps your songs
on local disk, so nothing from Google is needed. Paste a YouTube link or drop
a video, press **Transcribe**, check the keyboard, and press **Transcribe** again.

### Command line

```bash
python main.py video.mp4                      # writes ./video/sheet.musicxml, song.mid, …
python main.py "https://youtu.be/…" -o out/
python main.py video.mp4 --from 0:12 --to 2:40 --time 3/4 --bpm 104
python main.py cropped.mp4 --keys C3-C6 --edges 2,97.5 --tilt -1.5
python main.py --help
```

### Tests

```bash
pip install -r requirements-dev.txt
pytest
```

The suite renders its own Synthesia-style videos from known notes (see
`tests/synth.py`), runs the engine on them, and checks what comes back against
the truth — different keyboard sizes and positions, block styles, colours, printed
note names, smoke, sparkles and title cards. The musical half is tested on a dozen piano textures
with known bars (Alberti bass, stride, waltzes, 6/8, pickups, a drifting
tempo), and the web API on sign-in, privacy between users, corrections,
cancelling, and both library backends (the cloud one against in-memory
stand-ins for Firestore and Cloud Storage).

The page has tests of its own, which `pytest` runs too if Node and Chrome are
there: the calculations in `tests/js/` (Node 22 or later), and the page itself,
used in a real browser by mouse, finger and keyboard, in `tests/browser/`. They
need no packages. GitHub Actions runs everything on every push
(`.github/workflows/tests.yml`). The browser is Chrome. The page has also been tried
in Safari's engine, not yet in Firefox.

### Checking the engine on real songs

The tests draw their own videos. Real ones have more to them (filmed keyboards, all sorts of effects), so check a
change to the engine on them too:

```bash
python tools/benchmark.py --save     # before the change: remember the numbers
python tools/benchmark.py            # after it: what got better or worse, song by song
```

It reads every video in `downloaded_videos/` and compares the notes with the picture of the falling blocks, without
asking the note reader. It counts blocks without a note (missed), notes without a block (invented) and notes that start
or end elsewhere than their block (off). The exit code is 1 when something got worse. Places hidden by neighbouring
blocks are not judged.

- `--song NAME` reads only videos with this in their name, `--jobs N` sets how many are read at once.
- `--pictures out/` draws every suspicious place, to judge by eye.

To add a song, put its video into `downloaded_videos/`. If you have the printed sheet, put `<video name>.truth.json`
next to it, and the score is compared with it as well:

```json
{"quarters_per_bar": 4, "notes": [[1, 0, "E2", "L"], [1, 1.5, "F#4", "R", 2]]}
```

Each note is the bar, the quarter notes after the bar line, the pitch, the hand and, if you like, the least length in
quarter notes. `tools/truth.py` explains the details. Videos, sheets and results stay in that folder, which git ignores.

## How it works

```
video ─► survey ─► roll ─► notes ─► listen ─► hands ─► rhythm ─► harmony ─► score ─► MusicXML / MIDI
         └────── looking and listening ───────┘    └─────────────── music ───────────────┘
```

Looking at a 2-minute 360p video takes about 3 seconds; a 5½-minute 1080p60
one about 20. The music half takes a fraction of a second, which is why its
settings can be changed live.

### 1. Survey — `src/survey.py`, `src/keyboard.py`

A few short bursts of frames are sampled from across the video.

- **Background.** The per-pixel median over time erases everything that moves
  (the notes) and leaves the scene. Unlike calibrating on the first seconds,
  this survives intros, title cards and fades.
- **Keyboard.** Black keys are a row of dark bars of equal width in groups of
  two and three. Folding their positions modulo one octave tells which is C♯,
  D♯, F♯, G♯, A♯; a curve through them maps key positions to pixels with
  sub-pixel accuracy. The keyboard may sit anywhere in the frame, show fewer
  than 88 keys, be cropped at the edges, or be a filmed keyboard with lens
  distortion.
- **Straightening.** A camera is rarely level. The keys are looked for in the
  picture as it is and turned a few degrees either way; the turn that makes
  the row of keys lowest is the one that levels it, and is only used when it
  helps clearly.
- **By hand.** All of this can be overruled: an *alignment* (left and right
  edge, landing line, first and last key, tilt) says where the keyboard is
  when it can't be recognised, or was recognised wrongly.
- **Scroll speed.** How fast the notes fall, measured by correlating the edges
  of the blocks between frames.

![The detected keyboard and scan lines](docs/keyboard.jpg)

### 2. Roll — `src/roll.py`

Notes scroll at a constant speed, so a single row of pixels sees every note
pass. Each frame contributes the thin band that scrolled past since the
previous frame; stacked, the bands tile the whole performance into one
continuous piano-roll image. Time resolution becomes a matter of pixels, not
frame rate, and the gap between two repeated notes can't fall between frames.

Two scan lines are read, and whatever is a note crosses the upper one and then
the lower one a fixed time later. Comparing the two also measures the true
scroll speed; if the survey was off, the roll is stitched again.

A picture that fades in is brightened first, with the keyboard as the light
meter, so notes falling during the fade count too. And because blocks are often
drawn slightly beside the filmed keys they fall on, `src/lanes.py` measures
where the lanes really are and bends the roll back over the keys.

### 3. Notes — `src/edges.py`, `src/notes.py`

Smoke, glow, sparkles and titles are bright too, and often they cover the
blocks. What tells them apart is how their light arrives. The edge of a block
is a step from dark to bright on both scan lines, the same time apart as the
block needs to fall from one to the other. Smoke swells and fades, and a title
lights both lines at once. So the light is followed column by column from the
step it arrives with to the step it leaves with, and only what lies between
counts, less the smoke that was there before.

Some videos print the notes' names on the blocks, and some draw mere outlines.
A block's two sides are enough: light along both sides of a lane, with none
beyond one of them, can only be that key's block, whatever is dark inside it.

What stays uncertain is not decided in secret. A note read on thin evidence is
marked, and a block that shows on one line only becomes a question: "Is this a
note?"

A white-key block fills its key; a black-key block straddles the boundary
between two white keys and is sometimes drawn as wide as a white one, so a
key's lane also sees its neighbours. Each row of the roll is therefore
explained as a whole: the smallest set of blocks whose known footprints
reproduce what is lit, found exactly by a short dynamic program along the
keyboard. Rows chain into notes; repeated notes are split at the seam between
their blocks; each note keeps the colour it was drawn in.

### 4. Listening — `src/listen.py`

What is on screen says which key and when, exactly. The sound track adds what
can't be seen: which **octave** a cut-off keyboard is in (the detected notes are
compared with the spectrum, octave by octave), how long the **pedal** keeps
a note ringing after its key is released, and how **loud** each note is. In many
videos the sound comes a little after the picture, so how much is measured first.
No sound track, no problem: then this step is skipped.

### 5. Music — `src/hands.py`, `src/rhythm.py`, `src/harmony.py`, `src/score.py`

- **Hands** come from the block colours (grouped by hue, so the darker shade
  used for black keys stays with its hand). One-colour videos are split by
  reach instead.
- **Beat and metre.** An onset curve is beat-tracked with a dynamic program
  that follows a drifting pulse, so live performances are followed rather than
  ruled over. Then every plausible reading is tried — how long the beat is,
  whether it divides in two or three, how many beats make a bar, where the bar
  lines fall — and judged as a musician would: are its strong positions where
  the music is heavy (both hands together, long notes, the left hand's bass
  note), does each of its bars hold one chord, and can the rhythm be written
  down in it. "Many notes at once" is deliberately *not* an accent: an
  accompaniment's off-beat chords have more notes than the bass note they
  answer. Readings that come within a whisker of the winner are kept and
  offered in the studio.
  Chords rolled from the bottom up count as one chord. Where the player
  lingers, the bars pause too (a fermata) and go on afterwards.
- **Key** is estimated from pitch-class weights (Krumhansl–Schmuckler), marked
  down for notes that fall outside the key's scale, and each black-key note is
  spelled as that key would spell it. When a piece moves to another key for
  good, the signature changes there.
- **Corrections** made by hand (a note removed, added, moved to the other hand,
  or given another pitch, start or length) are stored with the song and applied
  before any of the above, so they survive every change of settings. The bars
  stay where they are (`src/steady.py`), except in a stretch where many notes
  were put right.
- **Score.** Onsets snap to sixteenths (or triplets where a beat clearly
  divides in three); the release of a long note only to the eighth, which is
  all a reader needs and keeps the page free of sixteenth rests. Each hand
  is a line of chords, cut at bar lines and beats into note values that exist,
  tied and beamed. What a hand holds while it plays on, with a finger or in the
  pedal, is a **second voice** with stems the other way. Notes struck together
  but let go a beat or more apart are written that way: the chord, tied on to
  what keeps sounding. Chord names stand above the staff where the harmony is
  clear. A staff changes clef when its hand moves into the other
  register for a while, and passages far above the staff are printed an
  octave lower under an 8va line.
- **Fingering** (`src/fingering.py`) is the most comfortable way for a hand to play
  its whole line, found by dynamic programming. What a stretch, a shift or a thumb
  under the hand costs was set so that the fingerings of the textbooks come out:
  scales, arpeggios and chords in all keys.
- **Dynamics and pedal** (`src/dynamics.py`) come from what was heard. They compare
  the parts of a piece with each other, and only a change that stays is written.
- **Every notehead is traceable.** The score records which note each printed
  head stands for, which is what lets the page be pointed at, lit up while it
  sounds, and corrected note by note.

`src/musicxml.py` and `src/midi.py` write the files; `src/pipeline.py` ties it
all together.

### 6. The page — `static/`, `templates/`

Plain ES modules, no build step. [OpenSheetMusicDisplay](https://opensheetmusicdisplay.org)
engraves the score, and `housestyle.js` goes over it afterwards with what a
publisher would do differently. The piano is computed as well: `strings.js` works
out thirty strings (partials, hammer, a decay in two stages), tuned to
measurements of real pianos, in a fraction of a second. So there are no sounds
to load.

The server sleeps when nobody uses it. A service worker (`static/sw.js`) keeps
the page and the list of songs on the device, so they are there at once. Whoever
wakes the server gets the page first, while OpenCV, Google's libraries and
yt-dlp load in the background (`src/later.py`, `start.sh`; see *Waking up* in
[DEPLOYMENT.md](DEPLOYMENT.md)).

Phones lock and trains go into tunnels. An upload goes on from what has arrived,
and reading a video goes on when the connection breaks (`src/work.py`): the page
finds its song afterwards, also when it was closed meanwhile.

## Web API

All endpoints except `/api/config` and `/api/ready` need `Authorization: Bearer <Firebase ID token>`
(not with `DEBUG=1`).

| Endpoint | What it does |
|---|---|
| `GET /api/config` | Whether sign-in is required, upload limits. |
| `GET /api/ready` | Answers when everything is loaded, or names what can't be. Useful after a deploy. |
| `POST /api/uploads` → `PUT /api/uploads/<id>?offset=N` | Upload a file in 8 MB pieces (Cloud Run rejects bodies over 32 MB). A wrong offset answers 409 with how much the server has, so uploads resume; `GET /api/uploads/<id>` says it too. |
| `POST /api/inspect` | Body `{upload_id \| youtube_url}`. Finds the keyboard without transcribing; the last event of the stream has the `inspection`: size, duration, and `found.alignment` (`null` when no keyboard was recognised). The video stays on the server for the calls below. Takes `work_id` and `after` as well, see `/api/process`. |
| `GET /api/uploads/<id>/frame?t=S` | A picture from the video; `?plate=1` for the scene without the notes. |
| `POST /api/uploads/<id>/detect` | Body `{tilt}`: look for the keyboard again with the picture turned. |
| `DELETE /api/uploads/<id>` | Forget the video, and stop what is being done with it. If its song was finished just before, that stays, and the answer is `{ok: false, job_id}`. |
| `POST /api/process` | Body `{upload_id \| youtube_url, trim_start?, trim_end?, alignment?}`; the alignment is `{x_left, x_right, y_top, low, high, tilt?, octave_known?}`, positions as fractions of the straightened picture, keys as MIDI numbers. The response is a stream of JSON lines: `started`, `progress` events while working, then one `done` (with the finished job) or `error`. Two videos are read at a time (large ones one by one); while others come first, `waiting` says how many (`ahead`). With a `work_id` (a UUID of your choice, which becomes the song's id) the same request can be sent again after the connection broke, with `after`: how many events you have had. (`ping` is none, it only keeps the connection open.) |
| `GET /api/jobs` | Your songs, newest first. |
| `GET /api/jobs/<id>` | One song with its full transcription. |
| `PATCH /api/jobs/<id>` | `{title?, settings?, edits?}` — rename, re-notate with a different tempo, time signature, key, bar-line shift, transposition or hand split, with or without chord names, fingering and dynamics, and/or correct notes. `settings` and `edits` each replace what was there. `edits` is `{deleted: [ids], hands: {id: "L" \| "R"}, changed: {id: {midi?, start?, end?}}, added: [{id, midi, start, end, hand}], dismissed: [positions in maybe], kept: [ids]}`, every part optional. Ids are positions in `detected`; added notes count from 1,000,000. Times are seconds of the video, pitches as detected (before transposition). Send `edits_version` (from the song as opened) with `edits`: if the corrections have changed since, on another device say, nothing is stored and the answer is 409 `changed_elsewhere` with the song as `job`. `edits_sent` holds corrections that were sent just before and are not yet answered. 429 `busy` when two requests already wait for this song. 400 `validation` says that a correction or setting makes no sense, 409 `no_score` that the song is from before the app wrote scores. |
| `DELETE /api/jobs/<id>` | Delete a song. |
| `GET /api/jobs/<id>/files/<name>` | One of the files above (`?download=1` to save it under the song's name). With `sheet.musicxml` comes a header, `Score-Version`: if that isn't the `score_version` of the song, both have been changed since the song was fetched. Send the latter along (`?version=`), and a score that a failed change has left behind is made anew first. |

What goes wrong is answered as `{error_type, error}`, the second in words for
people. Whoever sends videos should know three of them: 400 `upload_gone` (the
video isn't on the server any more, send it again), 429 `rate_limited` (one video per
person every 15 seconds; `wait` says how many are left) and 503 `busy` (several
large videos are being read, there is no room for another one just now).

Songs are stored in Firestore + Cloud Storage when `GCS_BUCKET` is set, and on
local disk otherwise (`src/storage.py`). While the cloud can't be reached, the
answer is 503 `unavailable`, never a library that looks empty, and the app keeps
trying for some minutes to save a song that was just finished.

## Project layout

```
app.py                  Web app (Flask): uploads, streamed progress, library
main.py                 Command line
download_proxy.py       YouTube download proxy for production (runs on a home connection)
src/
  video.py              FFmpeg: probe, grab frames
  survey.py             Background, scroll speed, scan line
  keyboard.py           Find the keyboard, name the keys
  pitch.py              Names of notes, and how far a piano goes
  inspection.py         A first look, for checking the keyboard by hand
  roll.py               Stitch the video into a piano roll
  lanes.py              Line the lanes up with the blocks
  edges.py              Tell falling blocks from smoke, glow and titles
  notes.py              Read notes off the roll
  listen.py             Octave, pedal and loudness from the sound
  hands.py              Left / right hand
  rhythm.py             Beats, tempo, metre
  harmony.py            Key and note spelling
  corrections.py        What a person put right
  steady.py             Keep the bars where they are meanwhile
  fingering.py          Which finger plays which note
  dynamics.py           Dynamics and pedal marks
  score.py              Quantise, voice, engrave
  musicxml.py, midi.py  Writers
  render.py             roll.jpg, keyboard.jpg
  pipeline.py           The whole journey; settings
  storage.py            Library (cloud or local)
  signin.py             Who is asking (Firebase)
  work.py               Work that goes on when nobody is listening
  turns.py              Two videos at a time, in the order in which they came
  patience.py           Connections that have gone dead
  later.py, headstart.py  Load the slow libraries when they are needed
  page.py               The page with its settings and its version
  errors.py             What can go wrong, in plain words
  video_downloader.py   YouTube (proxy in production, yt-dlp locally)
static/, templates/     Frontend: plain ES modules, no build step
static/sample/          The sample video behind "Try it with a sample"
start.sh, Dockerfile    The container for Cloud Run
edge/                   Optional: serve the page from Cloudflare while the server sleeps
tests/                  Synthetic videos with ground truth, and the tests that use them
tests/js, tests/browser  Tests of the page
tools/benchmark.py      Check the engine on real songs (with truth.py and blocks.py)
tools/make_sample.py    Renders the sample video
tools/make_icons.py     Draws the app's icons
```

## Limits worth knowing

- It needs notes **falling down onto a keyboard that is visible** in the frame.
  Sheet-music scroll videos, hands-only videos and notes rising from the
  bottom are not supported.
- Notation is an interpretation. On a live, rubato performance the bar lines
  and note values are approximate (the app says so) — the MIDI stays exact.
- Bars are found reliably when there is an accompaniment to go by: of generated
  test pieces with a stride, waltz, Alberti or 6/8 accompaniment, nearly all
  come out right. Block chords in both hands and unaccompanied melodies give
  much less to hold on to, and the bar lines can land half a bar off — the
  **Bar lines** buttons move them.
- Tempo can come out at half or double (60 vs 120 BPM is a matter of taste):
  that is what the ½× and 2× buttons are for.
- If a video shows only part of a keyboard, its sound tells the octave. Without
  sound (or when it doesn't settle it) the octave is a best guess; name the
  first key before transcribing, or use the **Octave** control afterwards.
- One-colour videos don't say which hand plays what. The split by reach gets
  most of it right, not all: **Correct notes** moves the rest.
- The fingering suits an average hand that plays legato. It is a proposal, not the
  only way.
- Smoke that is nearly opaque hides notes, and so does a very strong glow
  around the blocks. The app asks about the places it isn't sure of. If names
  are printed on the blocks, or these are mere outlines, two neighbouring keys
  struck together may be misread.
- Videos compressed to mush (far below YouTube's 360p) lose notes. 720p is
  the sweet spot; more than that only costs time.
- At most 30 minutes are read at once; of a longer video, choose a part. In the
  web app a video may have 500 MB.

## Deployment

The app runs on Google Cloud Run with Firebase sign-in; see
[DEPLOYMENT.md](DEPLOYMENT.md). YouTube blocks data-centre IPs, so production
downloads go through a small proxy on a home connection; see
[DOWNLOAD_PROXY_SETUP.md](DOWNLOAD_PROXY_SETUP.md).
