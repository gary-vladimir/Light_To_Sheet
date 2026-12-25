"""
Line the lanes up with the blocks.

Notes are read in lanes, and the lanes start out where the *keys* are. That is
not always where the *blocks* fall. In a filmed video the keyboard goes
through a camera lens, which bends it slightly, while the blocks are drawn
over it afterwards on a perfectly even grid: they agree in the middle and
drift apart towards the sides, by a third of a key or more. A block that
overhangs its lane like that looks exactly like a block with a black key
beside it, and notes get invented.

So the blocks are asked where they are. A gentle bend of the lanes (shift,
stretch, two orders of curve) and the width blocks are drawn at are adjusted
together until the rows of the roll are explained best by whole blocks on
whole keys: the same question the note reader asks, so whatever makes the
answer better here makes the reading better there. A keyboard and blocks that
agree already are left alone.
"""

from __future__ import annotations

from dataclasses import dataclass, replace

import numpy as np

from .keyboard import KeyboardLayout
from .roll import Roll

MAX_ROWS = 420            # rows of the roll that are looked at
ROWS_PER_LANE = 14        # ... spread over the keys, so the rare outer ones count too
MAX_BEND = 0.65           # the furthest a lane may move, in white keys
WORTHWHILE = 0.05         # the least improvement (share of the misfit) that justifies moving


@dataclass
class LaneFit:
    """How the blocks sit relative to the keys."""
    bend: tuple[float, ...] = (0.0, 0.0, 0.0, 0.0)     # see ``shift_at``
    white_margin: float = 0.0       # gap between a white block and its key's edge (white widths;
                                    # negative: blocks wider than keys)
    black_half: float = 0.31        # half the width of a black-key block (white widths)
    black_offset: float = 1.0       # how much of the keys' own off-centre placement the blocks copy
    misfit_before: float = 0.0
    misfit_after: float = 0.0

    @property
    def moved(self) -> bool:
        return any(abs(b) > 1e-6 for b in self.bend)

    def shift_at(self, unit, n_white: int):
        """How far right of its key a block at ``unit`` is drawn, in white keys."""
        v = np.asarray(unit, dtype=np.float64) / n_white * 2.0 - 1.0          # -1 .. 1
        a, b, c, d = self.bend
        return a + b * v + c * (v * v - 1.0 / 3.0) + d * (v ** 3 - 0.6 * v)

    def to_dict(self, n_white: int) -> dict:
        return {
            "moved": self.moved,
            "shift_left": round(float(self.shift_at(0.5, n_white)), 3),
            "shift_middle": round(float(self.shift_at(n_white / 2, n_white)), 3),
            "shift_right": round(float(self.shift_at(n_white - 0.5, n_white)), 3),
            "white_margin": round(self.white_margin, 3),
            "black_width": round(2 * self.black_half, 3),
        }


def _resample(image: np.ndarray, edges: np.ndarray) -> np.ndarray:
    """Area-average the columns of ``image`` between consecutive ``edges``."""
    cols = image.shape[1]
    flat = image.reshape(image.shape[0], cols, -1).astype(np.float32)
    total = np.zeros((flat.shape[0], cols + 1, flat.shape[2]), dtype=np.float32)
    np.cumsum(flat, axis=1, out=total[:, 1:])
    at = np.clip(edges, 0.0, float(cols))
    i = np.minimum(np.floor(at).astype(int), cols - 1)
    frac = (at - i).astype(np.float32)[None, :, None]
    value = total[:, i] * (1 - frac) + total[:, i + 1] * frac
    width = np.maximum(at[1:] - at[:-1], 1e-6).astype(np.float32)
    out = (value[:, 1:] - value[:, :-1]) / width[None, :, None]
    out[:, (at[1:] - at[:-1]) < 0.05] = 0.0
    return out.reshape(image.shape[0], len(edges) - 1, *image.shape[2:])


def _lane_edges(fit: LaneFit, layout: KeyboardLayout, s: int) -> np.ndarray:
    unit = np.arange(layout.n_white * s + 1) / s
    return (unit + fit.shift_at(unit, layout.n_white)) * s


def _pick_rows(activity: np.ndarray, threshold: float, s: int) -> np.ndarray:
    """Rows worth looking at: every lane that is ever used gets its share."""
    lit = (activity >= threshold).reshape(activity.shape[0], -1, s).mean(axis=2) > 0.5
    # A wall of light is a title card or a flash, not music.
    sane = lit.mean(axis=1) < 0.35
    chosen: set[int] = set()
    for lane in range(lit.shape[1]):
        rows = np.flatnonzero(lit[:, lane] & sane)
        if len(rows):
            take = np.linspace(0, len(rows) - 1, min(ROWS_PER_LANE, len(rows))).astype(int)
            chosen.update(int(r) for r in rows[take])
    rows = np.array(sorted(chosen), dtype=int)
    if len(rows) > MAX_ROWS:
        rows = rows[np.linspace(0, len(rows) - 1, MAX_ROWS).astype(int)]
    return rows


