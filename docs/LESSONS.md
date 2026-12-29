# Learning with Plumb

Plumb is small enough to read in an evening, but it touches real computer vision, geometry, physics, optimisation, uncertainty and evaluation. This guide walks through each idea in plain language, points to the code that does it, and gives you something to try.

You don't need a maths background. Where a formula appears, the sentence before it says what it means.

**Map of the code**

| File | What it does |
|---|---|
| `js/plumb-core.js` | All the thinking: tracking, camera-motion correction, geometry, camera, physics, LBW rules, confidence |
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

**Saturation: the fix for pink paving.** On a real clip, the tracker followed a red ball perfectly until it crossed pink paving, then jumped away. Red and pink have similar *proportions* of red, green and blue, but red is **deep** and pink is **washed out**. That depth is called *saturation*: (brightest channel − darkest channel) ÷ brightest channel. A ball is about 0.85; pink paving about 0.3. Plumb now also requires pixels to be at least about half as saturated as the ball you tapped (`sat()`).

**Where this still breaks:** a ball the same deep colour as something nearby (a red shirt), a white ball against white, heavy motion blur at 30 fps. A trained detector (YOLO) is the next step (see §12).

## 2. Time: frames and frame rates

A video is a stack of photos (*frames*). At 30 frames per second (fps) there is 1/30 s ≈ 33 ms between photos. A 120 km/h ball moves **1.1 m** in that time, so you never see the exact moment of the bounce or the hit; it happens between photos. At 240 fps the gap is 14 cm.

Everything in Plumb works in **seconds, not frame numbers**, so the same code works at any frame rate. Plumb reads the frame rate by playing the video for a moment and looking at the time stamp of each frame (`detectFps` in `app.js`).

**Slow-motion files:** some phones save slow motion as a normal video that *plays* slowly. Then 1 second of video is only 1/8 s of real time. The "Video speed" setting fixes that; if it's wrong, the ball speed is wrong by the same factor.

## 3. Perspective: turning pixels into metres

**The problem.** In a photo the pitch looks like a trapezium: parallel lines meet in the distance, and a metre near the camera covers more pixels than a metre near the batter.

