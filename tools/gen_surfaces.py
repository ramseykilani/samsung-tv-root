"""Rebuild the two original Art Mode surface textures with NumPy and Pillow."""

from pathlib import Path

import numpy as np
from PIL import Image

OUT = Path(__file__).resolve().parents[1] / "framed" / "assets" / "frames"


def canvas():
    """Plain weave with alternating overlaps, wandering yarn and occasional slubs."""
    rng = np.random.default_rng(731)
    n = 512
    y, x = np.indices((n, n))

    def yarn(u, v):
        phase = u * np.pi / 2
        for freq, weight in [(3, 0.33), (13, 0.16), (37, 0.06)]:
            phase += weight * np.sin(2 * np.pi * (freq * v + u) / n)
        phase += 0.14 * rng.normal(size=n)[u]
        diameter = rng.uniform(0.65, 1.2, n // 4)[((u + 2) // 4) % (n // 4)]
        return phase, diameter

    a, wa = yarn(x, y)
    b, wb = yarn(y, x)
    over = 0.5 + 0.5 * np.tanh(5 * np.cos(a / 2) * np.cos(b / 2))
    relief = np.cos(a) * wa * over + np.cos(b) * wb * (1 - over)
    tooth = 9 * relief + 2 * (np.cos(a) + np.cos(b)) + rng.normal(0, 2, x.shape)
    tile = Image.fromarray(np.uint8(np.clip(np.round(tooth) + 24, 0, 48)), "P")
    tile.putpalette([43, 29, 19] * 24 + [255, 248, 226] * 25)
    tile.save(
        OUT / "weave.png",
        transparency=bytes(abs(i) for i in range(-24, 25)),
        optimize=True,
    )


def leaf():
    """Laid squares of leaf over warm bole, worn through at the sight edge."""
    rng = np.random.default_rng(352)
    w, h = 3840, 2160
    # Work only on the perimeter. The transparent centre is never painted.
    mask = np.ones((h, w), dtype=bool)
    mask[96:-96, 96:-96] = False
    y, x = np.nonzero(mask)
    dx, dy = np.minimum(x, w - 1 - x), np.minimum(y, h - 1 - y)
    d = np.minimum(dx, dy)
    corner = np.maximum(dx, dy)

    def noise(scale):
        if scale == 1:
            return rng.standard_normal(len(d)).astype("f")
        grid = rng.standard_normal((h // scale + 1, w // scale + 1)).astype("f")
        return np.asarray(
            Image.fromarray(grid).resize((w, h), Image.Resampling.BICUBIC)
        )[mask]

    grain, chips, folds = noise(1), noise(4), noise(22)
    edge = 12 + noise(124) * 2.7 + folds * 2.6 + chips * 2.3 + grain * 1.35
    edge += 22 * np.exp(-corner / 92)
    coverage = np.clip(edge - d + 0.5, 0, 1)
    # Detached fragments follow the broken edge, concentrated at the corners.
    dust = chips + grain * 0.68 - 1.52 - np.maximum(d - edge, 0) / 13
    coverage = np.maximum(coverage, np.clip(dust, 0, 0.84))
    along = np.where(dx < dy, y, x)
    seam = (along + folds + 0.4 * grain) % 252
    light = 0.51 + 0.11 * noise(96) + 0.09 * folds + 0.06 * chips + 0.09 * grain
    light += rng.uniform(-0.08, 0.08, 16)[along // 252]
    light += 0.19 * (seam < 2) - 0.16 * (seam > 250)
    light -= 0.28 * (d == 0) + 0.24 * (grain < -1.8)
    # A fine tooled line with a compressed groove and burnished shoulder.
    line = d + 0.38 * folds + 0.12 * grain
    light += 0.19 * np.exp(-((line - 5) ** 2)) - 0.17 * np.exp(-((line - 3) ** 2))
    # Dense perimeter and pale burnished ridges, then translucent fragments.
    palette = [
        [86, 43, 22],
        [152, 96, 44],
        [200, 153, 77],
        [230, 197, 125],
        [252, 231, 177],
    ]
    rgb = [
        np.interp(light, np.linspace(0, 1, 5), channel)
        for channel in zip(*palette, strict=True)
    ]
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[mask] = np.column_stack([*rgb, coverage * 248])
    rgba[rgba[:, :, 3] == 0] = 0
    sheet = Image.fromarray(rgba)
    sheet.save(OUT / "leaf-4k.png", optimize=True)
    sheet.resize((1920, 1080), Image.Resampling.LANCZOS).save(
        OUT / "leaf.png", optimize=True
    )


if __name__ == "__main__":
    canvas()
    leaf()
