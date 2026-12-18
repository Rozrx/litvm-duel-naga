#!/usr/bin/env python3
"""Fusion frames = Bos's template image itself, cut into overlay pieces.

Source template (Eclipse card approved by Bos):
  ~/workspace/user/media_library/image/36/361ce8aa...jpg  (1147x1600)
We do NOT redraw the frame. Pieces cropped verbatim from the template:
  top bar, yellow FUSION banner, side rails, Ability pill,
  material bar + DEF strip + purple footer (bottom block).
Only the centre artwork and the texts (name/ATK/materials/effect/DEF)
are replaced. Eclipse output is the template image unchanged.
"""
import os, random
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.join(os.path.dirname(__file__), "..")
TPL_PATH = os.path.expanduser(
    "~/workspace/user/media_library/image/36/"
    "361ce8aa1ec0df916316001f7ad56ac9d0c8669c383b7731450a175c5b001576.jpg")
tpl = Image.open(TPL_PATH).convert("RGB")
W, H = tpl.size  # 1147 x 1600

SERIF = "/usr/share/fonts/truetype/noto/NotoSerifDisplay-ExtraBold.ttf"
SANS_BLACK = "/usr/share/fonts/truetype/noto/NotoSans-Black.ttf"
SANS_XB = "/usr/share/fonts/truetype/noto/NotoSans-ExtraBold.ttf"
SANS_BI = "/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf"

CARDS = [
    ("typhon", "TYPHON, LABYRINTH CHIMERA", 3400, 3000, "Hydra + Cerberus",
     "Once per turn, this card cannot be destroyed by battle.", 0.22),
    ("allfather", "ALLFATHER STORM KING", 3500, 3200, "Zeus + Odin",
     "Once per turn, negate an opponent Spell or Trap.", 0.18),
    ("omegaforge", "OMEGA FORGE TITAN", 3400, 3400, "Aegis Prime + Voidreaper",
     "Once per turn, this card cannot be destroyed by card effects.", 0.22),
]

def font(p, s): return ImageFont.truetype(p, s)

def fit(d, text, path, size, max_w):
    while size > 14:
        f = font(path, size)
        if d.textlength(text, font=f) <= max_w:
            return f
        size -= 2
    return font(path, size)

def artwork(cid, focal):
    im = Image.open(os.path.join(ROOT, f"assets/{cid}.webp")).convert("RGB")
    scale = max(W / im.width, H / im.height)
    im = im.resize((round(im.width * scale), round(im.height * scale)),
                   Image.LANCZOS)
    x = (im.width - W) // 2
    y = int((im.height - H) * focal)
    return im.crop((x, y, x + W, y + H))

def paste_poly(img, box, pts):
    """Paste template crop `box` masked by polygon pts (canvas coords)."""
    crop = tpl.crop(box)
    mask = Image.new("L", crop.size, 0)
    ImageDraw.Draw(mask).polygon(
        [(x - box[0], y - box[1]) for x, y in pts], fill=255)
    img.paste(crop, (box[0], box[1]), mask)

def erase(img, box, sample_top_y, sample_bot_y):
    """Fill box by vertical interpolation between two clean template rows,
    preserving the horizontal gradient of the original bar."""
    x0, y0, x1, y1 = box
    px = img.load(); tp = tpl.load()
    for y in range(y0, y1):
        t = (y - y0) / max(1, y1 - y0)
        for x in range(x0, x1):
            a = tp[x, sample_top_y]; b = tp[x, sample_bot_y]
            px[x, y] = tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))

def gold_text(img, xy, s, f, anchor="lm"):
    d = ImageDraw.Draw(img)
    box = d.textbbox(xy, s, font=f, anchor=anchor, stroke_width=3)
    pad = 8
    tw, th = box[2] - box[0] + pad * 2, box[3] - box[1] + pad * 2
    layer = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    ld.text((pad, pad), s, font=f, anchor="la", fill=(40, 20, 0, 255),
            stroke_width=5, stroke_fill=(40, 20, 0, 255))
    mask = Image.new("L", (tw, th), 0)
    ImageDraw.Draw(mask).text((pad, pad), s, font=f, anchor="la", fill=255,
                              stroke_width=1)
    grad = Image.new("RGBA", (tw, th))
    stops = [(0, (255, 248, 200)), (0.35, (253, 224, 71)),
             (0.62, (217, 160, 20)), (0.85, (146, 96, 8)),
             (1, (250, 204, 21))]
    gp = grad.load()
    for y in range(th):
        t = y / max(1, th - 1)
        for i in range(len(stops) - 1):
            p0, c0 = stops[i]; p1, c1 = stops[i + 1]
            if p0 <= t <= p1:
                k = (t - p0) / max(1e-6, p1 - p0)
                c = tuple(int(c0[j] + (c1[j] - c0[j]) * k) for j in range(3))
                for x in range(tw):
                    gp[x, y] = c + (255,)
                break
    layer.paste(grad, (0, 0), mask)
    img.paste(layer, (box[0] - pad, box[1] - pad), layer)

