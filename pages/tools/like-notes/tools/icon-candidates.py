"""生成「文档树节点」方向的候选图标（遮罩绘制 → 超采样 → LANCZOS 缩放）。"""
import os
from PIL import Image, ImageDraw, ImageFont

S = 2048
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'icon-candidates')
os.makedirs(OUT, exist_ok=True)

ACCENT_A = '#6d7bfb'
ACCENT_B = '#4353d6'
LINE_ALPHA = 0.70


def gradient(size, c1, c2, diag=0.55, highlight=0.0):
    import numpy as np
    a = np.array([int(c1[i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float32)
    b = np.array([int(c2[i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float32)
    x = np.linspace(0, 1, size, dtype=np.float32)
    xs, ys = np.meshgrid(x, x)
    t = np.clip(xs * (1 - diag) + ys * diag, 0, 1)[..., None]
    img = a * (1 - t) + b * t
    if highlight:
        d = np.sqrt((xs - 0.16) ** 2 + (ys - 0.10) ** 2)
        g = np.clip(1 - d / 0.78, 0, 1)[..., None] ** 2
        img = img + (255 - img) * g * highlight
    return Image.fromarray(np.clip(img, 0, 255).astype(np.uint8), 'RGB').convert('RGBA')


def rounded_mask(size, radius_ratio=0.225):
    m = Image.new('L', (size, size), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size - 1, size - 1],
                                        radius=int(size * radius_ratio), fill=255)
    return m


def dot(d, cx, cy, r):
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)


def stroke(d, pts, w):
    """两点直线走 line，多点折线走 curve 并补圆头。"""
    if len(pts) == 2:
        d.line([pts[0], pts[1]], fill=255, width=int(w))
    else:
        d.line(pts, fill=255, width=int(w), joint='curve')
    for p in (pts[0], pts[-1]):
        dot(d, p[0], p[1], w / 2)


def doc_node(d, cx, cy, side, fold=0.22, lines=0):
    """带折角的文档卡片。"""
    half, r = side / 2, side * 0.20
    d.rounded_rectangle([cx - half, cy - half, cx + half, cy + half], radius=r, fill=255)
    cut = side * fold
    d.polygon([(cx + half - cut, cy - half - 4), (cx + half + 4, cy - half - 4),
               (cx + half + 4, cy - half + cut)], fill=0)
    if lines:  # 卡片内容：在遮罩里挖两条细缝，露出底色
        for i in range(lines):
            y = cy + half * (0.10 + i * 0.34)
            d.rounded_rectangle([cx - half * .58, y, cx + half * .58, y + side * .045],
                                radius=side * .022, fill=0)


def folder_node(d, cx, cy, side):
    half, r = side / 2, side * 0.18
    tab_w, tab_h = side * 0.52, side * 0.20
    d.rounded_rectangle([cx - half, cy - half + side * .10, cx - half + tab_w,
                         cy - half + side * .10 + tab_h * 2], radius=r, fill=255)
    d.rounded_rectangle([cx - half, cy - half + side * .16, cx + half, cy + half],
                        radius=r, fill=255)


def build(size, lines_fn, nodes_fn):
    ml = Image.new('L', (size, size), 0)
    mn = Image.new('L', (size, size), 0)
    lines_fn(ImageDraw.Draw(ml))
    nodes_fn(ImageDraw.Draw(mn))
    white = Image.new('RGBA', (size, size), (255, 255, 255, 255))
    out = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    out = Image.composite(white, out, ml.point(lambda v: int(round(v * LINE_ALPHA))))
    out = Image.composite(white, out, mn)
    return out


def tree_layout(size):
    return dict(
        rx=size * 0.305, ry=size * 0.5, elbow=size * 0.525,
        ty=size * 0.255, by=size * 0.745, lx=size * 0.715,
        w=size * 0.046, side=size * 0.198,
    )


def branch_art(size, node_kind, **kw):
    L = tree_layout(size)

    def lines(d):
        stroke(d, [(L['rx'], L['ry']), (L['elbow'], L['ry'])], L['w'])
        stroke(d, [(L['elbow'], L['ty']), (L['elbow'], L['by'])], L['w'])
        stroke(d, [(L['elbow'], L['ty']), (L['lx'], L['ty'])], L['w'])
        stroke(d, [(L['elbow'], L['by']), (L['lx'], L['by'])], L['w'])

    def nodes(d):
        positions = [(L['rx'], L['ry']), (L['lx'], L['ty']), (L['lx'], L['by'])]
        for i, (cx, cy) in enumerate(positions):
            if node_kind == 'folder' and i == 0:
                folder_node(d, cx, cy, L['side'] * 1.06)
            else:
                doc_node(d, cx, cy, L['side'], **kw)

    return build(size, lines, nodes)


CANDS = [
    ('D1', '文档树 · 折角', lambda s: branch_art(s, 'doc', fold=0.22)),
    ('D2', '文档树 · 文件夹根', lambda s: branch_art(s, 'folder', fold=0.22)),
    ('D3', '文档树 · 带内容线', lambda s: branch_art(s, 'doc', fold=0.20, lines=2)),
]


def render(art_fn, size=S, radius=0.225, scale_art=1.0, full_bleed=False):
    base = gradient(size, ACCENT_A, ACCENT_B, 0.58, 0.10)
    if not full_bleed:
        base.putalpha(rounded_mask(size, radius))
    art = art_fn(size)
    if scale_art != 1.0:
        k = int(size * scale_art)
        art = art.resize((k, k), Image.LANCZOS)
        canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        canvas.paste(art, ((size - k) // 2, (size - k) // 2), art)
        art = canvas
    return Image.alpha_composite(base, art)


def font(px, bold=True):
    for name in ('C:/Windows/Fonts/msyhbd.ttc' if bold else 'C:/Windows/Fonts/msyh.ttc',
                 'C:/Windows/Fonts/simhei.ttf'):
        try:
            return ImageFont.truetype(name, px)
        except OSError:
            continue
    return ImageFont.load_default(px)


for key, label, fn in CANDS:
    render(fn).resize((512, 512), Image.LANCZOS).save(os.path.join(OUT, 'candidate-%s.png' % key))

CELL, PAD, TOP = 360, 34, 66
W, H = PAD * 4 + CELL * 3, TOP + CELL + 150
sheet = Image.new('RGB', (W, H), (244, 246, 250))
dr = ImageDraw.Draw(sheet)
f_name, f_small = font(34), font(21)
for i, (key, label, fn) in enumerate(CANDS):
    x = PAD + i * (CELL + PAD)
    big = render(fn).resize((CELL, CELL), Image.LANCZOS)
    sheet.paste(big, (x, TOP), big)
    dr.text((x, TOP - 50), '%s · %s' % (key, label), fill=(28, 35, 51), font=f_name)
    zoom = render(fn).resize((32, 32), Image.LANCZOS).resize((96, 96), Image.NEAREST)
    sheet.paste(zoom, (x + 6, TOP + CELL + 24), zoom)
    dr.text((x + 112, TOP + CELL + 54), '32px 实际尺寸', fill=(138, 148, 168), font=f_small)

sheet.save(os.path.join(OUT, 'contact-sheet.png'))
print('done ->', OUT)