**The tool: a homography.** For anything lying on a flat surface (the pitch), there is a 3×3 table of numbers (a *homography*) that converts a pixel position into a ground position in metres, and back. Four points whose real positions you know are enough to work it out. That's why you tap four points: the two edges of the batter's stumps at the ground (known: 22.86 cm apart, at distance 0) and two points on the same lines nearer the camera (known distance, e.g. the bowler's stumps at 20.12 m).

Code: `homography()`, `applyH()`, `makeCalibration()`.

**Its limit:** a homography only works for points *on the ground*. The ball is in the air most of the time. For the bounce it's perfect (the ball touches the ground), but for the impact and the predicted path we need more…

### 3b. Three setup modes: using what the video shows

Different videos show different things, so Plumb has three ways to set up (`makeCalibration()`):

| Mode | You tap | Known distances | When to use |
|---|---|---|---|
| **Both stumps** | both edges of both sets of stumps + top of the batter's stumps | pitch length | TV view, or a phone far enough back |
| **Stumps + markers** | batter's stumps + two markers + top | the markers' measured distance | your turf, phone close behind the bowler |
| **Batter's stumps only** | batter's stumps + top (3 taps) | none — the camera's position is **guessed** | almost any clip |

With only three taps, the camera can't be fully worked out (fewer equations than unknowns). So Plumb fixes the camera's position from your guess ("phone 3 m behind the bowler", "TV camera 60 m back") and fits only its zoom and direction. A guess adds uncertainty, so the confidence re-runs also vary the guess by ±50%, and the confidence drops honestly. **Making an assumption is fine; hiding it isn't.**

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

**Rule out the impossible.** One camera sees "moving away and rising" and "moving closer and rising" almost the same. On a real clip, the fit found a ball that bounced back towards the bowler — and because every confidence re-run started from that answer, they all "agreed", giving a wrong answer at 100% confidence. Three fixes (`physicsPenalty()`, `fitFlight()`):

1. **Physics rules as extra errors:** the ball must travel towards the batter before and after the bounce, can't speed up off the pitch, keeps at least 40% of its pace, and goes up after bouncing. Breaking a rule adds a large error, so the fit avoids it.
2. **Several starting guesses:** the fit starts from three different ideas of how much pace the ball keeps, and keeps the best. Optimisers find the nearest valley, not necessarily the deepest.
3. **A quality gate:** if the flight still doesn't fit the dots well (error above 2.5, against 0.5–1.5 for clean deliveries), Plumb doesn't trust it, uses the simpler method, and says so. A light tennis ball slowed by the air is the usual reason.

These changes raised accuracy at every frame rate *and* fixed the over-confidence (EVALUATION.md §3): a nice example of one root cause behind two symptoms.

**Did it help? Measure it.** The benchmark compares the old picture-only method with the physics method (an A/B test): decisions went from 84–91% to 89–96% right, and the bounce-spot error more than halved (EVALUATION.md §2).

## 6. Finding the bounce and the pad

`detectEvents()`:

- **Bounce.** Filmed from behind the bowler, the ball moves *down* the screen as it drops and *up* the screen after it bounces. So the bounce is the lowest point on screen. Plumb looks for a point that is the lowest within about 1/30 s on either side, and clearly lower than its neighbours. (The first version needed a rise on the *very next* frame and missed bounces that happened between frames. The benchmark caught it.)
- **Pad.** After the bounce, the path is a smooth curve until the pad knocks the ball off course. Plumb fits a curve to the points so far and checks whether the next point is far off it. Two odd points in a row means the pad (one odd point is just noise).
- **Refined by physics.** After the flight fit, Plumb extends the impact while dots still sit on the flight, and drops end dots that don't (`physicsModel()`).

You can always correct both with the sliders: a human check where the automatic one is weakest.

## 6b. When the camera moves: undoing pans and zooms

TV cameras and handheld phones move during a delivery. Your original clip zooms in 11% and pans about 100 pixels in one second. Ignore that, and the ball's path is bent by the camera, not by the ball.

**The idea:** the ground and walls don't move, so any movement of the *background* is the camera. Plumb measures it and undoes it (`MotionTracker` in `plumb-core.js`):

1. **Pick good patches.** In the reference frame, find small squares of background with strong edges in two directions (corners, paving joints, wall marks). A corner can be found again exactly; a plain wall or a straight line can't. This is the *Shi–Tomasi corner score*.
2. **Find each patch in the new frame** by sliding it around and comparing pixels (*block matching*), ignoring overall brightness changes. First at half size (fast), then at full size around the answer (precise), then to a fraction of a pixel by fitting a curve through the best matches.
3. **Vote with RANSAC.** Some patches sit on moving players. *RANSAC* ("random sample consensus") repeatedly takes two random matches, works out the camera movement they imply, and counts how many other matches agree. The movement with the most agreement wins; the rest are ignored as outliers.
4. **Zoom, rotate, shift.** The movement is a *similarity*: x′ = a·x − b·y + tx, y′ = b·x + a·y + ty. Four numbers, fitted to all the agreeing matches.

**Chaining vs. a fixed reference — measured.** The first version measured the movement between neighbouring frames and added them up. Each step was only ~1 px off, but over 27 frames that grew to 17–30 px: as big as the ball. Matching **every frame directly against one reference frame** (using the previous answer only as a starting guess, and stretching each patch by the current zoom) brought the error on a still object down to about **1 px**, and the result matched OpenCV's (zoom 1.113 and shift −108.4, −29.1 against OpenCV's 1.113 and −108.9, −29.4). **Errors that add up are worse than errors that don't, even if each is small.**

The app checks automatically whether the camera moved (Auto), and every ball position is mapped into the frame you marked the pitch on.

## 6c. Finding the ball by itself (no tapping)

Version 3 asks you for almost nothing: choose a video, tap the bottom and top of the stumps, done. The hard part is finding the ball without being told where it is. It uses no machine-learning model and no GPU, just four classic computer-vision ideas, each one simple:

**1. Throw away repeated frames.** Many edited videos show each frame twice (30 fps saved as 60). A repeat changes almost no pixels, so Plumb counts the pixels that changed clearly and skips frames with fewer than five.

**2. Three-frame differencing.** A pixel is "moving" in frame *k* if it differs from **both** frame *k−1* and frame *k+1*. Comparing with only one neighbour would also light up the spot the ball just left. Before comparing, the frames are lined up using the camera-motion estimate (section 6b), so a shaky or zooming phone doesn't make the whole background look like it is moving.

**3. Candidates.** Moving pixels are grouped into blobs. The ball is a *small, roughly round* blob, so big or long blobs (arms, legs, shadows, edges) are dropped. In a typical clip that still leaves 50–90 candidates per frame. Most are junk, and that's fine.

