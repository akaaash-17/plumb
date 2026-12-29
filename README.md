# Plumb — ball-tracking LBW reviews from any cricket video

**Phone clips, TV replays, screen recordings of YouTube. Plumb tracks the ball, undoes camera pans and zooms, rebuilds the ball's 3D flight with real physics, and tells you: pitching, impact, wickets, ball speed — OUT, NOT OUT or umpire's call.**

Runs entirely in your browser — no server, no GPU, no install, no video ever leaves your device.

![Plumb review](docs/screenshot-review.png)

![Plumb on a phone: the ball found automatically, two taps on the stumps, the review](docs/screenshot-phone.png)

**Try it:** https://akaaash-17.github.io/plumb/ (on your phone: open it, then *Add to Home screen*)

---

## What it does

- **Finds the ball automatically** — no tapping the ball or marking frames: three-frame motion differencing, small round blobs, linked into tracks with steady speed, scored by "smooth, travels far, shrinks as it flies away".
- **Tracks it precisely** frame by frame by its colour and saturation, at full resolution, guided by the automatic path.
- **Undoes camera movement:** pans and zooms (TV cameras, handheld phones) are measured from the background with block matching + RANSAC and removed.
- **Three setup modes** for whatever the video shows: both sets of stumps (TV view), stumps + two markers (your turf), or **batter's stumps only** (almost any clip).
- **Works out the camera** (position, angle, zoom) from your taps on the pitch.
- **Fits a 3D flight** with gravity and a bounce to every tracked point — with physics rules that rule out impossible answers — then predicts where the ball was going after the pad.
- **Applies the LBW law:** pitched outside leg, impact outside the line, hitting or missing, umpire's call.
- **Spots slow-motion replays** by checking the ball's fall against gravity.
- **Ball speed** in km/h — and for slow-motion TV replays, enter the speed shown on TV and Plumb recovers real time from it.
- **Honest confidence:** re-runs the decision 120 times with small random errors; below 90% it tells you to treat it as umpire's call.
- **Shareable review video**, plus agree/disagree and a 5-tap tracking check that measure real-world accuracy.

## How accurate is it?

Measured against a known true answer on simulated deliveries (full details, confusion matrices and limitations in [docs/EVALUATION.md](docs/EVALUATION.md)):

| Phone video | Clear decisions right | Wrong-way calls | Speed error (median) |
|---|---|---|---|
| 30 fps (normal) | 89.0% | 7.8% | 4.5% |
| 60 fps | 94.4% | 1.7% | 2.1% |
| 120 fps (slow-mo) | 96.2% | 0.8% | 1.5% |
| 240 fps (slow-mo) | 96.0% | 0.7% | 1.1% |

| Harder videos | Clear decisions right |
|---|---|
| TV view, both stumps | 91.7% |
| Phone, batter's stumps only (camera position guessed) | 94.3% |
| TV view, batter's stumps only | 91.4% |
| TV replay slowed 4×, speed from the TV | 93.1% |

- When Plumb says it's **at least 90% sure, it was right 100% of the time** (60 fps and above).
- It **almost never gives a batter out wrongly** (under 1% of true NOT OUTs).
- In real Chrome, it detects a moving camera on every moving test video and on none of the still ones, and 8 of 9 test videos get the right decision (the miss is a coin-flip delivery it flags as low-confidence).

**The automatic quick flow end to end** (headless Chrome): 9 of 9 simulated videos decided correctly. Not yet measured on real deliveries with a trusted answer. See [EVALUATION 4b](docs/EVALUATION.md).

## Using it

1. **Choose a video** (or **Record**). Best: filmed from behind the bowler, slow-motion if you can, or a screen recording of a TV/YouTube replay.
2. **Plumb finds the ball by itself.** It watches every frame for a small, round object flying away from the camera and draws its path. If the clip has several deliveries, pick the one whose blue path follows the ball.
3. **Tap one of the batter's stumps twice:** its bottom, then its top, and say which stump it is. If a glove or bat covers the top, slide to another frame. Choose the camera and the pitch length.
4. **Get the decision**: the replay, pitching / impact / wickets, speed and confidence.
5. Something off? **Adjust** opens the step-by-step screens (mark the delivery, tap the pitch, check the bounce and pad) to fix any part by hand.

## Run it on your laptop

Any modern browser. Download the code, then either double-click `index.html` and use **Choose video**, or serve the folder (`python -m http.server 8000`, then open http://localhost:8000). The Record button needs `https://` or `localhost`, which is why the phone version lives on GitHub Pages.

## How it works

```
video frames ──► colour + saturation tracker ──► ball dots per frame
             └─► background block matching + RANSAC ──► camera movement ──► dots in one frame
your taps ─────► camera fit (zoom, position, angle) ─┐
dots + camera ─► 3D flight fit: gravity, a bounce, physics rules ──► bounce, pad, path to the stumps
                                                                └──► LBW rules ──► decision
everything ×120 with small random errors ──► confidence
```

Every step is explained in plain language, with the code to look at and things to try, in **[docs/LESSONS.md](docs/LESSONS.md)** — including the 12 bugs that testing caught and what each one taught.

## Tests and evaluation

```
node tests/test_core.js          # unit tests for the maths (under a second)
node tests/benchmark.js          # phone camera: 4 frame rates, A/B of two methods (~3 s)
node tests/benchmark_modes.js    # TV views, stumps-only, slowed replays (~3 s)
node tests/calibration.js        # is the confidence honest? (~15 s)

pip install playwright           # optional: the full app in headless Chrome
python3 tests/make_test_video.py 9 60 tests/videos/m9.webm --motion
python3 tests/e2e_browser.py tests/videos/*.webm   # manual flow
python3 tests/e2e_quick.py cases.json              # quick flow: automatic search + two stump taps
node tests/auto_find.js some_clip.mp4              # just the automatic ball search (needs ffmpeg)
python3 tests/ui_flow.py tests/videos/m9.webm
```

Unit tests and both benchmarks run automatically on every push (GitHub Actions).

## Project layout

```
index.html, css/, icons/      the app (installable, works offline)
js/plumb-core.js              tracking, camera motion, geometry, camera, physics, LBW rules, confidence
js/plumb-sim.js               virtual camera + physics for testing against known answers
js/app.js                     screens, taps, video
js/review.js                  review graphics and video export
tests/                        unit tests, benchmarks, calibration, browser tests
docs/                         LESSONS.md, EVALUATION.md, results
```

## Limitations

A single camera is not a multi-camera TV tracking system. Light balls (tennis, plastic) don't follow a clean gravity path, so Plumb falls back to a simpler method and says so. Stumps-only mode depends on your guess of where the camera stood. Camera-motion correction needs some background texture. Read the decision as a well-measured second opinion, not official DRS — see [docs/EVALUATION.md](docs/EVALUATION.md#7-what-these-numbers-do-not-cover-limitations).

## Roadmap

- YOLO ball/stump detector trained in Colab, running in the browser
- Wide and no-ball checks
- Edge detection from the phone's microphone
- A drag model for light balls
- Session report: pitch map and speeds per bowler

## Licence

MIT. Built by Akash AP.
