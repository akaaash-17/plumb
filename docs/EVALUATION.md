# How good is Plumb? (Evaluation)

An app that gives LBW decisions is only worth something if we can say **how often it is right**. This page explains how Plumb is measured, shows the results, and is honest about the gaps.

> **The short version.** Filmed at 60 fps or more, Plumb gets **94–96%** of clear decisions right and the ball speed within about **1–2%**. When it says it is at least 90% sure, it was right **100%** of the time in testing (60 fps and above). It also works on harder videos — TV views, a camera that pans and zooms, only the batter's stumps visible, slowed-down replays — at **91–95%**. Normal 30 fps video is noticeably worse: about 1 call in 13 goes the wrong way.

---

## 1. The problem: real clips have no answer key

To measure accuracy you need the true answer for each delivery (a *gold set*). For LBW, nobody knows for sure whether the ball *would have* hit the stumps: even TV ball-tracking is a prediction. So Plumb is measured in four different ways, each covering what the others cannot.

| Layer | What it measures | Where |
|---|---|---|
| **Synthetic benchmark** | Decision accuracy and speed error against a known truth, thousands of times | `tests/benchmark.js`, `tests/benchmark_modes.js` |
| **Calibration check** | Whether the confidence figure can be trusted | `tests/calibration.js` |
| **Browser tests** | The whole app (video decoding, seeking, tracking, camera-motion correction, fitting) on rendered videos, plus a tap-through of every screen | `tests/e2e_browser.py`, `tests/ui_flow.py` |
| **Real-world feedback** | Your agree/disagree votes and 5-tap tracking checks on real games | in the app: *Accuracy* |

## 2. The synthetic benchmark

`js/plumb-sim.js` is a small physics simulator with a virtual camera:

- **Cameras:** a phone 3 m behind the bowler's stumps at chest height, zoomed about 2×; or a TV end-on camera 60 m back and 6 m up with a long zoom.
- **Deliveries:** random speed (70–140 km/h), release point, bounce spot (2–8 m from the stumps), pad position, sideways movement off the pitch, and how much speed and bounce the ball keeps after pitching. Gravity is 9.81 m/s².
- **Truth:** pitching, impact, wickets and the decision, computed from the real 3D path with the same LBW rules the app uses.
- **Filming:** 30, 50, 60, 120 or 240 fps, with pixel noise, extra blur at 30 fps and 3% missed detections. Your **taps** get about 1.5 px of random error.

Plumb sees only what the app would see (tracked dots and taps), and its answer is compared with the truth.

```
node tests/benchmark.js          # phone camera, 4 frame rates, both methods (~3 s)
node tests/benchmark_modes.js    # TV views, stumps-only, slowed replays (~3 s)
```

### Results: phone camera, 500 deliveries per row

"Clear cases" have a true answer of OUT or NOT OUT. "Wrong-way calls" are the worst errors: a true OUT given NOT OUT, or the reverse.

| Method | Frame rate | Clear cases right | Wrong-way calls | Speed error (median / 90%) | Bounce spot error (median / 90%) |
|---|---|---|---|---|---|
| simple | 30 fps | 83.6% | 12.3% | 7.1% / 25.7% | 42 cm / 89 cm |
| simple | 60 fps | 91.1% | 3.2% | 3.3% / 7.2% | 25 cm / 59 cm |
| simple | 120 fps | 86.4% | 7.9% | 2.0% / 4.6% | 21 cm / 49 cm |
| simple | 240 fps | 90.5% | 4.0% | 1.6% / 4.1% | 20 cm / 48 cm |
| **physics** | 30 fps | **89.0%** | 7.8% | 4.5% / 11.7% | 14 cm / 36 cm |
| **physics** | 60 fps | **94.4%** | 1.7% | 2.1% / 4.7% | 12 cm / 29 cm |
| **physics** | 120 fps | **96.2%** | 0.8% | 1.5% / 3.4% | 11 cm / 27 cm |
| **physics** | 240 fps | **96.0%** | 0.7% | 1.1% / 2.8% | 11 cm / 27 cm |

