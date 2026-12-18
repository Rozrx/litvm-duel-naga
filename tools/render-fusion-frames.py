#!/usr/bin/env python3
"""Render Fusion card frames programmatically from the ORIGINAL artwork.

No AI re-editing: sharp vector-style frame + real fonts over the final
artwork, LVL 10 in gold, LitVM Fusion logo badges where the gold rings
were. Output: assets/fusion-frame-<id>.webp (640px wide for phones).

Sources:
  Eclipse  : Bos original ~/workspace/user/media_library/image/17/
             17a16d78a2681427476c18aaaf4ffac37c3de3633120d3ac4041599f200a0b9b.jpg
  Others   : assets/<id>.webp (final unframed artwork already live)
  Logo     : assets/fusion-logo.webp (Bos final, LitVM blue/silver)
"""
import os, random
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageEnhance

ROOT = os.path.join(os.path.dirname(__file__), "..")
W, H = 1180, 1720
SERIF = "/usr/share/fonts/truetype/noto/NotoSerif-Black.ttf"
SANS_BLACK = "/usr/share/fonts/truetype/noto/NotoSans-Black.ttf"
SANS_XB = "/usr/share/fonts/truetype/noto/NotoSans-ExtraBold.ttf"
SANS_BI = "/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf"
SANS_B = "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"

CARDS = [
    ("typhon", "TYPHON", 3400, 3000, "Hydra + Cerberus",
     "Once per turn, this card cannot be destroyed by battle."),
    ("allfather", "ALLFATHER STORM KING", 3500, 3200, "Zeus + Odin",
     "Once per turn, negate an opponent Spell or Trap."),
    ("eclipsedragon", "ECLIPSE DRAGON", 3600, 3000, "Aurelion + Vexalith",
     "On Fusion Summon, opponent takes 500 damage."),
    ("omegaforge", "OMEGA FORGE TITAN", 3400, 3400, "Aegis Prime + Voidreaper",
     "Once per turn, this card cannot be destroyed by card effects."),
]
ECLIPSE_SRC = os.path.expanduser(
    "~/workspace/user/media_library/image/17/"
    "17a16d78a2681427476c18aaaf4ffac37c3de3633120d3ac4041599f200a0b9b.jpg")

logo = ImageEnhance.Brightness(Image.open(os.path.join(ROOT, "assets/fusion-logo.webp")).convert("RGB")).enhance(1.45)

def font(path, size):
    return ImageFont.truetype(path, size)

def fit_font(draw, text, path, size, max_w):
    while size > 18:
        f = font(path, size)
        if draw.textlength(text, font=f) <= max_w:
            return f
        size -= 4
    return font(path, size)

def vgrad(w, h, top, bottom):
    img = Image.new("RGB", (1, h))
    for y in range(h):
        t = y / max(1, h - 1)
        img.putpixel((0, y), tuple(int(top[i] + (bottom[i] - top[i]) * t)
                                   for i in range(3)))
    return img.resize((w, h))

def nebula():
    img = vgrad(W, H, (24, 6, 64), (6, 2, 26)).convert("RGBA")
    glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    for cx, cy, r, col in [(300, 420, 520, (109, 40, 217, 110)),
                           (920, 760, 560, (37, 99, 235, 90)),
                           (560, 1250, 620, (147, 51, 234, 80))]:
        gd.ellipse([cx - r, cy - r, cx + r, cy + r], fill=col)
    img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(160)))
    d = ImageDraw.Draw(img)
    rnd = random.Random(42)
    for _ in range(900):
        x, y = rnd.randrange(W), rnd.randrange(H)
        r = rnd.choice([1, 1, 1, 2, 2, 3])
        a = rnd.randrange(90, 255)
        d.ellipse([x, y, x + r, y + r], fill=(255, 255, 255, a))
    return img

def key_black(im):
    """Black-background artwork -> RGBA with luminance alpha."""
    im = im.convert("RGB")
    px = im.load()
    alpha = Image.new("L", im.size, 0)
    ap = alpha.load()
    for y in range(im.height):
        for x in range(im.width):
            r, g, b = px[x, y]
            ap[x, y] = min(255, int(max(r, g, b) * 1.55))
    out = im.convert("RGBA")
    out.putalpha(alpha.filter(ImageFilter.GaussianBlur(1.2)))
    return out

