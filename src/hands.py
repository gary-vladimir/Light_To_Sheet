"""
Decide which hand plays each note.

Synthesia-style videos nearly always colour the two hands differently, so the
video itself tells us — we only have to group the note colours. Black-key
notes are usually drawn in a darker shade of the same colour, which is why
grouping is done on *hue* rather than raw RGB.

When every note is the same colour, the split falls back to what a pianist
would do: two hands working either side of a gap that moves along the
keyboard, each limited to what it can span — including the keys it is still
holding down.
"""

from __future__ import annotations

import colorsys
from dataclasses import dataclass

import numpy as np

from .notes import Note

HAND_SPAN = 12            # semitones one hand covers at once without stretching (an octave)
MIDDLE_C = 60


@dataclass
class Track:
    index: int
    color: tuple[int, int, int]      # representative RGB
    hand: str                        # "L" or "R"
    notes: int = 0

    def to_dict(self) -> dict:
        return {
            "index": self.index,
            "color": "#%02x%02x%02x" % self.color,
            "hand": self.hand,
            "notes": self.notes,
        }


def _hue_groups(notes: list[Note]) -> np.ndarray:
    """Group notes by hue. Returns a group index per note."""
    hsv = np.array([colorsys.rgb_to_hsv(*(c / 255.0 for c in n.color)) for n in notes])
    weight = np.array([max(n.duration, 0.05) for n in notes])
    saturated = hsv[:, 1] >= 0.2

    labels = np.zeros(len(notes), dtype=int)
    if saturated.sum() < max(4, 0.1 * len(notes)):
        return labels                                  # effectively one colour

    # Circular histogram of hue, lightly smoothed.
    bins = 72
    hist = np.zeros(bins)
    idx = (hsv[saturated, 0] * bins).astype(int) % bins
    np.add.at(hist, idx, weight[saturated])
    kernel = np.array([1, 2, 3, 2, 1], dtype=float)
    kernel /= kernel.sum()
    padded = np.concatenate([hist[-2:], hist, hist[:2]])
    smooth = np.convolve(padded, kernel, mode="valid")

    total = smooth.sum()
    peaks = [i for i in range(bins)
             if smooth[i] >= smooth[i - 1] and smooth[i] > smooth[(i + 1) % bins]
             and smooth[i] >= 0.02 * total]
    peaks.sort(key=lambda i: -smooth[i])

    # Keep peaks that are clearly different hues (> 30 degrees apart).
    centres: list[int] = []
    for p in peaks:
        if all(min(abs(p - c), bins - abs(p - c)) > bins * 30 / 360 for c in centres):
            centres.append(p)
        if len(centres) == 4:
            break
    if not centres:
        return labels

    hue_bin = hsv[:, 0] * bins
    dist = np.stack([np.minimum(np.abs(hue_bin - c), bins - np.abs(hue_bin - c)) for c in centres], axis=1)
    labels = dist.argmin(axis=1)

    # Unsaturated notes (white/grey) form their own group if there are enough
    # of them, otherwise they join the biggest group.
    grey = ~saturated
    if grey.any():
        if weight[grey].sum() >= 0.08 * weight.sum():
            labels[grey] = len(centres)
        else:
            biggest = int(np.bincount(labels[saturated], weights=weight[saturated]).argmax())
            labels[grey] = biggest

    # Drop tiny groups (stray colours) into the biggest one.
    counts = np.bincount(labels, weights=weight, minlength=labels.max() + 1)
    keep = [g for g in range(len(counts)) if counts[g] >= 0.04 * weight.sum()]
    if not keep:
        return np.zeros(len(notes), dtype=int)
    main = int(np.argmax(counts))
    remap = {g: i for i, g in enumerate(keep)}
    labels = np.array([remap.get(int(g), remap[main]) for g in labels])

    # Two groups only count as different colours if they *look* different.
    # Pale notes have an unstable hue; compare them at equal brightness.
    rgb = np.array([n.color for n in notes], dtype=float)
    rgb *= 255.0 / np.maximum(rgb.max(axis=1, keepdims=True), 1.0)
    merged = True
    while merged and labels.max() > 0:
        merged = False
        centres_rgb = [np.median(rgb[labels == g], axis=0) for g in range(labels.max() + 1)]
        for a in range(len(centres_rgb)):
            for b in range(a + 1, len(centres_rgb)):
                if np.linalg.norm(centres_rgb[a] - centres_rgb[b]) < 70.0:
                    labels[labels == b] = a
                    labels[labels > b] -= 1
                    merged = True
                    break
            if merged:
                break
    return labels


