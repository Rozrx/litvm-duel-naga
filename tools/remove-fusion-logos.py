#!/usr/bin/env python3
"""Remove every Fusion logo icon from the 4 Fusion frame cards.

Bos order 2026-12-19: "G usah pake logo semua dah" (no logos at all).
Logos sit in 3 spots per 800x1166 frame: beside ATK (top right),
material bar (left, before the +), and the DEF/FUSION strip (right).
Each logo segment is erased programatically: the whole bar segment
(a polygon matching the bar shape) is refilled with the bar's own
gradient -- per-row colour sampled from clean columns, shaded across
the segment. No AI edit, text/artwork untouched. The word FUSION
itself stays; only the circular logo icon goes.
"""
import os
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.join(os.path.dirname(__file__), "..")
CARDS = ["typhon", "allfather", "eclipsedragon", "omegaforge"]

# spot = (polygon, sample_x0, sample_x1, shade_left, shade_right, donor)
# donor None = sample this card; "eclipsedragon" = sample Eclipse's
# clean purple gap column (Allfather/Omega top bars have no clean gap).
# material segment includes the + beside the logo: with the logo gone
# the lone + would dangle, so the whole segment refills clean blue
MAT = ([(48, 921), (175, 921), (175, 986), (48, 986), (37, 953)],
       185, 195, 0.35, 0.95, None)
STRIP = ([(690, 1012), (753, 1012), (753, 1058), (690, 1058)],
         675, 685, 1.0, 0.95, None)
SPOTS = {
    "eclipsedragon": [
        ([(713, 15), (776, 15), (784, 30), (784, 98), (713, 98)],
         708, 712, 1.0, 0.88, None), MAT, STRIP],
    "typhon": [
        ([(713, 15), (776, 15), (784, 30), (784, 102), (713, 102)],
         708, 711, 1.0, 0.88, None), MAT, STRIP],
    "allfather": [
        ([(723, 15), (776, 15), (784, 30), (784, 98), (723, 98)],
         708, 712, 1.0, 0.88, "eclipsedragon"), MAT, STRIP],
    "omegaforge": [
        ([(723, 15), (776, 15), (784, 30), (784, 98), (723, 98)],
         708, 712, 1.0, 0.88, "eclipsedragon"), MAT, STRIP],
}


def load(cid):
    return Image.open(os.path.join(
        ROOT, f"assets/fusion-frame-{cid}.webp")).convert("RGB")


def erase(img, poly, sx0, sx1, shade_l, shade_r, donor_img):
    a = np.asarray(img).astype(np.float64)
    src = np.asarray(donor_img if donor_img is not None else img)
    src = src.astype(np.float64)
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).polygon(poly, fill=255)
    alpha = np.asarray(mask.filter(ImageFilter.GaussianBlur(1))
                       ).astype(np.float64)[..., None] / 255.0
    col = src[:, sx0:sx1 + 1].mean(axis=1, keepdims=True)
    xs = [p[0] for p in poly]
    xx = np.arange(img.width)[None, :]
    t = np.clip((xx - min(xs)) / max(1, max(xs) - min(xs)), 0, 1)
    shade = (shade_l + (shade_r - shade_l) * t)[..., None]
    fill = col * shade
    out = a * (1 - alpha) + fill * alpha
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))


donor = load("eclipsedragon")  # pristine, before its own logos go
outs = {}
for cid in CARDS:
    img = load(cid)
    assert img.size == (800, 1166), (cid, img.size)
    for poly, sx0, sx1, sl, sr, donor_name in SPOTS[cid]:
        img = erase(img, poly, sx0, sx1, sl, sr,
                    donor if donor_name else None)
    path = os.path.join(ROOT, f"assets/fusion-frame-{cid}.webp")
    img.save(path, "WEBP", quality=90)
    outs[cid] = img
    print("logos removed", path)

# contact sheet for visual verification
order = ["eclipsedragon", "typhon", "allfather", "omegaforge"]
tw, th = 400, 583
sheet = Image.new("RGB", (tw * 4 + 30, th + 40), (16, 16, 24))
for i, cid in enumerate(order):
    sheet.paste(outs[cid].resize((tw, th), Image.LANCZOS), (tw * i + 10 * i, 0))
os.makedirs(os.path.expanduser("~/workspace/fusion-final-shots"), exist_ok=True)
sheet.save(os.path.expanduser(
    "~/workspace/fusion-final-shots/frame-tanpa-logo.png"))
print("sheet saved")
