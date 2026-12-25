"""
Fingering: which finger plays which note.

Falling-note videos show the key to press, never the finger. Here each hand gets
the fingering a good edition would print: the most comfortable way to play its
whole line, found exactly by dynamic programming.

The hand is one picture instead of a list of rules. It rests somewhere on the
keyboard, the thumb over some white key and each other finger over the next one,
and every finger is on a spring: it reaches the keys beside its own, the further
the dearer. For the next note the hand stays or moves. Moving is cheap while a
finger keeps in touch with its key, which is how the thumb passes under and the
others pass over it, and dearer when the hand has to let go, unless there is
time for it. Most of what teachers say follows from that. What each thing costs
(COSTS) was set so that the fingerings of the textbooks come out: see
tests/test_fingering.py.

The left hand is the mirror image of the right one, so only the right one is
described here.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from functools import lru_cache

import numpy as np

from .score import BASS, TREBLE

COSTS = {
    # The thumb reaches outwards easily, up to four keys further than it lies ...
    "out": .06, "far_out": .4,
    # ... and under the hand by this many white keys:
    "under": (.10, .25, .40, .55, .80, 2.0, 4.0),
    # The other fingers, towards the thumb and away from it, by the square of the distance.
    "in2": .35, "in3": .45, "in4": .55, "in5": .40,
    "off2": .45, "off3": .45, "off4": .55, "off5": .25,
    "weak4": .04, "weak5": .04,                    # whenever the fourth or fifth finger plays
    # On black keys the short fingers pull the hand forward, and next to a white key back again.
    "thumb_black": .10, "fifth_black": .04, "thumb_forward": .5, "fifth_forward": .1,
    # Moving the hand: per white key, and for letting go of the keys.
    "move": .05, "pivot": .5, "let_go": 1.0, "leap": .10,
    "after_chord": .4, "between_chords": .05,      # the share of letting go when chords are involved
    # The thumb passing a finger; easier under one that is up on a black key.
    "cross": .9, "cross_black2": .8, "cross_black": .5, "cross_wide": .15, "cross_whole": .08, "cross_onto_black": .4, "cross5": 2.0,
    "third_low": .15,                              # the long third finger on a white key beside a shorter one on a black key
    "change": .9,                                  # another finger on the key just played
    "hop": .4,                                     # the same finger on another key
    # Chords wider than an octave, by the distance from an eighth to an eleventh.
    "ninth": .8, "tenth": 3.0, "eleventh": 7.0,
    # Notes still held: easier on the hand than striking. They can be let go early or change fingers.
    "held": .5, "drop_ending": .3, "drop": 1.4, "swap": 2.5,
    "skip": 8.0, "skip_top": 4.0,                  # a note nobody plays, and more if it is the highest
    # Between equals: the thumb on the key note, as scales are practised, and a passage alike each time it comes.
    "practised": .3, "habit": .4,
    # Time to move: a gap this long, or this long between two notes, halves what letting go costs.
    "gap": .12, "slow": 1.2,
}

WHITE, BLACK, CLOSE = 0, 1, 2                      # close: a C or an F, with no black key between it and the white one below
STRUCK, ENDING, HELD = 0, 1, 2                     # a key goes down now, or is still down for a little, or for long

# Keys lie on a line measured in half white keys, so that black ones lie between two others.
_HALVES = (0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12)
_OCTAVE = 14
_KIND = {_HALVES[pc]: kind for kind, pcs in ((WHITE, (2, 4, 7, 9, 11)), (BLACK, (1, 3, 6, 8, 10)), (CLOSE, (0, 5))) for pc in pcs}
_REST = 2 * np.arange(5)                           # where the five fingers lie, seen from the thumb
_FIVE = np.arange(5)

_REACH = 60                                        # the springs are tabled this far to both sides
_NOWHERE = 999
_NEVER = 1e6

_FORGOTTEN = 4 * 48                                # ticks after which a number is worth repeating: four bars of 4/4


@dataclass
class Moment:
    """What one hand does at one time: the keys it strikes and those still down."""
    time: float
    gap: float                                     # silence since the keys before
    origin: int                                    # where the lowest key lies
    keys: tuple                                    # (place counted from the lowest, which kind of key, struck or held), upwards
    ids: list = field(default_factory=list)        # for each key, the notes it stands for


def _place(midi: int, hand: str) -> int:
    if hand == "L":
        midi = 124 - midi                          # mirrored about a D, which keeps black keys black
    octave, pitch_class = divmod(midi, 12)
    return _OCTAVE * octave + _HALVES[pitch_class]


def moments_of(notes, hand: str, window: float = .045) -> list[Moment]:
    """The hand's line as a list of moments."""
    groups: list[list] = []
    for note in sorted((n for n in notes if n.hand == hand), key=lambda n: (n.start, n.midi)):
        if groups and note.start - groups[-1][0].start <= window:
            groups[-1].append(note)
        else:
            groups.append([note])
    moments, down = [], {}                         # down: place -> the note that holds the key
    for i, group in enumerate(groups):
        time = group[0].start
        until_next = groups[i + 1][0].start - time if i + 1 < len(groups) else 1.0
        struck: dict[int, list] = {}
        for note in group:
            struck.setdefault(_place(note.midi, hand), []).append(note)
        # Played legato, notes overlap a little. Only what goes on beyond that binds a finger.
        down = {place: n for place, n in down.items()
                if place not in struck and n.end > time + min(.15, .6 * until_next)}
        keys = [(place, STRUCK, [n.id for n in same]) for place, same in struck.items()]
        keys = sorted(keys)[:5] + sorted(keys)[5:][-5:]
        if len(keys) + len(down) <= 10:
            keys = sorted(keys + [(place, ENDING if n.end - time < .4 else HELD, [n.id]) for place, n in down.items()])
        origin = keys[0][0]
        moments.append(Moment(
            time, time - max((n.end for n in groups[i - 1]), default=time) if i else 0.0, origin,
            tuple((place - origin, _KIND[place % _OCTAVE], how) for place, how, _ in keys), [ids for *_, ids in keys]))
        down.update({place: max(same, key=lambda n: n.end) for place, same in struck.items()})
    return moments