**4. Linking, then scoring.** A *seed* is three candidates in three frames that move at a steady speed (a flying ball does; random flicker doesn't). Each seed is grown forwards and backwards: the next position must continue the motion, and the up/down direction may flip once, at the bounce. Velocities are measured per **video frame number**, not per list position, because frames can be missing.

Then each track gets a score from simple facts about a delivery filmed from behind the bowler:
- **Long and smooth**: many points close to a smooth curve. The median is used, so the one sharp corner at the bounce doesn't count against it.
- **Travels far** across the picture.
- **Drops first**: the ball is let go above the pitch, so it first moves *down* the screen.
- **Shrinks**: it flies *away* from the camera, so its blobs get smaller (the median size of the first half is compared with the second half). This one clue removed most of the wrong tracks: the ball rolling back towards the camera after the pad, people walking, captions sliding across the screen.

The first frame of the best track is the release and the last is near the pad: exactly what you used to mark by hand. The precise full-resolution tracker then follows the ball, **guided** by this path (it only looks near it, and falls back to it when it sees nothing), and carries on alone to the pad.

**Lessons from building it (each found by testing, not by thinking):**
- *Greedy linking fails.* The first version joined each blob to its nearest neighbour in the next frame, and the ball track was hijacked by junk within two frames. Requiring three frames of steady speed before trusting a track fixed it.
- *"Most points" is the wrong score.* The longest track in the YouTube clip was the ball rolling back after the pad. Adding the "shrinks" and "drops first" clues put the real deliveries on top.
- *Jumping to every frame is slow.* The browser re-decodes from the last keyframe on every jump: about 3.5 minutes for an 8-second clip. Reading frames while the video plays (slowed down so no frame is skipped) cut the whole review to well under a minute.
- *Test what the user will run, in the browser.* Node and Chrome shrink frames differently, and Chrome skipped frames while playing. Each showed up only in the headless-Chrome test (`tests/e2e_quick.py`).
- *Colour-based "one-tap stumps" was not reliable enough.* Stumps are thin, often washed out, and partly hidden by the batter, so the colour region leaked into the paving or stopped too early. Two taps (bottom and top) are almost as quick and always work, so a predictable two-tap step won over a clever one-tap one.

## 6d. When the test itself is wrong

Version 3 passed its tests, then failed on the first real try. Four lessons:

- **A right answer can come from wrong measurements.** The test marked the glove as the top of the stumps. The verdict matched the caption, so it was counted as a pass, although the pad hit was 8 m in front of the batter. Check the numbers in between, not only the final answer.
- **A second measurement catches mistakes.** The ball's real size is known, so its size next to the stumps shows whether the stumps were marked too short. Plumb now warns about this.
- **Gravity is a clock.** Everything falls at 9.81 m/s². If the ball falls too gently, the video is slowed down. Plumb tries several speed-ups and keeps the one that fits.
- **Captions never move.** Comparing frames far apart, the camera check locked on to burned-in captions and reported "no movement" during a zoom. Small steps fixed it.

## 7. Ball speed

Speed = distance ÷ time. Plumb uses the distance from the bowler's popping crease (pitch length − 1.22 m) to the fitted bounce spot, and the time from the release frame to the bounce.

Why not just read the speed off the fitted flight? We tried. One camera judges distance along its own line of sight poorly, so the fitted forward speed is noisier (3.7% median error) than distance ÷ time (1.1% at 240 fps). **Use the measurement you trust most for each number.**

It's an *average* speed from release to bounce. TV speed guns show release speed, which is usually a little higher.

**TV slow-motion replays.** A replay slowed 4× makes every time 4× too long, so the speed reads 4× too low, and gravity looks 16× too weak, which breaks the flight fit. If you type in the speed the TV showed, Plumb stretches time until its own measured speed matches (`analyseWithKnownSpeed()`), then decides. One known number fixes the whole time scale. In tests, a 4× replay was then judged right 93% of the time.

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
- **Calibration:** group predictions by confidence and check accuracy in each group. Plumb's middle range was over-confident at first. We guessed the cause (tap error set too small), fixed it, re-measured, and it barely helped: the guess was wrong, and that was written down. The real cause turned up later (§5, the impossible-bounce fit); fixing it made "very sure" 96–100% right and the middle range honest. Testing a hypothesis, recording a negative result and following the evidence is real evaluation work.
- **Test the whole system, not just the maths.** The browser tests render synthetic deliveries (including a camera that pans and zooms) into real video files, run the full app in Chrome, and tap through every screen like a user. They found bugs the maths tests could never find (§11).
- **Test on real data too.** Your original clip found three problems no synthetic test did: pink paving, an impossible-bounce fit, and a light ball that doesn't follow a gravity curve.
- **Human feedback closes the loop.** On real games, your agree/disagree votes and tracking checks are the measurement. The disagreements are the training data for the next version.

## 11. Bugs found by evaluating, not by reading code

1. **The simulator's camera filmed upside down.** Lesson: test your test tools too.
2. **Bounces between frames were missed.** Lesson: judge over time, not frame counts.
3. **Curve fits on raw times (0.81, 0.82 s) were unstable.** Lesson: centre your data before fitting.
4. **The release was out of shot, so speeds read 15% high.** Lesson: it became an instruction to users.
5. **Seeds 1, 2, 3 gave near-identical "random" deliveries.** Lesson: check your randomness.
6. **Video seeking failed under the test server.** Lesson: test the real pipeline end to end.
7. **The Settings form silently refused to save.** A box that only accepted steps of 0.1 cm didn't accept 22.86. Found by tapping through the screens like a user.
8. **The back arrow never hid.** A style rule beat the browser's "hidden" rule. Found the same way.
9. **Camera-motion drift.** Small per-frame errors added up to a ball's width. Lesson: avoid chains of estimates; measure against a fixed reference.
10. **The tracker jumped to pink paving.** Lesson: when two things look alike in one measure (colour proportions), find a measure that separates them (saturation).
11. **A confidently wrong answer.** The flight fit found an impossible bounce, and all the confidence re-runs agreed with it. Lesson: confidence built on a broken model is worthless; guard the model first.
12. **A test that tapped the wrong spot.** Chrome numbered this video's frames one step differently from ffmpeg, so the scripted test tapped where the ball *had been*. Lesson: when a test fails, check the test before blaming the code.

## 11b. The −855 km/h review: confidence is not correctness

A real test on a YouTube clip came back **NOT OUT, −855 km/h, confidence 100%**. Three things went wrong, and each taught something.

**1. The wrong setup mode.** The clip was filmed from behind the bowler, and there are no bowler's stumps in the picture, but the review used *Both stumps*. Points 3–4 had to be tapped on something else, and Plumb treated them as stumps 20.12 m from the batter. The bounce then landed 20–24 m from the batter, *behind the bowler's release point*. Speed is distance ÷ time, and the distance came out negative, so the speed did too.

**2. Confidence measures stability, not truth.** The confidence figure shakes the taps a little 120 times and counts how often the answer stays the same. When the setup is badly wrong, every shaken copy is wrong in the same way, so the answer never changes: 100%. A model can be **confidently wrong**. That is why ML systems pair confidence with *sanity checks*: rules from the real world that no correct answer can break.

Plumb now checks before it shows any decision:
- the bowler's stumps (or markers) must look **wider and lower** in the picture than the batter's stumps, because they are nearer the camera;
- the bounce must be on the pitch, and not by the bowler's feet;
- the ball must stay within 3 m of the stumps sideways;
- the speed must be between 15 and 200 km/h.

If any check fails, the result says **Check setup** and lists what to fix, instead of a verdict.

**3. Repeated frames.** The clip is 30 fps footage saved at 60 fps, so every frame appears twice. The tracker saw the ball stand still, then jump, then stand still. Its prediction went wrong at the bounce, and it lost the ball exactly at the most important frame. A flying ball never stays in one place for a frame, so a "still" ball now means a repeated frame, and Plumb skips it.

**Evaluating the fix.** A new check is only useful if it stays quiet on good reviews. A check that fires on correct answers teaches people to ignore it. So the benchmark now also counts **false alarms**: how often a check fires on a correctly set-up simulated delivery. The first version also checked where the pad hit was, and it fired on 4–33% of good reviews, because that point is measured a frame or two late at high speed. It was removed. The final checks fire on 0% of good reviews in four scenarios, and 1.3% for slowed TV replays.

A second honest fix: when Plumb falls back to its simpler method, it now never claims more than **80%**. In the benchmark that method is right only 84–91% of the time, so showing 100% would be a lie.

## 12. Where to take it next

- **A trained detector (YOLO)** for the ball, stumps and crease, trained in Colab on public cricket datasets plus your own labelled frames, then run in the browser with ONNX Runtime Web. Measure it against the colour tracker with the tracking check.
- **Wide and no-ball checks:** ball line against a wide marker, and the front foot against the crease.
- **Edge detection:** a sound spike from the phone's microphone, lined up with the frames.
- **Better-calibrated confidence:** tune the error sizes in §9 so "70% sure" really means right 70% of the time, using real clips with your votes.
- **A session report:** pitch map and speeds for each bowler across a game.
