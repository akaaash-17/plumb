# Learning with Plumb

Plumb is small enough to read in an evening, but it touches real computer vision, geometry, physics, optimisation, uncertainty and evaluation. This guide walks through each idea in plain language, points to the code that does it, and gives you something to try.

You don't need a maths background. Where a formula appears, the sentence before it says what it means.

**Map of the code**

| File | What it does |
|---|---|
| `js/plumb-core.js` | All the thinking: tracking, geometry, camera, physics, LBW rules, confidence |
| `js/plumb-sim.js` | A virtual camera and physics, used to test Plumb against known answers |
| `js/app.js` | Screens, taps, video handling |
| `js/review.js` | The review graphics and video export |
| `tests/` | Unit tests, the benchmark, the calibration check, the browser test |

---

## 1. Finding the ball: colour tracking

**The idea.** A cricket ball is a strongly coloured blob. If you know its colour, you can find it in the next frame by keeping only pixels of that colour.

**How Plumb does it** (`ColorTracker` in `plumb-core.js`):

1. **You tap the ball once.** Plumb reads the colour of the 7×7 pixels around your tap and takes the middle value (the *median*, which ignores a few odd pixels).
2. **Colour without brightness.** A red ball in shade is darker but still red. So Plumb compares *proportions* of red, green and blue (`chroma()`): red 200, green 30, blue 30 and red 100, green 15, blue 15 have the same proportions, so they count as the same colour.
3. **Look only where the ball should be.** From the last few positions Plumb predicts the next one by fitting a gentle curve (a parabola) and extending it. It searches only a small window around that prediction. This is faster, and it avoids being fooled by a red shirt elsewhere in the frame.
4. **Group pixels into blobs.** Matching pixels that touch each other are grouped (*connected components*). Each blob gets a centre and a size.
5. **Pick the best blob:** closest to the prediction and closest to the expected size. A blob far bigger than a ball is ignored.
6. **Lost the ball?** The window grows and Plumb tries the next frame. After 6 misses in a row it stops.

**Why full resolution matters.** A ball 20 m away is only 8–10 pixels wide on a phone video. Shrinking the frame to save time would make it 3 pixels, which is useless. Plumb keeps full resolution but reads only the small window (`getRegion`), which keeps it fast.

**Try it:** `node tests/test_core.js` runs a tracker test on a made-up moving red dot. Change the dot's colour in the test to grey and see it fail.

**Where this breaks:** a ball the same colour as the background, a pink ball on pink paving, heavy motion blur at 30 fps. A trained detector (YOLO) is the next step (see §11).

## 2. Time: frames and frame rates

A video is a stack of photos (*frames*). At 30 frames per second (fps) there is 1/30 s ≈ 33 ms between photos. A 120 km/h ball moves **1.1 m** in that time, so you never see the exact moment of the bounce or the hit; it happens between photos. At 240 fps the gap is 14 cm.

Everything in Plumb works in **seconds, not frame numbers**, so the same code works at any frame rate. Plumb reads the frame rate by playing the video for a moment and looking at the time stamp of each frame (`detectFps` in `app.js`).

**Slow-motion files:** some phones save slow motion as a normal video that *plays* slowly. Then 1 second of video is only 1/8 s of real time. The "Video speed" setting fixes that; if it's wrong, the ball speed is wrong by the same factor.

## 3. Perspective: turning pixels into metres

**The problem.** In a photo the pitch looks like a trapezium: parallel lines meet in the distance, and a metre near the camera covers more pixels than a metre near the batter.