def render(cid, name, atk, dfn, mats, effect, focal):
    img = artwork(cid, focal)

    # ---- verbatim template pieces ----
    img.paste(tpl.crop((0, 0, W, 142)), (0, 0))                    # top bar
    paste_poly(img, (0, 136, 540, 210),                            # FUSION banner
               [(6, 140), (522, 140), (452, 206), (6, 206)])
    img.paste(tpl.crop((0, 0, 20, H)), (0, 0))                     # left rail
    img.paste(tpl.crop((W - 20, 0, W, H)), (W - 20, 0))            # right rail
    paste_poly(img, (54, 1104, 352, 1166),                         # Ability pill
               [(70, 1110), (330, 1110), (348, 1135), (330, 1160),
                (70, 1160), (56, 1135)])
    img.paste(tpl.crop((0, 1242, W, H)), (0, 1242))                # bars+footer

    d = ImageDraw.Draw(img, "RGBA")

    # ---- top bar: erase Eclipse name/ATK, write ours ----
    erase(img, (188, 16, 1036, 134), 14, 136)
    rnd = random.Random(11)
    d = ImageDraw.Draw(img, "RGBA")
    for _ in range(160):
        x, y = rnd.randrange(188, 1036), rnd.randrange(16, 134)
        d.ellipse([x, y, x + 2, y + 2],
                  fill=(255, 220, 255, rnd.randrange(40, 150)))
    nf = fit(d, name, SERIF, 76, 500)
    gold_text(img, (202, 76), name, nf)
    d = ImageDraw.Draw(img, "RGBA")
    d.text((806, 92), "ATK", font=font(SANS_XB, 38), fill=(255, 255, 255),
           anchor="rm", stroke_width=2, stroke_fill=(0, 0, 0))
    d.text((1028, 76), str(atk), font=font(SANS_BLACK, 84),
           fill=(255, 255, 255), anchor="rm", stroke_width=3,
           stroke_fill=(0, 0, 0))

    # ---- Fusion Effect label + effect line (over artwork, like template) ----
    d.text((368, 1136), "Fusion Effect", font=font(SANS_XB, 56),
           fill=(239, 68, 68), anchor="lm", stroke_width=3,
           stroke_fill=(255, 255, 255))
    ef = fit(d, effect, SANS_XB, 50, W - 120)
    d.text((38, 1198), effect, font=ef, fill=(255, 255, 255), anchor="lm",
           stroke_width=3, stroke_fill=(0, 0, 0))

    # ---- material bar: erase materials/ATK, write ours ----
    erase(img, (262, 1262, 1128, 1350), 1258, 1354)
    d = ImageDraw.Draw(img, "RGBA")
    mf = fit(d, mats, SANS_BI, 58, 560)
    d.text((612, 1307), mats, font=mf, fill=(255, 255, 255), anchor="mm",
           stroke_width=2, stroke_fill=(0, 0, 0))
    d.text((1082, 1307), str(atk), font=font(SANS_BLACK, 66),
           fill=(255, 255, 255), anchor="rm", stroke_width=2,
           stroke_fill=(0, 0, 0))

    # ---- DEF strip: erase 3000, write ours ----
    erase(img, (158, 1396, 300, 1446), 1392, 1450)
    d = ImageDraw.Draw(img, "RGBA")
    d.text((168, 1421), str(dfn), font=font(SANS_XB, 50),
           fill=(15, 23, 42), anchor="lm")
    return img

def save(img, cid):
    out = img.resize((800, 1166), Image.LANCZOS)
    path = os.path.join(ROOT, f"assets/fusion-frame-{cid}.webp")
    out.save(path, "WEBP", quality=90)
    print("saved", path, out.size)
    return out

outs = {}
for cid, name, atk, dfn, mats, effect, focal in CARDS:
    outs[cid] = save(render(cid, name, atk, dfn, mats, effect, focal), cid)
outs["eclipsedragon"] = save(tpl.copy(), "eclipsedragon")  # template itself

# contact sheet: template + 4 cards side by side
sheet_h = 900
tw = round(W * sheet_h / H)
sheet = Image.new("RGB", (tw * 5 + 40, sheet_h + 50), (16, 16, 24))
sheet.paste(tpl.resize((tw, sheet_h), Image.LANCZOS), (0, 0))
order = ["typhon", "allfather", "eclipsedragon", "omegaforge"]
for i, cid in enumerate(order):
    sheet.paste(outs[cid].resize((tw, sheet_h), Image.LANCZOS),
                (tw * (i + 1) + 10 * (i + 1), 0))
d = ImageDraw.Draw(sheet)
for i, label in enumerate(["TEMPLATE BOS", "TYPHON, LABYRINTH CHIMERA", "ALLFATHER",
                           "ECLIPSE", "OMEGA"]):
    d.text((tw * i + 10 * i + tw // 2, sheet_h + 25), label,
           font=font(SANS_XB, 30), fill=(255, 255, 255), anchor="mm")
os.makedirs(os.path.expanduser("~/workspace/fusion-final-shots"), exist_ok=True)
sheet.save(os.path.expanduser(
    "~/workspace/fusion-final-shots/frame-overlay-template.png"))
print("sheet saved")
