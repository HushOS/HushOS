"""Animated fixtures for cleaning (docs/editing-design.md, "As built: cleaned share copies").

Two frames each, red then blue, 16 x 16: an animated WebP, an animated PNG (APNG) and an
animated GIF, which no client may clean (only the first frame would survive), beside a still
WebP the detector must not take for animated. Run: python3 -I make_animated.py
"""

from PIL import Image

frames = [Image.new("RGB", (16, 16), colour) for colour in ((230, 20, 20), (20, 20, 230))]
frames[0].save("animated.webp", save_all=True, append_images=frames[1:], duration=200, loop=0, lossless=True)
frames[0].save("animated.png", save_all=True, append_images=frames[1:], duration=200, loop=0)
frames[0].save("animated.gif", save_all=True, append_images=frames[1:], duration=200, loop=0)
frames[0].save("still.webp", lossless=True)
