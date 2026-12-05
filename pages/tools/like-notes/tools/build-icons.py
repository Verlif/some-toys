#!/usr/bin/env python3
"""生成 like-notes 的图标资产（SVG + 各尺寸 PNG）与 favicon。

几何统一以 512×512 为设计坐标系，SVG 与 PNG 共用同一套坐标，
所以栅格图和矢量图的形状完全一致。

用法：python tools/build-icons.py
依赖：Pillow、numpy
"""
import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'icons')

# ---- 设计坐标（512×512）----
BASE = 512
RADIUS_RATIO = 0.225
ACCENT_A = '#6d7bfb'
ACCENT_B = '#4353d6'
LINE_ALPHA = 0.70

ROOT_X, ROOT_Y = 156.16, 256.0     # 根文档
ELBOW = 268.8                      # 主干竖线的横坐标
LEAF_TOP_Y, LEAF_BOT_Y = 130.56, 381.44
LEAF_X = 366.08
SIDE = 101.376                     # 文档卡片边长
STROKE = 23.55                     # 连线宽度
DOC_R = SIDE * 0.20
DOC_CUT = SIDE * 0.22


def doc_points(cx, cy, side=SIDE):
    """右上角切一刀的文档轮廓（顺时针），坐标为设计坐标系。"""
    half, r, cut = side / 2, side * 0.20, side * 0.22
    pts = []
    # 顶边：左上圆角 → 折角起点
    pts.append((cx - half + r, cy - half))
    pts.append((cx + half - cut, cy - half))
    pts.append((cx + half, cy - half + cut))
    # 右边 → 右下圆角
    pts.append((cx + half, cy + half - r))
    arc(pts, cx + half - r, cy + half - r, r, -90, 0)
    # 底边 → 左下圆角
    pts.append((cx - half + r, cy + half))
    arc(pts, cx - half + r, cy + half - r, r, 90, 180)
    # 左边 → 左上圆角
    pts.append((cx - half, cy - half + r))
    arc(pts, cx - half + r, cy - half + r, r, 180, 270)
    return pts


def arc(pts, cx, cy, r, a0, a1, steps=12):
    import math
    for i in range(steps + 1):
        a = math.radians(a0 + (a1 - a0) * i / steps)
        pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))


def doc_path_d(cx, cy, side=SIDE):
    """SVG path 版本（四段弧 + 切角），与 doc_points 同参数。"""
    half, r, cut = side / 2, side * 0.20, side * 0.22
    f = lambda v: ('%.2f' % v).rstrip('0').rstrip('.')
    return (
        'M{fx0} {fy0} H{fxc} L{fxr} {fyc} V{fyr} '
        'A{r} {r} 0 0 1 {fxr2} {fyb} H{fx0b} '
        'A{r} {r} 0 0 1 {fxl} {fyr2} V{fy0r} '
        'A{r} {r} 0 0 1 {fx0} {fy0} Z'
    ).format(
        fx0=f(cx - half + r), fy0=f(cy - half), fxc=f(cx + half - cut),
        fxr=f(cx + half), fyc=f(cy - half + cut), fyr=f(cy + half - r),
        r=f(r), fxr2=f(cx + half - r), fyb=f(cy + half), fx0b=f(cx - half + r),
        fxl=f(cx - half), fyr2=f(cy + half - r), fy0r=f(cy - half + r),
    )


def build_svg():
    nodes = [(ROOT_X, ROOT_Y), (LEAF_X, LEAF_TOP_Y), (LEAF_X, LEAF_BOT_Y)]
    paths = '\n    '.join('<path d="%s"/>' % doc_path_d(cx, cy) for cx, cy in nodes)
    return '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="知识库">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.42" y2="0.58">
      <stop offset="0" stop-color="{a}"/>
      <stop offset="1" stop-color="{b}"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.16" cy="0.10" r="0.78">
      <stop offset="0" stop-color="#fff" stop-opacity="0.10"/>
      <stop offset="0.5" stop-color="#fff" stop-opacity="0.028"/>
      <stop offset="1" stop-color="#fff" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="512" height="512" rx="{rx}" fill="url(#bg)"/>
  <rect width="512" height="512" rx="{rx}" fill="url(#glow)"/>
  <g fill="none" stroke="#fff" stroke-opacity="{alpha}" stroke-width="{w}"
     stroke-linecap="round" stroke-linejoin="round">
    <path d="M{rx0} {ry} H{ex}"/>
    <path d="M{ex} {ty} V{by}"/>
    <path d="M{ex} {ty} H{lx}"/>
    <path d="M{ex} {by} H{lx}"/>
  </g>
  <g fill="#fff">
    {paths}
  </g>
