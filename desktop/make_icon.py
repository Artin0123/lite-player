"""Generate build/favicon.ico from pure vector geometry matching desktop/favicon.svg (zero external deps)."""
from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path

SIZES = (16, 32, 48, 64, 256)
BG = (0x18, 0x1C, 0x28)
FG = (0xF4, 0xF6, 0xFF)
DOT = (0xE8, 0x48, 0x5A)


def _dist_seg(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    t = max(0.0, min(1.0, (wx * vx + wy * vy) / (vx * vx + vy * vy)))
    return math.hypot(px - (ax + t * vx), py - (ay + t * vy))


def _dist_rrect(px: float, py: float, cx: float, cy: float, hx: float, hy: float, r: float) -> float:
    qx = abs(px - cx) - (hx - r)
    qy = abs(py - cy) - (hy - r)
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - r


def _blend(dst: tuple[int, int, int, int], src: tuple[int, int, int], alpha: float) -> tuple[int, int, int, int]:
    a = max(0.0, min(1.0, alpha))
    if a <= 0.0:
        return dst
    da = dst[3] / 255.0
    out_a = a + da * (1.0 - a)
    if out_a <= 0.0:
        return (0, 0, 0, 0)
    r = int(round((src[0] * a + dst[0] * da * (1.0 - a)) / out_a))
    g = int(round((src[1] * a + dst[1] * da * (1.0 - a)) / out_a))
    b = int(round((src[2] * a + dst[2] * da * (1.0 - a)) / out_a))
    return (r, g, b, int(round(out_a * 255)))


def _encode_png(size: int, rgba: bytes) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    stride = size * 4
    raw = bytearray()
    for y in range(size):
        raw.append(0)
        raw.extend(rgba[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")


def render_png(size: int) -> bytes:
    aa = 64.0 / size
    out = bytearray(size * size * 4)
    idx = 0
    for y in range(size):
        py = (y + 0.5) * aa
        for x in range(size):
            px = (x + 0.5) * aa
            col = (0, 0, 0, 0)
            # Rounded square background: rect(4,4,56,56,rx=14)
            d_bg = _dist_rrect(px, py, 32.0, 32.0, 28.0, 28.0, 14.0)
            col = _blend(col, BG, 0.5 - d_bg / aa)
            # Bold white "V" stroke: (18,19)->(32,47)->(46,19), half-width 3.25
            d_v = min(_dist_seg(px, py, 18.0, 19.0, 32.0, 47.0), _dist_seg(px, py, 32.0, 47.0, 46.0, 19.0)) - 3.25
            col = _blend(col, FG, 0.5 - d_v / aa)
            # Coral accent dot: circle(46, 45, r=4.5)
            d_dot = math.hypot(px - 46.0, py - 45.0) - 4.5
            col = _blend(col, DOT, 0.5 - d_dot / aa)
            out[idx : idx + 4] = bytes(col)
            idx += 4
    return _encode_png(size, bytes(out))


def build_ico(output: Path) -> None:
    pngs = [(s, render_png(s)) for s in SIZES]
    output.parent.mkdir(parents=True, exist_ok=True)
    header = struct.pack("<HHH", 0, 1, len(pngs))
    offset = 6 + 16 * len(pngs)
    entries = bytearray()
    payload = bytearray()
    for s, data in pngs:
        dim = 0 if s >= 256 else s
        entries.extend(struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(data), offset))
        payload.extend(data)
        offset += len(data)
    output.write_bytes(header + bytes(entries) + bytes(payload))


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent
    out_path = root / "build" / "favicon.ico"
    build_ico(out_path)
    print(f"Generated {out_path} ({out_path.stat().st_size} bytes)")
