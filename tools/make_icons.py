"""
Draw the app's icons (static/icons/) from the brand mark: three falling beams,
see ``.brand-mark`` in app.css.

    python tools/make_icons.py            # needs Pillow (pip install pillow)

What each is for: ``icon.svg`` and ``favicon.ico`` stand in the browser's tab,
``icon-*.png`` are the installed app, ``maskable-512.png`` is the same for
phones that cut icons into a shape of their own, and ``apple-touch-icon.png``
is for the home screen of an iPhone, which rounds the corners itself.
"""

from __future__ import annotations

import os

from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static", "icons")

NIGHT, LEFT, INK, RIGHT = "#07070b", "#3da7ff", "#f4f4f8", "#ff8a3d"      # as in app.css
GRID = 32                       # everything below is measured on a square of this size
BEAM, ROUND = 4, 1.5            # how wide a beam is, and its corners

# Where each beam begins, how long it is, and its colour. They all end on one line.
MARK = [(7, 9, LEFT), (14, 18, INK), (21, 13, RIGHT)]
MARK_FLOOR = 25
# A tab is so small that every edge has to fall on a whole pixel.
SMALL = [(6, 10, LEFT), (14, 20, INK), (22, 14, RIGHT)]
SMALL_FLOOR = 26


def drawn(size: int, corner: float = 0, mark=MARK, floor: int = MARK_FLOOR, share: float = 1) -> Image.Image:
    """An icon with rounded corners; ``share`` makes the mark smaller than it is on the grid."""
    fine = 8                                                   # drawn larger, for smooth edges
    unit = size * fine / GRID
    image = Image.new("RGBA", (size * fine, size * fine))
    pen = ImageDraw.Draw(image)
    pen.rounded_rectangle((0, 0, size * fine - 1, size * fine - 1), corner * unit, fill=NIGHT)
    place = lambda at: (GRID / 2 + (at - GRID / 2) * share) * unit  # noqa: E731
    for left, length, colour in mark:
        pen.rounded_rectangle((place(left), place(floor - length), place(left + BEAM) - 1, place(floor) - 1),
                              ROUND * share * unit, fill=colour)
    return image.resize((size, size), Image.LANCZOS)


def svg() -> str:
    beams = "".join(f'<rect x="{left}" y="{SMALL_FLOOR - length}" width="{BEAM}" height="{length}" rx="{ROUND}" fill="{colour}"/>'
                    for left, length, colour in SMALL)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {GRID} {GRID}">'
            f'<rect width="{GRID}" height="{GRID}" rx="7" fill="{NIGHT}"/>{beams}</svg>\n')


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "icon.svg"), "w", encoding="utf-8") as f:
        f.write(svg())
    tab = [drawn(size, 7, SMALL, SMALL_FLOOR) for size in (32, 16)]
    tab[0].save(os.path.join(OUT, "favicon.ico"), sizes=[(32, 32), (16, 16)], append_images=tab[1:])
    icons = {
        "icon-192.png": drawn(192, 7),
        "icon-512.png": drawn(512, 7),
        # Whatever shape is cut out, the middle four fifths stay.
        "maskable-512.png": drawn(512, share=0.8).convert("RGB"),
        "apple-touch-icon.png": drawn(180, share=0.9).convert("RGB"),
    }
    for name, image in icons.items():
        image.save(os.path.join(OUT, name), optimize=True)
    for name in sorted(os.listdir(OUT)):
        print(f"{name}: {os.path.getsize(os.path.join(OUT, name)) / 1024:.1f} KB")
