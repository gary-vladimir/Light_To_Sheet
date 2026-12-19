"""
Render the sample video that ships with the app (static/sample/ode-to-joy.mp4).

The "Try it with a sample" link on the start page sends this file through the
same upload and transcription path as any other video, so it doubles as an
end-to-end check of a fresh deployment. The music is the theme of Beethoven's
"Ode to Joy" (1824, public domain) with a plain left-hand part; the picture is
drawn by the same generator the tests use.

    python tools/make_sample.py            # needs FFmpeg and requirements-dev.txt
"""

from __future__ import annotations

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from tests.synth import Style, TruthNote, render_video  # noqa: E402

BPM = 112
BEAT = 60.0 / BPM
GAP = 0.05                      # lift between notes, so repeated notes read as two

A2, D3, E3, FS3, A3 = 45, 50, 52, 54, 57
D4, E4, FS4, G4, A4 = 62, 64, 66, 67, 69

# Right hand: (pitch, length in beats), one list per bar.
_A = [(FS4, 1), (FS4, 1), (G4, 1), (A4, 1)]
_B = [(A4, 1), (G4, 1), (FS4, 1), (E4, 1)]
_C = [(D4, 1), (D4, 1), (E4, 1), (FS4, 1)]
MELODY = [
    _A, _B, _C, [(FS4, 1.5), (E4, 0.5), (E4, 2)],
    _A, _B, _C, [(E4, 1.5), (D4, 0.5), (D4, 2)],
    [(E4, 1), (E4, 1), (FS4, 1), (D4, 1)],
    [(E4, 1), (FS4, 0.5), (G4, 0.5), (FS4, 1), (D4, 1)],
    [(E4, 1), (FS4, 0.5), (G4, 0.5), (FS4, 1), (E4, 1)],
    [(D4, 1), (E4, 1), (A3, 2)],
    _A, _B, _C, [(E4, 1.5), (D4, 0.5), (D4, 2)],
]

# Left hand: a bass note on the first beat, the rest of the chord on the third.
_D = [((D3,), 2), ((FS3, A3), 2)]
_Av = [((A2,), 2), ((E3, A3), 2)]
BASS = [
    _D, _Av, _D, _Av,
    _D, _Av, _D, [((A2,), 2), ((D3, FS3), 2)],
    _Av, _D, _Av, [((D3,), 1), ((E3,), 1), ((A2,), 2)],
    _D, _Av, _D, [((A2,), 2), ((D3, FS3), 2)],
]


def song() -> list[TruthNote]:
    notes: list[TruthNote] = []
    for bar, (right, left) in enumerate(zip(MELODY, BASS)):
        t = bar * 4 * BEAT
        for pitch, beats in right:
            notes.append(TruthNote(pitch, t, t + beats * BEAT - GAP, "R"))
            t += beats * BEAT
        t = bar * 4 * BEAT
        for pitches, beats in left:
            for pitch in pitches:
                notes.append(TruthNote(pitch, t, t + beats * BEAT - GAP, "L"))
            t += beats * BEAT
    return notes


if __name__ == "__main__":
    out = os.path.join(ROOT, "static", "sample", "ode-to-joy.mp4")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    # A full keyboard at 720p: what most videos look like, and still a light file.
    style = Style(width=1280, height=720, fps=30.0, crf=30)
    render_video(out, song(), style)
    print(f"{out}: {os.path.getsize(out) / 1024:.0f} KB")
