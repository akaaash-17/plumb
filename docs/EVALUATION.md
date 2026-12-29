# How good is Plumb? (Evaluation)

An app that gives LBW decisions is only worth something if we can say **how often it is right**. This page explains how Plumb is measured, shows the results, and is honest about the gaps.

> **The short version.** Film in slow motion (60 fps or more) and Plumb gets about **92–94%** of clear decisions right, with ball speed within about **1–2%**. When it says it is at least 90% sure, it is right **96–98%** of the time. At normal 30 fps video it is noticeably worse: about 1 call in 9 goes the wrong way.

---

## 1. The problem: real clips have no answer key

To measure accuracy you need the true answer for each delivery (a *gold set*). For LBW, nobody knows for sure whether the ball *would have* hit the stumps: even TV ball-tracking is a prediction. So Plumb is measured in three different ways, each covering what the others cannot.

| Layer | What it measures | Where |
|---|---|---|
| **Synthetic benchmark** | Decision accuracy and speed error against a known truth, thousands of times | `tests/benchmark.js` |
| **Browser end-to-end test** | The whole app (real video decoding, seeking, tracking, fitting) on rendered videos | `tests/e2e_browser.py` |
| **Real-world feedback** | Your agree/disagree votes and 5-tap tracking checks on real games | in the app: *My reviews and accuracy* |

## 2. The synthetic benchmark

`js/plumb-sim.js` is a small physics simulator with a virtual camera:

- The **camera** stands 3 m behind the bowler's stumps, 1.5 m high, zoomed so the far stumps are about 28 px wide in a 1920×1080 frame (like a phone zoomed in about 2×).
- Each **delivery** gets random speed (70–140 km/h), release point, bounce spot (2–8 m from the stumps), pad position, sideways movement off the pitch, and how much speed and bounce it keeps after pitching. Gravity is 9.81 m/s².
- The **truth** (pitching, impact, wickets, decision) is computed from the real 3D path with the same LBW rules the app uses.
- The delivery is **filmed** at 30, 60, 120 or 240 fps, with pixel noise, extra blur at 30 fps and 3% missed detections.
- Your **five calibration taps** get about 1.5 px of random error, as a real finger would.

Then Plumb sees only what the app would see (the tracked dots and the taps), and we compare its answer with the truth. Run it yourself:

```
node tests/benchmark.js          # about 3 seconds
```

### Results (500 deliveries per row)

"Clear cases" are deliveries whose true answer is OUT or NOT OUT. "Wrong-way calls" are the worst errors: a true OUT given NOT OUT, or the other way round. Umpire's-call answers are not counted as wrong-way.

| Method | Frame rate | Clear cases right | Wrong-way calls | Speed error (median / 90%) | Bounce spot error (median / 90%) |
|---|---|---|---|---|---|
| simple | 30 fps | 83.6% | 12.3% | 7.1% / 25.7% | 42 cm / 89 cm |
| simple | 60 fps | 91.1% | 3.2% | 3.3% / 7.2% | 25 cm / 59 cm |
| simple | 120 fps | 86.4% | 7.9% | 2.0% / 4.6% | 21 cm / 49 cm |
| simple | 240 fps | 90.5% | 4.0% | 1.6% / 4.1% | 20 cm / 48 cm |
| **physics** | 30 fps | **87.7%** | 11.0% | 4.2% / 12.3% | 14 cm / 47 cm |
| **physics** | 60 fps | **92.2%** | 4.3% | 1.8% / 4.5% | 12 cm / 30 cm |
| **physics** | 120 fps | **94.1%** | 3.2% | 1.4% / 3.4% | 12 cm / 28 cm |
| **physics** | 240 fps | **94.2%** | 3.3% | 1.1% / 2.7% | 11 cm / 27 cm |

**This is an A/B test.** "Simple" is the first version: it works in the picture only and has to *guess* how much speed the ball keeps after bouncing. "Physics" fits a real 3D camera and a gravity-correct flight (see LESSONS.md §4–5). Physics wins on decisions at every frame rate and halves the bounce-spot error, so it is the default; the app falls back to simple only when the camera fit fails (about 1% of balls at 60 fps and above).

### Where the errors are: confusion matrices

Rows are the truth, columns are Plumb's answer.

**60 fps**

| Truth ↓ / Plumb → | OUT | UMPIRE'S CALL | NOT OUT |
|---|---|---|---|
| OUT | 64 | 6 | 18 |
| UMPIRE'S CALL | 6 | 16 | 15 |
| NOT OUT | 2 | 10 | 363 |

**240 fps**

| Truth ↓ / Plumb → | OUT | UMPIRE'S CALL | NOT OUT |
|---|---|---|---|
| OUT | 75 | 5 | 12 |
| UMPIRE'S CALL | 7 | 26 | 15 |
| NOT OUT | 3 | 6 | 351 |

What this shows:

- **Plumb almost never gives a batter out wrongly.** Of 375 true NOT OUTs at 60 fps, only 2 were given OUT (0.5%).
- **It misses some real OUTs.** At 60 fps, 18 of 88 true OUTs were given NOT OUT; at 240 fps, 12 of 92. The usual cause is the pad being judged slightly outside the line, or the predicted path clipping instead of hitting. In cricket terms: the benefit of the doubt goes to the batter.
- **Umpire's call is the hardest class**, as it should be: these balls are by definition within a ball's width of the line.