@lru_cache(maxsize=None)
def _ways(held: tuple) -> np.ndarray:
    """Every way to give fingers to keys, lowest key first; 0 is a key nobody plays.

    The fingers lie in order, but the thumb may be anywhere among them when it
    passes under one that holds its key.
    """
    n, found = len(held), []

    def go_on(i, last, chosen, thumb):
        if i == n:
            found.append(chosen)
        elif i == thumb:
            go_on(i + 1, last, chosen + (1,), thumb)
        else:
            go_on(i + 1, last, chosen + (0,), thumb)
            for finger in range(max(last + 1, 2), 6):
                go_on(i + 1, finger, chosen + (finger,), thumb)

    for thumb in range(-1, n):
        before = len(found)
        go_on(0, 1, (), thumb)
        found[before:] = [way for way in found[before:]
                          if all(not way[i] or held[i] or held[thumb] for i in range(max(thumb, 0)))]
    return np.array(found)


class Shape:
    """The sensible ways to play the keys of a moment, each with the hand in one or more places."""
    __slots__ = ("keys", "ways", "at", "strikes", "black", "close", "way", "hand", "cost", "hands", "which")
    # ways: a row of fingers per way, one for each key. at, strikes, black: by way
    # and finger, the key it is on, whether it goes down now and whether it is black.
    # close: whether the thumb is on a key of that kind.
    # way, hand, cost: the states the search goes through. hands: the different
    # places of the hand among them, and which of these each state has.


