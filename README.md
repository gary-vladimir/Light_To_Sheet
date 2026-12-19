# Light to Sheet

Turn a Synthesia-style piano video — notes falling onto a keyboard — into
**sheet music**, a **MIDI file**, and a **piano roll you can play back**.

**Live app:** [video2notes.app](https://video2notes.app)

![The studio: piano roll on the left, engraved score on the right](docs/screenshot.jpg)

It reads the *picture*, not the sound: every falling block is a note, its
column says which key, its length says how long, and its colour says which
hand. That makes it exact where audio transcription guesses.

## What you get

| File | What it is |
|---|---|
| `sheet.musicxml` | The score: grand staff, key and time signature, tempo, beams, ties, triplets. Opens in MuseScore, Sibelius, Dorico, Finale, flat.io. The web app renders and prints it. |
| `song.mid` | The performance, timed exactly as in the video, with a tempo map so bar lines fall in the right place in a DAW. Right hand on track 1, left hand on track 2. |
| `transcription.json` | Everything, in one document: every note with start, end, hand and colour, the beat grid, the keyboard that was found, and any warnings. |
| `roll.jpg` | The whole video unrolled into one strip — what the decoder actually saw. |
| `keyboard.jpg` | The video's background with the detected keys and scan lines drawn in. |

In the web app the result opens in a studio: the piano roll and the score side
by side with one playhead through both and a built-in piano sound.

- **Practise.** Slow it down, mute a hand, loop a few bars, switch on a
  metronome that ticks on the detected beats.
- **Check.** *Show the video underneath* draws the detected notes over the
  strip from the video, so the transcription can be compared with its source.
- **Read.** Point at any note, in the score or the piano roll, and its name
  appears ("F♯, octave 4, right hand").
- **Correct.** Switch on *Correct notes* and click a notehead in the score:
  the note moves to the other staff (or is removed), and the score is
  engraved again around it — rests, stems, beams, ties and ledger lines
  included. Several clicks in a row are applied together. The same can be
  done from the piano roll. Tempo, time signature, key, bar-line position,
  octave and hand split are editable too. Where two readings of the bars fit
  almost equally well (a freely played piece), the other one is offered as a
  single click. The score, the MIDI file and playback follow every change.
- **Print.** *Print or save PDF* lays the score out on A4 pages.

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
a video, and press **Transcribe**.

### Command line

```bash
python main.py video.mp4                      # writes ./video/sheet.musicxml, song.mid, …
python main.py "https://youtu.be/…" -o out/
python main.py video.mp4 --from 0:12 --to 2:40 --time 3/4 --bpm 104
python main.py --help
```

### Tests

```bash
pip install -r requirements-dev.txt
pytest
```

The suite renders its own Synthesia-style videos from known notes (see
`tests/synth.py`), runs the engine on them, and checks what comes back against
the truth — different keyboard sizes and positions, block styles, colours,
sparkles and title cards. The musical half is tested on a dozen piano textures
with known bars (Alberti bass, stride, waltzes, 6/8, pickups, a drifting
tempo), and the web API on sign-in, privacy between users, corrections,
cancelling, and both library backends (the cloud one against in-memory
stand-ins for Firestore and Cloud Storage). GitHub Actions runs it on every
push (`.github/workflows/tests.yml`).

## How it works

```
video ─► survey ─► roll ─► notes ─► hands ─► rhythm ─► harmony ─► score ─► MusicXML / MIDI
         └────────── looking ──────────┘    └─────────────── music ───────────────┘
```

Looking at a 2-minute 360p video takes about 3 seconds; a 5½-minute 1080p60
one about 20. The music half takes a few hundredths of a second, which is why
its settings can be changed live.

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
- **Scroll speed.** How fast the notes fall, measured by correlating the edges
  of the blocks between frames.

![The detected keyboard and scan lines](docs/keyboard.jpg)

### 2. Roll — `src/roll.py`

Notes scroll at a constant speed, so a single row of pixels sees every note
pass. Each frame contributes the thin band that scrolled past since the
previous frame; stacked, the bands tile the whole performance into one
continuous piano-roll image. Time resolution becomes a matter of pixels, not
frame rate, and the gap between two repeated notes can't fall between frames.

Two scan lines are read. Whatever is a note crosses the upper one and then the
lower one a fixed time later. A title, a logo or a sparkle doesn't — it lights
both at once, or only one — so it is dropped. Comparing the two lines also
measures the true scroll speed; if the survey was off, the roll is stitched
again.

### 3. Notes — `src/notes.py`

A white-key block fills its key; a black-key block straddles the boundary
between two white keys and is sometimes drawn as wide as a white one, so a
key's lane also sees its neighbours. Each row of the roll is therefore
explained as a whole: the smallest set of blocks whose known footprints
reproduce what is lit, found exactly by a short dynamic program along the
keyboard. Rows chain into notes; repeated notes are split at the seam between
their blocks; each note keeps the colour it was drawn in.

### 4. Music — `src/hands.py`, `src/rhythm.py`, `src/harmony.py`, `src/score.py`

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
- **Key** is estimated from pitch-class weights (Krumhansl–Schmuckler), marked
  down for notes that fall outside the key's scale, and each black-key note is
  spelled as that key would spell it.
- **Corrections** made by hand (a note removed, a note moved to the other
  hand) are stored with the song and applied before any of the above, so they
  survive every change of settings.
- **Score.** Onsets snap to sixteenths (or triplets where a beat clearly
  divides in three); the release of a long note only to the eighth, which is
  all a reader needs and keeps the page free of sixteenth rests. Each hand
  becomes one line of chords, cut at bar lines and beats into note values
  that exist, tied and beamed. Notes struck together but let go a beat or
  more apart are written that way: the chord, tied on to what keeps
  sounding. A staff changes clef when its hand moves into the other
  register for a while, and passages far above the staff are printed an
  octave lower under an 8va line.
- **Every notehead is traceable.** The score records which detected note
  each printed head stands for, which is what lets the page be pointed at
  and corrected note by note.

`src/musicxml.py` and `src/midi.py` write the files; `src/pipeline.py` ties it
all together.

## Web API

All endpoints except `/` and `/api/config` need `Authorization: Bearer <Firebase ID token>`
(not with `DEBUG=1`).

| Endpoint | What it does |
|---|---|
| `GET /api/config` | Whether sign-in is required, upload limits. |
| `POST /api/uploads` → `PUT /api/uploads/<id>?offset=N` | Upload a file in 8 MB pieces (Cloud Run rejects bodies over 32 MB). A wrong offset answers 409 with how much the server has, so uploads resume. |
| `POST /api/process` | Body `{upload_id \| youtube_url, trim_start?, trim_end?}`. The response is a stream of JSON lines: `progress` events while working, then one `done` (with the finished job) or `error`. Closing the connection stops the work. |
| `GET /api/jobs` | Your songs, newest first. |
| `GET /api/jobs/<id>` | One song with its full transcription. |
| `PATCH /api/jobs/<id>` | `{title?, settings?, edits?}` — rename, re-notate with a different tempo, time signature, key, bar-line shift, transposition or hand split, and/or correct notes: `edits` is `{deleted: [note ids], hands: {note id: "L" \| "R"}}`. |
| `DELETE /api/jobs/<id>` | Delete a song. |
| `GET /api/jobs/<id>/files/<name>` | One of the files above (`?download=1` to save it under the song's name). |

Songs are stored in Firestore + Cloud Storage when `GCS_BUCKET` is set, and on
local disk otherwise (`src/storage.py`).

## Project layout

```
app.py                  Web app (Flask): uploads, streamed progress, library
main.py                 Command line
download_proxy.py       YouTube download proxy for production (runs on a home connection)
src/
  video.py              FFmpeg: probe, grab frames
  survey.py             Background, scroll speed, scan line
  keyboard.py           Find the keyboard, name the keys
  roll.py               Stitch the video into a piano roll
  notes.py              Read notes off the roll
  hands.py              Left / right hand
  rhythm.py             Beats, tempo, metre
  harmony.py            Key and note spelling
  score.py              Quantise, voice, engrave
  musicxml.py, midi.py  Writers
  render.py             roll.jpg, keyboard.jpg
  pipeline.py           The whole journey; settings
  storage.py            Library (cloud or local)
  video_downloader.py   YouTube (proxy in production, yt-dlp locally)
static/, templates/     Frontend: plain ES modules, no build step
static/sample/          The sample video behind "Try it with a sample"
tests/                  Synthetic videos with ground truth, and the tests that use them
tools/make_sample.py    Renders the sample video
```

## Limits worth knowing

- It needs notes **falling down onto a keyboard that is visible** in the frame.
  Sheet-music scroll videos, hands-only videos and notes rising from the
  bottom are not supported.
- Notation is an interpretation. On a live, rubato performance the bar lines
  and note values are approximate (the app says so) — the MIDI stays exact.
- Bars are found reliably when there is an accompaniment to go by: on
  generated test pieces, all of the stride, waltz, ballad and 6/8 textures and
  about five in six Alberti-bass ones come out right. Block chords in both
  hands and unaccompanied melodies give much less to hold on to, and the bar
  lines can land half a bar off — the **Bar lines** buttons move them.
- Tempo can come out at half or double (60 vs 120 BPM is a matter of taste):
  that is what the ½× and 2× buttons are for.
- Each hand is written as one voice, so a note held under later, moving ones
  is shortened to where the hand moves on (notes that *start* together keep
  their own lengths).
- If a video shows only part of a keyboard, the octave is a best guess; the
  **Octave** control fixes it.
- Videos compressed to mush (far below YouTube's 360p) lose notes. 720p is
  the sweet spot; more than that only costs time.

## Deployment

The app runs on Google Cloud Run with Firebase sign-in; see
[DEPLOYMENT.md](DEPLOYMENT.md). YouTube blocks data-centre IPs, so production
downloads go through a small proxy on a home connection; see
[DOWNLOAD_PROXY_SETUP.md](DOWNLOAD_PROXY_SETUP.md).
