#!/usr/bin/env python3
"""Fusion frames final: transparent top/bottom, full-bleed artwork, no logos.

Frame pieces (FUSION pill/banner, Ability pill, material bar, DEF strip,
rule box, corner plates, rails) are cropped verbatim from Bos's approved
Allfather reference. The purple top-bar/footer backgrounds are NOT pasted:
artwork shows through there. Only texts are redrawn (sharp).
"""
import os
from PIL import Image, ImageDraw, ImageFont, ImageFilter

ROOT = os.path.join(os.path.dirname(__file__), "..")
TPL_PATH = os.path.expanduser(
    "~/workspace/imagine_media/"
    "media-generation-edit-this-card-remove-green-ma-0-2645c9f5-3121-472d-ab67-8423ad4a5cb2.webp")
tpl = Image.open(TPL_PATH).convert("RGB")
W, H = tpl.size  # 1216 x 1696

SERIF = "/usr/share/fonts/truetype/noto/NotoSerifDisplay-ExtraBold.ttf"
SANS_BLACK = "/usr/share/fonts/truetype/noto/NotoSans-Black.ttf"
SANS_XB = "/usr/share/fonts/truetype/noto/NotoSans-ExtraBold.ttf"
SANS_BI = "/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf"

# id, name lines, atk, def, materials, effect, focal y
CARDS = [
    ("typhon", ["TYPHON", "LABYRINTH CHIMERA"], 3400, 3000, "Hydra + Cerberus",
     "Once per turn cannot be destroyed by battle.", 0.30),
    ("allfather", ["ALLFATHER", "STORM KING"], 3500, 3200, "Zeus + Odin",
     "Once per turn negate opponent Spell or Trap.", 0.30),
    ("eclipsedragon", ["ECLIPSE DRAGON"], 3600, 3000, "Aurelion + Vexalith",
     "On Fusion Summon opponent takes 500 damage.", 0.30),
    ("omegaforge", ["OMEGA", "FORGE TITAN"], 3400, 3400, "Aegis Prime + Voidreaper",
     "Once per turn cannot be destroyed by card effect.", 0.30),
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
    if cid == "eclipsedragon":
        # Bos: Eclipse was too zoomed. Use his full square composite,
        # zoomed out whole (4 wings, 2 tails, solar system) between the
        # FUSION banner and Ability pill, over a blurred full-bleed fill.
        src = Image.open(os.path.join(
            ROOT, "assets/eclipsedragon-full.webp")).convert("RGB")
        neb = Image.open(os.path.join(
            ROOT, "assets/eclipsedragon.webp")).convert("RGB")
        scale = max(W / neb.width, H / neb.height)
        bg = neb.resize((round(neb.width * scale),
                         round(neb.height * scale)), Image.LANCZOS)
        x = (bg.width - W) // 2
        y = int((bg.height - H) * 0.30)
        bg = bg.crop((x, y, x + W, y + H)).filter(
            ImageFilter.GaussianBlur(16))
        bg = Image.blend(bg, Image.new("RGB", (W, H), (2, 1, 8)), 0.72)
        fg = src.resize((960, 960), Image.LANCZOS).filter(
            ImageFilter.UnsharpMask(2, 60, 2))
        mask = Image.new("L", fg.size, 0)
        ImageDraw.Draw(mask).rectangle((36, 36, 924, 924), fill=255)
        mask = mask.filter(ImageFilter.GaussianBlur(30))
        bg.paste(fg, ((W - 960) // 2, 215), mask)
        return bg
    im = Image.open(os.path.join(ROOT, f"assets/{cid}.webp")).convert("RGB")
    scale = max(W / im.width, H / im.height)
    im = im.resize((round(im.width * scale), round(im.height * scale)),
                   Image.LANCZOS).filter(ImageFilter.UnsharpMask(2, 60, 2))
    x = (im.width - W) // 2
    y = int((im.height - H) * focal)
    return im.crop((x, y, x + W, y + H))

def paste_poly(img, box, pts):
    crop = tpl.crop(box)
    mask = Image.new("L", crop.size, 0)
    ImageDraw.Draw(mask).polygon(
        [(x - box[0], y - box[1]) for x, y in pts], fill=255)
    img.paste(crop, (box[0], box[1]), mask)

def erase(img, box, sample_top_y, sample_bot_y):
    x0, y0, x1, y1 = box
    px = img.load(); tp = tpl.load()
    for y in range(y0, y1):
        t = (y - y0) / max(1, y1 - y0)
        for x in range(x0, x1):
            a = tp[x, sample_top_y]; b = tp[x, sample_bot_y]
            px[x, y] = tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))

def gold_text(img, xy, s, f, anchor="mm"):
    # xy is the exact centre of the glyph box. Measure with anchor="la" and
    # compensate for the bbox offset, otherwise glyphs land ~20px too low
    # and two-line names overlap each other and the FUSION banner.
    d = ImageDraw.Draw(img)
    box = d.textbbox((0, 0), s, font=f, anchor="la", stroke_width=4)
    pad = 12
    tw, th = box[2] - box[0] + pad * 2, box[3] - box[1] + pad * 2
    layer = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    tx, ty = pad - box[0], pad - box[1]
    ld.text((tx + 3, ty + 4), s, font=f, anchor="la", fill=(0, 0, 0, 200),
            stroke_width=4, stroke_fill=(0, 0, 0, 200))
    ld.text((tx, ty), s, font=f, anchor="la", fill=(30, 18, 0, 255),
            stroke_width=4, stroke_fill=(30, 18, 0, 255))
    mask = Image.new("L", (tw, th), 0)
    ImageDraw.Draw(mask).text((tx, ty), s, font=f, anchor="la", fill=255,
                              stroke_width=1)
    grad = Image.new("RGBA", (tw, th))
    stops = [(0, (255, 250, 210)), (0.35, (253, 224, 71)),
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
    img.paste(layer, (round(xy[0] - tw / 2), round(xy[1] - th / 2)), layer)

def render(cid, lines, atk, dfn, mats, effect, focal):
    img = artwork(cid, focal)  # full-bleed, shows through top & bottom

    # ---- verbatim frame pieces only (no purple bars, no logos) ----
    paste_poly(img, (0, 0, 380, 60),                              # top-left plate
               [(0, 0), (380, 0), (330, 34), (210, 34), (185, 58), (0, 58)])
    paste_poly(img, (0, 150, 70, 470),                            # left chevron
               [(0, 150), (58, 215), (30, 300), (58, 400), (0, 470)])
    paste_poly(img, (W - 90, 1330, W, 1696),                      # right chevron
               [(W, 1330), (W - 70, 1420), (W - 35, 1520), (W - 70, 1620),
                (W, 1696)])
    paste_poly(img, (W - 380, H - 46, W, H),                      # bottom plate
               [(W - 380, H), (W - 330, H - 34), (W, H - 34), (W, H)])
    paste_poly(img, (4, 40, 196, 112),                            # FUSION pill
               [(18, 44), (172, 44), (192, 76), (172, 108), (18, 108),
                (6, 76)])
    paste_poly(img, (4, 132, 512, 210),                           # FUSION banner
               [(6, 136), (506, 136), (438, 206), (6, 206)])
    paste_poly(img, (58, 1190, 352, 1262),                        # Ability pill
               [(76, 1196), (332, 1196), (350, 1226), (332, 1256),
                (76, 1256), (60, 1226)])
    paste_poly(img, (36, 1328, W - 2, 1444),                      # material bar
               [(52, 1334), (W - 6, 1334), (W - 58, 1438), (84, 1438),
                (40, 1386)])
    paste_poly(img, (2, 1458, W - 2, 1532),                       # DEF strip
               [(6, 1464), (W - 6, 1464), (W - 6, 1526), (6, 1526)])
    paste_poly(img, (372, 1538, W - 2, 1674),                     # rule box
               [(452, 1544), (W - 6, 1544), (W - 6, 1668), (380, 1668)])
    img.paste(tpl.crop((0, 0, 16, H)), (0, 0))                    # rails
    img.paste(tpl.crop((W - 16, 0, W, H)), (W - 16, 0))
    img.paste(tpl.crop((0, 0, W, 14)), (0, 0))
    img.paste(tpl.crop((0, H - 14, W, H)), (0, H - 14))

    d = ImageDraw.Draw(img, "RGBA")

    # ---- name + ATK over artwork (transparent top) ----
    # Name zone: x 290-790 (clear of FUSION pill and ATK label),
    # y 12-124 (clear of top rail and FUSION banner at y132).
    if len(lines) == 2:
        f1 = fit(d, lines[0], SERIF, 66, 500)
        f2 = fit(d, lines[1], SERIF, 56, 500)
        gold_text(img, (540, 44), lines[0], f1)
        gold_text(img, (540, 99), lines[1], f2)
    else:
        f1 = fit(d, lines[0], SERIF, 72, 520)
        gold_text(img, (540, 68), lines[0], f1)
    d = ImageDraw.Draw(img, "RGBA")
    d.text((892, 96), "ATK", font=font(SANS_XB, 40), fill=(255, 255, 255),
           anchor="rm", stroke_width=3, stroke_fill=(0, 0, 0))
    d.text((1186, 82), str(atk), font=font(SANS_BLACK, 92),
           fill=(255, 255, 255), anchor="rm", stroke_width=4,
           stroke_fill=(0, 0, 0))

    # ---- Ability / effect over artwork ----
    d.text((386, 1226), "Fusion Effect", font=font(SANS_XB, 60),
           fill=(239, 68, 68), anchor="lm", stroke_width=4,
           stroke_fill=(255, 255, 255))
    ef = fit(d, effect, SANS_XB, 54, W - 90)
    d.text((40, 1296), effect, font=ef, fill=(255, 255, 255), anchor="lm",
           stroke_width=4, stroke_fill=(0, 0, 0))

    # ---- material bar texts ----
    erase(img, (250, 1342, 1140, 1432), 1338, 1436)
    d = ImageDraw.Draw(img, "RGBA")
    mf = fit(d, mats, SANS_BI, 62, 640)
    d.text((640, 1387), mats, font=mf, fill=(255, 255, 255), anchor="mm",
           stroke_width=2, stroke_fill=(0, 0, 0))
    d.text((1148, 1387), str(atk), font=font(SANS_BLACK, 70),
           fill=(255, 255, 255), anchor="rm", stroke_width=2,
           stroke_fill=(0, 0, 0))

    # ---- DEF number: horizontal-gradient fill from clean strip columns ----
    px = img.load()
    for y in range(1466, 1526):
        t = (y - 1466) / 60
        c = tuple(int(a + (b - a) * t) for a, b in
                  zip((216, 221, 228), (158, 166, 178)))
        for x in range(158, 380):
            px[x, y] = c
    d = ImageDraw.Draw(img, "RGBA")
    d.text((182, 1496), str(dfn), font=font(SANS_XB, 54),
           fill=(15, 23, 42), anchor="lm")

    # ---- LVL 10 gold over artwork (transparent bottom) ----
    # Fully inside footer zone x 36-340, y 1560-1650: clear of left rail,
    # DEF strip above, rule box right, and bottom plate below.
    gold_text(img, (188, 1604), "LVL 10", font(SERIF, 64))
    return img

outs = {}
for cid, lines, atk, dfn, mats, effect, focal in CARDS:
    if cid == "eclipsedragon":
        # Bos: Eclipse persis gambar beliau, utuh tidak kepotong.
        # Passthrough resize only (rasio asli dipertahankan, CSS contain).
        src = Image.open(os.path.join(
            ROOT, "assets/eclipsedragon-frame-bos.webp")).convert("RGB")
        out = src.resize((800, round(800 * src.height / src.width)),
                         Image.LANCZOS)
        # pad to sheet cell height for contact sheet only
        cell = Image.new("RGB", (800, 1166), (11, 6, 32))
        cell.paste(out, (0, (1166 - out.height) // 2))
        outs[cid] = cell
        path = os.path.join(ROOT, f"assets/fusion-frame-{cid}.webp")
        out.save(path, "WEBP", quality=92)
        print("saved", path, out.size)
        continue
    out = render(cid, lines, atk, dfn, mats, effect, focal).resize(
        (800, 1166), Image.LANCZOS)
    path = os.path.join(ROOT, f"assets/fusion-frame-{cid}.webp")
    out.save(path, "WEBP", quality=92)
    outs[cid] = out
    print("saved", path, out.size)

sheet = Image.new("RGB", (800 * 2 + 30, 1166 * 2 + 30), (16, 16, 24))
for i, cid in enumerate(["eclipsedragon", "typhon", "allfather", "omegaforge"]):
    sheet.paste(outs[cid], ((i % 2) * 815, (i // 2) * 1181))
os.makedirs(os.path.expanduser("~/workspace/fusion-final-shots"), exist_ok=True)
sheet.resize((815, 1181)).save(os.path.expanduser(
    "~/workspace/fusion-final-shots/frame-transparan-final.png"))
print("sheet saved")