def artwork(cid):
    if cid == "eclipsedragon":
        base = nebula()
        dragon = key_black(Image.open(ECLIPSE_SRC))
        dw = 1300
        dragon = dragon.resize((dw, dw), Image.LANCZOS)
        base.alpha_composite(dragon, (-60, 60))
        return base.convert("RGB")
    im = Image.open(os.path.join(ROOT, f"assets/{cid}.webp")).convert("RGB")
    scale = max(W / im.width, H / im.height)
    im = im.resize((round(im.width * scale), round(im.height * scale)),
                   Image.LANCZOS)
    x = (im.width - W) // 2
    y = int((im.height - H) * 0.30)
    return im.crop((x, y, x + W, y + H))

def badge(d):
    b = Image.new("RGB", (d, d), (2, 4, 14))
    inner = int(d * 0.97)
    b.paste(logo.resize((inner, inner), Image.LANCZOS),
            ((d - inner) // 2, (d - inner) // 2))
    mask = Image.new("L", (d * 4, d * 4), 0)
    ImageDraw.Draw(mask).ellipse([0, 0, d * 4 - 1, d * 4 - 1], fill=255)
    mask = mask.resize((d, d), Image.LANCZOS)
    dr = ImageDraw.Draw(b)
    wdt = max(3, d // 34)
    dr.ellipse([wdt // 2, wdt // 2, d - 1 - wdt // 2, d - 1 - wdt // 2],
               outline=(168, 205, 255), width=wdt)
    return b, mask

def paste_badge(img, cx, cy, d):
    b, mask = badge(d)
    img.paste(b, (int(cx - d / 2), int(cy - d / 2)), mask)

def text(draw, xy, s, f, fill, anchor="la", stroke=0, stroke_fill=(0, 0, 0)):
    draw.text(xy, s, font=f, fill=fill, anchor=anchor,
              stroke_width=stroke, stroke_fill=stroke_fill)

def render(cid, name, atk, dfn, mats, effect):
    img = artwork(cid)
    d = ImageDraw.Draw(img, "RGBA")

    # bottom readability gradient
    grad = Image.new("RGBA", (W, 560), (0, 0, 0, 0))
    for y in range(560):
        a = int(215 * (y / 560) ** 1.4)
        ImageDraw.Draw(grad).line([(0, y), (W, y)], fill=(4, 2, 18, a))
    img.paste(Image.alpha_composite(img.crop((0, H - 560, W, H)).convert("RGBA"),
                                    grad).convert("RGB"), (0, H - 560))
    d = ImageDraw.Draw(img, "RGBA")

    # ---- top bar ----
    bar = vgrad(W, 152, (88, 16, 160), (46, 6, 96))
    img.paste(bar, (0, 0))
    d = ImageDraw.Draw(img, "RGBA")
    d.polygon([(0, 152), (W, 152), (W, 132), (0, 168)], fill=(250, 204, 21))
    # FUSION pill
    d.rounded_rectangle([52, 40, 262, 112], 34, fill=(226, 232, 240),
                        outline=(15, 23, 42), width=4)
    text(d, (157, 77), "FUSION", font(SANS_BLACK, 44), (30, 27, 75), "mm")
    # name (gold serif, sharp)
    nf = fit_font(d, name, SERIF, 84, 428)
    text(d, (288, 78), name, nf, (253, 224, 71), "lm", 2, (69, 26, 3))
    # ATK
    text(d, (842, 84), "ATK", font(SANS_XB, 42), (255, 255, 255), "rm")
    text(d, (1052, 78), str(atk), font(SANS_BLACK, 88), (255, 255, 255),
         "rm", 2, (0, 0, 0))
    paste_badge(img, 1118, 76, 104)
    d = ImageDraw.Draw(img, "RGBA")

    # ---- yellow FUSION banner ----
    d.polygon([(0, 168), (470, 168), (400, 248), (0, 248)],
              fill=(250, 204, 21), outline=(15, 23, 42), width=4)
    text(d, (44, 208), "FUSION", font(SANS_BI, 62), (10, 10, 10), "lm")

    # ---- ability + effect ----
    ey = 1308
    d.rounded_rectangle([40, ey, 300, ey + 64], 16, fill=(220, 38, 38),
                        outline=(254, 202, 202), width=3)
    text(d, (170, ey + 34), "Ability", font(SANS_BI, 42), (255, 255, 255), "mm")
    text(d, (330, ey + 34), "Fusion Effect", font(SANS_XB, 54),
         (248, 113, 113), "lm", 2, (0, 0, 0))
    ef = fit_font(d, effect, SANS_XB, 52, W - 88)
    text(d, (44, ey + 104), effect, ef, (255, 255, 255), "lm", 2, (0, 0, 0))

    # ---- material bar ----
    my = 1446
    mbar = vgrad(W - 56, 92, (37, 99, 235), (10, 18, 74))
    img.paste(mbar, (28, my))
    d = ImageDraw.Draw(img, "RGBA")
    d.polygon([(28, my), (W - 28, my), (W - 62, my + 92), (28, my + 92)],
              outline=(191, 219, 254), width=4)
    paste_badge(img, 92, my + 46, 84)
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (168, my + 48), "+", font(SANS_BLACK, 64), (255, 255, 255), "mm")
    mf = fit_font(d, mats, SANS_BI, 60, 620)
    text(d, (590, my + 48), mats, mf, (255, 255, 255), "mm", 2, (0, 0, 0))
    text(d, (W - 92, my + 48), str(atk), font(SANS_BLACK, 66),
         (255, 255, 255), "rm", 2, (0, 0, 0))

    # ---- silver strip ----
    sy = 1552
    strip = vgrad(W, 66, (241, 245, 249), (148, 163, 184))
    img.paste(strip, (0, sy))
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (52, sy + 34), "DEF", font(SANS_XB, 42), (30, 41, 59), "lm")
    text(d, (170, sy + 34), str(dfn), font(SANS_BLACK, 50), (15, 23, 42), "lm")
    d.line([(420, sy + 10), (420, sy + 56)], fill=(100, 116, 139), width=3)
    text(d, (610, sy + 34), "EXTRA DECK", font(SANS_XB, 44), (30, 41, 59), "mm")
    d.polygon([(820, sy), (W, sy), (W, sy + 66), (780, sy + 66)],
              fill=(203, 213, 225))
    text(d, (950, sy + 34), "FUSION", font(SANS_BLACK, 46), (30, 27, 75), "mm")
    paste_badge(img, 1104, sy + 33, 56)
    d = ImageDraw.Draw(img, "RGBA")

    # ---- footer ----
    fy = 1618
    foot = vgrad(W, H - fy, (88, 16, 160), (40, 4, 84))
    img.paste(foot, (0, fy))
    d = ImageDraw.Draw(img, "RGBA")
    text(d, (72, fy + 46), "LVL", font(SERIF, 46), (253, 224, 71), "lm", 2, (69, 26, 3))
    text(d, (196, fy + 46), "10", font(SERIF, 78), (250, 204, 21), "lm", 3, (69, 26, 3))
    # rule tab + box
    d.polygon([(330, fy + 8), (760, fy + 8), (716, fy + 52), (374, fy + 52)],
              fill=(250, 204, 21))
    text(d, (545, fy + 31), "FUSION rule", font(SANS_BI, 34), (10, 10, 10), "mm")
    d.rounded_rectangle([330, fy + 40, W - 72, H - 16], 14,
                        fill=(248, 250, 252), outline=(15, 23, 42), width=3)
    rule = "Cannot attack the turn it is Fusion Summoned."
    rf = fit_font(d, rule, SANS_B, 38, W - 72 - 330 - 40)
    text(d, (719, fy + 71), rule, rf, (15, 23, 42), "mm")

    # ---- angular yellow corners + border ----
    d = ImageDraw.Draw(img, "RGBA")
    for pts in [[(0, 0), (300, 0), (170, 36), (36, 36), (36, 150), (0, 230)],
                [(W, 0), (W - 300, 0), (W - 170, 36), (W - 36, 36), (W - 36, 150), (W, 230)],
                [(0, H), (200, H), (112, H - 28), (28, H - 28), (28, H - 110), (0, H - 180)],
                [(W, H), (W - 200, H), (W - 112, H - 28), (W - 28, H - 28), (W - 28, H - 110), (W, H - 180)]]:
        d.polygon(pts, fill=(250, 204, 21))
    d.rectangle([0, 0, W - 1, H - 1], outline=(10, 10, 16), width=10)
    d.rectangle([14, 14, W - 15, H - 15], outline=(226, 232, 240), width=3)
    # re-paste top badge above corner
    paste_badge(img, 1118, 76, 104)

    out = img.resize((640, round(H * 640 / W)), Image.LANCZOS)
    dest = os.path.join(ROOT, f"assets/fusion-frame-{cid}.webp")
    out.save(dest, "WEBP", quality=86, method=6)
    print(dest, out.size, os.path.getsize(dest))

if __name__ == "__main__":
    for card in CARDS:
        render(*card)
