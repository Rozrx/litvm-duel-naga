#!/usr/bin/env python3
"""Render the 4 Fusion cards on ONE identical template (Bos's Eclipse example).

Yellow angular metallic frame, silver FUSION pill, gold serif name, yellow
FUSION banner, red Ability pill, blue material bar, silver DEF strip,
purple footer with flat gold LVL 10 (no gold column), LitVM Fusion logo.
Programmatic from original artwork only -- no AI re-edit, text stays sharp.
"""
import os, random
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageEnhance

ROOT = os.path.join(os.path.dirname(__file__), "..")
W, H = 1180, 1720
SERIF = "/usr/share/fonts/truetype/noto/NotoSerifDisplay-ExtraBold.ttf"
SERIF_B = "/usr/share/fonts/truetype/noto/NotoSerifDisplay-Bold.ttf"
SANS_BLACK = "/usr/share/fonts/truetype/noto/NotoSans-Black.ttf"
SANS_XB = "/usr/share/fonts/truetype/noto/NotoSans-ExtraBold.ttf"
SANS_BI = "/usr/share/fonts/truetype/noto/NotoSans-BoldItalic.ttf"
SANS_B = "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"
SANS_BI2 = "/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf"

CARDS = [
    ("typhon", "Typhon", 3400, 3000, "Hydra + Cerberus",
     "Once per turn, this card cannot be destroyed by battle."),
    ("allfather", "Allfather Storm King", 3500, 3200, "Zeus + Odin",
     "Once per turn, negate an opponent Spell or Trap."),
    ("eclipsedragon", "Eclipse Dragon", 3600, 3000, "Aurelion + Vexalith",
     "On Fusion Summon opponent takes 500 damage."),
    ("omegaforge", "Omega Forge Titan", 3400, 3400, "Aegis Prime + Voidreaper",
     "Once per turn, this card cannot be destroyed by card effects."),
]
ECLIPSE_SRC = os.path.expanduser(
    "~/workspace/user/media_library/image/23/"
    "230b9a03e6193bd570ebe4ddf60fb52f442a2783807c4a7994775da1a5b0189c.jpg")

logo = ImageEnhance.Brightness(
    Image.open(os.path.join(ROOT, "assets/fusion-logo.webp")).convert("RGB")
).enhance(1.5)

def font(p, s): return ImageFont.truetype(p, s)

def fit(d, text, path, size, max_w):
    while size > 16:
        f = font(path, size)
        if d.textlength(text, font=f) <= max_w: return f
        size -= 3
    return font(path, size)

def vgrad(w, h, stops):
    """stops: [(pos0..1, (r,g,b)), ...]"""
    img = Image.new("RGB", (1, h))
    for y in range(h):
        t = y / max(1, h - 1)
        for i in range(len(stops) - 1):
            p0, c0 = stops[i]; p1, c1 = stops[i + 1]
            if p0 <= t <= p1:
                k = (t - p0) / max(1e-6, p1 - p0)
                img.putpixel((0, y), tuple(int(c0[j] + (c1[j] - c0[j]) * k) for j in range(3)))
                break
    return img.resize((w, h))

def hgrad(w, h, stops):
    return vgrad(h, w, stops).rotate(-90, expand=True).resize((w, h))

YELLOW = [(0, (255, 240, 150)), (0.35, (250, 204, 21)), (0.7, (234, 179, 8)), (1, (161, 98, 7))]
SILVER = [(0, (248, 250, 252)), (0.4, (203, 213, 225)), (0.75, (148, 163, 184)), (1, (100, 116, 139))]
PURPLE = [(0, (168, 28, 160)), (0.45, (107, 16, 140)), (1, (58, 6, 96))]
BLUEBAR = [(0, (59, 130, 246)), (0.4, (29, 78, 216)), (1, (8, 20, 80))]
REDPILL = [(0, (248, 113, 113)), (0.45, (220, 38, 38)), (1, (127, 16, 16))]

