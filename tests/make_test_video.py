"""Render a simulated delivery to a real video file for the browser test.

    python3 tests/make_test_video.py <seed> <fps> <out.webm>

Draws a turf-coloured ground with paving-like texture, a pitch strip, both
sets of stumps, two near markers and a red ball with motion blur, then
encodes with ffmpeg. The true answer is saved next to the video as JSON.
"""
import json, subprocess, sys, random
from PIL import Image, ImageDraw, ImageFilter

seed, fps, out = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
W, H = 1280, 720
scene = json.loads(subprocess.check_output(['node', 'tests/sim_export.js', str(seed), str(fps), str(W), str(H)]))
rnd = random.Random(seed)

base = Image.new('RGB', (W, H), (58, 112, 64))
d = ImageDraw.Draw(base)
for _ in range(9000):  # grassy texture
    x, y = rnd.randrange(W), rnd.randrange(H)
    g = rnd.randint(-18, 18)
    d.point((x, y), fill=(58 + g // 2, 112 + g, 64 + g // 2))
d.rectangle([0, 0, W, int(H * 0.08)], fill=(150, 170, 190))           # sky / wall strip
d.polygon([tuple(p) for p in scene['pitch']], fill=(196, 170, 122))   # pitch
for rect in scene['stumpRects']:
    d.polygon([tuple(p) for p in rect], fill=(245, 245, 238))
for m in scene['markers']:
    d.ellipse([m[0] - 4, m[1] - 3, m[0] + 4, m[1] + 3], fill=(255, 140, 0))
base = base.filter(ImageFilter.GaussianBlur(0.6))

ff = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(fps), '-i', '-',
                       '-c:v', 'libvpx-vp9', '-b:v', '6M', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuv420p', out], stdin=subprocess.PIPE)
prev = None
for f in scene['frames']:
    im = base.copy()
    if f:
        dd = ImageDraw.Draw(im)
        r = max(2.0, f['r'])
        if prev:  # simple motion blur: a faint smear from the previous position
            dd.line([prev['u'], prev['v'], f['u'], f['v']], fill=(170, 40, 40), width=max(1, int(r * 1.2)))
        dd.ellipse([f['u'] - r, f['v'] - r, f['u'] + r, f['v'] + r], fill=(205, 28, 36))
    prev = f
    ff.stdin.write(im.tobytes())
ff.stdin.close(); ff.wait()
json.dump({k: scene[k] for k in ('taps', 'startFrame', 'endFrame', 'ball', 'truth', 'settings', 'fps')}, open(out + '.json', 'w'))
print('wrote', out, len(scene['frames']), 'frames; truth', scene['truth']['decision'])
