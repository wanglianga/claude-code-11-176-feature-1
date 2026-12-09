#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
可复现合成图纸生成器。

产出（写入 public/tiles/）：
  - 3 张 16384×12288 图纸，每张含 base（底图）与 pipes（管线）两个图层
  - 每张图每个图层按 8 个分辨率层级切 512px 瓦片（多尺度图像金字塔）
  - manifest.json：图纸/层级/阀门/演练点位/同名阀与紧邻阀对信息

固定随机种子，重新执行得到字节级一致的图样（JPEG/WebP 编码器确定性输出）。
"""
from __future__ import annotations

import json
import math
import os
import random
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, features

W, H = 16384, 12288
TILE = 512
LEVELS = 8  # level 0 = 16384x12288 ... level 7 = 128x96
ROOT = Path(__file__).resolve().parent.parent
# 允许通过环境变量改输出目录（可复现性校验时生成到临时目录，不覆盖正式产物）
OUT = Path(os.environ.get("ATLAS_TILES_OUT", str(ROOT / "public" / "tiles")))

FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
FONT_CJK_CANDIDATES = [
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
]
HAS_WEBP = features.check("webp")
PIPE_EXT = "webp" if HAS_WEBP else "png"


def font(size: int, bold: bool = False, cjk: bool = False) -> ImageFont.FreeTypeFont:
    if cjk:
        for p in FONT_CJK_CANDIDATES:
            if os.path.exists(p):
                return ImageFont.truetype(p, size)
    return ImageFont.truetype(FONT_BOLD if bold else FONT_REG, size)


# ---------------------------------------------------------------- 图纸语义配置
# 全部坐标为 0 级（16384×12288）原图像素。
def valve(vid: str, x: int, y: int, label_dx: int = 60, label_dy: int = -84) -> dict:
    return {"id": vid, "name": vid, "x": x, "y": y, "labelDx": label_dx, "labelDy": label_dy}


DRAWINGS = [
    {
        "id": "drawing-a",
        "title": "一号泵站管网总图（A 区）",
        "seed": 17601,
        "tint": (236, 241, 235),
        "valves": [
            # 紧邻阀对：中心距 220px，标签分别置于左下/右上避免遮挡
            valve("V-1101", 3200, 3000, -150, 92),
            valve("V-1102", 3420, 3000, 56, -96),
            # 同区域第三个邻近点（与阀对约 730px）
            valve("V-1103", 3310, 3720, 60, -84),
            # 与 B 图同名的阀门
            valve("V-2048", 9800, 7600, 60, -84),
            valve("V-1004", 1200, 9000),
            valve("V-1005", 5200, 10800),
            valve("V-1006", 8800, 2200),
            valve("V-1007", 12400, 4200),
            valve("V-1008", 14600, 8800),
            valve("V-1009", 7600, 10400),
            valve("V-1010", 2400, 6400),
        ],
        "regions": ["A-北区", "A-中区", "A-南区", "A-东区", "A-西区", "A-枢纽区"],
    },
    {
        "id": "drawing-b",
        "title": "二号泵站管网总图（B 区）",
        "seed": 17602,
        "tint": (234, 238, 244),
        "valves": [
            # 同名阀 V-2048，位于图纸边缘（右下）
            valve("V-2048", 15550, 11450, -260, -96),
            valve("V-2105", 2600, 2400),
            valve("V-2106", 7000, 5200),
            valve("V-2107", 11800, 9800),
            valve("V-2108", 4200, 9800),
            valve("V-2109", 12600, 2600),
        ],
        "regions": ["B-北区", "B-中区", "B-南区", "B-东区", "B-西区", "B-边缘管廊"],
    },
    {
        "id": "drawing-c",
        "title": "三号泵站管网总图（C 区）",
        "seed": 17603,
        "tint": (243, 238, 234),
        "valves": [
            valve("V-3101", 3000, 4000),
            valve("V-3102", 8200, 3000),
            valve("V-3103", 12800, 6400),
            valve("V-3104", 6400, 10200),
            valve("V-3105", 14000, 10800),
            valve("V-3106", 1800, 8800),
        ],
        "regions": ["C-北区", "C-中区", "C-南区", "C-东区", "C-西区", "C-储备区"],
    },
]

DRILL = {
    "closePair": {"drawingId": "drawing-a", "valves": ["V-1101", "V-1102"], "distancePx": 220},
    "sharedName": "V-2048",
    "positions": [
        {"key": "P1", "drawingId": "drawing-a", "valveId": "V-1101"},
        {"key": "P2", "drawingId": "drawing-a", "valveId": "V-1102"},
        {"key": "P3", "drawingId": "drawing-a", "valveId": "V-1103"},
        {"key": "P4", "drawingId": "drawing-b", "valveId": "V-2048"},
    ],
}


# ---------------------------------------------------------------- 绘图原语
def draw_base(cfg: dict) -> Image.Image:
    rng = random.Random(cfg["seed"])
    img = Image.new("RGB", (W, H), cfg["tint"])
    d = ImageDraw.Draw(img)

    # 细网格（512px）
    grid = tuple(max(0, c - 14) for c in cfg["tint"])
    for x in range(0, W, 512):
        d.line([(x, 0), (x, H)], fill=grid, width=2)
    for y in range(0, H, 512):
        d.line([(0, y), (W, y)], fill=grid, width=2)

    # 街区/地块
    for _ in range(90):
        x0 = rng.randint(0, W - 1400)
        y0 = rng.randint(0, H - 1200)
        x1 = x0 + rng.randint(500, 1600)
        y1 = y0 + rng.randint(400, 1300)
        shade = tuple(max(0, c + rng.randint(-10, 12)) for c in cfg["tint"])
        d.rectangle([x0, y0, x1, y1], fill=shade, outline=(178, 184, 178), width=3)

    # 道路
    for _ in range(14):
        pts = [(rng.randint(0, W), rng.randint(0, H))]
        for _ in range(rng.randint(2, 4)):
            pts.append((rng.randint(0, W), rng.randint(0, H)))
        d.line(pts, fill=(214, 210, 200), width=46, joint="curve")
        d.line(pts, fill=(228, 225, 217), width=34, joint="curve")

    # 区域名（仅底图可见，换层时可见细节发生变化）
    f_region = font(120, cjk=True)
    spots = [(1400, 1300), (6800, 1500), (12600, 1600), (2200, 7600),
             (9800, 5600), (12800, 10800), (5200, 5600)]
    for i, name in enumerate(cfg["regions"]):
        x, y = spots[i % len(spots)]
        d.text((x, y), name, font=f_region, fill=(120, 126, 122))

    # 指北针与图框
    d.rectangle([24, 24, W - 24, H - 24], outline=(70, 78, 72), width=10)
    f_n = font(180, bold=True)
    d.text((W - 360, 120), "N", font=f_n, fill=(70, 78, 72))
    d.line([(W - 260, 360), (W - 260, 200)], fill=(70, 78, 72), width=14)
    d.polygon([(W - 260, 150), (W - 300, 230), (W - 220, 230)], fill=(176, 60, 60))
    return img


def build_pipe_network(valves: list[dict], rng: random.Random) -> list[tuple]:
    nodes = [(v["x"], v["y"]) for v in valves]
    junctions = [(rng.randint(700, W - 700), rng.randint(700, H - 700)) for _ in range(16)]
    all_nodes = nodes + junctions
    parent = list(range(len(all_nodes)))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    edges: list[tuple] = []
    # 最近邻连接，union-find 保证连通且不重复
    order = list(range(len(all_nodes)))
    rng.shuffle(order)
    for i in order:
        dists = sorted(
            ((math.hypot(all_nodes[i][0] - all_nodes[j][0],
                         all_nodes[i][1] - all_nodes[j][1]), j)
             for j in range(len(all_nodes)) if j != i)
        )
        for _, j in dists[:2]:
            ri, rj = find(i), find(j)
            if ri != rj:
                parent[ri] = rj
                edges.append((all_nodes[i], all_nodes[j]))
    # 额外旁路
    for _ in range(10):
        i, j = rng.sample(range(len(all_nodes)), 2)
        edges.append((all_nodes[i], all_nodes[j]))

    # 给每条边加一个抖动折点，形成弯管
    bent = []
    for (x1, y1), (x2, y2) in edges:
        mx, my = (x1 + x2) / 2 + rng.randint(-260, 260), (y1 + y2) / 2 + rng.randint(-260, 260)
        bent.append(((x1, y1), (mx, my), (x2, y2)))
    return bent


def draw_valve(d: ImageDraw.ImageDraw, v: dict) -> None:
    x, y = v["x"], v["y"]
    s = 64  # 阀体半幅
    # 外光晕/底色
    d.polygon([(x - s, y - s), (x, y), (x - s, y + s)], fill=(176, 52, 52), outline=(90, 20, 20))
    d.polygon([(x + s, y - s), (x, y), (x + s, y + s)], fill=(206, 84, 84), outline=(90, 20, 20))
    d.rectangle([x - 14, y - s - 44, x + 14, y - s], fill=(90, 96, 110))
    d.ellipse([x - 22, y - s - 66, x + 22, y - s - 22], fill=(90, 96, 110))
    # 法兰
    d.rectangle([x - s - 26, y - 18, x - s, y + 18], fill=(70, 76, 90))
    d.rectangle([x + s, y - 18, x + s + 26, y + 18], fill=(70, 76, 90))

    # 阀号标签（白底色块 + 粗体字，保证缩小时仍可辨认）
    f = font(46, bold=True)
    tx, ty = x + v["labelDx"], y + v["labelDy"]
    bbox = d.textbbox((tx, ty), v["name"], font=f)
    pad = 12
    d.rounded_rectangle(
        [bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad],
        radius=10, fill=(255, 255, 255, 235), outline=(176, 52, 52), width=3,
    )
    d.text((tx, ty), v["name"], font=f, fill=(150, 26, 26))


def draw_pipes(cfg: dict) -> Image.Image:
    rng = random.Random(cfg["seed"] + 77)
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    for p1, pm, p2 in build_pipe_network(cfg["valves"], rng):
        # 管线下的浅色套管 + 深色主管
        d.line([p1, pm, p2], fill=(150, 164, 182, 255), width=30, joint="curve")
        d.line([p1, pm, p2], fill=(46, 78, 128, 255), width=18, joint="curve")
    for v in cfg["valves"]:
        draw_valve(d, v)
    # 图层水印（仅管线层可见）
    f = font(72, bold=True)
    d.text((80, H - 150), "PIPELINE LAYER · " + cfg["id"].upper(), font=f, fill=(46, 78, 128, 200))
    return img


# ---------------------------------------------------------------- 金字塔切瓦
def save_pyramid(img: Image.Image, out_dir: Path, ext: str, level_count: int = LEVELS) -> list[dict]:
    out_dir.mkdir(parents=True, exist_ok=True)
    levels = []
    base_w = img.size[0]
    cur = img
    for lvl in range(level_count):
        lw, lh = cur.size
        cols, rows = math.ceil(lw / TILE), math.ceil(lh / TILE)
        for ty in range(rows):
            for tx in range(cols):
                box = (tx * TILE, ty * TILE, min((tx + 1) * TILE, lw), min((ty + 1) * TILE, lh))
                tile = cur.crop(box)
                path = out_dir / str(lvl) / f"{tx}_{ty}.{ext}"
                path.parent.mkdir(parents=True, exist_ok=True)
                if ext == "jpg":
                    tile.convert("RGB").save(path, "JPEG", quality=82, optimize=True)
                elif ext == "webp":
                    tile.save(path, "WEBP", quality=84, method=4, exact=True)
                else:
                    tile.save(path, "PNG", optimize=True)
        levels.append({"level": lvl, "width": lw, "height": lh, "scale": base_w / lw,
                       "cols": cols, "rows": rows})
        if lvl < level_count - 1:
            nxt = cur.resize((lw // 2, lh // 2), Image.LANCZOS)
            if cur is not img:
                cur.close()
            cur = nxt
    return levels


# ================================================================ 双版核图样图
# 旧版平面图（旋转 + 整体拉伸的扫描件）与竣工图，两图均为 12288×8192。
# 四个共同基准点 F1..F4，其中旧扫描件在 F3 附近另有一个同名混淆点（认错点）；
# 两处真实改动：V-5507 移位、V-5611 分支新增。所有坐标为竣工图（"新图"）像素。
CW, CH = 12288, 8192
CLEVELS = 6  # 12288, 6144, 3072, 1536, 768, 384

# 旧扫描件相对竣工图的真实仿射：旋转 1.10°、横向 1.008×、纵向 1.013×、平移
_SCAN_THETA = math.radians(1.10)
_SCAN_SX, _SCAN_SY = 1.008, 1.013
_SCAN_TX, _SCAN_TY = 52.0, 38.0
# 旧图坐标 -> 新图坐标的仿射系数（x' = a*x + b*y + c ; y' = d*x + e*y + f）
T_TRUE = (
    _SCAN_SX * math.cos(_SCAN_THETA),
    -_SCAN_SY * math.sin(_SCAN_THETA),
    _SCAN_TX,
    _SCAN_SX * math.sin(_SCAN_THETA),
    _SCAN_SY * math.cos(_SCAN_THETA),
    _SCAN_TY,
)


def t_true(x: float, y: float) -> tuple[float, float]:
    a, b, c, d, e, f = T_TRUE
    return a * x + b * y + c, d * x + e * y + f


def t_inverse(x: float, y: float) -> tuple[float, float]:
    a, b, c, d, e, f = T_TRUE
    det = a * e - b * d
    x0, y0 = x - c, y - f
    return (e * x0 - b * y0) / det, (-d * x0 + a * y0) / det


FIDUCIALS = [
    {"id": "F1", "label": "3-P", "asBuilt": (1250, 1050)},
    {"id": "F2", "label": "P-3", "asBuilt": (10980, 1020)},
    {"id": "F3", "label": "P-3", "asBuilt": (1220, 7310)},
    {"id": "F4", "label": "BM-1", "asBuilt": (11020, 7200)},
]
# 旧扫描件上的混淆点（与 F3 标签几乎相同），也就是"认错"的那个基准点
DECOYS = [
    {"label": "P3", "asBuilt": (1510, 7450)},
    {"label": "BM1", "asBuilt": (10720, 7040)},
]

def pt(p) -> dict:
    return {"x": p[0], "y": p[1]}


CHANGES = [
    {
        "id": "chg-moved",
        "type": "moved-valve",
        "title": "V-5507 阀位移位",
        "valveName": "V-5507",
        "oldPos": pt((5900, 2810)),
        "newPos": pt((6345, 2790)),
    },
    {
        "id": "chg-branch",
        "type": "added-branch",
        "title": "V-5611 分支新增",
        "valveName": "V-5611",
        "newPos": pt((7100, 4940)),
        "from": pt((6640, 4520)),
        "to": pt((7100, 4940)),
    },
]
# 两版共有的同名参照标记（用于核对"同名标记"和整体配准是否偏移）
SHARED_MARKERS = [
    {"label": "S-1", "x": 4620, "y": 3700},
    {"label": "S-2", "x": 8420, "y": 6180},
]


def dual_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(FONT_BOLD if bold else FONT_REG, size)


def draw_fiducial(d: ImageDraw.ImageDraw, x: int, y: int, label: str, color=(24, 88, 150), r: int = 52) -> None:
    """测量用基准标：同心圆 + 十字 + 标签。"""
    d.ellipse([x - r, y - r, x + r, y + r], outline=color, width=5)
    d.ellipse([x - r // 2, y - r // 2, x + r // 2, y + r // 2], outline=color, width=3)
    d.line([(x - r - 22, y), (x + r + 22, y)], fill=color, width=4)
    d.line([(x, y - r - 22), (x, y + r + 22)], fill=color, width=4)
    d.ellipse([x - 5, y - 5, x + 5, y + 5], fill=color)
    f = dual_font(46, bold=True)
    tx, ty = x + r + 16, y - r - 56
    bbox = d.textbbox((tx, ty), label, font=f)
    pad = 10
    d.rounded_rectangle([bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad],
                        radius=8, fill=(255, 255, 255), outline=color, width=2)
    d.text((tx, ty), label, font=f, fill=color)


def draw_shared_marker(d: ImageDraw.ImageDraw, x: int, y: int, label: str) -> None:
    d.rectangle([x - 34, y - 34, x + 34, y + 34], outline=(60, 60, 60), width=3)
    d.line([(x - 34, y - 34), (x + 34, y + 34)], fill=(60, 60, 60), width=3)
    d.line([(x - 34, y + 34), (x + 34, y - 34)], fill=(60, 60, 60), width=3)
    f = dual_font(38)
    d.text((x + 44, y - 18), label, font=f, fill=(60, 60, 60))


def dual_base_layer(scan: bool) -> Image.Image:
    """底图：地块/道路/分区/图框/基准标/同名参照标记。

    scan=False 为竣工图（纸白），scan=True 为旧扫描件底稿（偏黄）；
    旧扫描件额外带一个与 F3 同名的混淆标签，用于"认错基准点"。
    """
    rng = random.Random(27601)
    paper = (250, 248, 241) if not scan else (233, 227, 211)
    img = Image.new("RGB", (CW, CH), paper)
    d = ImageDraw.Draw(img)
    ink = (52, 58, 64) if not scan else (66, 58, 46)
    grid = tuple(max(0, c - 22) for c in paper)
    for x in range(0, CW, 512):
        d.line([(x, 0), (x, CH)], fill=grid, width=2)
    for y in range(0, CH, 512):
        d.line([(0, y), (CW, y)], fill=grid, width=2)

    # 地块
    for _ in range(70):
        x0 = rng.randint(200, CW - 1300)
        y0 = rng.randint(200, CH - 1000)
        x1 = x0 + rng.randint(420, 1200)
        y1 = y0 + rng.randint(340, 900)
        shade = tuple(max(0, c + rng.randint(-9, 5)) for c in paper)
        d.rectangle([x0, y0, x1, y1], fill=shade, outline=(150, 150, 142), width=2)
    # 道路
    for _ in range(10):
        pts = [(rng.randint(0, CW), rng.randint(0, CH))]
        for _ in range(rng.randint(2, 4)):
            pts.append((rng.randint(0, CW), rng.randint(0, CH)))
        d.line(pts, fill=(198, 194, 182), width=40, joint="curve")
        d.line(pts, fill=(212, 208, 196), width=28, joint="curve")

    # 分区名（底图可见，换层时细节变化）
    f_region = font(96, cjk=True)
    for name, (x, y) in [("老厂区", (1600, 1800)), ("主泵房", (8300, 3200)),
                         ("检修区", (1500, 5400)), ("扩建区", (8400, 7000))]:
        d.text((x, y), name, font=f_region, fill=(128, 122, 110))

    d.rectangle([26, 26, CW - 26, CH - 26], outline=ink, width=8)
    # 图名栏
    f_title = font(76, bold=True)
    d.text((180, CH - 220), ("旧版平面图（扫描件）" if scan else "竣工图（现场复核）"), font=f_title, fill=ink)
    d.text((180, CH - 124), "泵站管廊叠图核验 · 12288×8192", font=dual_font(44), fill=ink)

    for fdef in FIDUCIALS:
        draw_fiducial(d, *fdef["asBuilt"], fdef["label"])
    for m in SHARED_MARKERS:
        draw_shared_marker(d, m["x"], m["y"], m["label"])

    # 旧扫描件：与 F3 几乎同名的混淆点（认错来源），以及一处近似的 BM 标签
    if scan:
        for dec in DECOYS:
            draw_fiducial(d, *dec["asBuilt"], dec["label"], color=(120, 104, 84), r=44)

    # 标题框与比例说明
    f_note = dual_font(40)
    d.text((CW - 1450, 150), "基准点：F1 3-P · F2 P-3 · F3 P-3 · F4 BM-1", font=f_note, fill=ink)
    d.text((CW - 1450, 210), "V-5507 泵后阀 · V-5611 扩建支线", font=f_note, fill=ink)

    if scan:
        # 扫描质感：折痕、噪点、暗角（确定性）
        img = add_scan_artifacts(img, rng)
    return img


def add_scan_artifacts(img: Image.Image, rng: random.Random) -> Image.Image:
    d = ImageDraw.Draw(img)
    # 折痕
    d.line([(CW // 2 + 90, 0), (CW // 2 - 60, CH)], fill=(204, 198, 184), width=6)
    d.line([(0, CH // 2 + 70), (CW, CH // 2 - 50)], fill=(210, 204, 190), width=4)
    # 噪点（稀疏）
    px = img.load()
    for _ in range(9000):
        x, y = rng.randrange(CW), rng.randrange(CH)
        r, g, b = px[x, y]
        k = rng.randint(-18, 10)
        px[x, y] = (max(0, min(255, r + k)), max(0, min(255, g + k)), max(0, min(255, b + k)))
    # 暗角（四角压暗）
    vig = Image.new("L", (CW, CH), 0)
    dv = ImageDraw.Draw(vig)
    for i in range(90):
        dv.rectangle([i * 3, i * 2, CW - i * 3, CH - i * 2], outline=90 - i)
    vig = vig.point(lambda v: int(v * 0.45))
    shade = Image.new("RGB", (CW, CH), (92, 82, 60))
    img.paste(shade, (0, 0), vig)
    return img


def draw_valve_c(d: ImageDraw.ImageDraw, x: int, y: int, name: str,
                 fg=(166, 44, 44), bg=(236, 84, 84), label_dir=(1, -1)) -> None:
    s = 46
    d.polygon([(x - s, y - s), (x, y), (x - s, y + s)], fill=fg, outline=(80, 16, 16))
    d.polygon([(x + s, y - s), (x, y), (x + s, y + s)], fill=bg, outline=(80, 16, 16))
    d.rectangle([x - 11, y - s - 34, x + 11, y - s], fill=(90, 96, 110))
    d.ellipse([x - 17, y - s - 52, x + 17, y - s - 16], fill=(90, 96, 110))
    f = dual_font(52, bold=True)
    tx = x + (60 if label_dir[0] > 0 else -60 - int(f.getlength(name)))
    ty = y - 150 if label_dir[1] < 0 else y + 74
    bbox = d.textbbox((tx, ty), name, font=f)
    pad = 10
    d.rounded_rectangle([bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad],
                        radius=8, fill=(255, 255, 255), outline=fg, width=3)
    d.text((tx, ty), name, font=f, fill=fg)


def dual_pipes_layer(scan: bool) -> Image.Image:
    """管线层。两版共用主干；真实改动只发生在 V-5507 与 V-5611 两处。"""
    img = Image.new("RGBA", (CW, CH), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pipe = (40, 82, 140, 230) if not scan else (58, 76, 96, 210)
    case = (150, 168, 190, 210) if not scan else (162, 152, 132, 190)

    def line(pts):
        d.line(pts, fill=case, width=26, joint="curve")
        d.line(pts, fill=pipe, width=15, joint="curve")

    # 主干（两版一致）
    line([(300, 4700), (4300, 4520), (6640, 4520)])
    line([(6640, 4520), (7500, 5600), (9600, 6750)])
    line([(300, 2900), (4700, 2900), (5900, 2810), (7700, 3900), (9600, 6750)])
    line([(4700, 2900), (5000, 1700), (4200, 700)])
    line([(7700, 3900), (10980, 3700), (11300, 1600)])
    line([(9600, 6750), (11020, 7300)])
    line([(9600, 6750), (7300, 7200), (4800, 7600)])
    line([(4300, 4520), (2100, 6100), (1900, 7300)])

    # 真实改动 1：泵后阀 V-5507 移位（旧图接旧阀位，新图接新阀位）
    if scan:
        line([(4700, 2900), (5900, 2810)])
        kiss = (5900, 2810)
    else:
        line([(4700, 2900), (5200, 2720), (6345, 2790)])
        kiss = (6345, 2790)
    draw_valve_c(d, *kiss, "V-5507", label_dir=(1, -1) if scan else (-1, -1))

    # 真实改动 2：扩建支线 V-5611（仅竣工图存在）
    if not scan:
        line([(6640, 4520), (7100, 4940)])
        draw_valve_c(d, 7100, 4940, "V-5611", fg=(140, 70, 20), bg=(210, 140, 50), label_dir=(1, 1))

    # 其他固定阀（两版一致，用于扫视辨认）；V-5401 是旧版会审已确认过的阀位
    for x, y, name in [(1900, 2900, "V-5001"), (7700, 3900, "V-5002"),
                       (9600, 6750, "V-5003"), (5000, 1700, "V-5004"),
                       (3805, 5620, "V-5401")]:
        draw_valve_c(d, x, y, name)

    # 阀门附近的同名参照小标（两版一致）
    f = dual_font(40)
    for m in SHARED_MARKERS:
        d.text((m["x"] + 60, m["y"] + 40), "参照 " + m["label"], font=f,
               fill=(70, 70, 70, 230) if not scan else (80, 72, 58, 220))

    # 图层水印
    fw = dual_font(64, bold=True)
    d.text((120, CH - 360), ("PIPELINE · OLD SCAN" if scan else "PIPELINE · AS-BUILT"),
           font=fw, fill=(46, 78, 128, 170))
    return img


def warp_scan(ink: Image.Image, paper_color) -> Image.Image:
    """把旧图“未扫描”底稿按真实扫描仿射变成扫描件像素。

    PIL 的 AFFINE 数据是“输出像素 -> 输入像素”的采样矩阵；传入 T_TRUE 后，
    理想（竣工同坐标系）内容 u 落在扫描件像素 T^{-1}(u)，
    因而“扫描像素 -> 世界像素”的映射正是 T_TRUE。
    """
    if ink.mode == "RGBA":
        return ink.transform(ink.size, Image.AFFINE, T_TRUE,
                             resample=Image.BICUBIC, fillcolor=(0, 0, 0, 0))
    return ink.transform(ink.size, Image.AFFINE, T_TRUE,
                         resample=Image.BICUBIC, fillcolor=paper_color)


def generate_compare(out_root: Path, manifest: dict) -> None:
    # 注意：容器 cgroup 上限 1.5GiB。12288×8192 的 RGB 底图约 300MB、RGBA 管线约 400MB，
    # 因此逐层生成、切完金字塔立即释放，不把多张全尺寸大图同时留在内存里。
    cid_old, cid_new = "plan-old", "plan-new"

    print("[generate] plan-new base ...", flush=True)
    new_base = dual_base_layer(scan=False)
    new_base_levels = save_pyramid(new_base, out_root / cid_new / "base", "jpg", CLEVELS)
    new_base.resize((768, 512), Image.LANCZOS).save(out_root / cid_new / "thumb.jpg", "JPEG", quality=80)
    new_base.close()

    print("[generate] plan-new pipes ...", flush=True)
    new_pipes = dual_pipes_layer(scan=False)
    new_pipe_levels = save_pyramid(new_pipes, out_root / cid_new / "pipes", PIPE_EXT, CLEVELS)
    new_pipes.close()

    # 旧图：先织“未扫描”底稿，再按扫描仿射变成扫描件像素
    print("[generate] plan-old base ...", flush=True)
    old_base_ink = dual_base_layer(scan=True)
    old_base = warp_scan(old_base_ink, (233, 227, 211)).convert("RGB")
    old_base_ink.close()
    old_base = add_scan_artifacts(old_base, random.Random(27605))
    old_base_levels = save_pyramid(old_base, out_root / cid_old / "base", "jpg", CLEVELS)
    old_base.resize((768, 512), Image.LANCZOS).save(out_root / cid_old / "thumb.jpg", "JPEG", quality=80)
    old_base.close()

    print("[generate] plan-old pipes ...", flush=True)
    old_pipes_ink = dual_pipes_layer(scan=True)
    old_pipes = warp_scan(old_pipes_ink, None)
    old_pipes_ink.close()
    # 管线层必须保留透明通道（不能用 JPEG，否则透明区变黑覆盖底图）
    old_pipe_levels = save_pyramid(old_pipes, out_root / cid_old / "pipes", PIPE_EXT, CLEVELS)
    old_pipes.close()

    def draw_entry(did: str, title: str, seed: int, base_levels, pipe_levels, pipe_fmt: str, valves):
        return {
            "id": did, "title": title, "seed": seed, "width": CW, "height": CH,
            "layers": [
                {"id": "base", "name": "底图", "format": "jpg", "levels": base_levels},
                {"id": "pipes", "name": "管线层", "format": pipe_fmt, "levels": pipe_levels},
            ],
            "valves": valves,
        }

    def fid_entries(with_old: bool):
        out = []
        for fd in FIDUCIALS:
            ox, oy = t_inverse(*fd["asBuilt"])
            entry = {
                "id": fd["id"], "label": fd["label"],
                "asBuilt": {"x": fd["asBuilt"][0], "y": fd["asBuilt"][1]},
            }
            if with_old:
                entry["old"] = {"x": round(ox, 2), "y": round(oy, 2)}
            out.append(entry)
        return out

    initial_fid = fid_entries(with_old=True)
    # “认错”的 F3：把旧点取成同名混淆点的位置
    decoy_asbuilt = DECOYS[0]["asBuilt"]
    wx, wy = t_inverse(*decoy_asbuilt)
    for e in initial_fid:
        if e["id"] == "F3":
            e["old"] = {"x": round(wx, 2), "y": round(wy, 2)}
            e["note"] = "初判把 F3 取成了邻近同名 P3 点（认错）"

    compare = {
        "pairId": "dual-version",
        "width": CW, "height": CH,
        "oldDrawingId": cid_old, "newDrawingId": cid_new,
        "fiducials": fid_entries(with_old=True),
        "initialAlignment": {
            "label": "初判基准（含一个认错点）",
            "controlPoints": [{"fiducialId": e["id"], "old": e["old"], "asBuilt": e["asBuilt"]}
                              for e in initial_fid],
            "trueAffine": list(T_TRUE),
        },
        "trueAffine": list(T_TRUE),
        "changes": CHANGES,
        "sharedMarkers": SHARED_MARKERS,
        "historical": {
            "sessionTitle": "旧版会审（08-12 已确认）",
            "valveName": "V-5401",
            "oldPx": {"x": round(t_inverse(3805.0, 5620.0)[0], 2),
                      "y": round(t_inverse(3805.0, 5620.0)[1], 2)},
            "idealPx": {"x": 3805.0, "y": 5620.0},
        },
        "drill": {
            "nearZoom": 1.25,
            "midZoom": 0.55,
        },
    }

    manifest["drawings"] = [d for d in manifest.get("drawings", [])
                            if d.get("id") not in (cid_old, cid_new)]
    manifest["drawings"].append(draw_entry(
        cid_new, "竣工图（现场复核）", 27603, new_base_levels, new_pipe_levels, PIPE_EXT,
        valves_for_compare(scan=False)))
    manifest["drawings"].append(draw_entry(
        cid_old, "旧版平面图（扫描件）", 27604, old_base_levels, old_pipe_levels, PIPE_EXT,
        valves_for_compare(scan=True)))
    manifest["compare"] = compare


def valves_for_compare(scan: bool) -> list[dict]:
    """两图可辨认阀位（供取景取阀号；坐标为新图像素）。"""
    vals = [
        valve("V-5507", 5900, 2810, -220, -150) if scan else valve("V-5507", 6345, 2790, -220, -150),
        valve("V-5001", 1900, 2900),
        valve("V-5002", 7700, 3900),
        valve("V-5003", 9600, 6750),
        valve("V-5004", 5000, 1700),
        valve("V-5401", 3805, 5620),
    ]
    if not scan:
        vals.append(valve("V-5611", 7100, 4940, 60, 70))
    return vals


def main() -> None:
    import shutil
    only = os.environ.get("ATLAS_ONLY", "all")
    existing_manifest = None
    if only == "compare":
        mpath = OUT / "manifest.json"
        if mpath.exists():
            existing_manifest = json.loads(mpath.read_text(encoding="utf-8"))
        manifest = existing_manifest or {
            "width": W, "height": H, "tileSize": TILE, "levels": LEVELS,
            "pipeFormat": PIPE_EXT,
            "sharedValveNames": [DRILL["sharedName"]],
            "closePair": DRILL["closePair"],
            "drill": DRILL["positions"],
            "drawings": [],
        }
    else:
        if OUT.exists():
            shutil.rmtree(OUT)
        manifest = {
            "width": W, "height": H, "tileSize": TILE, "levels": LEVELS,
            "pipeFormat": PIPE_EXT,
            "sharedValveNames": [DRILL["sharedName"]],
            "closePair": DRILL["closePair"],
            "drill": DRILL["positions"],
            "drawings": [],
        }

    if only in ("all", "atlas"):
        for cfg in DRAWINGS:
            print(f"[generate] {cfg['id']} base ...", flush=True)
            base = draw_base(cfg)
            base_levels = save_pyramid(base, OUT / cfg["id"] / "base", "jpg")
            base.resize((512, 384), Image.LANCZOS).save(OUT / cfg["id"] / "thumb.jpg", "JPEG", quality=80)
            base.close()

            print(f"[generate] {cfg['id']} pipes ...", flush=True)
            pipes = draw_pipes(cfg)
            pipe_levels = save_pyramid(pipes, OUT / cfg["id"] / "pipes", PIPE_EXT)
            pipes.close()

            manifest["drawings"].append({
                "id": cfg["id"], "title": cfg["title"], "seed": cfg["seed"],
                "width": W, "height": H,
                "layers": [
                    {"id": "base", "name": "底图", "format": "jpg", "levels": base_levels},
                    {"id": "pipes", "name": "管线层", "format": PIPE_EXT, "levels": pipe_levels},
                ],
                "valves": cfg["valves"],
            })
            print(f"[generate] {cfg['id']} done", flush=True)

    if only in ("all", "compare"):
        generate_compare(OUT, manifest)

    (OUT / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[generate] manifest -> {OUT / 'manifest.json'} (webp={HAS_WEBP}, mode={only})")


if __name__ == "__main__":
    main()
