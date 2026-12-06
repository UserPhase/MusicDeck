#!/usr/bin/env python3
"""Generate MusicDeck system icons and the light-theme brand mark."""

import argparse
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image, ImageChops, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
DARK_LOGO = ROOT / "logo-2-inkscape.svg"
LIGHT_LOGO = ROOT / "transparent-bg-logo.svg"
WEB = ROOT / "webapp/public"
DESKTOP = ROOT / "Desktop-App/src-tauri/icons"
ANDROID = ROOT / "Android App/src-tauri"
ANDROID_RES = ANDROID / "gen/android/app/src/main/res"


def generate_app_icons(image):
    def square(size):
        return image.resize((size, size), Image.Resampling.LANCZOS)

    shutil.copyfile(DARK_LOGO, WEB / "musicdeck-icon.svg")
    for size in (192, 512):
        icon = square(size)
        icon.save(WEB / f"musicdeck-{size}.png")
        icon.save(WEB / f"logo{size}.png")
    square(180).save(WEB / "apple-touch-icon.png")

    for name, size in (("32x32.png", 32), ("128x128.png", 128), ("128x128@2x.png", 256), ("icon.png", 512)):
        square(size).save(DESKTOP / name)
    square(32).save(DESKTOP / "tray.png")
    square(1024).save(DESKTOP / "icon.icns", append_images=[square(size) for size in (32, 64, 128, 256, 512)])
    square(256).save(DESKTOP / "icon.ico", sizes=[(n, n) for n in (16, 20, 24, 32, 40, 48, 64, 128, 256)])
    square(48).save(WEB / "favicon.ico", sizes=[(n, n) for n in (16, 32, 48)])

    for name in ("icon.png", "icon.ico"):
        shutil.copyfile(DESKTOP / name, ANDROID / "icons" / name)
    for density, size in (("mdpi", 48), ("hdpi", 72), ("xhdpi", 96), ("xxhdpi", 144), ("xxxhdpi", 192)):
        folder = ANDROID_RES / f"mipmap-{density}"
        icon = square(size)
        icon.save(folder / "ic_launcher.png")
        mask = Image.new("L", (size * 4, size * 4))
        ImageDraw.Draw(mask).ellipse((0, 0, size * 4 - 1, size * 4 - 1), fill=255)
        icon.putalpha(ImageChops.multiply(icon.getchannel("A"), mask.resize(icon.size, Image.Resampling.LANCZOS)))
        icon.save(folder / "ic_launcher_round.png")
        adaptive_size = size * 9 // 4
        # Android masks the adaptive layer to a central safe zone.
        foreground = Image.new("RGBA", (adaptive_size, adaptive_size))
        artwork = square(size * 5 // 4)
        inset = (adaptive_size - artwork.width) // 2
        foreground.alpha_composite(artwork, (inset, inset))
        foreground.save(folder / "ic_launcher_foreground.png")


def generate_taskbar_icons():
    folder = DESKTOP / "taskbar"
    folder.mkdir(exist_ok=True)
    back = [(12, 3), (12, 13), (4.5, 8)]
    stop_bar = [(2, 3), (4, 3), (4, 13), (2, 13)]
    shapes = {
        "previous": [back, stop_bar],
        "play": [[(4, 2.5), (13, 8), (4, 13.5)]],
        "pause": [[(4, 3), (6.5, 3), (6.5, 13), (4, 13)], [(9.5, 3), (12, 3), (12, 13), (9.5, 13)]],
        "next": [[(16 - x, y) for x, y in shape] for shape in (back, stop_bar)],
    }
    for name, polygons in shapes.items():
        icon = Image.new("RGBA", (64, 64))
        draw = ImageDraw.Draw(icon)
        for polygon in polygons:
            draw.polygon([(int(x * 4), int(y * 4)) for x, y in polygon], fill="#20202a", outline="#20202a")
            draw.line([(int(x * 4), int(y * 4)) for x, y in [*polygon, polygon[0]]], fill="#20202a", width=8)
            draw.polygon([(int(x * 4), int(y * 4)) for x, y in polygon], fill="#f8f6ff")
        icon.resize((16, 16), Image.Resampling.LANCZOS).save(folder / f"{name}.png")


def load_logo(svg, raster, temporary, parser):
    if raster is None:
        raster = Path(temporary) / f"{svg.stem}.png"
        subprocess.run(
            ["inkscape", str(svg), "--export-width=1024", f"--export-filename={raster}"],
            check=True,
        )
    with Image.open(raster) as source:
        if source.width != source.height or source.width < 1024:
            parser.error(f"the raster for {svg.name} must be square and at least 1024px")
        return source.convert("RGBA")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raster", type=Path, help=f"PNG rendered from {DARK_LOGO.name} at 1024px or larger")
    parser.add_argument("--light-raster", type=Path, help=f"PNG rendered from {LIGHT_LOGO.name} at 1024px or larger")
    args = parser.parse_args()
    with TemporaryDirectory() as temporary:
        dark = load_logo(DARK_LOGO, args.raster, temporary, parser)
        light = load_logo(LIGHT_LOGO, args.light_raster, temporary, parser)
        generate_app_icons(dark)
        light.resize((192, 192), Image.Resampling.LANCZOS).save(WEB / "musicdeck-light-192.png")
    generate_taskbar_icons()


if __name__ == "__main__":
    main()