class Player:
    """The hand and what everything costs it. Remembers shapes and moves, which come again and again in music."""

    def __init__(self, costs: dict | None = None) -> None:
        self.costs = c = {**COSTS, **(costs or {})}
        self.shapes: dict = {}
        self.moves: dict = {}
        distance = np.arange(-_REACH, _REACH + 1) / 2
        under = np.interp(distance, [*range(8), 30], [0, *c["under"], c["under"][-1] + 60])
        self.springs = np.array([
            np.where(distance < 0, c["out"] * -distance + c["far_out"] * np.maximum(-distance - 3, 0) ** 2, under),
            *(np.where(distance < 0, c[f"in{f}"], c[f"off{f}"]) * distance ** 2 for f in (2, 3, 4, 5))])

    # ---- at one moment ----------------------------------------------------
    def shape(self, keys: tuple) -> Shape:
        if keys not in self.shapes:
            self.shapes[keys] = self._shape(keys)
        return self.shapes[keys]

    def price(self, keys: tuple, ways: np.ndarray) -> np.ndarray:
        """What each way of playing the keys costs, with the hand anywhere from an octave below the lowest key upwards."""
        c = self.costs
        place, kind, how = (np.array(v) for v in zip(*keys))
        struck, black = how == STRUCK, kind == BLACK
        hands = np.arange(-_OCTAVE, place[-1] + 11)

        distance = (place - 2 * (ways - 1))[:, :, None] - hands
        pull = self.springs[np.maximum(ways - 1, 0)[:, :, None], np.clip(distance + _REACH, 0, 2 * _REACH)]
        cost = (pull * ((ways > 0) * np.where(struck, 1.0, c["held"]))[:, :, None]).sum(1)

        def strikes(finger, also=True):
            return ((ways == finger) & struck & also).sum(1)
        cost += (strikes(0) * c["skip"] + (ways[:, np.nonzero(struck)[0][-1]] == 0) * c["skip_top"]
                 + strikes(4) * c["weak4"] + strikes(5) * c["weak5"])[:, None]
        if struck.sum() == 1:
            cost += (strikes(1, black) * c["thumb_black"] + strikes(5, black) * c["fifth_black"])[:, None]
        width = np.where(ways > 0, place, -99).max(1) - np.where(ways > 0, place, 99).min(1)
        return cost + np.interp(width, [14, 16, 18, 20, 21, 40], [0, c["ninth"], c["tenth"], c["eleventh"], 30, 400])[:, None]

    def _shape(self, keys: tuple) -> Shape:
        place, kind, how = (np.array(v) for v in zip(*keys))
        ways = _ways(tuple(bool(h) for h in how))
        cost = self.price(keys, ways)
        # Keep what may be of use: the good ways, with the hand about where it lies best for them.
        least = cost.min(1)
        way, hand = np.nonzero((least <= least.min() + 7)[:, None] & (cost <= least[:, None] + .75))
        if len(way) > 70:
            best = np.sort(np.argsort(cost[way, hand], kind="stable")[:70])
            way, hand = way[best], hand[best]
        s = Shape()
        kept, s.way = np.unique(way, return_inverse=True)
        s.keys, s.ways, s.hand, s.cost = keys, ways[kept], hand - _OCTAVE, cost[way, hand]
        s.hands, s.which = np.unique(s.hand, return_inverse=True)
        rows = np.arange(len(kept))
        at, hit, dark = np.full((len(kept), 6), _NOWHERE), np.zeros((len(kept), 6), bool), np.zeros((len(kept), 6), bool)
        for i in range(len(keys)):
            at[rows, s.ways[:, i]], hit[rows, s.ways[:, i]], dark[rows, s.ways[:, i]] = place[i], how[i] == STRUCK, kind[i] == BLACK
        s.at, s.strikes, s.black = at[:, 1:], hit[:, 1:], dark[:, 1:]
        s.close = ((s.ways == 1) & (kind == CLOSE)).any(1)
        return s

    # ---- from one moment to the next --------------------------------------
    def move(self, a: Moment, b: Moment) -> np.ndarray:
        """What it costs to get from every state of one moment to every state of the next."""
        c = self.costs
        name = (a.keys, b.keys, b.origin - a.origin)
        if name not in self.moves:
            self.moves[name] = self._move(self.shape(a.keys), self.shape(b.keys), b.origin - a.origin)
        in_touch, let_go, distance, always = self.moves[name]
        hurry = 1 / (1 + max(b.gap, 0) / c["gap"] + ((b.time - a.time) / c["slow"]) ** 2)
        return np.minimum(in_touch, let_go * hurry + distance * c["leap"] * (.3 + .7 * hurry)) + always

    def _move(self, a: Shape, b: Shape, shift: int) -> tuple:
        c = self.costs
        distance = np.abs(b.hand + shift - a.hand[:, None]) / 2

        # What depends on the fingers alone.
        pairs = (len(a.ways), len(b.ways))
        always, let_go, same = np.zeros(pairs), np.full(pairs, c["let_go"]), np.ones(pairs, bool)
        elsewhere = ((a.at < _NOWHERE)[:, None] & b.strikes & (a.at[:, None] != b.at + shift)).any(2)
        hops = elsewhere
        before = {key[0]: i for i, key in enumerate(a.keys)}
        for j, (place, _, how) in enumerate(b.keys):
            if place + shift not in before:
                continue
            old, new = a.ways[:, before[place + shift]][:, None], b.ways[:, j]
            if how != STRUCK:                      # still down: under the same finger, unless it is let go or changed
                always += np.select([old == new, new == 0, old == 0],
                                    [0, c["drop_ending" if how == ENDING else "drop"], _NEVER], c["swap"])
                continue
            other = (old != new) & (old > 0) & (new > 0)
            same &= ~other
            if len(b.keys) == 1:
                let_go = np.where(other, c["change"], let_go)
                elsewhere = elsewhere | other
            else:
                always += other * c["change"] / 2

        # In touch: a finger still reaches its key from the hand's new place, or the next ones theirs from the old.
        still = np.where(a.strikes[:, None], self._pull(a.at, b.hands + shift), _NEVER).min(2)[a.way][:, b.which]
        already = np.where(b.strikes[:, None], self._pull(b.at + shift, a.hands), 0).sum(2)[b.way][:, a.which].T
        both = np.ix_(a.way, b.way)
        in_touch = np.minimum(still * c["pivot"], already) + distance * c["move"]
        in_touch[(distance == 0) & same[both]] = 0
        always += c["third_low"] * (self._beside(a, b, shift) + self._beside(b, a, -shift).T)
        in_touch += (self._crossing(b, a, shift).T + self._crossing(a, b, -shift))[both]
        # One finger can't be on two keys in a row and stay in touch, but a chord hides some of that.
        chords = (sum(k[2] == STRUCK for k in a.keys) > 1) + (sum(k[2] == STRUCK for k in b.keys) > 1)
        if chords:
            in_touch += elsewhere[both] * c["let_go"] * c["after_chord" if chords == 1 else "between_chords"]
        else:
            in_touch[elsewhere[both]] = _NEVER
            let_go = let_go + c["hop"] * hops
            always += self._forward(a, b) + self._forward(b, a).T
        return tuple(m.astype(np.float32) for m in (in_touch, let_go[both], distance, always[both]))

    def _forward(self, one: Shape, two: Shape) -> np.ndarray:
        """The thumb or the little finger of one alone on a black key, with the other on a white one."""
        c = self.costs
        cost = c["thumb_forward"] * (one.black[:, 0] & one.strikes[:, 0]) + c["fifth_forward"] * (one.black[:, 4] & one.strikes[:, 4])
        return cost[:, None] * (two.strikes & ~two.black).any(1)

    def _pull(self, at: np.ndarray, hands: np.ndarray) -> np.ndarray:
        """By way, place of the hand and finger: how hard the spring pulls."""
        return self.springs[_FIVE, np.clip((at - _REST)[:, None] - hands[:, None] + _REACH, 0, 2 * _REACH)]

    @staticmethod
    def _beside(one: Shape, two: Shape, shift: int) -> np.ndarray:
        """The third finger of one on a white key, the second or fourth of the other on the black key next to it."""
        third = (one.strikes[:, 2] & ~one.black[:, 2])[:, None, None]
        near = two.strikes[:, [1, 3]] & two.black[:, [1, 3]] & (np.abs(one.at[:, 2][:, None, None] - two.at[:, [1, 3]] - shift) == 1)
        return (third & near).any(2)

    def _crossing(self, one: Shape, two: Shape, shift: int) -> np.ndarray:
        """The thumb of one on the far side of a finger of the other: it passed under, or the finger over it."""
        c = self.costs
        thumb, dark = (one.at[:, 0] + shift)[:, None, None], one.black[:, 0][:, None, None]
        passed = one.strikes[:, 0][:, None, None] & two.strikes[:, 1:] & (thumb > two.at[:, 1:])
        room = np.where(two.black[:, 1:] & ~dark, [c["cross_black2"], *[c["cross_black"]] * 3], 1.0)
        cost = (c["cross"] * room + c["cross_onto_black"] * (dark & ~two.black[:, 1:]) + c["cross5"] * (_FIVE[1:] == 4)
                + c["cross_wide"] * np.maximum((thumb - two.at[:, 1:]) / 2 - 1, 0)
                + c["cross_whole"] * ((thumb - two.at[:, 1:] == 2) & ~dark & ~two.black[:, 1:] & ~one.close[:, None, None]))
        return (cost * passed).sum(2)

    # ---- the whole line ----------------------------------------------------
    def play(self, moments: list[Moment], tonic: int | None = None) -> list[np.ndarray]:
        """The fingers for the keys of every moment. tonic: the place of the key note, from 0 to 13."""
        if not moments:
            return []
        shapes = [self.shape(m.keys) for m in moments]
        moves = [self.move(a, b) for a, b in zip(moments, moments[1:])]
        costs = [s.cost - self.costs["practised"] * (s.ways[:, 0] == finger)[s.way] if finger else s.cost
                 for s, finger in zip(shapes, _practised(moments, tonic))]
        extra = self._habits(moments, shapes, costs, moves)
        line = _cheapest([cost + more for cost, more in zip(costs, extra)], moves)
        return [s.ways[s.way[state]] for s, state in zip(shapes, line)]

    def _habits(self, moments: list[Moment], shapes: list, costs: list, moves: list) -> list:
        """What to add so that a passage is fingered alike each time it comes, in any octave.

        It is settled the first time, with what the other times would pay in
        mind; to do otherwise later costs a little.
        """
        extra = [0.0] * len(moments)
        places: dict = {}
        for i, m in enumerate(moments):
            around = tuple((moments[j].origin - m.origin, moments[j].keys) if 0 <= j < len(moments) else None
                           for j in (i - 1, i + 1))
            places.setdefault((m.origin % _OCTAVE, m.keys, around), []).append(i)
        alike = {i: same for same in places.values() if len(same) > 1 for i in same}
        if not alike:
            return extra
        until, after = [costs[0]], [np.zeros(len(costs[-1]))]
        for move, cost in zip(moves, costs[1:]):
            until.append((until[-1][:, None] + move).min(0) + cost)
        for move, cost in zip(reversed(moves), reversed(costs[1:])):
            after.append((move + (after[-1] + cost)).min(1))
        after.reverse()

        def price(i, so_far):
            """For each way to play a moment, how much dearer the best line with it is."""
            line, out = so_far + after[i], np.full(len(shapes[i].ways), 30.0)
            np.minimum.at(out, shapes[i].way, line - line.min())
            return out

        now = None
        for i, cost in enumerate(costs):
            now = cost if now is None else (now[:, None] + moves[i - 1]).min(0) + cost
            if i not in alike:
                continue
            if alike[i][0] == i:
                choice = int((price(i, now) + sum(price(j, until[j]) for j in alike[i][1:])).argmin())
                for j in alike[i]:
                    extra[j] = np.where(shapes[j].way == choice, 0.0, self.costs["habit"])
                now = np.where(shapes[i].way == choice, now, _NEVER)
            else:
                now = now + extra[i]
        return extra