def poly_grad(img, pts, stops, outline=(10, 10, 16), width=4, horizontal=False):
    xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
    x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    g = (hgrad if horizontal else vgrad)(x1 - x0, y1 - y0, stops)
    mask = Image.new("L", (x1 - x0, y1 - y0), 0)
    ImageDraw.Draw(mask).polygon([(x - x0, y - y0) for x, y in pts], fill=255)
    img.paste(g, (x0, y0), mask)
    if outline:
        ImageDraw.Draw(img, "RGBA").polygon(pts, outline=outline, width=width)

def artwork(cid):
    src = ECLIPSE_SRC if cid == "eclipsedragon" else os.path.join(ROOT, f"assets/{cid}.webp")
    im = Image.open(src).convert("RGB")
    scale = max(W / im.width, H / im.height)
    im = im.resize((round(im.width * scale), round(im.height * scale)), Image.LANCZOS)
    x = (im.width - W) // 2
    y = int((im.height - H) * (0.18 if cid == "eclipsedragon" else 0.28))
    return im.crop((x, y, x + W, y + H))

def badge(d):
    b = Image.new("RGB", (d, d), (4, 8, 24))
    inner = int(d * 1.02)
    b.paste(logo.resize((inner, inner), Image.LANCZOS), ((d - inner) // 2, (d - inner) // 2))
    mask = Image.new("L", (d * 4, d * 4), 0)
    ImageDraw.Draw(mask).ellipse([0, 0, d * 4 - 1, d * 4 - 1], fill=255)
    mask = mask.resize((d, d), Image.LANCZOS)
    dr = ImageDraw.Draw(b)
    wdt = max(3, d // 22)
    dr.ellipse([wdt // 2, wdt // 2, d - 1 - wdt // 2, d - 1 - wdt // 2],
               outline=(226, 238, 255), width=wdt)
    dr.ellipse([wdt + 2, wdt + 2, d - 3 - wdt, d - 3 - wdt],
               outline=(70, 110, 180), width=max(2, d // 40))
    return b, mask

def paste_badge(img, cx, cy, d):
    b, mask = badge(d)
    img.paste(b, (int(cx - d / 2), int(cy - d / 2)), mask)

def text(d, xy, s, f, fill, anchor="la", stroke=0, sfill=(0, 0, 0)):
    d.text(xy, s, font=f, fill=fill, anchor=anchor, stroke_width=stroke, stroke_fill=sfill)

def gold_text(img, xy, s, f, anchor="lm"):
    """Metallic gold gradient lettering with dark outline + drop shadow."""
    d = ImageDraw.Draw(img)
    box = d.textbbox(xy, s, font=f, anchor=anchor, stroke_width=3)
    pad = 8
    tw, th = box[2] - box[0] + pad * 2, box[3] - box[1] + pad * 2
    layer = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    ld.text((pad, pad), s, font=f, anchor="la",
            fill=(40, 20, 0, 255), stroke_width=5, stroke_fill=(40, 20, 0, 255))
    mask = Image.new("L", (tw, th), 0)
    ImageDraw.Draw(mask).text((pad, pad), s, font=f, anchor="la", fill=255,
                              stroke_width=1)
    grad = vgrad(tw, th, [(0, (255, 248, 200)), (0.35, (253, 224, 71)),
                          (0.62, (217, 160, 20)), (0.85, (146, 96, 8)),
                          (1, (250, 204, 21))]).convert("RGBA")
    layer.paste(grad, (0, 0), mask)
    img.paste(layer, (box[0] - pad, box[1] - pad), layer)

def render(cid, name, atk, dfn, mats, effect):
    img = artwork(cid)
    d = ImageDraw.Draw(img, "RGBA")

    # bottom readability shade (transparent, artwork still shows)
    grad = Image.new("RGBA", (W, 520), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grad)
    for y in range(520):
        gd.line([(0, y), (W, y)], fill=(4, 2, 18, int(190 * (y / 520) ** 1.5)))
    img.paste(Image.alpha_composite(img.crop((0, H - 520, W, H)).convert("RGBA"),
                                    grad).convert("RGB"), (0, H - 520))
    d = ImageDraw.Draw(img, "RGBA")

    # ---------- top bar (purple-magenta, like Eclipse example) ----------
    img.paste(vgrad(W, 150, PURPLE), (0, 0))
    d = ImageDraw.Draw(img, "RGBA")
    rnd = random.Random(7)
    for _ in range(260):
        x, y = rnd.randrange(W), rnd.randrange(150)
        r = rnd.choice([1, 1, 2])
        d.ellipse([x, y, x + r, y + r], fill=(255, 220, 255, rnd.randrange(60, 200)))
    # FUSION pill (silver, angular)
    poly_grad(img, [(14, 38), (222, 38), (248, 76), (222, 114), (14, 114), (32, 76)],
              SILVER, width=3)
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (130, 78), "FUSION", font(SANS_BI, 46), (30, 27, 75), "mm")
    # name, gold serif
    nf = fit(d, name.upper(), SERIF, 94, 468)
    gold_text(img, (266, 80), name.upper(), nf)
    d = ImageDraw.Draw(img, "RGBA")
    # ATK + logo
    text(d, (812, 94), "ATK", font(SANS_XB, 42), (255, 255, 255), "rm", 2)
    text(d, (1058, 80), str(atk), font(SANS_BLACK, 98), (255, 255, 255), "rm", 3)
    paste_badge(img, 1124, 78, 104)
    d = ImageDraw.Draw(img, "RGBA")

    # ---------- yellow FUSION banner ----------
    poly_grad(img, [(0, 150), (512, 150), (440, 228), (0, 228)], YELLOW, width=4)
    d = ImageDraw.Draw(img, "RGBA")
    d.line([(6, 158), (492, 158)], fill=(255, 252, 220), width=3)
    text(d, (44, 192), "FUSION", font(SANS_BI, 70), (12, 24, 18), "lm")

    # ---------- Ability + effect ----------
    ey = 1206
    poly_grad(img, [(52, ey), (342, ey), (366, ey + 36), (342, ey + 72),
                    (52, ey + 72), (76, ey + 36)], REDPILL, width=3)
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (208, ey + 38), "Ability", font(SANS_BI, 48), (255, 255, 255), "mm", 1, (90, 0, 0))
    text(d, (398, ey + 38), "Fusion Effect", font(SANS_XB, 66),
         (239, 68, 68), "lm", 3, (255, 255, 255))
    ef = fit(d, effect, SANS_XB, 58, W - 84)
    text(d, (42, ey + 118), effect, ef, (255, 255, 255), "lm", 3)

    # ---------- material bar (blue, angular) ----------
    my = 1348
    poly_grad(img, [(30, my), (W - 14, my), (W - 78, my + 104), (62, my + 104), (30, my + 68)],
              BLUEBAR, width=4)
    d = ImageDraw.Draw(img, "RGBA")
    d.line([(44, my + 8), (W - 40, my + 8)], fill=(191, 219, 254), width=3)
    paste_badge(img, 102, my + 52, 92)
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (188, my + 54), "+", font(SANS_BLACK, 68), (255, 255, 255), "mm", 2)
    mf = fit(d, mats, SANS_BI2, 66, 560)
    text(d, (584, my + 54), mats, mf, (255, 255, 255), "mm", 2)
    text(d, (W - 100, my + 54), str(atk), font(SANS_BLACK, 76), (255, 255, 255), "rm", 2)

    # ---------- silver DEF strip (segmented) ----------
    sy = 1472
    img.paste(vgrad(W, 72, SILVER), (0, sy))
    d = ImageDraw.Draw(img, "RGBA")
    d.line([(0, sy + 2), (W, sy + 2)], fill=(255, 255, 255), width=3)
    text(d, (54, sy + 38), "DEF", font(SANS_BI2, 46), (30, 41, 59), "lm")
    text(d, (172, sy + 38), str(dfn), font(SANS_XB, 56), (15, 23, 42), "lm")
    d.line([(428, sy + 10), (428, sy + 62)], fill=(100, 116, 139), width=3)
    text(d, (618, sy + 38), "EXTRA DECK", font(SANS_BI2, 48), (30, 41, 59), "mm")
    poly_grad(img, [(844, sy), (W, sy), (W, sy + 72), (804, sy + 72)], SILVER,
              outline=(100, 116, 139), width=3)
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (964, sy + 38), "FUSION", font(SANS_BI2, 50), (30, 27, 75), "mm")
    paste_badge(img, 1110, sy + 36, 60)
    d = ImageDraw.Draw(img, "RGBA")

    # ---------- purple footer, flat gold LVL 10 (no column) ----------
    fy = 1544
    img.paste(vgrad(W, H - fy, PURPLE), (0, fy))
    d = ImageDraw.Draw(img, "RGBA")
    for _ in range(120):
        x, y = rnd.randrange(W), fy + rnd.randrange(H - fy)
        d.ellipse([x, y, x + 2, y + 2], fill=(255, 220, 255, rnd.randrange(50, 160)))
    text(d, (72, fy + 104), "LVL", font(SERIF_B, 58), (253, 224, 71), "lm", 2, (69, 26, 3))
    text(d, (222, fy + 100), "10", font(SERIF, 104), (250, 204, 21), "lm", 3, (69, 26, 3))
    # rule: yellow tab + silver box (two lines, like example)
    poly_grad(img, [(430, fy + 34), (W - 20, fy + 34), (W - 20, fy + 72), (478, fy + 72)],
              YELLOW, width=3)
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (700, fy + 54), "FUSION rule", font(SANS_BI2, 36), (10, 10, 10), "mm")
    poly_grad(img, [(368, fy + 72), (W - 20, fy + 72), (W - 20, H - 16), (410, H - 16)],
              SILVER, width=3)
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (W - 48, fy + 98), "Cannot attack on the turn it is",
         font(SANS_B, 36), (15, 23, 42), "rm")
    text(d, (452, fy + 134), "Fusion Summoned.", font(SANS_B, 36), (15, 23, 42), "lm")

    # ---------- angular yellow/silver frame (same on all 4) ----------
    d = ImageDraw.Draw(img, "RGBA")
    # side rails
    for x0 in (0, W - 26):
        img.paste(vgrad(26, H, SILVER), (x0, 0))
    d = ImageDraw.Draw(img, "RGBA")
    # corner plates
    plates = [
        [(0, 0), (330, 0), (252, 34), (64, 34), (34, 64), (34, 210), (0, 268)],
        [(W, 0), (W - 330, 0), (W - 252, 34), (W - 64, 34), (W - 34, 64), (W - 34, 210), (W, 268)],
    ]
    plates += [
        [(0, H), (0, H - 190), (34, H - 150), (34, H - 64), (64, H - 34), (330, H - 34), (252, H)],
        [(W, H), (W, H - 190), (W - 34, H - 150), (W - 34, H - 64), (W - 64, H - 34), (W - 330, H - 34), (W - 252, H)],
    ]
    for pts in plates:
        poly_grad(img, pts, YELLOW, width=4)
    d = ImageDraw.Draw(img, "RGBA")
    # inner bevel lines on plates
    for pts in [[(14, 14), (300, 14), (238, 40), (74, 40), (48, 66), (48, 196)],
                [(W - 14, 14), (W - 300, 14), (W - 238, 40), (W - 74, 40), (W - 48, 66), (W - 48, 196)]]:
        d.line(pts, fill=(255, 252, 220), width=3)
    d.rectangle([0, 0, W - 1, H - 1], outline=(8, 8, 14), width=8)
    # logo badge + LVL back on top of corner plates
    paste_badge(img, 1124, 78, 104)
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (72, fy + 104), "LVL", font(SERIF_B, 58), (253, 224, 71), "lm", 2, (69, 26, 3))
    text(d, (222, fy + 100), "10", font(SERIF, 104), (250, 204, 21), "lm", 3, (69, 26, 3))
    d = ImageDraw.Draw(img, "RGBA")

    out = img.resize((800, round(H * 800 / W)), Image.LANCZOS)
    dest = os.path.join(ROOT, f"assets/fusion-frame-{cid}.webp")
    out.save(dest, "WEBP", quality=90, method=6)
    print(dest, out.size, os.path.getsize(dest))

if __name__ == "__main__":
    for card in CARDS:
        render(*card)