</svg>
'''.format(
        a=ACCENT_A, b=ACCENT_B, rx=round(BASE * RADIUS_RATIO, 1),
        alpha=LINE_ALPHA, w=round(STROKE, 2),
        rx0=ROOT_X, ry=ROOT_Y, ex=ELBOW, ty=LEAF_TOP_Y, by=LEAF_BOT_Y, lx=LEAF_X,
        paths=paths,
    )


def build_mark_svg():
    """只要图形、不要底板：用于页面左上角的品牌标记。"""
    nodes = [(ROOT_X, ROOT_Y), (LEAF_X, LEAF_TOP_Y), (LEAF_X, LEAF_BOT_Y)]
    paths = '\n      '.join('<path d="%s"/>' % doc_path_d(cx, cy) for cx, cy in nodes)
    return '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" stroke-opacity="{alpha}" stroke-width="{w}"
         stroke-linecap="round" stroke-linejoin="round">
        <path d="M{rx0} {ry} H{ex}"/>
        <path d="M{ex} {ty} V{by}"/>
        <path d="M{ex} {ty} H{lx}"/>
        <path d="M{ex} {by} H{lx}"/>
      </g>
      <g fill="currentColor">
      {paths}
      </g>
    </svg>'''.format(
        alpha=LINE_ALPHA, w=round(STROKE, 2),
        rx0=ROOT_X, ry=ROOT_Y, ex=ELBOW, ty=LEAF_TOP_Y, by=LEAF_BOT_Y, lx=LEAF_X, paths=paths)


# ---------------- 栅格化 ----------------
SS = 4  # 超采样倍数


def gradient(size):
    import numpy as np
    a = np.array([int(ACCENT_A[i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float32)
    b = np.array([int(ACCENT_B[i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float32)
    x = np.linspace(0, 1, size, dtype=np.float32)
    xs, ys = np.meshgrid(x, x)
    t = np.clip(xs * 0.42 + ys * 0.58, 0, 1)[..., None]
    img = a * (1 - t) + b * t
    d = np.sqrt((xs - 0.16) ** 2 + (ys - 0.10) ** 2)
    g = np.clip(1 - d / 0.78, 0, 1)[..., None] ** 2
    img = img + (255 - img) * g * 0.10
    return Image.fromarray(np.clip(img, 0, 255).astype(np.uint8), 'RGB').convert('RGBA')


def render(size, art_scale=1.0, rounded=True):
    s = size * SS
    f = s / BASE
    base = gradient(s)
    if rounded:
        m = Image.new('L', (s, s), 0)
        ImageDraw.Draw(m).rounded_rectangle([0, 0, s - 1, s - 1],
                                            radius=int(s * RADIUS_RATIO), fill=255)
        base.putalpha(m)

    art = Image.new('L', (s, s), 0)
    lines = ImageDraw.Draw(art)
    w = STROKE * f
    cap = w / 2
    for pts in ([(ROOT_X, ROOT_Y), (ELBOW, ROOT_Y)],
                [(ELBOW, LEAF_TOP_Y), (ELBOW, LEAF_BOT_Y)],
                [(ELBOW, LEAF_TOP_Y), (LEAF_X, LEAF_TOP_Y)],
                [(ELBOW, LEAF_BOT_Y), (LEAF_X, LEAF_BOT_Y)]):
        xy = [(x * f, y * f) for x, y in pts]
        lines.line(xy, fill=255, width=int(round(w)))
        for p in xy:
            lines.ellipse([p[0] - cap, p[1] - cap, p[0] + cap, p[1] + cap], fill=255)

    nodes = Image.new('L', (s, s), 0)
    nd = ImageDraw.Draw(nodes)
    for cx, cy in [(ROOT_X, ROOT_Y), (LEAF_X, LEAF_TOP_Y), (LEAF_X, LEAF_BOT_Y)]:
        nd.polygon([(x * f, y * f) for x, y in doc_points(cx, cy)], fill=255)

    white = Image.new('RGBA', (s, s), (255, 255, 255, 255))
    art_rgba = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    art_rgba = Image.composite(white, art_rgba, art.point(lambda v: int(round(v * LINE_ALPHA))))
    art_rgba = Image.composite(white, art_rgba, nodes)

    if art_scale != 1.0:
        k = int(s * art_scale)
        small = art_rgba.resize((k, k), Image.LANCZOS)
        canvas = Image.new('RGBA', (s, s), (0, 0, 0, 0))
        canvas.paste(small, ((s - k) // 2, (s - k) // 2), small)
        art_rgba = canvas

    out = Image.alpha_composite(base, art_rgba)
    return out.resize((size, size), Image.LANCZOS)


def main():
    os.makedirs(OUT, exist_ok=True)

    with open(os.path.join(OUT, 'icon.svg'), 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(build_svg())
    with open(os.path.join(OUT, 'brand-mark.svg'), 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(build_mark_svg())

    for size in (192, 512):
        render(size).save(os.path.join(OUT, 'icon-%d.png' % size), optimize=True)
    for size in (192, 512):
        render(size, art_scale=0.80, rounded=False).save(
            os.path.join(OUT, 'icon-maskable-%d.png' % size), optimize=True)

    # iOS 自带圆角，且要求不透明
    apple = render(180, art_scale=0.84, rounded=False).convert('RGB')
    apple.save(os.path.join(OUT, 'apple-touch-icon-180.png'), optimize=True)

    for size in (16, 32):
        render(size).save(os.path.join(OUT, 'favicon-%d.png' % size), optimize=True)

    ico_layers = [render(n).convert('RGBA') for n in (16, 32, 48)]
    ico_layers[-1].save(os.path.join(OUT, 'favicon.ico'),
                        format='ICO', sizes=[(16, 16), (32, 32), (48, 48)],
                        append_images=ico_layers[:-1])

    print('icons ->', OUT)
    for name in sorted(os.listdir(OUT)):
        print('  %-24s %7d B' % (name, os.path.getsize(os.path.join(OUT, name))))


if __name__ == '__main__':
    main()