**This is an A/B test.** "Simple" is the first version: it works in the picture only and has to *guess* how much speed the ball keeps after bouncing. "Physics" fits a real 3D camera and a gravity-correct flight (LESSONS.md §4–5). Physics wins at every frame rate and more than halves the bounce-spot error, so it is the default.

### Where the errors are: confusion matrices (physics method)

Rows are the truth, columns are Plumb's answer.

**60 fps**

| Truth ↓ / Plumb → | OUT | UMPIRE'S CALL | NOT OUT |
|---|---|---|---|
| OUT | 75 | 7 | 6 |
| UMPIRE'S CALL | 8 | 20 | 9 |
| NOT OUT | 2 | 11 | 362 |

**240 fps**

| Truth ↓ / Plumb → | OUT | UMPIRE'S CALL | NOT OUT |
|---|---|---|---|
| OUT | 86 | 6 | 0 |
| UMPIRE'S CALL | 10 | 32 | 6 |
| NOT OUT | 3 | 9 | 348 |

- **Plumb almost never gives a batter out wrongly:** 2 of 375 true NOT OUTs at 60 fps, 3 of 360 at 240 fps.
- **At 60 fps and above it rarely misses a real OUT** (6 of 88 at 60 fps, 0 of 92 at 240 fps). At **30 fps it misses many** (35 of 91): blurry, widely spaced dots make the pad's position uncertain, and Plumb then leans to NOT OUT — the benefit of the doubt goes to the batter.
- **Umpire's call is the hardest class**, as it should be: these balls are by definition within a ball's width of a line.

### Results: other kinds of video (300 deliveries each)

| Scenario | Clear cases right | Wrong-way calls | Speed error (median) |
|---|---|---|---|
| Phone, stumps + markers (12 m) | 95.4% | 1.1% | 2.2% |
| TV view, both stumps | 91.7% | 5.4% | 2.2% |
| Phone, batter's stumps only (camera position guessed) | 94.3% | 2.5% | 6.5% |
| TV view, batter's stumps only (camera position guessed) | 91.4% | 5.8% | 6.2% |
| TV replay slowed 4x, speed from the TV used | 93.1% | 4.7% | — (taken from TV) |

- **TV view:** a camera far away with a long zoom flattens depth, so it is harder than a phone just behind the bowler.
- **Batter's stumps only:** Plumb has to *guess* where the camera stands. The test deliberately gets that guess wrong by up to ±50% (phone) or ±40% (TV), as you would in real life. Decisions hold up well; the speed suffers most (6% error), because it depends directly on distances.
- **Slowed replay:** the video plays 4× slower than real time and Plumb is told only the speed shown on TV. It recovers the slow-motion factor from that and decides correctly 93% of the time.


### Sanity checks: false-alarm rate

`npm run bench:modes` also reports **false alarm**: the share of correctly set-up simulated deliveries where Plumb wrongly said "Check setup" (N = 300 each).

| Scenario | False alarm |
|---|---|
| Phone, stumps + markers | 0.0% |
| TV view, both stumps | 0.0% |
| Phone, batter's stumps only | 0.0% |
| TV view, batter's stumps only | 0.0% |
| TV replay slowed 4×, TV speed used | 1.3% |

On the real clip that produced −855 km/h, every wrong "bowler's stumps" placement we tried was caught: either before analysis (taps check) or after it (bounce off the pitch, impossible speed). See LESSONS 11b.

## 3. Is the confidence honest? (Calibration)

Plumb's confidence figure comes from re-running the decision 120 times with small random errors in the tracked dots, your taps and (in stumps-only mode) the guessed camera position (LESSONS.md §9). A confidence figure is only useful if it is **calibrated**: when it says "very sure", it should be right.

```
node tests/calibration.js        # ~15 s
```

| When Plumb said it was… | 30 fps | 60 fps | 240 fps |
|---|---|---|---|
| very sure (≥ 90%) | 96% right (165 balls) | 100% right (161 balls) | 100% right (169 balls) |
| fairly sure (60-90%) | 57% right (23 balls) | 67% right (27 balls) | 74% right (23 balls) |
| unsure (< 60%) | 42% right (12 balls) | 50% right (12 balls) | 38% right (8 balls) |