def _practised(moments: list[Moment], tonic: int | None) -> list[int]:
    """The finger that practice puts on a key in the middle of a scale: the thumb
    on the key note, and going by semitones the third on the black keys. 0: any."""
    found = [0] * len(moments)
    for i, (a, b, c) in enumerate(zip(moments, moments[1:], moments[2:]), 1):
        if len(a.keys) == len(b.keys) == len(c.keys) == 1:
            before, after = sorted((abs(b.origin - a.origin), abs(c.origin - b.origin)))
            if (b.origin - a.origin) * (c.origin - b.origin) > 0 and after <= 3:
                if b.origin % _OCTAVE == tonic:
                    found[i] = 1
                elif before == after == 1 and b.keys[0][1] == BLACK:
                    found[i] = 3
    return found


def _cheapest(costs: list, moves: list) -> list[int]:
    """The cheapest way through: one state per moment."""
    total, came_from = costs[0], []
    for move, cost in zip(moves, costs[1:]):
        paths = total[:, None] + move
        best = paths.argmin(0)
        came_from.append(best)
        total = paths[best, np.arange(len(best))] + cost
    line = [int(total.argmin())]
    for best in reversed(came_from):
        line.append(int(best[line[-1]]))
    return line[::-1]


def finger_notes(notes, key=None) -> dict[int, int]:
    """The finger (1 is the thumb) for each note by its id. Notes a hand can't reach along with the others have none."""
    player, fingers = Player(), {}
    tonic = None if key is None else (7 * key.fifths + 9 * key.minor) % 12
    for hand in "RL":
        moments = moments_of(notes, hand)
        for moment, way in zip(moments, player.play(moments, None if tonic is None else _place(60 + tonic, hand) % _OCTAVE)):
            for (_, _, how), ids, finger in zip(moment.keys, moment.ids, way):
                if how == STRUCK and finger:
                    fingers.update((i, int(finger)) for i in ids)
    return fingers


