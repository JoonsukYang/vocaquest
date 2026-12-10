#!/usr/bin/env python3
"""Generate VocaQuest PNG app icons (180x180, 192x192, 512x512) using Python stdlib only."""

import math
import os
import struct
import zlib

BG_COLOR = (79, 70, 229, 255)      # #4f46e5
BORDER_COLOR = (129, 140, 248, 255)  # #818cf8
FG_COLOR = (255, 255, 255, 255)    # #ffffff
STAR_COLOR = (251, 191, 36, 255)   # #fbbf24
TRANSPARENT = (0, 0, 0, 0)


def dist_to_segment(px: float, py: float, x1: float, y1: float, x2: float, y2: float) -> float:
    """Return Euclidean distance from point (px, py) to line segment (x1, y1)-(x2, y2)."""
    dx = x2 - x1
    dy = y2 - y1
    len_sq = dx * dx + dy * dy
    if len_sq == 0.0:
        return math.hypot(px - x1, py - y1)
    t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / len_sq))
    proj_x = x1 + t * dx
    proj_y = y1 + t * dy
    return math.hypot(px - proj_x, py - proj_y)


def rounded_box_sdf(px: float, py: float, half_size: float, radius: float) -> float:
    """Return signed distance to a centered axis-aligned rounded square."""
    qx = abs(px - 0.5) - (half_size - radius)
    qy = abs(py - 0.5) - (half_size - radius)
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    inside = min(max(qx, qy), 0.0)
    return outside + inside - radius


def render_icon_rgba(size: int) -> bytes:
    """Render an RGBA pixel buffer for the VocaQuest app icon at the given square size."""
    raw_rows = bytearray()
    stroke_w = 0.042

    for y in range(size):
        raw_rows.append(0)  # PNG filter type 0 (None)
        ny = (y + 0.5) / size
        for x in range(size):
            nx = (x + 0.5) / size

            outer_sdf = rounded_box_sdf(nx, ny, 0.50, 0.22)
            if outer_sdf > 0.0:
                raw_rows.extend(TRANSPARENT)
                continue

            color = BG_COLOR

            # Subtle inner frame
            inner_sdf = rounded_box_sdf(nx, ny, 0.43, 0.17)
            if abs(inner_sdf) <= 0.012:
                color = BORDER_COLOR

            # Letter "V"
            d_v_left = dist_to_segment(nx, ny, 0.20, 0.34, 0.33, 0.68)
            d_v_right = dist_to_segment(nx, ny, 0.33, 0.68, 0.46, 0.34)
            is_v = min(d_v_left, d_v_right) <= stroke_w

            # Letter "Q"
            q_cx, q_cy = 0.66, 0.50
            q_dist = math.hypot(nx - q_cx, ny - q_cy)
            is_q_ring = abs(q_dist - 0.145) <= stroke_w
            d_q_tail = dist_to_segment(nx, ny, 0.68, 0.54, 0.81, 0.70)
            is_q = is_q_ring or (d_q_tail <= stroke_w * 0.9)

            # Top-right sparkle star
            sx, sy = 0.80, 0.21
            dx_s = abs(nx - sx)
            dy_s = abs(ny - sy)
            is_star = (dx_s + dy_s <= 0.075) and (
                dx_s <= 0.022 or dy_s <= 0.022 or (dx_s + dy_s <= 0.045)
            )

            if is_v or is_q:
                color = FG_COLOR
            elif is_star:
                color = STAR_COLOR

            raw_rows.extend(color)

    return bytes(raw_rows)


def write_png(path: str, size: int) -> None:
    """Write a square RGBA PNG file at the specified output path."""
    def make_chunk(chunk_type: bytes, data: bytes) -> bytes:
        chunk = chunk_type + data
        crc = zlib.crc32(chunk) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + chunk + struct.pack(">I", crc)

    raw_data = render_icon_rgba(size)
    compressed = zlib.compress(raw_data, level=9)
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)

    png_bytes = (
        b"\x89PNG\r\n\x1a\n"
        + make_chunk(b"IHDR", ihdr)
        + make_chunk(b"IDAT", compressed)
        + make_chunk(b"IEND", b"")
    )

    with open(path, "wb") as fp:
        fp.write(png_bytes)


def main() -> None:
    """Generate 180, 192, and 512 px PNG icons in the icons/ directory."""
    root_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    icons_dir = os.path.join(root_dir, "icons")
    os.makedirs(icons_dir, exist_ok=True)

    for size in (180, 192, 512):
        out_path = os.path.join(icons_dir, f"icon-{size}.png")
        write_png(out_path, size)
        print(f"Generated: {out_path}")


if __name__ == "__main__":
    main()

