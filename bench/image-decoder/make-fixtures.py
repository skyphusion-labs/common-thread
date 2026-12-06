"""Generate the solid-color PNG and JPEG fixtures used by the local probe."""

from pathlib import Path
import struct
import subprocess
import zlib

fixtures = Path(__file__).with_name("fixtures")
fixtures.mkdir(exist_ok=True)


def chunk(kind, data):
    return struct.pack("!I", len(data)) + kind + data + struct.pack("!I", zlib.crc32(kind + data))


def write_png(name, width, height):
    header = struct.pack("!IIBBBBB", width, height, 8, 2, 0, 0, 0)
    row = bytes(1) + bytes([14, 81, 188]) * width
    encoded = zlib.compress(row * height)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", encoded) + chunk(b"IEND", b"")
    (fixtures / name).write_bytes(data)
    return data


tiny = write_png("tiny.png", 8, 8)
write_png("near.png", 2000, 2000)
write_png("over.png", 2001, 2000)
(fixtures / "bad-png").write_bytes(tiny[:-25])
(fixtures / "over-bytes").write_bytes(bytes(9 * 1024 * 1024))

for source, destination, interlace in [
    ("tiny.png", "tiny.jpg", "none"),
    ("tiny.png", "progressive.jpg", "plane"),
    ("near.png", "near.jpg", "none"),
    ("near.png", "near-progressive.jpg", "plane"),
]:
    subprocess.run(["magick", source, "-interlace", interlace, destination], cwd=fixtures, check=True)

jpeg = (fixtures / "tiny.jpg").read_bytes()
(fixtures / "bad-jpeg").write_bytes(jpeg[:jpeg.index(b"\xff\xda") + 10])