**The tool: a homography.** For anything lying on a flat surface (the pitch), there is a 3×3 table of numbers (a *homography*) that converts a pixel position into a ground position in metres, and back. Four points whose real positions you know are enough to work it out. That's why you tap four points: the two edges of the batter's stumps at the ground (known: 22.86 cm apart, at distance 0) and two points on the same lines nearer the camera (known distance, e.g. the bowler's stumps at 20.12 m).

Code: `homography()`, `applyH()`, `makeCalibration()`.

**Its limit:** a homography only works for points *on the ground*. The ball is in the air most of the time. For the bounce it's perfect (the ball touches the ground), but for the impact and the predicted path we need more…

## 4. The camera: seven numbers that explain the picture

**The idea.** A camera is basically a pinhole: every point in the world sends a straight ray through the lens onto the sensor. If we knew exactly where the phone is, where it points and how zoomed it is, we could compute where *any* 3D point (including a ball in the air) appears in the picture.

Seven numbers describe this *pinhole camera* (`cameraFromParams()`):

- the zoom (focal length, in pixels),
- the position: sideways, distance back, height (in metres),
- the direction: left/right (yaw), up/down (pitch) and tilt (roll).

**Finding them: fitting.** We know where 5 real points are (the four ground taps plus the top of the stumps) and where you tapped them. Plumb starts with a guess for the seven numbers and nudges them until the camera's predicted positions land on your taps. This is called **least-squares fitting**, and the algorithm is **Levenberg–Marquardt** (`lm()`). It's the same family of methods used to fit lines through data, calibrate cameras, and train many machine-learning models.

How it works, in one paragraph: compute the errors (predicted minus tapped, for every point); work out how each error changes if you change each number slightly (the *Jacobian*); solve for the change that would make the errors smallest; take that step if it helps, take a smaller, safer step if it doesn't; repeat until nothing improves.

The fit quality (`cam.rms`, in pixels) tells you whether your taps were consistent. Under 1–2 px is good.

**Try it:** in Node, `require('./js/plumb-core.js')` and run the "camera fit" unit test with taps you move by 5 pixels; watch the recovered height change.

## 5. Physics: why gravity gives you depth

**The hardest problem.** From one camera you see where the ball is left-right and up-down, but not how far away it is. A ball 1 m closer and slightly lower can look exactly the same.

**The trick.** We know something exact about the ball: after it leaves the hand, gravity pulls it down at 9.81 m/s², no more and no less. Its path is a **parabola** before the bounce and a new parabola after it. So Plumb fits not separate dots, but **one physically possible 3D flight** (`fitFlight()`), with nine unknowns:

- where it bounced (2 numbers) and when (1),
- its velocity before the bounce (3) and after (3).

For any guess, the camera from §4 tells us where each position would appear in each frame. Levenberg–Marquardt adjusts the nine numbers until the predicted dots sit on the tracked dots. Because the drop due to gravity over a known time is a known number of metres, the fit can tell how far away the ball must be for that drop to look the size it does in pixels. **Known physics fills in what one camera can't see.**

**Did it help? Measure it.** The benchmark compares the old picture-only method with the physics method (an A/B test): decisions went from 88–91% to 92–94% right, and the bounce-spot error halved (EVALUATION.md §2).

## 6. Finding the bounce and the pad

`detectEvents()`:

- **Bounce.** Filmed from behind the bowler, the ball moves *down* the screen as it drops and *up* the screen after it bounces. So the bounce is the lowest point on screen. Plumb looks for a point that is the lowest within about 1/30 s on either side, and clearly lower than its neighbours. (The first version needed a rise on the *very next* frame and missed bounces that happened between frames. The benchmark caught it.)
- **Pad.** After the bounce, the path is a smooth curve until the pad knocks the ball off course. Plumb fits a curve to the points so far and checks whether the next point is far off it. Two odd points in a row means the pad (one odd point is just noise).
- **Refined by physics.** After the flight fit, Plumb extends the impact while dots still sit on the flight, and drops end dots that don't (`physicsModel()`).

You can always correct both with the sliders: a human check where the automatic one is weakest.

## 7. Ball speed

Speed = distance ÷ time. Plumb uses the distance from the bowler's popping crease (pitch length − 1.22 m) to the fitted bounce spot, and the time from the release frame to the bounce.

Why not just read the speed off the fitted flight? We tried. One camera judges distance along its own line of sight poorly, so the fitted forward speed is noisier (3.7% median error) than distance ÷ time (1.1% at 240 fps). **Use the measurement you trust most for each number.**

It's an *average* speed from release to bounce. TV speed guns show release speed, which is usually a little higher.

## 8. The LBW rules as code

`decide()` applies the law in order:

1. **Pitched outside leg stump** → not out.
2. **Hit the pad outside the line of the stumps** → not out. Outside *off* only counts if the batter played a shot.
3. **Ball missing the stumps** → not out.
4. **Anything within a ball's width of a line** → umpire's call.
5. Otherwise → **out**.

"Outside" uses the ball's *centre*, like TV reviews: a ball counts as in line if its centre is inside. For the stumps, at least half the ball must be inside the stump area to be "hitting" (`circleRectOverlap()`).

Off and leg depend on the batter: from behind the bowler, a right-hander's off side is on the left of the screen. The setting swaps it for a left-hander.

## 9. Uncertainty: the confidence figure

Every measurement is a little wrong: the tracked dots by a pixel or two, your taps by a few pixels. Instead of pretending they're exact, Plumb **shakes them**: 120 times it adds small random errors, refits the camera and the flight, and re-decides (`confidence()`). If the decision stays OUT in 110 of 120 runs, the confidence is 92%.

This is a **Monte Carlo** method (named after the casino: it uses randomness). It's the honest way to answer "how sure are you?" when the maths is too tangled to work out on paper.

A confidence figure must itself be tested. That's **calibration** (next section).

## 10. Evaluation: how we know any of this works

This is the most important lesson in the project, and the most important skill in applied AI: **a model is only as good as how you measured it.** EVALUATION.md has the full results; here are the ideas.

- **Gold set:** examples where you know the right answer. For LBW there's no real-world gold set, so Plumb has a **simulator** (`plumb-sim.js`) that creates deliveries with a known truth, and an in-app **tracking check** where you mark the real ball yourself.
- **Choose metrics that match the cost of errors.** Plain accuracy hides the dangerous mistakes. Plumb reports *wrong-way calls* separately (OUT given NOT OUT and the reverse), and shows a **confusion matrix** so you can see which kind of mistake it makes. Result: it almost never gives a batter out wrongly, but misses some real OUTs.
- **A/B testing:** when you change the method, run both on the same test set and compare. The physics method replaced the simple one because the numbers said so.
- **Break results down.** Results by frame rate showed the single most useful advice for users: film in slow motion.
- **Calibration:** group predictions by confidence and check accuracy in each group. Plumb's "very sure" is trustworthy (97–98% right); its middle range is over-confident. We guessed the cause (tap error set too small), fixed it, re-measured, and it barely helped: the guess was wrong. That's written down too. Testing a hypothesis and recording a negative result is real evaluation work.
- **Test the whole system, not just the maths.** The browser test renders synthetic deliveries into real video files and runs the full app in Chrome. It found a bug the maths tests could never find: the test server couldn't seek inside videos, so every frame was frame 0.
- **Human feedback closes the loop.** On real games, your agree/disagree votes and tracking checks are the measurement. The disagreements are the training data for the next version.

**Bugs found by evaluating, not by reading code:**

1. The simulator's camera filmed upside down. Lesson: test your *test tools* too.
2. Bounces between frames were missed. Lesson: judge over time, not frame counts.
3. Curve fits on raw times (0.81, 0.82 s) were unstable. Lesson: centre your data before fitting.
4. The release was out of shot, so speeds read 15% high. Lesson: that became an instruction to users.
5. Seeds 1, 2, 3 gave near-identical "random" deliveries. Lesson: check your randomness.
6. Video seeking failed under the test server. Lesson: test the real pipeline end to end.

## 11. Where to take it next

- **A trained detector (YOLO)** for the ball, stumps and crease, trained in Colab on public cricket datasets plus your own labelled frames, then run in the browser with ONNX Runtime Web. Measure it against the colour tracker with the tracking check.
- **Wide and no-ball checks:** ball line against a wide marker, and the front foot against the crease.
- **Edge detection:** a sound spike from the phone's microphone, lined up with the frames.
- **Better-calibrated confidence:** tune the error sizes in §9 so "70% sure" really means right 70% of the time, using real clips with your votes.
- **A session report:** pitch map and speeds for each bowler across a game.