**Reading it:** "very sure" is trustworthy — 96–100% right — and covers about 80% of balls. The middle band ("fairly sure") is right 57–74% of the time, about what it claims. Below 60%, Plumb is close to guessing, and says so. **Practical rule: below 90% confidence, treat the review as umpire's call** (the result screen says this for you).

**How this was fixed — a lesson in hypotheses.** The first version was over-confident in the middle band (right only ~50% of the time). The first guess was that the re-runs assumed taps were more precise than a real finger; fixing that **barely changed anything**, so the guess was wrong. The real cause was found later, while debugging a real clip: the flight fit sometimes settled on a *physically impossible* answer (a ball bouncing back towards the bowler) and then every re-run settled there too, so they all "agreed". Adding physics rules to the fit (LESSONS.md §5) fixed both the accuracy and the calibration.

## 4. Browser tests

The benchmark tests the maths in Node. The browser tests check **the whole app in real Chrome**.

```
pip install playwright
python3 tests/make_test_video.py 9 60 tests/videos/d9.webm             # still camera
python3 tests/make_test_video.py 9 60 tests/videos/m9.webm --motion    # camera zooms 10% and pans
python3 tests/e2e_browser.py tests/videos/*.webm
python3 tests/ui_flow.py tests/videos/m9.webm                          # taps through every screen
```

Latest run (60 fps, "markers" setup, marked on the after-pad frame):

| Video | Camera | Truth | Plumb | Speed (Plumb / truth) | Confidence |
|---|---|---|---|---|---|
| d8 | still | OUT | OUT | 129 / 127 km/h | low (57%) |
| d9 | still | OUT | OUT | 133 / 131 km/h | 87% |
| d1 | still | NOT OUT | NOT OUT | 98 / 96 km/h | 100% |
| d2 | still | NOT OUT | NOT OUT | 101 / 99 km/h | 100% |
| d3 | still | UMPIRE'S CALL | UMPIRE'S CALL | 134 / 132 km/h | 95% |
| d12 | still | OUT | OUT | 128 / 126 km/h | low (55%) |
| m9 | **moving** | OUT | OUT | 133 / 131 km/h | 70% |
| m12 | **moving** | OUT | NOT OUT | 128 / 126 km/h | low (NOT OUT 48%, OUT 45%) |
| m2 | **moving** | NOT OUT | NOT OUT | 101 / 99 km/h | 100% |

8 of 9 match. Camera movement was detected on every moving video and on none of the still ones. The miss (m12) is a delivery that hits the pad only 4 cm inside the line: even filmed with a still camera (d12), Plumb rates it close (55%). With a moving camera it tips to a coin-flip — and the confidence shows that honestly.

## 4b. The quick flow: automatic ball search + two stump taps (v3)

`tests/e2e_quick.py` runs the whole quick flow in headless Chrome on a phone-sized screen, as a user would: choose the video → automatic search → two taps on the stumps → decision. For the synthetic videos the stump taps come from the simulator's true points (and the camera is "phone behind bowler"); the real clip uses taps read off the frame.

| Video | True answer | Plumb | Release frame found (true) | Speed (true) |
|---|---|---|---|---|
| d1, d2 (still, 60 fps) | NOT OUT | NOT OUT ×2 | 15, 15 (15) | 99, 99 km/h (96, 99) |
| d3 | UMPIRE'S CALL | UMPIRE'S CALL | 15 (15) | 136 (132) |
| d8, d9, d12 | OUT | OUT ×3 | 15 (15) | 130, 133, 123 (127, 131, 126) |
| m2, m9, m12 (camera pans + zooms) | NOT OUT, OUT, OUT | same ×3 | 15 (15) | 102, 134, 128 (99, 131, 126) |
| Real clip, ball 1 (60 fps YouTube copy) | NOT OUT (video caption: "Not out – missing") | NOT OUT | frame 50 | 67 km/h |
| Real clip, ball 1 (30 fps original) | NOT OUT | NOT OUT | frame 78 | 68 km/h |
| Real clip, ball 2 | unknown ("Looks close… out?") | NOT OUT, 80% → umpire's call | frame 282 | — |

