"""
What a person has put right by hand.

No detector is perfect: a logo can pass for a note, a note is lost in a cloud
of smoke, and a one-colour video gives no hint which hand plays what. ``Edits``
are the corrections to one transcription. They are kept with the song and
applied to the detected notes before any music is made of them, so the hands,
the beat, the key, the score, the MIDI file and playback all follow.

A correction names a note by its position in the detected list, which never
changes, and gives pitches and times as they are in the video, before anything
is transposed. That is why corrections survive every change of settings.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from statistics import median

import numpy as np

from .hands import Track
from .notes import Note
from .pitch import PIANO_HIGH, PIANO_LOW

FIRST_ADDED = 1_000_000         # ids from here up belong to notes written in by hand
SHORTEST, LONGEST = 0.03, 60.0  # seconds a note set by hand may last
OVERTIME = 10.0                 # seconds the last chord may be held after the video has ended
FINGERS = 10                    # as many notes may be added to all of a song at once (they are far less in practice)


@dataclass
class Edits:
    """The corrections made to a transcription."""
    deleted: frozenset = frozenset()                 # notes that are not notes
    hands: dict = field(default_factory=dict)        # note -> "L" or "R"
    changed: dict = field(default_factory=dict)      # note -> what differs, out of "midi", "start" and "end"
    added: list = field(default_factory=list)        # notes that were missed: Note, with ids from FIRST_ADDED up
    dismissed: frozenset = frozenset()               # doubts (document["maybe"]) that are indeed not notes
    kept: frozenset = frozenset()                    # notes the engine was unsure of that are indeed notes

    MAX_EDITS = 20_000

    @classmethod
    def from_dict(cls, data: dict | None, document: dict) -> "Edits":
        """Check a set of corrections and bring it into its shortest form.

        ``document`` is the transcription they are for: it says which notes
        and doubts there are and how long the video is. What makes no sense is
        refused with a ``ValueError`` that says so in plain words.
        """
        if data in (None, ""):
            return cls()

        def part(name: str, kind: type):
            value = data.get(name)
            if value is None:
                return kind()
            if not isinstance(value, kind):
                raise ValueError("The corrections couldn't be read. Reload the page and try again.")
            return value

        if not isinstance(data, dict):
            raise ValueError("The corrections couldn't be read. Reload the page and try again.")
        lists = {name: part(name, list) for name in ("deleted", "added", "dismissed", "kept")}
        tables = {name: part(name, dict) for name in ("hands", "changed")}
        if sum(len(p) for p in (*lists.values(), *tables.values())) > cls.MAX_EDITS:
            raise ValueError("That's too many corrections for one song.")

        detected, maybe = document.get("detected") or [], document.get("maybe") or []
        check = _Checks(max([float((document.get("video") or {}).get("duration") or 0.0)]
                            + [float(d["end"]) for d in detected]) + OVERTIME)

        deleted = frozenset(check.index(v, detected) for v in lists["deleted"])
        hands = {check.index(key, detected): check.hand(value) for key, value in tables["hands"].items()}
        changed = {i: check.change(change, detected[i])
                   for i, change in ((check.index(key, detected), c) for key, c in tables["changed"].items())}
        added: dict[int, Note] = {}
        for entry in lists["added"]:
            n = check.added(entry)
            if n.id in added:
                raise ValueError("Two added notes have the same number.")
            added[n.id] = n
        # What was said about a note that is gone is gone with it.
        hands = {i: hand for i, hand in hands.items() if i not in deleted}
        changed = {i: change for i, change in changed.items() if change and i not in deleted}
        # A long note is written into every bar it lasts for, tied to the next. A few thousand
        # of them would fill the memory of the server.
        longer = [change.get("end", detected[i]["end"]) - change.get("start", detected[i]["start"])
                  - (detected[i]["end"] - detected[i]["start"]) for i, change in changed.items()]
        if sum(n.duration for n in added.values()) + sum(max(t, 0.0) for t in longer) > FINGERS * check.latest:
            raise ValueError("The notes that were added or made longer last too long altogether. "
                             "Make some of them shorter.")
        return cls(
            deleted=deleted,
            hands=hands,
            changed=changed,
            added=[added[i] for i in sorted(added)],
            dismissed=frozenset(check.index(v, maybe) for v in lists["dismissed"]),
            kept=frozenset(check.index(v, detected) for v in lists["kept"]) - deleted,
        )

    def to_dict(self) -> dict:
        """As it is stored and sent: in order, and with every part there even when it is empty."""
        return {
            "deleted": sorted(self.deleted),
            "hands": {str(i): hand for i, hand in sorted(self.hands.items())},
            "changed": {str(i): dict(change) for i, change in sorted(self.changed.items())},
            "added": [{"id": n.id, "midi": n.midi, "start": n.start, "end": n.end, "hand": n.hand}
                      for n in sorted(self.added, key=lambda n: n.id)],
            "dismissed": sorted(self.dismissed),
            "kept": sorted(self.kept),
        }

    def moments(self, detected: list[Note]) -> tuple[np.ndarray, np.ndarray]:
        """When each note begins, before and after it was put right, and whether it was."""
        touched = {*self.deleted, *self.changed, *self.hands}
        starts = [n.start for n in detected]
        new = [n.start for n in self.added] + [change["start"] for change in self.changed.values() if "start" in change]
        return np.array(starts + new), np.array([i in touched for i in range(len(starts))] + [True] * len(new))

    def correct(self, detected: list[Note]) -> list[Note]:
        """The detected notes, numbered: without those that were removed, and the others put right.

        Which hand plays them is for later (``hands``), when the engine has
        said what it thinks. The detected notes themselves are left alone.
        """
        looked_at = {*self.kept, *self.changed, *self.hands}
        out = []
        for i, n in enumerate(detected):
            if i in self.deleted:
                continue
            note = replace(n, id=i, unsure=n.unsure and i not in looked_at, **self.changed.get(i, {}))
            if i in self.changed and n.ring > 0:
                # A note that somebody made shorter is over where they let it
                # end. (To move one rounds its length by a millisecond, no more.)
                shorter = note.end < n.end and note.duration < n.duration - 0.002
                # Otherwise it is the pedal that lets the string ring on, and that
                # came up when it came up, wherever the finger was. (For a note
                # moved to before all this there is no telling.)
                note.ring = 0.0 if shorter or note.end <= n.start else max(n.end + n.ring - note.end, 0.0)
            out.append(note)
        return out

    def write_in(self, notes: list[Note], tracks: list[Track]) -> list[Note]:
        """Put the added notes among the others, once everyone's hand is known.

        They come with a hand of their own and have no say in how the others
        are split. They were never drawn, either, so they take the colour of
        their hand, and the loudness it plays with just before and after them.
        """
        if not self.added and not self.changed:
            return notes
        out, seen = list(notes), list(tracks)
        for hand in ("L", "R"):
            mine = [n for n in self.added if n.hand == hand]
            if not mine:
                continue
            if seen:
                track = max(seen, key=lambda t: (t.hand == hand, t.notes))
            else:                                           # nothing that was detected is left
                track = Track(index=len(tracks), color=mine[0].color, hand=hand)
                tracks.append(track)
            track.notes += len(mine)
            peers = sorted([n for n in notes if n.hand == hand] or notes, key=lambda n: n.start)
            starts = np.array([n.start for n in peers])
            for n in mine:
                at = int(np.searchsorted(starts, n.start))
                near = [p.velocity for p in peers[max(at - 4, 0):at + 4]]
                out.append(replace(n, track=track.index, color=track.color,
                                   velocity=round(median(near)) if near else n.velocity))
        return _one_strike_at_a_time(out, {n.id for n in self.added} | self.changed.keys())


class _Checks:
    """What a correction must be like to make sense. Each check returns the value in its plainest form."""

    def __init__(self, latest: float) -> None:
        self.latest = latest            # nothing can sound after this, in seconds of the video

    @staticmethod
    def index(value, among: list) -> int:
        """A position in a list. The keys of a JSON object are text, so 7 may come as "7"."""
        try:
            i = int(value)
        except (TypeError, ValueError, OverflowError):
            i = -1
        if not 0 <= i < len(among) or str(i) != str(value):         # nor 7.5, nor true
            raise ValueError("One of the corrections is for a note this song doesn't have. "
                             "Reload the page and try again.")
        return i

    @staticmethod
    def hand(value) -> str:
        if value not in ("L", "R"):
            raise ValueError("A note is played by the left hand (L) or the right hand (R).")
        return value

    @staticmethod
    def number(value) -> float:
        # Not text, not true or false, and neither NaN nor infinity, which JSON may contain in Python.
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not abs(value) < 1e9:
            raise ValueError("The pitch, start and end of a note must be numbers.")
        return value

    def pitch(self, value) -> int:
        if self.number(value) != int(value) or not PIANO_LOW <= value <= PIANO_HIGH:
            raise ValueError("That key isn't on a piano, which goes from A0 to C8.")
        return int(value)

    def moment(self, value) -> float:
        t = round(float(self.number(value)), 3)
        if t < 0:
            raise ValueError("A note can't start before the video does.")
        if t > self.latest:
            raise ValueError("A note can't sound that long after the end of the video.")
        return abs(t)                                               # never "-0.0"

    @staticmethod
    def length(start: float, end: float, shortest: float = SHORTEST) -> None:
        length = round(end - start, 3)
        if length <= 0:
            raise ValueError("A note has to end after it starts.")
        if length < shortest:
            raise ValueError(f"That note is too short: it has to last at least {SHORTEST} seconds.")
        if length > LONGEST:
            raise ValueError(f"That note is too long: it can last {LONGEST:.0f} seconds at most.")

    def change(self, entry, seen: dict) -> dict:
        """What is really different from the note as it was ``seen``, if anything."""
        if not isinstance(entry, dict):
            raise ValueError("The corrections couldn't be read. Reload the page and try again.")
        new = {name: (self.pitch if name == "midi" else self.moment)(entry[name])
               for name in ("midi", "start", "end") if name in entry}
        new = {name: value for name, value in new.items() if value != round(seen[name], 3)}
        if "start" in new or "end" in new:
            # A note that was seen shorter than is allowed may still be moved as it is.
            self.length(new.get("start", seen["start"]), new.get("end", seen["end"]),
                        min(SHORTEST, round(seen["end"] - seen["start"], 3)))
        return new

    def added(self, entry) -> Note:
        if not isinstance(entry, dict):
            raise ValueError("The corrections couldn't be read. Reload the page and try again.")
        number = entry.get("id")
        if isinstance(number, bool) or not isinstance(number, int) or not FIRST_ADDED <= number < 1000 * FIRST_ADDED:
            raise ValueError("Added notes are numbered from 1,000,000 up.")
        start, end = self.moment(entry.get("start")), self.moment(entry.get("end"))
        self.length(start, end)
        return Note(midi=self.pitch(entry.get("midi")), start=start, end=end, hand=self.hand(entry.get("hand")),
                    id=number)


def _one_strike_at_a_time(notes: list[Note], by_hand: set[int]) -> list[Note]:
    """Settle what happens where a corrected note shares its key with another; returns them in order of time.

    A key has to come up before it can go down again, so the later note ends
    the earlier one, and its ringing. Of two that start together only one can
    have been played: the one put there by hand, or else the longer. (What was
    detected on one key hardly ever overlaps, and is not touched.)
    """
    def in_time(n: Note) -> tuple:
        return n.start, n.midi

    played: dict[int, list[Note]] = {}                      # key -> what is struck on it, one after the other
    for n in sorted(notes, key=in_time):
        line = played.setdefault(n.midi, [])
        before = line[-1] if line else None
        if (before is None or n.start - before.start > SHORTEST - 1e-6
                or not (n.id in by_hand or before.id in by_hand)):
            line.append(n)
        elif (n.id in by_hand, n.duration) > (before.id in by_hand, before.duration):
            line[-1] = n
    for line in played.values():
        for n, following in zip(line, line[1:]):
            if n.id in by_hand or following.id in by_hand:
                n.end = min(n.end, following.start)
                n.ring = min(n.ring, following.start - n.end)
    return sorted((n for line in played.values() for n in line), key=in_time)
