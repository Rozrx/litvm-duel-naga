#!/usr/bin/env python3
"""Chroma-key magenta (#FF00C8) monster render -> clean transparent hologram webp.
Usage: chroma-holo.py <input> <output.webp>
Monster is trimmed, scaled to fit 512x512 with 30px safe margin, centered.
"""
import sys
import numpy as np
from PIL import Image, ImageFilter

inp, outp = sys.argv[1], sys.argv[2]
im = Image.open(inp).convert("RGB")
a = np.asarray(im).astype(np.float32)
r, g, b = a[:, :, 0], a[:, :, 1], a[:, :, 2]
corners = np.array([a[4, 4], a[4, -5], a[-5, 4], a[-5, -5]])
key = np.median(corners, axis=0)
if key[1] > key[0] and key[1] > key[2]:  # green screen #00FF00
    mag = g - np.maximum(r, b)
    alpha = np.clip((90.0 - mag) / 70.0, 0, 1)
    spill = np.clip(mag / 255.0, 0, 1) * (1 - alpha)
    rgba = np.dstack([r, np.clip(g - spill * 110, 0, 255), b, alpha * 255]).astype(np.uint8)
else:  # magenta screen #FF00C8
    mag = np.minimum(r, b) - g
    alpha = np.clip((90.0 - mag) / 70.0, 0, 1)
    spill = np.clip(mag / 255.0, 0, 1) * (1 - alpha)
    rgba = np.dstack([np.clip(r - spill * 90, 0, 255), g, np.clip(b - spill * 70, 0, 255), alpha * 255]).astype(np.uint8)
img = Image.fromarray(rgba, "RGBA")
# soften alpha edge slightly
al = img.getchannel("A").filter(ImageFilter.GaussianBlur(0.7))
img.putalpha(al)
bbox = al.point(lambda v: 255 if v > 24 else 0).getbbox()
if not bbox:
    sys.exit("empty cutout")
img = img.crop(bbox)
# fit into 512 with 30px margin (whole body, wings/tail/feet never cropped)
box = 512 - 60
scale = min(box / img.width, box / img.height)
nw, nh = max(1, round(img.width * scale)), max(1, round(img.height * scale))
img = img.resize((nw, nh), Image.LANCZOS)
canvas = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
canvas.paste(img, ((512 - nw) // 2, (512 - nh) // 2), img)
canvas.save(outp, "WEBP", quality=88, method=6)
cov = (np.asarray(canvas)[:, :, 3] > 24).mean() * 100
print(f"{outp} monster {nw}x{nh} coverage {cov:.1f}%")
