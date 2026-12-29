"""Render a simulated delivery to a real video file for the browser test.

    python3 tests/make_test_video.py <seed> <fps> <out.webm> [--motion]

--motion films it with a camera that zooms in 10% and pans during the
delivery (like a TV camera or a handheld phone).

Draws a turf-coloured ground with paving-like texture, a pitch strip, both
sets of stumps, two near markers and a red ball with motion blur, then
encodes with ffmpeg. The true answer is saved next to the video as JSON.
"""
import json, subprocess, sys, random
from PIL import Image, ImageDraw, ImageFilter

seed, fps, out = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
motion = '--motion' in sys.argv
W, H = 1280, 720
scene = json.loads(subprocess.check_output(['node', 'tests/sim_export.js', str(seed), str(fps), str(W), str(H)]))
rnd = random.Random(seed)

base = Image.new('RGB', (W, H), (58, 112, 64))
d = ImageDraw.Draw(base)
for _ in range(9000):  # grassy texture
    x, y = rnd.randrange(W), rnd.randrange(H)
    g = rnd.randint(-18, 18)
    d.point((x, y), fill=(58 + g // 2, 112 + g, 64 + g // 2))
for _ in range(500):   # tufts, patches and marks: texture a camera-motion tracker can lock on to
    x, y, s_ = rnd.randrange(W), rnd.randrange(int(H * 0.08), H), rnd.randint(3, 14)
    g = rnd.randint(-40, 40)
    d.ellipse([x, y, x + s_, y + s_ * 0.6], fill=(70 + g // 2, 125 + g, 70 + g // 2))
d.rectangle([0, 0, W, int(H * 0.08)], fill=(150, 170, 190))           # sky / wall strip
for i in range(0, W, 37):  # a fence along the top with posts
    d.rectangle([i, int(H * 0.05), i + 5, int(H * 0.09)], fill=(90, 80, 70))
d.polygon([tuple(p) for p in scene['pitch']], fill=(196, 170, 122))   # pitch
for rect in scene['stumpRects']:
    d.polygon([tuple(p) for p in rect], fill=(245, 245, 238))
for m in scene['markers']:
    d.ellipse([m[0] - 4, m[1] - 3, m[0] + 4, m[1] + 3], fill=(255, 140, 0))
base = base.filter(ImageFilter.GaussianBlur(0.6))

ff = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(fps), '-i', '-',
                       '-c:v', 'libvpx-vp9', '-b:v', '6M', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuv420p', out], stdin=subprocess.PIPE)
E = scene['endFrame']
def cam_motion(k):
    """Camera zoom and pan at frame k: (scale, shift x, shift y) about the image centre."""
    if not motion: return (1.0, 0.0, 0.0)
    a = min(k, E) / E
    return (1 + 0.10 * a, -40 * a, -15 * a)
def apply(m, p):
    s_, tx, ty = m
    return [(p[0] - W / 2) * s_ + W / 2 + tx, (p[1] - H / 2) * s_ + H / 2 + ty]
prev = None
for k, f in enumerate(scene['frames']):
    im = base.copy()
    if f:
        dd = ImageDraw.Draw(im)
        r = max(2.0, f['r'])
        if prev:  # simple motion blur: a faint smear from the previous position
            dd.line([prev['u'], prev['v'], f['u'], f['v']], fill=(170, 40, 40), width=max(1, int(r * 1.2)))
        dd.ellipse([f['u'] - r, f['v'] - r, f['u'] + r, f['v'] + r], fill=(205, 28, 36))
    prev = f
    if motion:  # warp the whole picture as if the camera zoomed and panned
        s_, tx, ty = cam_motion(k)
        im = im.transform((W, H), Image.AFFINE, (1 / s_, 0, W / 2 - (W / 2 + tx) / s_, 0, 1 / s_, H / 2 - (H / 2 + ty) / s_), resample=Image.BICUBIC)
    ff.stdin.write(im.tobytes())
ff.stdin.close(); ff.wait()
meta = {k: scene[k] for k in ('taps', 'startFrame', 'endFrame', 'ball', 'truth', 'settings', 'fps')}
meta['motion'] = motion
meta['ball'] = apply(cam_motion(scene['startFrame']), scene['ball'])
meta['tapsStart'] = {k: apply(cam_motion(scene['startFrame']), v) for k, v in scene['taps'].items()}
meta['tapsEnd'] = {k: apply(cam_motion(E), v) for k, v in scene['taps'].items()}
json.dump(meta, open(out + '.json', 'w'))
print('wrote', out, len(scene['frames']), 'frames; truth', scene['truth']['decision'])