def fit_lanes(roll: Roll, layout: KeyboardLayout, evidence: np.ndarray, low: float, high: float) -> LaneFit:
    """Find the bend and block widths that explain the roll best."""
    from .notes import BLACK_PENALTY, WHITE_PENALTY, _BlockShape, _explain_rows, _footprints

    s = roll.cols_per_white
    rows = _pick_rows(evidence, (low + high) / 2, s)
    start = LaneFit(black_half=float(np.clip(layout.black_width / 2, 0.25, 0.5)))
    if len(rows) < 24:
        return start
    soft = np.clip((evidence[rows].astype(np.float32) - low) / (high - low), 0.0, 1.0)
    weight = roll.coverage if roll.coverage is not None else np.ones(soft.shape[1], np.float32)

    def misfit(fit: LaneFit) -> float:
        edges = _lane_edges(fit, layout, s)
        bent = _resample(soft, edges) if fit.moved else soft
        shape = _BlockShape(fit.white_margin, fit.black_half, fit.black_offset)
        footprints = _footprints(layout, shape, s)
        cost = _explain_rows(bent, layout, footprints, weight,
                             white_penalty=WHITE_PENALTY, black_penalty=BLACK_PENALTY, cost_only=True)
        # Middle-of-the-road average: a few rows full of glitter don't decide.
        cost = np.sort(cost)[: max(1, int(0.9 * len(cost)))]
        return float(cost.mean())

    def reach(fit: LaneFit) -> float:
        """The furthest that any lane moves, in white keys."""
        return float(np.abs(fit.shift_at(np.linspace(0, layout.n_white, 9), layout.n_white)).max())

    def allowed(fit: LaneFit) -> bool:
        return (reach(fit) <= MAX_BEND and -0.2 <= fit.white_margin <= 0.16
                and 0.2 <= fit.black_half <= 0.56 and 0.0 <= fit.black_offset <= 1.5)

    def improve(fit: LaneFit, best: float, bending: bool) -> tuple[LaneFit, float]:
        """Walk downhill, one property at a time, in ever smaller steps."""
        for step in (0.12, 0.06, 0.03, 0.015):
            for _ in range(4):
                before = best
                trials: list[tuple[str, float]] = [("white_margin", step / 2), ("black_half", step / 2),
                                                   ("black_offset", 4 * step)]
                if bending:
                    trials = [("bend0", step), ("bend1", step), ("bend2", step), ("bend3", step)] + trials
                for name, size in trials:
                    for sign in (1.0, -1.0):
                        if name.startswith("bend"):
                            bend = list(fit.bend)
                            bend[int(name[4])] += sign * size
                            trial = replace(fit, bend=tuple(bend))
                        else:
                            trial = replace(fit, **{name: getattr(fit, name) + sign * size})
                        if not allowed(trial):
                            continue
                        cost = misfit(trial)
                        if cost < best - 1e-6:
                            fit, best = trial, cost
                            break
                if best > before * 0.999:
                    break
        return fit, best

    still, still_cost = improve(start, misfit(start), bending=False)
    bent, bent_cost = improve(still, still_cost, bending=True)
    # Moving the lanes takes time and sharpness, so it has to help clearly, and by half a column at least.
    chosen = bent if bent_cost < still_cost * (1.0 - WORTHWHILE) and reach(bent) * s >= 0.5 else still
    return replace(chosen, misfit_before=still_cost, misfit_after=bent_cost)


def bend_roll(roll: Roll, layout: KeyboardLayout, fit: LaneFit) -> Roll:
    """The same roll with its columns moved to where the blocks are."""
    if not fit.moved:
        return roll
    edges = _lane_edges(fit, layout, roll.cols_per_white)
    n = roll.activity.shape[1]

    def bend(image: np.ndarray) -> np.ndarray:
        out = np.empty((image.shape[0], n) + image.shape[2:], dtype=np.uint8)
        for r in range(0, image.shape[0], 4096):
            out[r:r + 4096] = np.clip(_resample(image[r:r + 4096], edges) + 0.5, 0, 255)
        return out

    coverage = roll.coverage if roll.coverage is not None else np.ones(n, np.float32)
    at = np.clip(edges, 0.0, float(n))
    inside = np.clip((at[1:] - at[:-1]) / np.maximum(edges[1:] - edges[:-1], 1e-6), 0.0, 1.0)
    return replace(
        roll,
        rgb=bend(roll.rgb),
        activity=bend(roll.activity),
        confirm=bend(roll.confirm) if roll.confirm is not None else None,
        coverage=(_resample(coverage[None], edges)[0] * inside).astype(np.float32),
    )