## 3. Is the confidence honest? (Calibration)

Plumb shows a confidence figure: it re-runs the decision 120 times with small random errors in the tracked dots and your taps, and reports how often the answer stays the same (LESSONS.md §8). A confidence figure is only useful if it is **calibrated**: when it says "very sure", it should usually be right.

```
node tests/calibration.js        # about 15 seconds
```

| When Plumb said it was… | 30 fps | 60 fps | 240 fps |
|---|---|---|---|
| very sure (≥ 90%) | 91% right (163 balls) | 98% right (158 balls) | 97% right (163 balls) |
| fairly sure (60–90%) | 73% right (22 balls) | 53% right (34 balls) | 56% right (27 balls) |
| unsure (< 60%) | 20% right (15 balls) | 50% right (8 balls) | 30% right (10 balls) |

**Reading it:** "very sure" really means very sure (97–98% at 60 fps and above), and that covers about 80% of balls. Below 90%, Plumb is right only about half the time, so the confidence is *over-confident* in the middle range. **Practical rule: if confidence is below 90%, treat the review as umpire's call.**

**A hypothesis that didn't pan out.** The first guess was that the re-runs assumed taps were more precise than a real finger. Setting the assumed tap error to the true 1.5 px barely changed the table above. So the over-confidence comes from something the re-runs don't vary yet. The next suspect is the ball's sideways movement off the pitch (seam or spin), which the simulator includes but the confidence runs don't. Making the middle range honest is on the roadmap.

## 4. The browser end-to-end test

The benchmark tests the maths in Node. The end-to-end test checks the **whole app in a real browser** (headless Chrome): reading the video, detecting the frame rate, seeking frame by frame, colour tracking on real pixels, the camera fit, the flight fit, the confidence and the review graphics.

```
pip install playwright
python3 tests/make_test_video.py 8 60 tests/videos/d8.webm     # renders a synthetic delivery as a real video
python3 tests/e2e_browser.py tests/videos/*.webm
```

Latest run (60 fps videos):

| Video | Truth | Plumb | Speed (Plumb / truth) | Confidence |
|---|---|---|---|---|
| d8 | OUT | OUT | 129.5 / 127.4 km/h | low (OUT 37%) |
| d9 | OUT | OUT | 132.5 / 130.9 km/h | OUT 87% |
| d1 | NOT OUT | NOT OUT | 97.9 / 96.2 km/h | NOT OUT 100% |
| d2 | NOT OUT | NOT OUT | 100.8 / 98.7 km/h | NOT OUT 100% |
| d3 | UMPIRE'S CALL | UMPIRE'S CALL | 134.2 / 132.3 km/h | UMPIRE'S CALL 93% |

5 of 5 decisions match. Note d8: right answer, low confidence, which is exactly the situation the calibration table warns about.

## 5. Real-world evaluation (your games)

Synthetic tests can't capture everything about real turf: shadows, a ball that looks like someone's shirt, a shaky friend holding the phone. So the app collects two kinds of real feedback, stored only on your phone:

1. **Agree / Disagree** after each review. Over many reviews this gives an *agreement rate*, split by confidence ("when Plumb was ≥ 90% sure, you agreed X% of the time"). This is the human-feedback loop: the cases where you disagree are the ones to study and improve.
2. **Tracking check (5 taps):** you tap the real ball in 5 random frames and Plumb measures how far its tracking was from your tap. That gives a real, measured tracking error in pixels and in ball widths: a tiny gold set built by you.

*My reviews and accuracy* shows both; *Export my data* saves them as JSON so you can analyse them (or add them to this page).

## 6. What these numbers do not cover (limitations)

- **Synthetic is not real.** The simulator has no shadows, no lookalike colours, no wind and no swing in the air. Real accuracy will be lower until it is measured on real clips (section 5).
- **The camera must not move.** Plumb assumes a fixed phone. Panning or zooming during the delivery breaks the geometry.
- **The batter can hide the ball.** If the ball is hidden behind the batter before it reaches the pad, the impact point is less certain.
- **The pitch must be roughly flat**, and your pitch length and near-point distance must be right: 1 m wrong in 20 m makes the speed about 5% wrong.
- **One camera judges depth poorly.** The physics fit recovers depth from gravity, but how far the pad is from the stumps is still the least certain number in the whole review.
- **It is not official DRS.** Treat it as a well-measured second opinion for friendly games.

## 7. Bugs this evaluation caught

Every one of these was found by the benchmark or the browser test, not by looking at the code (details in LESSONS.md §10):

1. The simulator's camera filmed upside down (a sign error); every early result was nonsense.
2. The bounce often happens *between* two frames; the first rule needed a rise on the very next frame and missed it.
3. Curve fitting on raw times like 0.81, 0.82 s was numerically unstable and invented false "impacts".
4. The release was out of shot, so the clock started late and speeds read 15% high.
5. The random-number seeds 1, 2, 3… gave nearly identical deliveries, so tests looked more varied than they were.
6. In the browser, the test server could not seek inside video files, so every frame was frame 0.