**11 of 11 deliveries with a known answer correct; the release frame was found exactly on all 9 synthetic videos.** The two copies of the real clip (different frame rates, one with every frame repeated) give the same answer and speed within 1 km/h, a useful consistency check when there is no answer key.

What this does **not** show yet: how the search copes with many very different real videos (night games, white balls, side-on angles, people running across). The search lists every plausible track, with the most ball-like one first, so a wrong first pick costs one tap. But the honest measure will be the agree/disagree votes from real games (section 6).

## 5. A real clip

The clip that started this project: kids in a Delhi courtyard, plastic stumps, a red ball, a handheld phone that **zooms in about 11% and pans** during the delivery, and **no bowler's stumps in view**. Run through the full browser app in *batter's stumps only* mode, with motion correction:

- **Tracking:** within 1–4 px of an independent OpenCV track on every frame up to the pad.
- **Camera motion:** zoom 1.113 and shift (−108.4, −29.1) px between frames 195 and 225 — OpenCV's own estimate is 1.113 and (−108.9, −29.4).
- **Decision: NOT OUT, low confidence (78–90% across different guesses of camera position and pitch length) → umpire's call.** The pad was very close to the off-stump line. The original video's own caption was "Looks close… out?", and a manual review gave "very marginal".
- **The flight did not fit a clean gravity path** (the ball is a light tennis-type ball, slowed a lot by the air), so Plumb used its simpler method and **said so on screen**. Before this rule, the physics fit returned a wrong answer at 100% confidence — the most dangerous kind of error, now guarded against.

## 6. Real-world evaluation (your games)

The app collects two kinds of real feedback, stored only on your phone:

1. **Agree / Disagree** after each review → an agreement rate, split by confidence ("when Plumb was ≥ 90% sure, you agreed X% of the time"). The disagreements show where to improve.
2. **Tracking check (5 taps):** you tap the real ball in 5 random frames and Plumb measures how far its tracking was — a measured tracking error from a tiny gold set built by you.

*Accuracy* shows both; *Export my data* saves them as JSON.

## 7. What these numbers do not cover (limitations)

- **Synthetic is not real.** No shadows, no lookalike colours, no air drag, no swing. Real accuracy will be lower until measured on real clips (section 6).
- **Light balls** (tennis, plastic) slow down a lot in the air and don't follow a clean gravity path; Plumb then falls back to its simpler, less precise method.
- **Batter's-stumps-only** depends on a guess of where the camera stood; enter it as well as you can.
- **The batter can hide the ball.** If it disappears behind the batter before the pad, the impact point is less certain.
- **Camera-motion correction needs background texture** (ground, wall, crowd). A plain sky or a blank wall gives it little to hold on to.
- **TV slow-motion:** the speed shown on TV is the release speed; Plumb assumes its average over the flight is about 5% lower.
- **It is not official DRS.** Read it as a well-measured second opinion.

## 8. Bugs this evaluation caught

Each was found by a test or a measurement, not by reading the code (details in LESSONS.md §11):

1. The simulator's camera filmed upside down.
2. Bounces between frames were missed.
3. Curve fits on raw times were unstable and invented false impacts.
4. The release was out of shot, so speeds read 15% high.
5. Random seeds 1, 2, 3… gave near-identical "random" deliveries.
6. The test server could not seek inside videos, so every frame was frame 0.
7. The Settings form silently refused to save (a 0.1 cm step that 22.86 isn't a multiple of).
8. The back arrow never hid (a style rule overrode the hidden attribute).
9. Chaining frame-to-frame camera motion drifted by ~1 px per frame; matching every frame to one reference fixed it.
10. On pink paving, the tracker jumped from a red ball to the paving; adding colour *saturation* fixed it.
11. The flight fit could land on a ball bouncing back towards the bowler, at 100% confidence; physics rules and a fit-quality gate fixed it.
12. Chrome numbers video frames one step differently from ffmpeg in some files: our scripted test tapped where the ball *was*, not where it *is* — a test bug, not an app bug, but a reminder to check the test before blaming the code.