def write_fingers(score, fingers: dict[int, int]) -> None:
    """Put the numbers that belong on the page into the score. As in printed editions, that is not every one.

    A reader knows from the last number where the hand lies and goes on from
    there, a finger for each key of the scale. A number is wanted where that
    goes wrong: at the start, after a rest, where the thumb passes or the hand
    moves, and on chords that aren't played with the usual fingers. What was
    printed in the last bars isn't said again.
    """
    for staff, hand in ((TREBLE, "R"), (BASS, "L")):
        lying: list = []                           # (place, finger) of the notes just played
        until, lately = 0, {}                      # when they end; what was printed, and when
        for bar, measure in enumerate(score.measures):
            together: dict[int, list] = {}
            for segment in (s for voice in measure.voices(staff) for s in voice):
                if not segment.is_rest and not segment.tie_in:
                    together.setdefault(segment.start, []).append(segment)
            for start, segments in sorted(together.items()):
                played = sorted((_place(midi, hand), fingers.get(i, 0)) for s in segments for midi, i in zip(s.pitches, s.ids))
                now = bar * score.measure_ticks + start
                rested, until = now - until >= 2 * score.beat_ticks, now + max(s.ticks for s in segments)
                what, expected = _expected(played, lying)
                if not lying or rested or not (expected or now - lately.get(what, -_FORGOTTEN) < _FORGOTTEN):
                    lately[what] = now
                    for segment in segments:
                        segment.fingers = tuple(fingers.get(i, 0) for i in segment.ids)
                lying = played


def _expected(played: list, lying: list) -> tuple:
    """What a note or chord is to a reader's hand, and whether the reader would play it with these fingers unasked."""
    if len(played) == 1 and lying:
        (place, finger), near = played[0], min(lying, key=lambda key: abs(key[0] - played[0][0]))
        return (place % _OCTAVE, place - near[0], near[1], finger), abs(near[1] + (place - near[0]) / 2 - finger) <= .5
    what = tuple((place - played[0][0], finger) for place, finger in played)
    if len(what) == 2 and what[1][0] >= 10:        # a sixth or more: thumb and little finger
        return what, (what[0][1], what[1][1]) == (1, 5)
    in_order = all(abs((b[0] - a[0]) / 2 - (b[1] - a[1])) <= .5 for a, b in zip(what, what[1:]))
    return what, in_order or set(played) <= set(lying)
