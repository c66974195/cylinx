#!/usr/bin/env python3
"""生成 Windows 标准多尺寸 ICO（BMP 位图格式，非 PNG-in-ICO）。

根因：macOS 上交叉编译的 NSIS（makensis）不接受 PNG 图标，会报
"Error while loading icon ...: invalid icon file"，导致安装包图标缺失、
快捷方式无图标。PNG-in-ICO 同样被其判为无效。
解决方案：把 PNG 解码为标准 BMP 位图再打包 ICO，NSIS 与 rcedit 均能读取。

仅用标准库，无需第三方依赖。用法：python3 scripts/make-ico.py [--no-256]

--no-256：跳过 256x256 尺寸（electron-builder 读取超大 ICO 时可能触发 Node
OOM，精简为 16-128 可降低内存占用，NSIS 与快捷方式仍能正常取到图标）。
"""
import argparse
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / 'build'
OUT = BUILD / 'icon.ico'

# (文件, 声明尺寸)
SOURCES = [
    ('icon_16.png', 16),
    ('icon_32.png', 32),
    ('icon_64.png', 64),
    ('icon_128.png', 128),
    ('icon_256.png', 256),
]


def parse_png_rgba(data: bytes):
    """极简 PNG 解码：仅处理 8-bit RGBA（IHDR colorType=6）+ 非交错 zlib。
    项目的图标均为此类，避免引入图像库。"""
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('不是 PNG 文件')
    if data[25] != 6:
        raise ValueError(f'不支持的 colorType={data[25]}，仅支持 8-bit RGBA')
    w, h = struct.unpack('>II', data[16:24])
    if data[24] != 8:
        raise ValueError(f'不支持的 bit depth={data[24]}')

    pos = 8
    idat = bytearray()
    while pos < len(data):
        length = struct.unpack('>I', data[pos:pos + 4])[0]
        ctype = data[pos + 4:pos + 8]
        if ctype == b'IDAT':
            idat += data[pos + 8:pos + 8 + length]
        pos += 8 + length + 4  # 跳过长度/类型/数据/CRC
    raw = zlib.decompress(bytes(idat))

    # 逐行反滤波
    bpp = 4
    stride = w * bpp
    out = bytearray(w * h * bpp)
    prev = bytearray(stride)
    i = 0
    for y in range(h):
        ft = raw[i]
        i += 1
        line = bytearray(raw[i:i + stride])
        i += stride
        if ft == 1:
            for x in range(bpp, stride):
                line[x] = (line[x] + line[x - bpp]) & 0xFF
        elif ft == 2:
            for x in range(stride):
                line[x] = (line[x] + prev[x]) & 0xFF
        elif ft == 3:
            for x in range(stride):
                left = line[x - bpp] if x >= bpp else 0
                line[x] = (line[x] + ((left + prev[x]) >> 1)) & 0xFF
        elif ft == 4:
            for x in range(stride):
                a = line[x - bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x - bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[x] = (line[x] + pr) & 0xFF
        out[y * stride:(y + 1) * stride] = line
        prev = line
    return w, h, out


def bmp_bytes(pixels: bytes, w: int, h: int) -> bytes:
    """把 RGBA 像素编码为 ICO 内嵌的标准 BMP 位图（XOR + AND 掩码）。

    关键：BITMAPINFOHEADER 必须是完整 40 字节。早期版本只 pack 了前 16 字节，
    导致 resedit 把 XOR 像素误读为 compression/colorUsed 等头字段，colorUsed 取到
    像素里的垃圾值（几十亿），循环 push 时抛 Invalid array length。
    """
    xor = bytearray(w * h * 4)
    stride = w * 4
    # BMP 自下而上；同时把 RGBA 交换为 BGRA（只交换 R/B 通道，保持像素左右顺序）。
    # 旧实现用整行 [::-1]，会连带把像素顺序左右镜像且通道变成 ABGR，导致图标颜色/方向错乱。
    for y in range(h):
        src = y * stride
        dst = (h - 1 - y) * stride
        for x in range(w):
            o = src + x * 4
            r, g, b, a = pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]
            d = dst + x * 4
            xor[d] = b
            xor[d + 1] = g
            xor[d + 2] = r
            xor[d + 3] = a

    # AND 掩码：1 位/像素，每行按 32 位（4 字节）对齐；全 0 表示不透明（透明度由 alpha 通道负责）
    and_row = ((w + 31) // 32) * 4
    and_mask = bytearray(and_row * h)

    # 完整 40 字节 BITMAPINFOHEADER：biSize=40, width, height=2*h(XOR+AND),
    # planes=1, bitCount=32, compression=0, sizeImage=0, 其余 0
    header = struct.pack('<IiiHHIIiiII', 40, w, h * 2, 1, 32, 0, 0, 0, 0, 0, 0)
    return header + xor + and_mask


def main() -> None:
    parser = argparse.ArgumentParser(description='生成 Windows 标准 BMP-ICO')
    parser.add_argument('--no-256', action='store_true', help='跳过 256x256 尺寸')
    args = parser.parse_args()

    sources = SOURCES
    if args.no_256:
        sources = [s for s in SOURCES if s[1] != 256]

    entries = bytearray()
    payload = bytearray()
    offset = 6 + 16 * len(sources)
    for name, declared in sources:
        data = (BUILD / name).read_bytes()
        w, h, pixels = parse_png_rgba(data)
        if w != declared or h != declared:
            raise ValueError(f'{name} 实际 {w}x{h}，与声明 {declared} 不符')
        img = bmp_bytes(pixels, w, h)
        b = 0 if declared >= 256 else declared
        entries += struct.pack('<BBBBHHII', b, b, 0, 0, 1, 32, len(img), offset)
        payload += img
        offset += len(img)

    header = struct.pack('<HHH', 0, 1, len(sources))
    OUT.write_bytes(header + entries + payload)
    print(f'已生成 {OUT.relative_to(ROOT)}（{len(sources)} 个尺寸，标准 BMP-ICO，{OUT.stat().st_size} 字节）')


if __name__ == '__main__':
    main()
