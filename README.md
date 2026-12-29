# Plumb — pocket LBW review for gully and turf cricket

**Film a delivery on your phone. Plumb tracks the ball, rebuilds its 3D flight with real physics, and tells you: pitching, impact, wickets, ball speed — OUT, NOT OUT or umpire's call.**

Runs entirely in your browser. No server, no GPU, no install, no video ever leaves your phone.

![Plumb review](docs/screenshot-review.png)

**Try it:** https://akaaash-17.github.io/plumb/ (open on your phone, then *Add to Home screen*)

---

## What it does

- **Tracks the ball** frame by frame by its colour, at full resolution.
- **Works out the camera** (where your phone stands, its angle and zoom) from five taps on the pitch.
- **Fits a 3D flight** with gravity and a bounce to every tracked point, then predicts where the ball was going after it hit the pad.
- **Applies the LBW law:** pitched outside leg, impact outside the line, hitting or missing, umpire's call.
- **Measures ball speed** in km/h.
- **Gives a confidence figure** by re-running the decision 120 times with small random errors.
- **Makes a shareable review video** with the tracked path, the predicted path and the decision.
- **Learns from you:** agree/disagree and a 5-tap tracking check build a record of how accurate it is in your real games.

## How accurate is it?

Measured on 500 simulated deliveries per frame rate with a known true answer (full details, the confusion matrices and the limitations in [docs/EVALUATION.md](docs/EVALUATION.md)):

| Recording | Clear decisions right | Wrong-way calls | Ball speed error (median) |
|---|---|---|---|
| 30 fps (normal video) | 87.7% | 11.0% | 4.2% |
| 60 fps | 92.2% | 4.3% | 1.8% |
| 120 fps (slow-mo) | 94.1% | 3.2% | 1.4% |
| 240 fps (slow-mo) | 94.2% | 3.3% | 1.1% |

- When Plumb says it's **at least 90% sure, it's right 97–98% of the time** (60 fps and above).
- It **almost never gives a batter out wrongly** (0.5–0.8% of true NOT OUTs). Its mistakes are mostly missed OUTs, so the benefit of the doubt goes to the batter.
- These are simulated results. Real-game accuracy is measured in the app from your feedback.

## Using it at the ground

1. **Set up the phone** behind the bowler's stumps on a tripod or clamp. Zoom so the batter's stumps look big, but keep the bowler's hand in the picture. **Don't move the phone while filming.**
2. **Film in slow motion** if your camera has it (biggest single accuracy gain), or tap *Record a delivery* in the app.
3. **Open the video** in Plumb, then:
   1. **Pick the delivery:** set Start just after release and End just after the ball hits the pad.
   2. **Mark the pitch:** tap the two edges of the batter's stumps at the ground, two points on the same lines nearer you (the bowler's stumps, or two markers at a distance you measured), and the top of the batter's stumps. A magnifier helps you place each point.
   3. **Tap the ball** and press *Track*.
   4. **Check the bounce and pad** markers and fix them with the sliders if needed.
4. **Watch the review**, save the video, and say whether you agree.

Set your **pitch length** (and the near-point distance) in Settings once.

## Run it on your laptop

Any modern browser. Download the code, then either:

- double-click `index.html` and use *Open a video*, or
- serve the folder: `python -m http.server 8000`, then open http://localhost:8000

The camera button needs `https://` or `localhost`, which is why the phone version lives on GitHub Pages.

## How it works

```
video frames ──► colour tracker ──► dots (x, y, time)
5 taps ─────────► camera fit (7 numbers) ─┐
dots + camera ──► 3D flight fit with gravity and a bounce ──► bounce spot, pad point, path to the stumps
                                                         └──► LBW rules ──► decision
everything ×120 with small random errors ──► confidence
```

Every step is explained in plain language, with the code to look at and things to try, in **[docs/LESSONS.md](docs/LESSONS.md)**.

## Tests and evaluation

```
node tests/test_core.js       # unit tests for the maths (under a second)
node tests/benchmark.js       # synthetic benchmark, both methods, 4 frame rates (~3 s)
node tests/calibration.js     # is the confidence figure honest? (~15 s)

pip install playwright        # optional: full app in headless Chrome
python3 tests/make_test_video.py 8 60 tests/videos/d8.webm
python3 tests/e2e_browser.py tests/videos/*.webm
```

The unit tests and the benchmark run automatically on every push (GitHub Actions).

## Project layout

```
index.html, css/, icons/      the app shell (installable, works offline)
js/plumb-core.js              tracking, geometry, camera, physics, LBW rules, confidence
js/plumb-sim.js               virtual camera + physics for testing against known answers
js/app.js                     screens, taps, video
js/review.js                  review graphics and video export
tests/                        unit tests, benchmark, calibration, browser test
docs/                         LESSONS.md, EVALUATION.md, results
```

## Limitations

A single phone is not a TV ball-tracking system. Plumb needs a still camera, a reasonably flat pitch and the right pitch length, and it judges the pad's distance from the stumps less precisely than anything else. Read the decision as a well-measured second opinion for friendly games, not official DRS. See [docs/EVALUATION.md](docs/EVALUATION.md#6-what-these-numbers-do-not-cover-limitations).

## Roadmap

- YOLO ball/stump detector trained in Colab, running in the browser
- Wide and no-ball checks
- Edge detection from the phone's microphone
- Better-calibrated confidence using real-game feedback
- Session report: pitch map and speeds per bowler

## Licence

MIT. Built by Akash AP.
