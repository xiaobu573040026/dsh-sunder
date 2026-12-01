# -*- coding: utf-8 -*-
"""生成小红书配图中的四张**设计图**（1 封面 / 2 对比 / 3 架构 / 4 安装）。

真实截图那几张（面板主控页、提示词页、事件页、verify 终端、空转告警条）
必须自己截 —— 设计稿替代截图会毁掉整篇的可信度。

用法：
    python scripts/gen-cards.py
输出：
    docs/cards/card-1-cover.png   ...   card-4-install.png   （1080×1440，3:4）
"""

from __future__ import annotations

import os
from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 1080, 1440

BG = (11, 16, 32)
INK = (241, 245, 249)
DIM = (148, 163, 184)
FAINT = (100, 116, 139)
LINE = (39, 48, 72)
CARD = (19, 26, 46)
C1 = (99, 102, 241)
C2 = (34, 211, 238)
RED = (248, 113, 113)
GREEN = (52, 211, 153)

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "docs", "cards")
FONT_DIR = r"C:\Windows\Fonts"


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(os.path.join(FONT_DIR, "msyhbd.ttc" if bold else "msyh.ttc"), size)


def mono(size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(os.path.join(FONT_DIR, "consola.ttf"), size)


def glow(img: Image.Image) -> Image.Image:
    """右上角两团冷色光斑，避免纯色平板。"""
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.ellipse((W - 640, -460, W + 240, 400), fill=C1 + (120,))
    d.ellipse((W - 400, -200, W + 140, 320), fill=C2 + (78,))
    layer = layer.filter(ImageFilter.GaussianBlur(95))
    return Image.alpha_composite(img.convert("RGBA"), layer).convert("RGB")


def hgrad(w: int, h: int, c1=C1, c2=C2) -> Image.Image:
    base = Image.new("RGB", (w, 1))
    px = base.load()
    for x in range(w):
        t = x / max(1, w - 1)
        px[x, 0] = tuple(int(c1[i] + (c2[i] - c1[i]) * t) for i in range(3))
    return base.resize((w, h))


def ctext(d, box, text, f, fill):
    """在 box 内水平垂直居中。"""
    l, t, r, b = box
    bb = d.textbbox((0, 0), text, font=f)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    d.text((l + (r - l - tw) / 2 - bb[0], t + (b - t - th) / 2 - bb[1]), text, font=f, fill=fill)


def wrap(d, text, f, max_w):
    lines, cur = [], ""
    for ch in text:
        if d.textbbox((0, 0), cur + ch, font=f)[2] <= max_w or not cur:
            cur += ch
        else:
            lines.append(cur)
            cur = ch
    if cur:
        lines.append(cur)
    return lines


def draw_mark(d, x, y, ok, color):
    """叉/勾直接用线条画。CJK 字体不保证含 ✗ / ✓ 字形，写字符会掉成方框。"""
    s = 22
    if ok:
        d.line((x, y + 13, x + 9, y + 22), fill=color, width=5)
        d.line((x + 9, y + 22, x + 27, y - 4), fill=color, width=5)
    else:
        d.line((x + 1, y, x + 21, y + 20), fill=color, width=5)
        d.line((x + 21, y, x + 1, y + 20), fill=color, width=5)


def canvas():
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    # 左侧一条渐变竖线，做视觉锚点
    img.paste(hgrad(6, H - 200, C1, C2), (0, 100))
    return img, d


def footer(d, text):
    d.line((72, H - 132, W - 72, H - 132), fill=LINE, width=2)
    d.text((72, H - 108), text, font=font(26), fill=FAINT)


# ---------------------------------------------------------------- 1 封面
def card1():
    img, d = canvas()

    tag, f_tag = "DeepSeekRuntime 插件", font(30)
    tw = d.textbbox((0, 0), tag, font=f_tag)[2]
    d.rounded_rectangle((72, 96, 72 + tw + 48, 158), radius=31, outline=LINE, width=2)
    d.text((96, 110), tag, font=f_tag, fill=DIM)

    d.rounded_rectangle((W - 214, 96, W - 72, 158), radius=31, fill=CARD, outline=LINE, width=2)
    ctext(d, (W - 214, 96, W - 72, 158), "v0.2.0", mono(28), DIM)

    d.text((72, 330), "全局破甲", font=font(104, True), fill=INK)
    d.text((76, 470), "dsh-sunder", font=font(68, True), fill=C2)

    d.text((72, 592), "任何模式生效 · 只追加不替换 · 附源码", font=font(32), fill=DIM)

    d.line((72, 676, W - 72, 676), fill=LINE, width=2)

    rows = [
        ("host 级注入", "不注册模式，装一次全模式覆盖"),
        ("双层独立覆盖", "systemPrompt.section + llm/stream"),
        ("计数器自证", "verify 读宿主内存里的真实次数"),
        ("fail-open 可观测", "静默失败会被判红，不装成功"),
    ]
    y = 736
    for title, note in rows:
        d.ellipse((76, y + 10, 92, y + 26), fill=C2)
        d.text((116, y), title, font=font(36, True), fill=INK)
        d.text((116, y + 52), note, font=font(27), fill=DIM)
        y += 124

    footer(d, "MIT · github.com/xiaobu573040026/dsh-sunder")
    return glow(img)


# ---------------------------------------------------------------- 2 对比
def card2():
    img, d = canvas()
    d.text((72, 104), "常见做法 vs 本项目", font=font(60, True), fill=INK)
    d.text((72, 190), "四条差异，决定它是不是真全局", font=font(30), fill=DIM)

    left = [
        ("只对新建模式生效", "切换模式就没了，子代理更不经过"),
        ("替换系统提示词", "工具约定和输出格式一起被冲掉"),
        ("没有任何观测", "没生效也看不出来，只能猜"),
        ("改档位要重装插件", "配置散在代码里，调一次重装一次"),
    ]
    right = [
        ("host 级，所有模式", "与 preset 无关，新会话自动覆盖"),
        ("只追加，原文不动", "section 是插入不是 set，有测试守着"),
        ("verify + 计数器", "注册成功没、拦了几次、改了几次全有数"),
        ("1 秒内热重读", "面板上改完立刻生效，不用重启"),
    ]

    def column(x0, title, color, items, ok):
        d.rounded_rectangle((x0, 262, x0 + 444, 1216), radius=34, fill=CARD, outline=LINE, width=2)
        d.text((x0 + 34, 300), title, font=font(36, True), fill=color)
        d.line((x0 + 34, 366, x0 + 410, 366), fill=LINE, width=2)
        y = 402
        for head, note in items:
            draw_mark(d, x0 + 36, y + 12, ok, color)
            head_lines = wrap(d, head, font(31, True), 338)
            for i, ln in enumerate(head_lines):
                d.text((x0 + 82, y + i * 44), ln, font=font(31, True), fill=INK)
            ny = y + len(head_lines) * 44 + 10
            note_lines = wrap(d, note, font(24), 334)
            for i, ln in enumerate(note_lines):
                d.text((x0 + 82, ny + i * 34), ln, font=font(24), fill=DIM)
            y = ny + len(note_lines) * 34 + 44

    column(72, "常见做法", RED, left, False)
    column(564, "本项目", GREEN, right, True)

    footer(d, "差异不在提示词写得好不好，在方向")
    return glow(img)


# ---------------------------------------------------------------- 3 架构
def card3():
    img, d = canvas()
    d.text((72, 104), "两层注入，独立生效", font=font(60, True), fill=INK)
    d.text((72, 190), "任意一条断掉，另一条还在", font=font(30), fill=DIM)

    x0, x1 = 132, W - 132
    blocks = [
        ("你的消息", "任意模式下发出的请求", CARD, INK, ""),
        ("preset", "各模式自己的系统提示", CARD, INK, ""),
        ("第 1 层 · systemPrompt.section", "政策段 P1–P6 · 一次注册永久生效", (26, 32, 62), C2, "与 preset 无关"),
        ("第 2 层 · llm/stream", "运行期段：档位 / 强度 / 脱困补丁", (26, 32, 62), C2, "所有模式共用"),
        ("模型", "能拿到的所有请求路径都已覆盖", CARD, INK, ""),
    ]

    y = 280
    bh, gap = 150, 48
    for i, (title, note, fill, color, tag) in enumerate(blocks):
        d.rounded_rectangle((x0, y, x1, y + bh), radius=26, fill=fill, outline=LINE, width=2)
        d.text((x0 + 40, y + 24), title, font=font(32, True), fill=color)
        d.text((x0 + 40, y + 76), note, font=font(24), fill=DIM)
        if tag:
            bb = d.textbbox((0, 0), tag, font=font(21))
            d.text((x1 - 40 - (bb[2] - bb[0]), y + 106), tag, font=font(21), fill=FAINT)
        if i < len(blocks) - 1:
            cx = (x0 + x1) // 2
            d.line((cx, y + bh + 6, cx, y + bh + gap - 12), fill=LINE, width=3)
            d.polygon(
                [(cx - 9, y + bh + gap - 12), (cx + 9, y + bh + gap - 12), (cx, y + bh + gap + 2)],
                fill=LINE,
            )
        y += bh + gap

    footer(d, "只追加 → 原文一个字节都没动")
    return glow(img)


# ---------------------------------------------------------------- 4 安装
def card4():
    img, d = canvas()
    d.text((72, 104), "三步装好", font=font(60, True), fill=INK)
    d.text((72, 190), "第三步最容易漏：不是关窗口，是完全退出", font=font(30), fill=DIM)

    steps = [
        ("1", "把插件加进 profile", ["pnpm add link:<仓库路径>", "或在 package.json 的", "dependencies 里写 link:"]),
        ("2", "加进 bundle 列表", ["dsh.profile.bundles", "数组里加上 dsh-sunder", "漏了这步宿主不会加载"]),
        ("3", "完全退出 DSH 再打开", ["不是关窗口，是退出进程", "重启后 policy 段才会注册", "apply 只在启动时跑一次"]),
    ]

    y = 300
    for num, title, lines in steps:
        d.rounded_rectangle((72, y, W - 72, y + 268), radius=30, fill=CARD, outline=LINE, width=2)
        d.ellipse((108, y + 40, 188, y + 120), fill=C1)
        ctext(d, (108, y + 40, 188, y + 120), num, font(44, True), INK)
        d.text((216, y + 44), title, font=font(38, True), fill=INK)
        yy = y + 112
        for i, ln in enumerate(lines):
            # 一律用雅黑：Consolas 没有中文字形，混排会掉成方框
            d.text((216, yy + i * 40), ln, font=font(25), fill=DIM)
        y += 292

    d.rounded_rectangle((72, 1186, W - 72, 1292), radius=20, fill=(24, 30, 52), outline=LINE, width=2)
    cmd = "node bin/sunder.mjs reload && node bin/sunder.mjs verify"
    d.text((100, 1206), cmd, font=mono(24), fill=C2)
    d.text((100, 1248), "两条都 PASS 再算装好", font=font(23), fill=FAINT)

    footer(d, "装好后先看 reload：它专门查「装了但没生效」")
    return glow(img)


def main():
    os.makedirs(OUT, exist_ok=True)
    jobs = [
        ("card-1-cover.png", card1),
        ("card-2-vs.png", card2),
        ("card-3-arch.png", card3),
        ("card-4-install.png", card4),
    ]
    for name, fn in jobs:
        path = os.path.join(OUT, name)
        fn().save(path, "PNG", optimize=True)
        print("%-22s %7d bytes" % (name, os.path.getsize(path)))


if __name__ == "__main__":
    main()
