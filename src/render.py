"""
Pictures of what the decoder saw.

Two small images are kept with every transcription so its accuracy can be
judged at a glance rather than taken on trust:

- ``roll.jpg``     — the whole video unrolled into one piano-roll strip. The
                     web player draws the detected notes on top of it.
- ``keyboard.jpg`` — the video's background with the detected keys and scan
                     lines drawn in.
"""

from __future__ import annotations

import cv2
import numpy as np

from .pitch import midi_name
from .roll import Roll
from .survey import Survey

MAX_ROLL_IMAGE_ROWS = 16_000        # stays inside every browser's image limits
MAX_ROLL_IMAGE_RATE = 100.0         # rows per second


def roll_image(roll: Roll) -> tuple[np.ndarray, float]:
    """The roll as a BGR image (time runs downwards) and its rows per second."""
    rate = min(roll.rows_per_second, MAX_ROLL_IMAGE_RATE, MAX_ROLL_IMAGE_ROWS / max(roll.duration, 1e-6))
    rows = max(1, int(round(roll.duration * rate)))
    if rows == roll.rows:
        return roll.rgb, roll.rows_per_second
    image = cv2.resize(roll.rgb, (roll.rgb.shape[1], rows), interpolation=cv2.INTER_AREA)
    return image, rows / roll.duration


def keyboard_image(survey: Survey, second_line_gap: float = 0.0) -> np.ndarray:
    """The background plate with the detected keyboard drawn over it."""
    layout = survey.layout
    image = survey.plate.copy()
    height, width = image.shape[:2]
    scale = max(1.0, 960.0 / width)             # tiny sources get enlarged for legibility
    if scale > 1.0:
        image = cv2.resize(image, (int(width * scale), int(height * scale)), interpolation=cv2.INTER_LINEAR)

    def px(x: float) -> int:
        return int(round(float(x) * scale))

    top, bottom = px(layout.y_top), px(layout.y_bottom)
    # White-key boundaries.
    for edge in layout.unit_to_px(np.arange(layout.n_white + 1.0)):
        cv2.line(image, (px(edge), top), (px(edge), bottom), (255, 200, 60), 1, cv2.LINE_AA)
    # Black-key centres and note names on the Cs.
    for key in layout.keys:
        x = px(layout.unit_to_px(key.center))
        if key.is_black:
            cv2.circle(image, (x, top + max(4, (bottom - top) // 4)), max(2, int(2 * scale)),
                       (80, 120, 255), -1, cv2.LINE_AA)
        elif key.midi % 12 == 0:
            cv2.putText(image, midi_name(key.midi), (x - px(6), top - px(6)),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.42, (255, 255, 255), 1, cv2.LINE_AA)
    # Where the notes land, and where they are read.
    left, right = px(layout.x_left), px(layout.x_right)
    cv2.line(image, (left, top), (right, top), (60, 220, 255), 2, cv2.LINE_AA)
    scan = px(survey.scan_y)
    cv2.line(image, (left, scan), (right, scan), (120, 255, 120), 1, cv2.LINE_AA)
    cv2.putText(image, "notes are read here", (left + 8, scan - 6),
                cv2.FONT_HERSHEY_SIMPLEX, 0.45, (120, 255, 120), 1, cv2.LINE_AA)
    if second_line_gap > 0:
        check = px(survey.scan_y - second_line_gap)
        cv2.line(image, (left, check), (right, check), (120, 255, 120), 1, cv2.LINE_AA)
        cv2.putText(image, "and checked here", (left + 8, check - 6),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.45, (120, 255, 120), 1, cv2.LINE_AA)
    return image


def encode_jpeg(image: np.ndarray, quality: int = 82) -> bytes:
    ok, data = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise RuntimeError("Could not encode image")
    return data.tobytes()