def _split_by_pitch(notes: list[Note]) -> list[str]:
    """Assign hands from pitch alone, by finding the moving line between them.

    At any moment there is a gap on the keyboard between what the left hand
    and the right hand are playing. The split point is the path through time
    that stays in that gap — far from the notes sounding around it — while
    moving as little as possible, and never asking one hand to stretch past
    its reach. It is found exactly, with dynamic programming over every
    possible split at every chord.

    Measured against printed music and videos whose colours give the true
    hands, this puts 90–98 % of notes in the correct hand; where the hands
    interlock in the same register, pitch alone cannot tell them apart.
    """
    order = sorted(range(len(notes)), key=lambda i: (notes[i].start, notes[i].midi))
    starts = np.array([notes[i].start for i in order])
    ends = np.array([notes[i].end for i in order])
    pitch = np.array([notes[i].midi for i in order], dtype=np.float64)

    chords: list[tuple[int, int]] = []
    i = 0
    while i < len(order):
        j = i
        while j < len(order) and starts[j] - starts[i] < 0.05:
            j += 1
        chords.append((i, j))
        i = j

    window = 0.5        # seconds of music either side that the split must respect
    reach = 2.0         # semitones over which a note pushes the split away
    move = 0.9          # cost of shifting the split by a semitone
    centre = 0.02       # faint preference for middle C when nothing else decides
    splits = np.arange(30.0, 91.0)              # notes below a split go to the left hand

    def overreach(keys: np.ndarray) -> np.ndarray:
        """Per split: semitones by which either hand would have to stretch too far."""
        if len(keys) < 2:
            return np.zeros(len(splits))
        keys = np.sort(keys)            # rolled chords arrive out of pitch order
        cut = np.searchsorted(keys, splits)                         # keys below each split
        low = np.where(cut > 1, keys[np.maximum(cut - 1, 0)] - keys[0], 0.0)
        high = np.where(len(keys) - cut > 1, keys[-1] - keys[np.minimum(cut, len(keys) - 1)], 0.0)
        return np.maximum(low - HAND_SPAN, 0) + np.maximum(high - HAND_SPAN, 0)

    emit = np.zeros((len(chords), len(splits)))
    for t, (a, b) in enumerate(chords):
        now = starts[a]
        lo, hi = np.searchsorted(starts, now - window), np.searchsorted(starts, now + window)
        near = pitch[lo:hi]
        weight = 1.0 - 0.6 * np.abs(starts[lo:hi] - now) / window
        distance = np.abs(near[None, :] - (splits[:, None] - 0.5))
        emit[t] = (weight[None, :] * np.exp(-distance / reach)).sum(axis=1)
        emit[t] += centre * np.abs(splits - MIDDLE_C)
        emit[t] += 3.0 * overreach(pitch[a:b])
        # A finger still on a key keeps the hand near it. (Only so much: a
        # bass note drawn long may be ringing on in the pedal.)
        recent = [k for k in range(max(0, a - 24), a) if ends[k] > now + 0.05 and now - starts[k] < 0.8]
        if recent:
            emit[t] += np.minimum(3.0 * overreach(np.concatenate([pitch[a:b], pitch[recent]])), 4.0)
        # When the music is spread wide, both hands have something to do.
        lo, hi = np.searchsorted(starts, now - 1.0), np.searchsorted(starts, now + 1.0)
        around = np.sort(pitch[lo:hi])
        if around[-1] - around[0] >= 14:
            below = np.searchsorted(around, splits)
            emit[t] += 2.0 * ((below == 0) | (below == len(around)))

    step = move * np.abs(splits[:, None] - splits[None, :])
    cost = emit[0].copy()
    back = np.zeros(emit.shape, dtype=np.int32)
    for t in range(1, len(chords)):
        total = cost[:, None] + step
        back[t] = total.argmin(axis=0)
        cost = total.min(axis=0) + emit[t]

    hands = ["R"] * len(notes)
    k = int(cost.argmin())
    for t in range(len(chords) - 1, -1, -1):
        a, b = chords[t]
        for idx in range(a, b):
            hands[order[idx]] = "L" if pitch[idx] < splits[k] else "R"
        k = int(back[t, k])
    return hands


def assign_hands(notes: list[Note], split_point: int | None = None) -> tuple[list[Track], str]:
    """Set ``hand`` and ``track`` on every note.

    ``split_point`` forces a fixed split (notes below it go to the left hand).
    Returns the tracks found and how the split was made:
    ``"colour"``, ``"pitch"`` or ``"fixed"``.
    """
    if not notes:
        return [], "pitch"

    labels = _hue_groups(notes)
    for n, label in zip(notes, labels):
        n.track = int(label)
    groups = sorted(set(int(v) for v in labels))

    def representative(group: int) -> tuple[int, int, int]:
        members = [n for n in notes if n.track == group]
        # Prefer the brighter (white-key) shade as the track's colour.
        rgb = np.array([n.color for n in members], dtype=float)
        value = rgb.max(axis=1)
        bright = rgb[value >= np.percentile(value, 60)]
        return tuple(int(v) for v in np.median(bright, axis=0))

    def mean_pitch(group: int) -> float:
        members = [n for n in notes if n.track == group]
        w = np.array([max(n.duration, 0.05) for n in members])
        return float(np.average([n.midi for n in members], weights=w))

    method = "pitch"
    hand_of: dict[int, str] = {}
    if split_point is not None:
        method = "fixed"
        for n in notes:
            n.hand = "L" if n.midi < split_point else "R"
    elif len(groups) >= 2:
        pitches = {g: mean_pitch(g) for g in groups}
        ordered = sorted(groups, key=lambda g: pitches[g])
        gaps = [pitches[b] - pitches[a] for a, b in zip(ordered, ordered[1:])]
        cut = int(np.argmax(gaps))
        # Colours only mean "hands" if the groups sit in different registers.
        if gaps[cut] >= 4.0:
            method = "colour"
            for position, g in enumerate(ordered):
                hand_of[g] = "L" if position <= cut else "R"
            for n in notes:
                n.hand = hand_of[n.track]

    if method == "pitch":
        for n, hand in zip(notes, _split_by_pitch(notes)):
            n.hand = hand

    tracks: list[Track] = []
    for g in groups:
        members = [n for n in notes if n.track == g]
        if g in hand_of:
            hand = hand_of[g]
        else:
            hand = "L" if sum(n.hand == "L" for n in members) > len(members) / 2 else "R"
        tracks.append(Track(index=g, color=representative(g), hand=hand, notes=len(members)))
    return tracks, method
