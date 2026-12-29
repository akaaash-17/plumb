/*
 * Plumb core engine — runs in the browser and in Node (for tests).
 *
 * Everything that "thinks" lives here: perspective maths, ball tracking,
 * finding the bounce and the impact, predicting the path, the LBW rules,
 * ball speed and the confidence figure. The app (app.js) only handles
 * screens, taps and video. See docs/LESSONS.md for a plain-language tour.
 *
 * Coordinate systems used throughout:
 *   image  : pixels of the video frame, x to the right, y DOWN.
 *   ground : metres on the pitch. X = sideways (negative = screen-left),
 *            Y = distance from the batter's stumps towards the bowler,
 *            Z = height (only used by the simulator).
 */
(function (root) {
  'use strict';

  // ------------------------------------------------------------------
  // 1. Small maths helpers
  // ------------------------------------------------------------------

  // Solve A·x = b with Gaussian elimination (A is n×n, small).
  function solve(A, b) {
    const n = b.length;
    const M = A.map((row, i) => row.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return null;
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = M[r][c] / M[c][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return M.map((row, i) => row[n] / row[i]);
  }

  // Least-squares polynomial fit y = c0 + c1·t + c2·t² (degree 1 or 2).
  // (Times are shifted to start at the middle of the window first:
  //  fitting on raw times like 0.80, 0.81, 0.82 makes the maths unstable.)
  function polyfit(ts, ys, degree) {
    const d = Math.min(degree, ts.length - 1);
    if (d < 0) return null;
    const n = d + 1;
    const m = ts.reduce((a, b) => a + b, 0) / ts.length;
    const A = Array.from({ length: n }, () => new Array(n).fill(0));
    const b = new Array(n).fill(0);
    for (let i = 0; i < ts.length; i++) {
      const pw = [1], u = ts[i] - m;
      for (let k = 1; k < 2 * n; k++) pw.push(pw[k - 1] * u);
      for (let r = 0; r < n; r++) {
        b[r] += ys[i] * pw[r];
        for (let c = 0; c < n; c++) A[r][c] += pw[r + c];
      }
    }
    const c = solve(A, b);
    if (!c) return null;
    while (c.length < 3) c.push(0);
    // Convert back to coefficients of t (not t - m).
    return [c[0] - c[1] * m + c[2] * m * m, c[1] - 2 * c[2] * m, c[2]];
  }
  const polyval = (c, t) => c[0] + c[1] * t + c[2] * t * t;

  function median(a) {
    if (!a.length) return NaN;
    const s = a.slice().sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // Seeded random numbers, so a review gives the same confidence every time.
  function rng(seed) {
    // Scramble the seed so that seeds 1, 2, 3… give unrelated sequences.
    let s = (Math.imul((seed >>> 0) ^ 0x9e3779b9, 2654435761) >>> 0) || 1;
    for (let i = 0; i < 12; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; }
    return function () {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
      return ((s >>> 0) % 1e9) / 1e9;
    };
  }
  function gauss(rand) {
    const u = Math.max(rand(), 1e-9), v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  // ------------------------------------------------------------------
  // 2. Perspective: the homography
  // ------------------------------------------------------------------
  // A homography is a 3×3 matrix that maps points on one flat plane to
  // another. Four tapped points on the ground (whose real positions in
  // metres we know) are enough to find it. After that, any image point
  // that lies ON THE GROUND can be converted to metres, and back.

  function homography(src, dst) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = src[i], [u, v] = dst[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const h = solve(A, b);
    if (!h) return null;
    return [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1]];
  }
  function applyH(H, p) {
    const x = p[0], y = p[1];
    const w = H[2][0] * x + H[2][1] * y + H[2][2];
    return [(H[0][0] * x + H[0][1] * y + H[0][2]) / w, (H[1][0] * x + H[1][1] * y + H[1][2]) / w];
  }
  function invert3(m) {
    const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-15) return null;
    return [
      [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
      [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
      [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
    ];
  }

  /**
   * Build the calibration from the five taps.
   * taps: { farL, farR, nearR, nearL, top } in image pixels.
   *   farL/farR  = left/right edge of the batter's stumps where they meet the ground
   *   nearR/nearL = the same two lines, nearer the camera, at a known distance
   *   top        = top of the batter's stumps
   */
  /**
   * Three ways to set up, depending on what the video shows:
   *   'stumps'  : both sets of stumps visible (typical TV view). Near taps are
   *               the bowler's stumps, so the near distance = pitch length.
   *   'markers' : batter's stumps + two markers at a measured distance.
   *   'single'  : only the batter's stumps. Works on almost any video, but we
   *               must ASSUME roughly where the camera is (settings
   *               cameraBehind / cameraHeight), so it is less precise.
   */
  function nearDistanceFor(s) { return s.calMode === 'stumps' ? s.pitchLength : s.nearDistance; }

  function makeCalibration(taps, settings, camInit) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    const w = s.stumpWidth;
    if (s.calMode === 'single') return makeSingleCalibration(taps, s, camInit);
    const D = nearDistanceFor(s);
    const src = [taps.farL, taps.farR, taps.nearR, taps.nearL];
    const dst = [[-w / 2, 0], [w / 2, 0], [w / 2, D], [-w / 2, D]];
    const H = homography(src, dst);          // image  -> ground
    const Hinv = H && invert3(H);            // ground -> image
    if (!H || !Hinv) return null;
    const baseY = (taps.farL[1] + taps.farR[1]) / 2;
    const wicketPx = Math.hypot(taps.farR[0] - taps.farL[0], taps.farR[1] - taps.farL[1]);
    const cal = {
      H, Hinv, taps, mode: s.calMode || 'markers', nearDistance: D,
      wicket: { x0: Math.min(taps.farL[0], taps.farR[0]), x1: Math.max(taps.farL[0], taps.farR[0]), yTop: taps.top[1], yBase: baseY },
      pxPerMetreAtStumps: wicketPx / w,
      cam: null,
    };
    // The full camera needs the picture size (to know where the centre is).
    if (s.imageW && s.imageH) {
      const cam = fitCamera(taps, Object.assign({}, s, { nearDistance: D }), s.imageW, s.imageH, camInit);
      // Only trust it if it explains the taps to within a few pixels and
      // the phone ends up behind the near points, above the ground.
      if (cam && cam.rms < Math.max(3, 0.15 * wicketPx) && cam.C[1] > D && cam.C[2] > 0.1) cal.cam = cam;
    }
    return cal;
  }

  // Batter's stumps only: three taps (two stump bases and the top) cannot
  // pin down the camera alone, so we fix its position from the settings
  // and fit only its zoom and direction. Then the ground mapping is made
  // from the camera instead of from taps.
  function makeSingleCalibration(taps, s, camInit) {
    if (!s.imageW || !s.imageH) return null;
    const w = s.stumpWidth, W = s.imageW, H = s.imageH;
    const C = [0, s.pitchLength + s.cameraBehind, s.cameraHeight];
    const world = [[-w / 2, 0, 0], [w / 2, 0, 0], [0, 0, s.stumpHeight]];
    const img = [taps.farL, taps.farR, taps.top];
    const full = (q) => [q[0], C[0], C[1], C[2], q[1], q[2], q[3]];
    const res = (q) => {
      if (q[0] <= 50) return [1e4, 1e4, 1e4, 1e4, 1e4, 1e4];
      const cam = cameraFromParams(full(q), W, H);
      const out = [];
      for (let i = 0; i < 3; i++) { const p = cam.project(world[i]); out.push(p[0] - img[i][0], p[1] - img[i][1]); }
      return out;
    };
    const wicketPx = Math.hypot(taps.farR[0] - taps.farL[0], taps.farR[1] - taps.farL[1]);
    const f0 = wicketPx * C[1] / w;
    const cxImg = (taps.farL[0] + taps.farR[0]) / 2, cyImg = (taps.farL[1] + taps.farR[1]) / 2;
    const q0 = camInit ? [camInit[0], camInit[4], camInit[5], camInit[6]]
      : [f0, -Math.atan((cxImg - W / 2) / f0), Math.atan(C[2] / C[1]) - Math.atan((cyImg - H / 2) / f0), 0];
    const fit = lm(res, q0, { iters: camInit ? 30 : 80, steps: [1e-3 * q0[0], 1e-7, 1e-7, 1e-7] });
    const cam = cameraFromParams(full(fit.p), W, H);
    cam.rms = fit.rms; cam.assumed = true;
    // Ground mapping from the camera: project four ground points and solve.
    const g = [[-w / 2, 0], [w / 2, 0], [w / 2, s.pitchLength * 0.6], [-w / 2, s.pitchLength * 0.6]];
    const im = g.map(p => cam.project([p[0], p[1], 0]));
    const Hm = homography(im, g), Hinv = Hm && invert3(Hm);
    if (!Hm || !Hinv) return null;
    return {
      H: Hm, Hinv, taps, mode: 'single', nearDistance: s.pitchLength * 0.6,
      wicket: { x0: Math.min(taps.farL[0], taps.farR[0]), x1: Math.max(taps.farL[0], taps.farR[0]), yTop: taps.top[1], yBase: cyImg },
      pxPerMetreAtStumps: wicketPx / w,
      cam: fit.rms < Math.max(3, 0.15 * wicketPx) ? cam : null,
    };
  }

  const toGround = (cal, p) => applyH(cal.H, p);
  const toImage = (cal, g) => applyH(cal.Hinv, g);

  // Ground X directly under an image point at a known ground distance Y.
  // (The ball is in the air at impact, so it is not ON the ground; we
  // assume vertical lines stay roughly vertical in the image.)
  function lateralAt(cal, imgX, Y) {
    const f = (X) => toImage(cal, [X, Y])[0] - imgX;
    let a = -5, b = 5, fa = f(a), fb = f(b);
    if (fa * fb > 0) return fa > 0 ? -5 : 5;
    for (let k = 0; k < 60; k++) {
      const m = (a + b) / 2, fm = f(m);
      if (fa * fm <= 0) { b = m; fb = fm; } else { a = m; fa = fm; }
    }
    return (a + b) / 2;
  }

  // ------------------------------------------------------------------
  // 2b. Fitting: Levenberg–Marquardt, the workhorse of "make a model
  //     match the measurements". Give it a function that returns the
  //     errors (residuals) for a set of parameters; it nudges the
  //     parameters until the errors are as small as possible.
  // ------------------------------------------------------------------
  function lm(residualFn, p0, opts) {
    const o = Object.assign({ iters: 60, steps: null }, opts || {});
    let p = p0.slice(), r = residualFn(p), cost = r.reduce((a, v) => a + v * v, 0), lambda = 1e-3;
    const n = p.length;
    for (let it = 0; it < o.iters; it++) {
      // Jacobian by small finite differences.
      const J = [];
      for (let j = 0; j < n; j++) {
        const h = o.steps ? o.steps[j] : 1e-6 * Math.max(1, Math.abs(p[j]));
        const q = p.slice(); q[j] += h;
        const rq = residualFn(q);
        J.push(rq.map((v, i) => (v - r[i]) / h));
      }
      const JtJ = Array.from({ length: n }, (_, a) => Array.from({ length: n }, (_, b) => {
        let s = 0; for (let i = 0; i < r.length; i++) s += J[a][i] * J[b][i]; return s;
      }));
      const Jtr = Array.from({ length: n }, (_, a) => { let s = 0; for (let i = 0; i < r.length; i++) s += J[a][i] * r[i]; return s; });
      let improved = false;
      for (let tries = 0; tries < 10; tries++) {
        const A = JtJ.map((row, a) => row.map((v, b) => v + (a === b ? lambda * (v + 1e-9) : 0)));
        const d = solve(A, Jtr.map(v => -v));
        if (!d) { lambda *= 10; continue; }
        const q = p.map((v, j) => v + d[j]);
        const rq = residualFn(q);
        const c = rq.reduce((a, v) => a + v * v, 0);
        if (isFinite(c) && c < cost) {
          const rel = (cost - c) / (cost + 1e-12);
          p = q; r = rq; cost = c; lambda = Math.max(lambda / 3, 1e-9); improved = true;
          if (rel < 1e-10) it = o.iters;
          break;
        }
        lambda *= 10;
      }
      if (!improved) break;
    }
    return { p, cost, rms: Math.sqrt(cost / Math.max(1, r.length)) };
  }

  // ------------------------------------------------------------------
  // 2c. The camera: where the phone stands, where it points, its zoom.
  // ------------------------------------------------------------------
  // A pinhole camera: a 3D point is projected through a single point (the
  // lens) onto the image. Seven numbers describe it: zoom (focal length in
  // pixels), position (X, Y, Z in metres) and direction (yaw, pitch, roll).
  // We find them by making the five tapped points line up with where the
  // camera model says they should be.

  function cameraFromParams(p, W, H) {
    const [f, cx, cy, cz, yaw, pitch, roll] = p;
    const fw = [Math.sin(yaw) * Math.cos(pitch), -Math.cos(yaw) * Math.cos(pitch), -Math.sin(pitch)];
    let rt = [-fw[1], fw[0], 0];           // up × forward, normalised
    const l = Math.hypot(rt[0], rt[1]); rt = [rt[0] / l, rt[1] / l, 0];
    const dn0 = [rt[1] * fw[2] - rt[2] * fw[1], rt[2] * fw[0] - rt[0] * fw[2], rt[0] * fw[1] - rt[1] * fw[0]];
    const c = Math.cos(roll), s = Math.sin(roll);
    const right = rt.map((v, i) => c * v + s * dn0[i]);
    const down = rt.map((v, i) => -s * v + c * dn0[i]);
    const C = [cx, cy, cz];
    function project(P) {
      const v = [P[0] - C[0], P[1] - C[1], P[2] - C[2]];
      const z = v[0] * fw[0] + v[1] * fw[1] + v[2] * fw[2];
      return [W / 2 + f * (v[0] * right[0] + v[1] * right[1] + v[2] * right[2]) / z,
              H / 2 + f * (v[0] * down[0] + v[1] * down[1] + v[2] * down[2]) / z];
    }
    return { params: p, C, f, W, H, project };
  }

  function fitCamera(taps, s, W, H, init) {
    const w = s.stumpWidth / 2, D = s.nearDistance;
    const world = [[-w, 0, 0], [w, 0, 0], [w, D, 0], [-w, D, 0], [0, 0, s.stumpHeight]];
    const img = [taps.farL, taps.farR, taps.nearR, taps.nearL, taps.top];
    const res = (p) => {
      if (p[0] <= 50 || p[3] <= 0.05) return world.map(() => [1e4, 1e4]).flat();
      const cam = cameraFromParams(p, W, H);
      const out = [];
      for (let i = 0; i < world.length; i++) {
        const q = cam.project(world[i]);
        out.push(q[0] - img[i][0], q[1] - img[i][1]);
      }
      return out;
    };
    const wicketPx = Math.hypot(taps.farR[0] - taps.farL[0], taps.farR[1] - taps.farL[1]);
    const starts = [];
    if (init) starts.push(init.slice());
    else for (const back of [1, 3, 6]) for (const h of [1.0, 1.6]) {
      const camY = D + back;
      const f0 = wicketPx * camY / s.stumpWidth;
      const cxImg = (taps.farL[0] + taps.farR[0]) / 2, cyImg = (taps.farL[1] + taps.farR[1]) / 2;
      // Point the camera so the stumps' base lands where you tapped it.
      const yaw0 = -Math.atan((cxImg - W / 2) / f0);
      const pitch0 = Math.atan(h / camY) - Math.atan((cyImg - H / 2) / f0);
      starts.push([f0, 0, camY, h, yaw0, pitch0, 0]);
    }
    let best = null;
    for (const p0 of starts) {
      const fit = lm(res, p0, { iters: init ? 30 : 80, steps: [1e-3 * p0[0], 1e-5, 1e-5, 1e-5, 1e-7, 1e-7, 1e-7] });
      if (!best || fit.cost < best.cost) best = fit;
    }
    const cam = cameraFromParams(best.p, W, H);
    cam.rms = best.rms;   // how well the camera explains your taps, in pixels
    return cam;
  }

  // ------------------------------------------------------------------
  // 2d. The flight: one 3D path with real gravity that matches every dot.
  // ------------------------------------------------------------------
  // Before the bounce the ball flies in a parabola (gravity pulls it down
  // at 9.81 m/s²). It bounces at a point B on the pitch and flies in a new
  // parabola. Unknowns: where B is, when it bounced, and the two velocities.
  // Because gravity is known exactly, the fit can recover depth — the one
  // thing a single camera cannot see directly.

  const GRAV = 9.81;
  function flightPos(q, u, R) {
    // q = [Bx, By, tB, vx0, vy0, vz0, vx1, vy1, vz1]; u = t - tB
    if (u <= 0) return [q[0] + q[3] * u, q[1] + q[4] * u, R + q[5] * u - 0.5 * GRAV * u * u];
    return [q[0] + q[6] * u, q[1] + q[7] * u, R + q[8] * u - 0.5 * GRAV * u * u];
  }

  // Rule out answers that physics forbids. One camera sees "moving away
  // and rising" and "moving closer and rising" almost the same, so the fit
  // could otherwise land on a ball that bounces back towards the bowler.
  // These extra "errors" are zero for sensible answers and grow quickly
  // for impossible ones: the ball must travel towards the batter before
  // AND after the bounce, keep most of its pace, and go upwards after it.
  function physicsPenalty(q) {
    const out = [];
    const push = (v) => out.push(v > 0 ? 30 * v : 0);
    push(q[4] + 3);              // before the bounce: towards the batter, at least 3 m/s
    push(q[7] + 3);              // after the bounce: still towards the batter
    push(q[7] / q[4] - 1.0);     // can't speed up off the pitch
    push(0.4 - q[7] / q[4]);     // keeps at least 40% of its pace
    push(-q[8]);                 // goes up after bouncing
    return out;
  }

  function fitFlight(P, ev, cam, s, bounceGround, tB0) {
    const R = s.ballDiameter / 2;
    const pts = P.slice(0, ev.impact + 1);
    const T = Math.max(0.05, tB0 - pts[0].t);
    const releaseY = s.pitchLength - s.releaseFromStumps;
    const vy0 = -(releaseY - bounceGround[1]) / T;
    const vz0 = (R - 2.0 - 0.5 * GRAV * T * T) / T;
    const q0 = [bounceGround[0], bounceGround[1], tB0, 0, vy0, vz0, 0, vy0 * 0.8, -vz0 * 0.5];
    const res = (q) => {
      const out = [];
      for (const p of pts) {
        const X = flightPos(q, p.t - q[2], R);
        if (X[1] >= cam.C[1] - 0.3) { out.push(1e3, 1e3); continue; }
        const im = cam.project(X);
        const sig = Math.max(0.7, 0.3 * (p.r || 2));      // trust small, sharp dots more
        out.push((im[0] - p.x) / sig, (im[1] - p.y) / sig);
      }
      return out.concat(physicsPenalty(q));
    };
    // Try a few starting guesses for the bounce (how much pace it keeps)
    // and keep the best: a cheap guard against settling in the wrong valley.
    let best = null;
    for (const keep of [0.8, 0.6, 0.95]) {
      const qs = q0.slice(); qs[7] = q0[4] * keep;
      const fit = lm(res, qs, { iters: 100, steps: [1e-5, 1e-5, 1e-6, 1e-5, 1e-5, 1e-5, 1e-5, 1e-5, 1e-5] });
      if (!best || fit.cost < best.cost) best = fit;
    }
    return { q: best.p, rms: best.rms, R };
  }

  function fitFullToss(P, ev, cam, s) {
    const R = s.ballDiameter / 2;
    const pts = P.slice(0, ev.impact + 1);
    const t0 = pts[0].t, T = Math.max(0.05, pts[pts.length - 1].t - t0);
    const releaseY = s.pitchLength - s.releaseFromStumps;
    // q = [X0, Y0, Z0, vx, vy, vz] at time t0
    const q0 = [0, releaseY, 2.0, 0, -(releaseY - 0.6) / T, -1];
    const pos = (q, t) => { const u = t - t0; return [q[0] + q[3] * u, q[1] + q[4] * u, q[2] + q[5] * u - 0.5 * GRAV * u * u]; };
    const res = (q) => pts.flatMap(p => {
      const X = pos(q, p.t);
      if (X[1] >= cam.C[1] - 0.3) return [1e3, 1e3];
      const im = cam.project(X), sig = Math.max(0.7, 0.3 * (p.r || 2));
      return [(im[0] - p.x) / sig, (im[1] - p.y) / sig];
    });
    const fit = lm(res, q0, { iters: 100, steps: [1e-5, 1e-5, 1e-5, 1e-5, 1e-5, 1e-5] });
    return { q: fit.p, rms: fit.rms, pos: (t) => pos(fit.p, t) };
  }

  // ------------------------------------------------------------------
  // 3. Ball tracking by colour
  // ------------------------------------------------------------------
  // Idea: remember the ball's colour from one tap, then in every next
  // frame look only near where the ball should be, keep the pixels with
  // that colour, group touching pixels into blobs, and pick the blob
  // that best matches the expected size and position.

  function sat(r, g, b) { const mx = Math.max(r, g, b), mn = Math.min(r, g, b); return mx > 0 ? (mx - mn) / mx : 0; }
  function chroma(r, g, b) {
    const s = r + g + b + 1;
    return [r / s, g / s, b / s, s / 3];
  }

  // The tracker never reads the whole frame. It asks for a small window
  // of full-resolution pixels around where the ball should be:
  //   getRegion(x0, y0, w, h) -> {data, width, height}  (like canvas ImageData)
  // That keeps small, far-away balls sharp and keeps it fast on a phone.
  class ColorTracker {
    constructor(opts) {
      this.tol = (opts && opts.tolerance) || 0.12;
      this.W = (opts && opts.width) || 1e9;
      this.H = (opts && opts.height) || 1e9;
      this.target = null;
      this.minSat = 0;
      this.hist = [];
      this.misses = 0;
    }
    init(getRegion, x, y) {
      const reg = getRegion(Math.round(x) - 3, Math.round(y) - 3, 7, 7);
      const rs = [], gs = [], bs = [];
      for (let i = 0; i < reg.width * reg.height; i++) { rs.push(reg.data[i * 4]); gs.push(reg.data[i * 4 + 1]); bs.push(reg.data[i * 4 + 2]); }
      this.target = chroma(median(rs), median(gs), median(bs));
      // Saturation = how deep the colour is (0 = grey, 1 = pure colour).
      // A ball's red is deep; pink paving or skin with similar proportions is
      // washed out. Requiring enough saturation tells them apart.
      this.targetSat = sat(median(rs), median(gs), median(bs));
      this.minSat = Math.max(0.2, 0.55 * this.targetSat);
      this.hist = [{ x, y, r: 12 }];
      const d = this.detect(getRegion, { x, y }, 40);
      if (d) this.hist = [d];
      return this.hist[0];
    }
    predict() {
      const h = this.hist, n = h.length;
      if (n >= 3) {
        const k = h.slice(-5), ts = k.map((p, i) => i), last = k.length - 1 + 1 + this.misses;
        const cx = polyfit(ts, k.map(p => p.x), 2), cy = polyfit(ts, k.map(p => p.y), 2);
        return { x: polyval(cx, last), y: polyval(cy, last) };
      }
      if (n === 2) {
        const a = h[0], b = h[1], s = 1 + this.misses;
        return { x: b.x + (b.x - a.x) * s, y: b.y + (b.y - a.y) * s };
      }
      return { x: h[0].x, y: h[0].y };
    }
    expectedRadius() { return median(this.hist.slice(-4).map(p => p.r)) || 6; }
    step(getRegion) {
      const p = this.predict();
      const r = this.expectedRadius();
      const last = this.hist[this.hist.length - 1];
      const prev = this.hist[this.hist.length - 2] || last;
      const speed = Math.hypot(last.x - prev.x, last.y - prev.y);
      const half = Math.max(24, 2 * speed + 6 * r) * Math.pow(1.6, this.misses);
      const d = this.detect(getRegion, p, half);
      // Many edited or re-uploaded videos repeat each frame (30 fps shown at
      // 60 fps). A flying ball never sits still for a frame, so a ball found
      // in exactly the same place means a repeated frame: skip it, or the
      // path turns into a staircase and the prediction goes wrong.
      if (d && Math.hypot(d.x - last.x, d.y - last.y) < 1 && Math.abs(d.r - last.r) < 0.15 * last.r + 0.6) return Object.assign({ dup: true }, d);
      if (d) { this.hist.push(d); this.misses = 0; return d; }
      this.misses++;
      return null;
    }
    detect(getRegion, pred, half) {
      const T = this.target;
      const x0 = Math.max(0, Math.floor(pred.x - half)), y0 = Math.max(0, Math.floor(pred.y - half));
      const x1 = Math.min(this.W - 1, Math.ceil(pred.x + half)), y1 = Math.min(this.H - 1, Math.ceil(pred.y + half));
      const ww = x1 - x0 + 1, hh = y1 - y0 + 1;
      if (ww <= 2 || hh <= 2) return null;
      const reg = getRegion(x0, y0, ww, hh);
      const data = reg.data;
      const mask = new Uint8Array(ww * hh);
      for (let k = 0; k < ww * hh; k++) {
        const c = chroma(data[k * 4], data[k * 4 + 1], data[k * 4 + 2]);
        const dist = Math.abs(c[0] - T[0]) + Math.abs(c[1] - T[1]) + Math.abs(c[2] - T[2]);
        const lr = c[3] / (T[3] + 1);
        if (dist < this.tol && lr > 0.4 && lr < 2.5 && sat(data[k * 4], data[k * 4 + 1], data[k * 4 + 2]) >= this.minSat) mask[k] = 1;
      }
      // Group touching pixels into blobs (connected components).
      const seen = new Uint8Array(ww * hh), blobs = [], stack = [];
      for (let k = 0; k < mask.length; k++) {
        if (!mask[k] || seen[k]) continue;
        let n = 0, sx = 0, sy = 0; stack.length = 0; stack.push(k); seen[k] = 1;
        while (stack.length) {
          const q = stack.pop(), qx = q % ww, qy = (q / ww) | 0;
          n++; sx += qx; sy += qy;
          if (qx > 0 && mask[q - 1] && !seen[q - 1]) { seen[q - 1] = 1; stack.push(q - 1); }
          if (qx < ww - 1 && mask[q + 1] && !seen[q + 1]) { seen[q + 1] = 1; stack.push(q + 1); }
          if (qy > 0 && mask[q - ww] && !seen[q - ww]) { seen[q - ww] = 1; stack.push(q - ww); }
          if (qy < hh - 1 && mask[q + ww] && !seen[q + ww]) { seen[q + ww] = 1; stack.push(q + ww); }
        }
        if (n >= 3) blobs.push({ x: x0 + sx / n + 0.5, y: y0 + sy / n + 0.5, r: Math.sqrt(n / Math.PI), n });
      }
      const rExp = this.hist.length ? this.expectedRadius() : 6;
      // A ball cannot suddenly become several times bigger: ignore huge blobs.
      for (let i = blobs.length - 1; i >= 0; i--) if (blobs[i].r > 2.5 * rExp + 6) blobs.splice(i, 1);
      if (!blobs.length) return null;
      let best = null, bestScore = Infinity;
      for (const b of blobs) {
        const dPos = Math.hypot(b.x - pred.x, b.y - pred.y) / (half + 1);
        const dSize = Math.abs(Math.log((b.r + 0.5) / (rExp + 0.5)));
        const score = dPos * 2 + dSize;
        if (score < bestScore) { bestScore = score; best = b; }
      }
      return best;
    }
  }

  // Helper for tests and Node: a getRegion over a whole RGBA image.
  function regionReader(img) {
    return function (x0, y0, w, h) {
      const out = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const sx = Math.min(img.width - 1, Math.max(0, x0 + x)), sy = Math.min(img.height - 1, Math.max(0, y0 + y));
        const si = (sy * img.width + sx) * 4, di = (y * w + x) * 4;
        out[di] = img.data[si]; out[di + 1] = img.data[si + 1]; out[di + 2] = img.data[si + 2]; out[di + 3] = 255;
      }
      return { data: out, width: w, height: h };
    };
  }

  // ------------------------------------------------------------------
  // 3b. Camera motion: undo panning and zooming
  // ------------------------------------------------------------------
  // TV cameras and handheld phones move during a delivery. If we ignore
  // that, the ball's path is distorted. The fix:
  //  1. In one frame, pick small textured patches of background (corners,
  //     edges) — they belong to the ground and walls, which don't move.
  //  2. Find each patch in the next frame by sliding it around and
  //     comparing pixels (block matching).
  //  3. Some patches sit on moving players. RANSAC ("random sample
  //     consensus") tries many small random sets of matches and keeps the
  //     camera movement that most patches agree with, ignoring the rest.
  //  4. Chain the movements frame by frame so every frame can be mapped
  //     back to the frame you marked the pitch on.
  // The movement is a "similarity": zoom, small rotation and shift.
  //   x' = a·x − b·y + tx,   y' = b·x + a·y + ty

  // Greyscale at half resolution: enough detail for background, 4x faster.
  function toGray(img, step) {
    step = step || 2;
    const W = Math.floor(img.width / step), H = Math.floor(img.height / step), g = new Float32Array(W * H), d = img.data;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = ((y * step) * img.width + x * step) * 4;
      g[y * W + x] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    }
    return { g, W, H, step };
  }

  // Corner-ness of a patch (Shi–Tomasi): high when the patch has strong
  // edges in two directions, so it can be found again precisely.
  function cornerScore(G, cx, cy, r) {
    let sxx = 0, syy = 0, sxy = 0;
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
      const i = y * G.W + x;
      const gx = G.g[i + 1] - G.g[i - 1], gy = G.g[i + G.W] - G.g[i - G.W];
      sxx += gx * gx; syy += gy * gy; sxy += gx * gy;
    }
    const tr = sxx + syy, det = sxx * syy - sxy * sxy;
    return tr / 2 - Math.sqrt(Math.max(0, tr * tr / 4 - det));
  }

  function pickPatches(G, r, avoid) {
    const out = [], nx = 8, ny = 5, m = 24;
    for (let gy = 0; gy < ny; gy++) for (let gx = 0; gx < nx; gx++) {
      let best = null;
      const x0 = m + Math.floor(gx * (G.W - 2 * m) / nx), x1 = m + Math.floor((gx + 1) * (G.W - 2 * m) / nx);
      const y0 = m + Math.floor(gy * (G.H - 2 * m) / ny), y1 = m + Math.floor((gy + 1) * (G.H - 2 * m) / ny);
      for (let y = y0; y < y1; y += 3) for (let x = x0; x < x1; x += 3) {
        if (avoid && Math.hypot(x * G.step - avoid.x, y * G.step - avoid.y) < avoid.r) continue;
        const sc = cornerScore(G, x, y, r);
        if (!best || sc > best.sc) best = { x, y, sc };
      }
      if (best && best.sc > 50) out.push(best);
    }
    return out.sort((a, b) => b.sc - a.sc).slice(0, 24);
  }

  // Zero-mean sum of squared differences: how different two patches look,
  // ignoring overall brightness changes. Lower = better match.
  function matchPatch(A, B, ax, ay, px, py, r, R) {
    let mA = 0; const n = (2 * r + 1) * (2 * r + 1);
    for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) mA += A.g[(ay + y) * A.W + ax + x];
    mA /= n;
    const costs = new Float32Array((2 * R + 1) * (2 * R + 1)).fill(Infinity);
    let best = Infinity, bx = 0, by = 0;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const cx = px + dx, cy = py + dy;
      if (cx - r < 1 || cy - r < 1 || cx + r >= B.W - 1 || cy + r >= B.H - 1) continue;
      let mB = 0;
      for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) mB += B.g[(cy + y) * B.W + cx + x];
      mB /= n;
      let c = 0;
      for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) {
        const d = (A.g[(ay + y) * A.W + ax + x] - mA) - (B.g[(cy + y) * B.W + cx + x] - mB);
        c += d * d;
        if (c > best) break;
      }
      costs[(dy + R) * (2 * R + 1) + dx + R] = c;
      if (c < best) { best = c; bx = dx; by = dy; }
    }
    if (!isFinite(best)) return null;
    // Sub-pixel: fit a parabola through the best cost and its neighbours.
    const at = (dx, dy) => (Math.abs(dx) > R || Math.abs(dy) > R) ? Infinity : costs[(dy + R) * (2 * R + 1) + dx + R];
    const sub = (cm, c0, cp) => (isFinite(cm) && isFinite(cp) && cm + cp - 2 * c0 > 0) ? 0.5 * (cm - cp) / (cm + cp - 2 * c0) : 0;
    const ox = sub(at(bx - 1, by), best, at(bx + 1, by)), oy = sub(at(bx, by - 1), best, at(bx, by + 1));
    return { x: px + bx + ox, y: py + by + oy, cost: best / n };
  }

  // Bilinear sample: the value between pixels, blended from the four around it.
  function sampleBilinear(G, x, y) {
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, i = y0 * G.W + x0;
    return (G.g[i] * (1 - fx) + G.g[i + 1] * fx) * (1 - fy) + (G.g[i + G.W] * (1 - fx) + G.g[i + G.W + 1] * fx) * fy;
  }
  // Like matchPatch, but the patch is stretched by the current zoom guess
  // (a, b of the similarity) so it still lines up after the camera zooms.
  function matchPatchWarp(A, B, ax, ay, M, r, R) {
    const n = (2 * r + 1) * (2 * r + 1), a = M[0], b = M[1];
    const c0 = applySim(M, [ax, ay]);
    let mA = 0; const tA = new Float32Array(n); let k = 0;
    for (let v = -r; v <= r; v++) for (let u = -r; u <= r; u++) { const val = A.g[(ay + v) * A.W + ax + u]; tA[k++] = val; mA += val; }
    mA /= n;
    const ext = (r + R + 2) * Math.max(1, Math.hypot(a, b));
    if (c0[0] - ext < 1 || c0[1] - ext < 1 || c0[0] + ext >= B.W - 2 || c0[1] + ext >= B.H - 2) return null;
    const side = 2 * R + 1, costs = new Float32Array(side * side);
    let best = Infinity, bx = 0, by = 0;
    const tB = new Float32Array(n);
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      let mB = 0; k = 0;
      for (let v = -r; v <= r; v++) for (let u = -r; u <= r; u++) {
        const val = sampleBilinear(B, c0[0] + dx + a * u - b * v, c0[1] + dy + b * u + a * v);
        tB[k++] = val; mB += val;
      }
      mB /= n;
      let c = 0;
      for (k = 0; k < n; k++) { const d = (tA[k] - mA) - (tB[k] - mB); c += d * d; }
      costs[(dy + R) * side + dx + R] = c;
      if (c < best) { best = c; bx = dx; by = dy; }
    }
    const at = (dx, dy) => (Math.abs(dx) > R || Math.abs(dy) > R) ? Infinity : costs[(dy + R) * side + dx + R];
    const sub = (cm, cc, cp) => (isFinite(cm) && isFinite(cp) && cm + cp - 2 * cc > 0) ? 0.5 * (cm - cp) / (cm + cp - 2 * cc) : 0;
    const ox = sub(at(bx - 1, by), best, at(bx + 1, by)), oy = sub(at(bx, by - 1), best, at(bx, by + 1));
    return { x: c0[0] + bx + ox, y: c0[1] + by + oy, cost: best / n };
  }

  /**
   * MotionTracker: give it the reference frame once; then for each later
   * frame it returns the similarity mapping reference pixels -> that frame.
   * Each frame is matched DIRECTLY against the reference (using the last
   * answer as a starting guess), so small errors never pile up.
   */
  class MotionTracker {
    constructor(refImg, opts) {
      this.o = Object.assign({ r: 8, R: 8 }, opts || {});
      this.A = toGray(refImg, 2); this.AF = toGray(refImg, 1);
      this.patches = pickPatches(this.A, this.o.r, this.o.avoid);
      this.M = IDENTITY_SIM.slice();
      this.ok = this.patches.length >= 6;
    }
    track(img) {
      if (!this.ok) return { M: null, inliers: 0 };
      const B = toGray(img, 2), BF = toGray(img, 1), st = this.A.step, r = this.o.r;
      const Mh = [this.M[0], this.M[1], this.M[2] / st, this.M[3] / st];
      const P = [], Q = [];
      for (const pt of this.patches) {
        const m = matchPatchWarp(this.A, B, pt.x, pt.y, Mh, r, this.o.R);
        if (!m) continue;
        // refine at full resolution around the coarse answer
        const Mf = [this.M[0], this.M[1], m.x * st - (this.M[0] * pt.x * st - this.M[1] * pt.y * st), m.y * st - (this.M[1] * pt.x * st + this.M[0] * pt.y * st)];
        const mf = matchPatchWarp(this.AF, BF, pt.x * st, pt.y * st, Mf, 2 * r, 2);
        P.push([pt.x * st, pt.y * st]);
        Q.push(mf ? [mf.x, mf.y] : [m.x * st, m.y * st]);
      }
      if (P.length < 5) return { M: null, inliers: 0, total: P.length };
      const rand = rng(P.length * 104729 + 7);
      let bestIn = [];
      for (let it = 0; it < 150; it++) {
        const i = Math.floor(rand() * P.length), j = Math.floor(rand() * P.length);
        if (i === j) continue;
        const M = fitSimilarity([P[i], P[j]], [Q[i], Q[j]]);
        if (!M) continue;
        const inl = [];
        for (let k = 0; k < P.length; k++) { const q = applySim(M, P[k]); if (Math.hypot(q[0] - Q[k][0], q[1] - Q[k][1]) < 1.5) inl.push(k); }
        if (inl.length > bestIn.length) bestIn = inl;
      }
      if (bestIn.length < 5) return { M: null, inliers: bestIn.length, total: P.length };
      const M = fitSimilarity(bestIn.map(k => P[k]), bestIn.map(k => Q[k]));
      if (!M) return { M: null, inliers: 0, total: P.length };
      this.M = M;
      return { M, inliers: bestIn.length, total: P.length };
    }
  }

  // Similarity from point pairs (least squares). M = [a, b, tx, ty].
  function fitSimilarity(P, Q) {
    const A = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]], v = [0, 0, 0, 0];
    for (let i = 0; i < P.length; i++) {
      const [x, y] = P[i], [u, w] = Q[i];
      const r1 = [x, -y, 1, 0], r2 = [y, x, 0, 1];
      for (let a = 0; a < 4; a++) { v[a] += r1[a] * u + r2[a] * w; for (let b = 0; b < 4; b++) A[a][b] += r1[a] * r1[b] + r2[a] * r2[b]; }
    }
    return solve(A, v);
  }
  const applySim = (M, p) => [M[0] * p[0] - M[1] * p[1] + M[2], M[1] * p[0] + M[0] * p[1] + M[3]];
  // Compose: first M1, then M2.
  const composeSim = (M2, M1) => [M2[0] * M1[0] - M2[1] * M1[1], M2[1] * M1[0] + M2[0] * M1[1], applySim(M2, [M1[2], M1[3]])[0], applySim(M2, [M1[2], M1[3]])[1]];
  const invertSim = (M) => { const d = M[0] * M[0] + M[1] * M[1], a = M[0] / d, b = -M[1] / d; return [a, b, -(a * M[2] - b * M[3]), -(b * M[2] + a * M[3])]; };
  const IDENTITY_SIM = [1, 0, 0, 0];

  /**
   * Camera movement from frame A to frame B (both from toGray). Returns a
   * similarity in FULL-resolution pixels mapping A-points to B-points, and
   * how many patches agreed (inliers).
   */
  function estimateMotion(A, B, opts) {
    const o = opts || {};
    const r = o.r || 8, R = o.search || 12, guess = o.guess || IDENTITY_SIM;
    const patches = pickPatches(A, r, o.avoid);
    const P = [], Q = [];
    const gh = [guess[0], guess[1], guess[2] / A.step, guess[3] / A.step];   // guess in half-res units
    for (const pt of patches) {
      const pr = applySim(gh, [pt.x, pt.y]);
      let m = matchPatch(A, B, pt.x, pt.y, Math.round(pr[0]), Math.round(pr[1]), r, R);
      if (!m) continue;
      // Second pass at full resolution, searching only a few pixels, for precision.
      if (o.fullA && o.fullB) {
        const fx = pt.x * A.step, fy = pt.y * A.step;
        const mf = matchPatch(o.fullA, o.fullB, fx, fy, Math.round(m.x * A.step), Math.round(m.y * A.step), 2 * r, 3);
        if (mf) { P.push([fx / A.step, fy / A.step]); Q.push([mf.x / A.step, mf.y / A.step]); continue; }
      }
      P.push([pt.x, pt.y]); Q.push([m.x, m.y]);
    }
    if (P.length < 4) return { M: null, inliers: 0, total: P.length };
    // RANSAC: try pairs of matches, keep the movement most matches agree with.
    const rand = rng(P.length * 7919 + 1);
    let bestIn = [];
    for (let it = 0; it < 120; it++) {
      const i = Math.floor(rand() * P.length); let j = Math.floor(rand() * P.length);
      if (i === j) continue;
      const M = fitSimilarity([P[i], P[j]], [Q[i], Q[j]]);
      if (!M) continue;
      const inl = [];
      for (let k = 0; k < P.length; k++) { const q = applySim(M, P[k]); if (Math.hypot(q[0] - Q[k][0], q[1] - Q[k][1]) < 0.75) inl.push(k); }
      if (inl.length > bestIn.length) bestIn = inl;
    }
    if (bestIn.length < 4) return { M: null, inliers: bestIn.length, total: P.length };
    const Mh = fitSimilarity(bestIn.map(k => P[k]), bestIn.map(k => Q[k]));
    if (!Mh) return { M: null, inliers: 0, total: P.length };
    const s = A.step;
    return { M: [Mh[0], Mh[1], Mh[2] * s, Mh[3] * s], inliers: bestIn.length, total: P.length };
  }

  // ------------------------------------------------------------------
  // 3c. Finding the ball automatically (no tapping)
  // ------------------------------------------------------------------
  // Idea: the ball is the small, round thing that moves fast along a smooth
  // path. Three steps:
  //  1. "Three-frame differencing": a pixel belongs to something moving in
  //     frame k if it differs from BOTH the frame before and the frame
  //     after. (Comparing with only one neighbour would also light up the
  //     spot the ball just left.) The frames are first lined up with the
  //     camera-motion estimate, so a shaky or zooming phone is fine.
  //  2. Group moving pixels into blobs and keep small, roughly round ones:
  //     candidates. Arms, legs and shadows are big or long, so most drop out.
  //  3. Link candidates frame to frame into tracks (each step must continue
  //     the previous motion), then score the tracks: the ball's track is
  //     long, smooth and travels far. Its first and last frames give the
  //     release and the pad — what you used to mark by hand.
  // Runs on a small copy of each frame (640 px wide): fast, no GPU.

  const AUTO_W = 640;
  function rgbDiffAt(a, b, i, j) {
    const d = a.data, e = b.data;
    return Math.max(Math.abs(d[i] - e[j]), Math.abs(d[i + 1] - e[j + 1]), Math.abs(d[i + 2] - e[j + 2]));
  }
  // A repeated frame is a copy: almost no pixel changes clearly. (A still
  // camera with only the ball moving still changes a few pixels a lot, so
  // we count strongly changed pixels instead of averaging.)
  function changedPixels(a, b) {
    const d = a.data, e = b.data; let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.max(Math.abs(d[i] - e[i]), Math.abs(d[i + 1] - e[i + 1]), Math.abs(d[i + 2] - e[i + 2])) > 30 && ++n > 4) break;
    return n;
  }

  class BallFinder {
    constructor(W, H, opts) {
      this.W = W; this.H = H;
      this.o = Object.assign({ thresh: 30, minArea: 3, maxR: 0.035 * W, dup: 0.35 }, opts || {});
      this.buf = []; this.frames = []; this.repeats = 0; this.last = null;
    }
    // img: ImageData W×H; k: frame number in the video; t: its time (s)
    push(img, k, t) {
      const G = toGray(img, 1);
      if (this.last && changedPixels(img, this.last.img) <= 4) { this.repeats++; return; }   // repeated frame
      const f = { img, G, k, t, M: null, cands: [] };
      if (this.last) { const m = estimateMotion(this.last.G, G, { r: 6, search: 10 }); f.M = m.M; }   // previous -> this
      this.last = f;
      this.buf.push(f); if (this.buf.length > 3) this.buf.shift();
      if (this.buf.length === 3) this.detect(this.buf[0], this.buf[1], this.buf[2]);
      this.frames.push({ k, t, cands: f.cands });
    }
    detect(p, c, n) {
      const W = this.W, H = this.H, T = this.o.thresh;
      const Mpc = c.M ? invertSim(c.M) : IDENTITY_SIM;   // a point in c -> where it was in p
      const Mcn = n.M || IDENTITY_SIM;                    // a point in c -> where it is in n
      const mask = new Uint8Array(W * H), B = 3, cd = c.img.data, pd = p.img.data, nd = n.img.data;
      const [a1, b1, t1x, t1y] = Mpc, [a2, b2, t2x, t2y] = Mcn;
      for (let y = B; y < H - B; y++) for (let x = B; x < W - B; x++) {
        const i = (y * W + x) * 4;
        const px = Math.round(a1 * x - b1 * y + t1x), py = Math.round(b1 * x + a1 * y + t1y);
        if (px < 0 || py < 0 || px >= W || py >= H) continue;
        let j = (py * W + px) * 4;
        if (Math.max(Math.abs(cd[i] - pd[j]), Math.abs(cd[i + 1] - pd[j + 1]), Math.abs(cd[i + 2] - pd[j + 2])) <= T) continue;
        const nx = Math.round(a2 * x - b2 * y + t2x), ny = Math.round(b2 * x + a2 * y + t2y);
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        j = (ny * W + nx) * 4;
        if (Math.max(Math.abs(cd[i] - nd[j]), Math.abs(cd[i + 1] - nd[j + 1]), Math.abs(cd[i + 2] - nd[j + 2])) > T) mask[y * W + x] = 1;
      }
      const seen = new Uint8Array(W * H), stack = [], d = c.img.data, maxA = Math.PI * this.o.maxR * this.o.maxR;
      for (let k = 0; k < mask.length; k++) {
        if (!mask[k] || seen[k]) continue;
        let a = 0, sx = 0, sy = 0, x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1, cr = 0, cg = 0, cb = 0;
        stack.length = 0; stack.push(k); seen[k] = 1;
        while (stack.length) {
          const q = stack.pop(), qx = q % W, qy = (q / W) | 0;
          a++; sx += qx; sy += qy; cr += d[q * 4]; cg += d[q * 4 + 1]; cb += d[q * 4 + 2];
          if (qx < x0) x0 = qx; if (qx > x1) x1 = qx; if (qy < y0) y0 = qy; if (qy > y1) y1 = qy;
          for (const nb of [q - 1, q + 1, q - W, q + W]) if (nb >= 0 && nb < mask.length && mask[nb] && !seen[nb]) { seen[nb] = 1; stack.push(nb); }
        }
        if (a < this.o.minArea || a > maxA) continue;
        const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
        if (a / (bw * bh) < 0.3 || Math.max(bw, bh) / Math.min(bw, bh) > 3.5) continue;   // not round enough
        c.cands.push({ x: sx / a + 0.5, y: sy / a + 0.5, r: Math.sqrt(a / Math.PI), col: [cr / a, cg / a, cb / a], k: c.k, t: c.t });
      }
    }
    // Link candidates into tracks and return the best ones, best first.
    // Seeds: three candidates in three frames that move at a steady speed
    // (a thrown ball does; random flicker doesn't). Each seed is then grown
    // forwards and backwards, allowing the up/down motion to flip once at
    // the bounce.
    finish() {
      const F = this.frames, W = this.W, cell = 24;
      F.forEach((f, i) => { f.i = i; f.grid = new Map(); f.cands.forEach(c => { c.i = i; const key = ((c.x / cell) | 0) + ',' + ((c.y / cell) | 0); if (!f.grid.has(key)) f.grid.set(key, []); f.grid.get(key).push(c); }); });
      const near = (f, x, y, rad) => {
        const out = [], g0 = ((x - rad) / cell) | 0, g1 = ((x + rad) / cell) | 0, h0 = ((y - rad) / cell) | 0, h1 = ((y + rad) / cell) | 0;
        for (let gx = g0; gx <= g1; gx++) for (let gy = h0; gy <= h1; gy++) { const l = f.grid.get(gx + ',' + gy); if (l) for (const c of l) if (Math.hypot(c.x - x, c.y - y) <= rad) out.push(c); }
        return out;
      };
      const sizeOk = (a, b) => { const r = (a.r + 0.7) / (b.r + 0.7); return r > 0.5 && r < 2; };
      const colD = (a, b) => Math.abs(a.col[0] - b.col[0]) + Math.abs(a.col[1] - b.col[1]) + Math.abs(a.col[2] - b.col[2]);
      // Velocities are per video frame (k), not per list entry: frames can be
      // missing (repeats removed, or skipped while the video played).
      // grow in one direction (dir = +1 forwards, -1 backwards)
      const grow = (pts, dir) => {
        let flipped = false;
        for (;;) {
          const L = pts[pts.length - 1], Q = pts[pts.length - 2], dk = (L.k - Q.k) || 1;
          const v = [(L.x - Q.x) / dk, (L.y - Q.y) / dk], sp = Math.hypot(v[0], v[1]);
          let best = null, bs = Infinity;
          for (let g = 1; g <= 3; g++) {
            const f = F[L.i + dir * g]; if (!f) break;
            const dt = f.k - L.k;
            if (Math.abs(dt) > 6) break;
            const preds = [[L.x + v[0] * dt, L.y + v[1] * dt]];
            if (!flipped) preds.push([L.x + v[0] * dt, L.y - v[1] * dt]);       // bounce: up/down flips
            const gate = 3 + 0.35 * sp * Math.abs(dt) + 0.4 * L.r;
            for (let pi = 0; pi < preds.length; pi++) for (const c of near(f, preds[pi][0], preds[pi][1], gate)) {
              if (!sizeOk(c, L)) continue;
              const sc = Math.hypot(c.x - preds[pi][0], c.y - preds[pi][1]) / gate + colD(c, L) / 250 + 0.3 * (g - 1) + 0.2 * pi;
              if (sc < bs) { bs = sc; best = { c, flip: pi === 1 }; }
            }
            if (best) break;
          }
          if (!best) return pts;
          if (best.flip) flipped = true;
          pts.push(best.c);
        }
      };
      const used = new Set(), tracks = [];
      for (let i = 0; i + 2 < F.length; i++) for (const c1 of F[i].cands) {
        if (used.has(c1)) continue;
        const k1 = F[i].k, k2 = F[i + 1].k, k3 = F[i + 2].k;
        if (k3 - k1 > 8) continue;
        for (const c2 of near(F[i + 1], c1.x, c1.y, 0.12 * W * (k2 - k1))) {
          const vx = (c2.x - c1.x) / (k2 - k1), vy = (c2.y - c1.y) / (k2 - k1), sp = Math.hypot(vx, vy);
          if (sp < 1 || !sizeOk(c1, c2) || colD(c1, c2) > 150) continue;
          const c3s = near(F[i + 2], c2.x + vx * (k3 - k2), c2.y + vy * (k3 - k2), 2 + 0.3 * sp * (k3 - k2)).filter(c => sizeOk(c, c2) && colD(c, c2) < 150);
          if (!c3s.length) continue;
          const fwd = grow([c1, c2, c3s[0]], 1);
          const back = grow([c3s[0], c2, c1], -1);
          const pts = back.slice(3).reverse().concat(fwd);
          if (pts.length >= 6) { pts.forEach(p => used.add(p)); tracks.push({ pts }); break; }
        }
      }
      const scored = tracks.map(tr => { const t = trimTrack(tr); return Object.assign(t, scoreTrack(t.pts, W)); }).filter(tr => tr.score > 0).sort((a, b) => b.score - a.score);
      this.scored = scored;
      const picks = [];
      for (const t of scored) {
        const tr = t;
        if (picks.some(p => Math.min(t.k1, p.k1) - Math.max(t.k0, p.k0) > 3)) continue;   // same stretch of video (touching is fine)
        if (tr.score < Math.max(8, 0.15 * (picks.length ? picks[0].score : 0))) break;
        picks.push(t);
        if (picks.length >= 5) break;
      }
      return picks;
    }
  }

  function scoreTrack(P, W) {
    const n = P.length;
    const disp = Math.hypot(P[n - 1].x - P[0].x, P[n - 1].y - P[0].y);
    if (disp < 0.05 * W) return { score: 0 };
    let path = 0, jumps = 0, flipsX = 0;
    for (let i = 1; i < n; i++) {
      path += Math.hypot(P[i].x - P[i - 1].x, P[i].y - P[i - 1].y) / ((P[i].k - P[i - 1].k) || 1);
      const sr = P[i].r / P[i - 1].r; if (sr > 1.8 || sr < 0.55) jumps++;
      if (i >= 2) { const a = P[i - 1].x - P[i - 2].x, b = P[i].x - P[i - 1].x; if (a * b < 0 && Math.abs(a) > 1 && Math.abs(b) > 1) flipsX++; }
    }
    const meanSpeed = path / (n - 1);
    if (meanSpeed < 0.6) return { score: 0 };
    // From behind the bowler the ball is let go above the pitch and drops
    // towards it, so it first moves DOWN the screen (until the bounce).
    const early = P[Math.max(1, Math.floor(0.6 * (n - 1)))];
    if (early.y - P[0].y < 0.02 * W) return { score: 0 };
    // Smoothness: how far each point is from the line through its neighbours
    // (median, so the one sharp corner at the bounce doesn't count).
    const devs = [];
    for (let i = 1; i < n - 1; i++) {
      const a = P[i - 1], b = P[i], c = P[i + 1], u = (b.k - a.k) / ((c.k - a.k) || 1);
      devs.push(Math.hypot(b.x - (a.x + u * (c.x - a.x)), b.y - (a.y + u * (c.y - a.y))));
    }
    const dev = median(devs);
    const smooth = 1 / (1 + Math.max(0, dev - 0.25 * meanSpeed) / 2);
    // Filmed from behind the bowler, the ball flies AWAY from the camera, so
    // it gets smaller. Things rolling towards the camera, or people walking,
    // don't. This one clue removes most wrong tracks.
    // (Median size of the first half vs the second half, so one odd blob at
    // either end can't fake it.)
    const h = Math.floor(n / 2);
    const ratio = median(P.slice(0, h).map(p => p.r)) / median(P.slice(n - h).map(p => p.r));
    const shrink = Math.min(1, Math.max(0.03, (ratio - 1) / 0.3));
    if (median(P.map(p => p.r)) < 1.4) return { score: 0 };   // specks: too small to trust
    // A delivery goes down, bounces, then rises on the screen: a clear V.
    let m = 0; for (let i = 1; i < n; i++) if (P[i].y > P[m].y) m = i;
    const vee = m >= 4 && n - 1 - m >= 3 && P[m].y - P[0].y > 0.04 * W && P[m].y - P[n - 1].y > 0.04 * W ? 2 : 1;
    const score = vee * n * smooth * shrink * Math.min(1, disp / (0.15 * W)) / (1 + 0.5 * jumps + 2 * Math.max(0, flipsX - 1));
    return { score, meanSpeed, dev, shrink, jumps, flipsX };
  }

  // The ball can be tracked a little before release (in the hand) and after
  // the pad (rolling away). Cut where the sideways motion reverses — the
  // pad sends it the other way.
  function trimTrack(tr) {
    let P = tr.pts;
    for (let i = 3; i < P.length - 1; i++) {
      const a = P[i].x - P[i - 1].x, b = P[i + 1].x - P[i].x;
      if (a * b < 0 && Math.abs(b) > 1.5 && Math.abs(a) > 1.5) { P = P.slice(0, i + 2); break; }
    }
    return { pts: P, k0: P[0].k, k1: P[P.length - 1].k };
  }

  // ------------------------------------------------------------------
  // 3d. Stumps from two taps
  // ------------------------------------------------------------------
  // The quick flow asks for just the bottom and the top of the batter's
  // stumps (middle stump). Their real height (71 cm, or what Settings says)
  // fixes the scale, and the real width:height ratio gives the two base
  // corners the camera fit needs. Height is used because a batter standing
  // in front often hides part of the stumps' width, but rarely the top or
  // the bottom.
  // which: 'left' | 'middle' | 'right' as seen in the picture. The batter
  // often hides the middle stump, so any fully visible stump will do; the
  // centre is then half a wicket (minus half a stump) to the side.
  function tapsFromBaseTop(base, top, settings, which) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    const dx = top[0] - base[0], dy = top[1] - base[1], h = Math.hypot(dx, dy);
    if (h < 8 || dy > -0.5 * h) return null;          // top must be clearly above the base
    const w = h * s.stumpWidth / s.stumpHeight, ux = -dy / h, uy = dx / h;   // across the stumps
    const off = (which === 'left' ? 1 : which === 'right' ? -1 : 0) * w * (0.5 - 0.019 / s.stumpWidth);
    const sh = (p) => [p[0] + ux * off, p[1] + uy * off], B = sh(base);
    return { farL: [B[0] - ux * w / 2, B[1] - uy * w / 2], farR: [B[0] + ux * w / 2, B[1] + uy * w / 2], top: sh(top) };
  }

  // ------------------------------------------------------------------
  // 4. Finding the bounce and the impact
  // ------------------------------------------------------------------
  // Filmed from behind the bowler, the ball moves DOWN the screen while it
  // drops towards the pitch, then UP the screen after it bounces. So the
  // bounce is the lowest point of the track (largest y). The impact is
  // where the smooth curve after the bounce suddenly breaks (the pad
  // knocks it off course) — or simply the last point we tracked.

  function detectEvents(track) {
    const P = track.filter(p => p.found);
    const n = P.length;
    if (n < 6) return { bounce: -1, impact: n - 1, reason: 'too few points' };
    // Bounce: the first point that is the lowest on screen within about
    // 1/30 s either side AND clearly lower than the points around it.
    // (Judging over time, not "next frame", makes it work at any fps.)
    let bounce = -1;
    for (let i = 1; i < n - 1; i++) {
      let a = i - 1, b = i + 1;
      while (a > 0 && P[i].t - P[a].t < 0.033) a--;
      while (b < n - 1 && P[b].t - P[i].t < 0.033) b++;
      let isMax = true;
      for (let k = a; k <= b; k++) if (P[k].y > P[i].y) { isMax = false; break; }
      if (!isMax) continue;
      const prom = Math.max(1.5, 0.4 * (P[i].r || 3));
      if (P[i].y - P[a].y >= prom && P[i].y - P[b].y >= prom) { bounce = i; break; }
    }
    // Impact: walk forward from the bounce; a point far from the curve
    // fitted to the points before it marks the deflection.
    // A single noisy point is not a deflection: the break must show in two
    // points in a row, and we wait for 5 points so the curve is reliable.
    let impact = n - 1;
    const from = bounce >= 0 ? bounce + 1 : 0;
    const off = (k, seg) => {
      const ts = seg.map(p => p.t), deg = seg.length >= 6 ? 2 : 1;
      const cx = polyfit(ts, seg.map(p => p.x), deg), cy = polyfit(ts, seg.map(p => p.y), deg);
      const e = Math.hypot(polyval(cx, P[k].t) - P[k].x, polyval(cy, P[k].t) - P[k].y);
      return e > Math.max(3, 1.5 * (P[k].r || 3));
    };
    for (let k = from + 5; k < n - 1; k++) {
      const seg = P.slice(Math.max(from, k - 10), k);
      if (off(k, seg) && off(k + 1, seg)) { impact = k - 1; break; }
    }
    if (bounce >= impact) bounce = -1; // full toss: hit the pad before bouncing
    return { bounce, impact, points: P };
  }

  // ------------------------------------------------------------------
  // 5. The analysis: speed, pitching, impact, wickets, decision
  // ------------------------------------------------------------------

  const DEFAULTS = {
    pitchLength: 20.12,       // metres between the two sets of stumps (22 yards)
    nearDistance: 20.12,      // distance from batter's stumps to the near taps
    releaseFromStumps: 1.22,  // ball released about 1.22 m in front of the bowler's stumps
    stumpWidth: 0.2286,       // metres
    stumpHeight: 0.711,       // metres
    ballDiameter: 0.072,      // leather ball; a tennis ball is about 0.067
    restitution: 0.8,         // share of forward speed kept after the bounce (an assumption)
    rightHanded: true,
    shotPlayed: true,
    calMode: 'markers',       // 'stumps' | 'markers' | 'single'
    cameraBehind: 3,          // 'single' mode only: metres behind the bowler's stumps (a guess)
    cameraHeight: 1.5,        // 'single' mode only: metres above the ground (a guess)
  };

  function circleRectOverlap(cx, cy, r, x0, x1, y0, y1) {
    if (r <= 0) return 0;
    const N = 30; let inside = 0, total = 0;
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
      const dx = ((i + 0.5) / N * 2 - 1) * r, dy = ((j + 0.5) / N * 2 - 1) * r;
      if (dx * dx + dy * dy > r * r) continue;
      total++;
      const x = cx + dx, y = cy + dy;
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) inside++;
    }
    return total ? inside / total : 0;
  }

  // Which side is "off" depends on the batter. Seen from behind the bowler,
  // a right-hander's off side is on the LEFT of the screen.
  function sideOf(X, s) { return (X < 0) === s.rightHanded ? 'off' : 'leg'; }

  function lineVerdict(X, s) {
    const half = s.stumpWidth / 2, rb = s.ballDiameter / 2;
    if (Math.abs(X) <= half) return { zone: 'in line', side: null };
    const side = sideOf(X, s);
    // Centre outside but part of the ball inside = too close to call.
    if (Math.abs(X) - rb <= half) return { zone: 'umpires call', side };
    return { zone: 'outside', side };
  }

  // The LBW law as used in reviews, checked in this order:
  //  1. Pitched outside leg stump -> not out.
  //  2. Hit the pad outside the line -> not out (outside off only counts
  //     as not out if the batter played a shot).
  //  3. Ball missing the stumps -> not out.
  //  4. Anything too close to call -> umpire's call.
  //  5. Otherwise -> out.
  function decide(pitching, impact, wickets, missSide, s) {
    if (pitching.zone === 'outside' && pitching.side === 'leg') return { decision: 'NOT OUT', reason: 'Pitched outside leg' };
    if (impact.zone === 'outside' && (impact.side === 'leg' || s.shotPlayed)) return { decision: 'NOT OUT', reason: impact.side === 'leg' ? 'Impact outside leg' : 'Impact outside off, shot played' };
    if (wickets === 'missing') return { decision: 'NOT OUT', reason: missSide === 'over' ? 'Going over the stumps' : 'Missing ' + (missSide || '') + ' stump' };
    if (impact.zone === 'umpires call' || wickets === 'umpires call' || (pitching.zone === 'umpires call' && pitching.side === 'leg')) return { decision: "UMPIRE'S CALL", reason: 'Too close to overturn' };
    return { decision: 'OUT', reason: 'Hitting the stumps' };
  }

  /**
   * analyse(points, events, calibration, settings) -> result
   * points: tracked detections [{t, x, y, r, found}] in image pixels, t in seconds.
   */
  function analyse(points, ev, cal, settings, opts) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    const P = points;
    const out = { ok: false, notes: [] };
    if (!cal || !P || P.length < 5 || ev.impact < 3) { out.notes.push('Not enough tracking to decide.'); return out; }
    const imp = P[ev.impact];
    const fullToss = ev.bounce < 0;

    // --- First guess of the bounce, straight from the pixels
    let tB, xB, yB, rB, groundB = null;
    if (!fullToss) {
      const b = ev.bounce;
      const pre = P.slice(Math.max(0, b - 6), b + 1), post = P.slice(b, ev.impact + 1);
      // Refine the bounce between frames: where the falling and rising curves meet.
      const cpre = polyfit(pre.map(p => p.t), pre.map(p => p.y), 2);
      const cpost = polyfit(post.map(p => p.t), post.map(p => p.y), Math.min(2, post.length - 1));
      tB = P[b].t;
      if (cpre && cpost) {
        const a = cpre[2] - cpost[2], bb = cpre[1] - cpost[1], c = cpre[0] - cpost[0];
        const disc = Math.sqrt(Math.max(0, bb * bb - 4 * a * c));
        const roots = Math.abs(a) < 1e-9 ? [-c / bb] : [(-bb + disc) / (2 * a), (-bb - disc) / (2 * a)];
        const lo = P[Math.max(0, b - 1)].t, hi = P[Math.min(P.length - 1, b + 1)].t;
        const good = roots.filter(r => isFinite(r) && r >= lo && r <= hi);
        if (good.length) tB = good[0];
      }
      const cxpre = polyfit(pre.map(p => p.t), pre.map(p => p.x), 1);
      xB = cxpre ? polyval(cxpre, tB) : P[b].x;
      yB = cpre ? Math.max(polyval(cpre, tB), P[b].y) : P[b].y;
      rB = median(P.slice(Math.max(0, b - 2), b + 3).map(p => p.r || 0)) || 0;
      groundB = toGround(cal, [xB, yB + rB]);
    }

    // --- Main method: fit a camera and a 3D flight with real gravity
    let m = null;
    if (cal.cam && !(opts && opts.simpleOnly)) m = physicsModel(P, ev, cal, s, fullToss, groundB, tB, opts);
    out.method = m ? 'physics' : 'simple';
    if (!m) m = simpleModel(P, ev, cal, s, fullToss, groundB, tB);

    out.speedKmh = m.speed * 3.6;
    if (!(m.speed > 3 && m.speed < 70)) out.notes.push('Speed looks unusual — check the taps, pitch length and slow-motion setting.');

    // --- The LBW rules, in order
    const pitching = fullToss ? { zone: 'full toss', side: null } : lineVerdict(m.bounceGround[0], s);
    const impact = lineVerdict(m.impactGround[0], s);
    const { decision, reason } = decide(pitching, impact, m.wickets, m.missSide, s);

    Object.assign(out, {
      ok: true, fullToss, decision, reason,
      pitching, impact, wickets: m.wickets, wicketFraction: m.frac, missSide: m.missSide,
      bounce: fullToss ? null : { t: m.tB, img: m.bounceImg, ground: m.bounceGround },
      impactPoint: (function () { const ip = P[m.impactIndex != null ? m.impactIndex : ev.impact]; return { t: ip.t, img: [ip.x, ip.y], ground: m.impactGround, index: m.impactIndex != null ? m.impactIndex : ev.impact }; })(),
      atStumps: m.atStumps, ballRadiusAtStumps: m.rS, path: m.path, flightPath: m.flightPath || null,
      fitRms: m.fitRms == null ? null : m.fitRms, flight: m.flight || null,
    });
    if (m.fitRms != null && m.fitRms > 3) out.notes.push('The tracked dots do not fit a clean flight well — the track may contain wrong detections.');
    out.problems = sanityProblems(out, s);
    return out;
  }

  // ------------------------------------------------------------------
  // Sanity checks: is the answer physically possible at all?
  // ------------------------------------------------------------------
  // The confidence number only says "small errors in the taps would not
  // change the answer". It cannot notice a BIG error, like tapping the
  // wrong things as the bowler's stumps: every shaken copy is then wrong
  // in the same way, and the confidence comes out 100%. So before showing
  // any decision we check the answer against simple facts of cricket.
  // If one fails, the setup is wrong and no decision is shown.
  function sanityProblems(out, s) {
    const probs = [], L = s.pitchLength, rel = L - s.releaseFromStumps;
    const b = out.bounce && out.bounce.ground, ip = out.impactPoint && out.impactPoint.ground;
    if (b && (b[1] < -0.5 || b[1] > rel + 0.3))
      probs.push(`The bounce came out ${b[1].toFixed(1)} m from the batter's stumps, outside the ${L.toFixed(1)} m pitch.`);
    else if (b && b[1] > 0.65 * L)
      probs.push(`The bounce came out ${b[1].toFixed(1)} m from the batter's stumps, right by the bowler's feet. Even a very short ball lands nearer the batter than that, so the pitch length or the pitch marks are probably wrong.`);
    // (The pad point's distance down the pitch is not checked: it is measured
    // a frame or two late at high speed, so in testing it often landed well
    // behind the stumps even when the decision was right. A check that
    // fires on good reviews teaches people to ignore it.)
    // Batters stand at the stumps. A pad hit many metres in front means the
    // stumps were marked too small (often: the glove tapped as the top).
    if (ip && ip[1] > 6)
      probs.push(`The pad hit came out ${ip[1].toFixed(1)} m in front of the stumps, but the batter stands next to them. The stumps were probably marked too short.`);
    if ((b && Math.abs(b[0]) > 2) || (ip && Math.abs(ip[0]) > 2))
      probs.push('The ball came out more than 2 m to the side of the stumps.');
    if (!(out.speedKmh > 15 && out.speedKmh < 200))
      probs.push(`A speed of ${Math.round(out.speedKmh)} km/h is not possible for a bowled ball.`);
    return probs;
  }

  // Taps for 'Both stumps' or 'Stumps + markers': the near pair is closer
  // to the camera, so it must sit lower in the picture and look wider.
  function checkTaps(taps, mode) {
    if (mode === 'single' || !taps.farL || !taps.farR || !taps.nearL || !taps.nearR) return null;
    const farW = Math.hypot(taps.farR[0] - taps.farL[0], taps.farR[1] - taps.farL[1]);
    const nearW = Math.hypot(taps.nearR[0] - taps.nearL[0], taps.nearR[1] - taps.nearL[1]);
    const farY = (taps.farL[1] + taps.farR[1]) / 2, nearY = (taps.nearL[1] + taps.nearR[1]) / 2;
    const what = mode === 'markers' ? 'markers' : "bowler's stumps";
    if (nearY < farY + 0.3 * farW || nearW < farW)
      return `The ${what} should look wider and sit lower in the picture than the batter's stumps, because they are nearer the camera.` +
        (mode === 'stumps' ? " If the bowler's stumps are not in the video, choose \u201cBatter's stumps only\u201d." : '');
    return null;
  }

  function wicketVerdict(Xs, Zs, R, s) {
    const frac = circleRectOverlap(Xs, -Zs, R, -s.stumpWidth / 2, s.stumpWidth / 2, -s.stumpHeight, 0);
    const wickets = frac >= 0.5 ? 'hitting' : frac > 0 ? 'umpires call' : 'missing';
    let missSide = null;
    if (wickets !== 'hitting') missSide = Zs > s.stumpHeight ? 'over' : sideOf(Xs, s);
    return { frac, wickets, missSide };
  }

  function physicsModel(P, ev, cal, s, fullToss, groundB, tB0, opts) {
    const cam = cal.cam, R = s.ballDiameter / 2;
    let pos, speed, tB = null, bounceGround = null, flight = null, rms;
    let impIdx = ev.impact;
    if (!fullToss) {
      let fl = (opts && opts.flightInit) ? fitFlightFrom(P, ev, cam, s, opts.flightInit) : fitFlight(P, ev, cam, s, groundB, tB0);
      // Let the physics decide where the impact is: keep adding dots while
      // they still sit on the clean flight path, drop end dots that don't.
      const resid = (q, k) => {
        const im = cam.project(flightPos(q, P[k].t - q[2], R)), sig = Math.max(0.7, 0.3 * (P[k].r || 2));
        return Math.hypot((im[0] - P[k].x) / sig, (im[1] - P[k].y) / sig);
      };
      for (let round = 0; round < 3; round++) {
        const before = impIdx;
        while (impIdx > ev.bounce + 3 && resid(fl.q, impIdx) > 3) impIdx--;
        if (impIdx === before) while (impIdx + 1 < P.length && resid(fl.q, impIdx + 1) < 2.5) impIdx++;
        if (impIdx === before) break;
        fl = fitFlightFrom(P, { bounce: ev.bounce, impact: impIdx }, cam, s, fl.q);
      }
      const q = fl.q;
      if (!(q[7] < -0.5) || !(q[4] < -0.5)) return null;     // ball must travel towards the batter
      // Don't trust a flight that doesn't fit the dots. On clean deliveries
      // the fit error is about 0.5–1.5; a light ball (tennis, plastic) slowed
      // by air, or a bad track, gives much more. Then use the simple method.
      if (fl.rms > 2.5) return null;
      tB = q[2]; bounceGround = [q[0], q[1]];
      pos = (t) => flightPos(q, t - q[2], R);
      // Speed: known distance (release crease to the fitted bounce spot)
      // divided by the time taken. More reliable than the fitted velocity,
      // because one camera judges distance along its own line of sight poorly.
      speed = (s.pitchLength - s.releaseFromStumps - q[1]) / Math.max(1e-3, q[2] - P[0].t);
      flight = q; rms = fl.rms;
    } else {
      const ft = fitFullToss(P, ev, cam, s);
      if (!(ft.q[4] < -0.5) || ft.rms > 2.5) return null;
      pos = ft.pos; speed = Math.hypot(ft.q[3], ft.q[4]); rms = ft.rms; flight = ft.q;
    }
    const imp2 = P[impIdx];
    const Pimp = pos(imp2.t);
    // Time when the "would-have" path reaches the stumps (Y = 0).
    const imp = imp2;
    let tS = imp.t, guard = 0;
    while (pos(tS)[1] > 0 && guard++ < 4000) tS += 0.0005;
    const S = pos(tS);
    const wv = wicketVerdict(S[0], S[2], R, s);
    const path = [];
    for (let k = 0; k <= 24; k++) path.push(cam.project(pos(imp.t + (tS - imp.t) * k / 24)));
    const flightPath = [];
    const t0 = P[0].t;
    for (let k = 0; k <= 60; k++) flightPath.push(cam.project(pos(t0 + (imp.t - t0) * k / 60)));
    const sp = cam.project(S), edge = cam.project([S[0] + R, S[1], S[2]]);
    return {
      speed, tB, bounceGround: bounceGround || [Pimp[0], Pimp[1]],
      bounceImg: bounceGround ? cam.project([bounceGround[0], bounceGround[1], 0]) : null,
      impactGround: [Pimp[0], Pimp[1]], impact3d: Pimp, stumps3d: S,
      atStumps: sp, rS: Math.abs(edge[0] - sp[0]), path, flightPath,
      frac: wv.frac, wickets: wv.wickets, missSide: wv.missSide, fitRms: rms, flight, impactIndex: impIdx,
    };
  }

  // Fallback when the camera fit fails: the older, image-only method.
  // It must GUESS how much speed the ball keeps after bouncing.
  function simpleModel(P, ev, cal, s, fullToss, groundB, tB) {
    const imp = P[ev.impact];
    const tR = P[0].t, releaseY = s.pitchLength - s.releaseFromStumps;
    const speed = fullToss ? (releaseY - 0.6) / Math.max(1e-3, imp.t - tR) : (releaseY - groundB[1]) / Math.max(1e-3, tB - tR);
    const vAfter = fullToss ? speed : speed * s.restitution;
    const Yimp = fullToss ? 0.6 : Math.max(0.05, groundB[1] - vAfter * (imp.t - tB));
    const Ximp = lateralAt(cal, imp.x, Yimp);
    const segStart = fullToss ? Math.max(0, ev.impact - 6) : ev.bounce + 1;
    const seg = P.slice(segStart, ev.impact + 1);
    const deg = seg.length >= 4 ? 2 : 1;
    const cx = polyfit(seg.map(p => p.t), seg.map(p => p.x), deg);
    const cy = polyfit(seg.map(p => p.t), seg.map(p => p.y), deg);
    const tS = imp.t + Yimp / vAfter;
    const path = [];
    for (let k = 0; k <= 20; k++) { const t = imp.t + (tS - imp.t) * k / 20; path.push([polyval(cx, t), polyval(cy, t)]); }
    const atStumps = path[path.length - 1];
    const rS = (s.ballDiameter / 2) * cal.pxPerMetreAtStumps;
    const W = cal.wicket;
    const frac = circleRectOverlap(atStumps[0], atStumps[1], rS, W.x0, W.x1, W.yTop, W.yBase);
    const wickets = frac >= 0.5 ? 'hitting' : frac > 0 ? 'umpires call' : 'missing';
    let missSide = null;
    if (wickets !== 'hitting') missSide = atStumps[1] < W.yTop ? 'over' : sideOf(atStumps[0] < (W.x0 + W.x1) / 2 ? -1 : 1, s);
    return {
      speed, tB, bounceGround: groundB || [Ximp, Yimp], bounceImg: groundB ? toImage(cal, groundB) : null,
      impactGround: [Ximp, Yimp], atStumps, rS, path, frac, wickets, missSide, fitRms: null,
    };
  }

  // Refit a flight starting from a known good answer (used by the
  // confidence runs, so each re-run is fast).
  function fitFlightFrom(P, ev, cam, s, q0) {
    const R = s.ballDiameter / 2;
    const pts = P.slice(0, ev.impact + 1);
    const res = (q) => {
      const out = [];
      for (const p of pts) {
        const X = flightPos(q, p.t - q[2], R);
        if (X[1] >= cam.C[1] - 0.3) { out.push(1e3, 1e3); continue; }
        const im = cam.project(X), sig = Math.max(0.7, 0.3 * (p.r || 2));
        out.push((im[0] - p.x) / sig, (im[1] - p.y) / sig);
      }
      return out.concat(physicsPenalty(q));
    };
    const fit = lm(res, q0.slice(), { iters: 25, steps: [1e-5, 1e-5, 1e-6, 1e-5, 1e-5, 1e-5, 1e-5, 1e-5, 1e-5] });
    return { q: fit.p, rms: fit.rms, R };
  }

  // TV replays are often in slow motion by an unknown amount. If you know
  // the real speed (the TV shows it), we can find the slow-motion factor:
  // stretch time until Plumb's measured speed matches, then decide.
  function analyseWithKnownSpeed(points, ev, cal, settings, knownKmh) {
    let scale = 1, r = null, pts = points;
    for (let it = 0; it < 4; it++) {
      pts = points.map(p => Object.assign({}, p, { t: p.t * scale }));
      r = analyse(pts, ev, cal, settings);
      if (!r.ok) return { result: r, timeScale: scale, points: pts };
      const k = r.speedKmh / knownKmh;
      scale *= k;
      if (Math.abs(k - 1) < 0.002) break;
    }
    pts = points.map(p => Object.assign({}, p, { t: p.t * scale }));
    r = analyse(pts, ev, cal, settings);
    return { result: r, timeScale: scale, points: pts };
  }

  // ------------------------------------------------------------------
  // 5b. Is this a slow-motion replay? Ask gravity.
  // ------------------------------------------------------------------
  // Everything falls at 9.81 m/s². In a replay slowed 2x the ball seems to
  // fall too gently, so the 3D flight fits the dots badly. We try several
  // speed-ups and keep the one where gravity looks right. Normal speed wins
  // unless another factor fits clearly better.
  function detectSlowMotion(points, cal, settings) {
    if (!cal || !cal.cam) return { factor: 1, points, ev: detectEvents(points) };
    const at = (k) => {
      const pts = points.map(p => Object.assign({}, p, { t: p.t / k })), ev = detectEvents(pts);
      let rms = 5;
      if (ev.bounce >= 0 && ev.impact - ev.bounce >= 3) {
        const r = analyse(pts, ev, cal, settings);
        if (r.ok && r.method === 'physics') rms = r.fitRms;
      }
      return { factor: k, points: pts, ev, rms };
    };
    const one = at(1); let best = one;
    for (const k of [1.5, 1.75, 2, 2.15, 2.3, 2.5, 2.75, 3, 3.5, 4, 5, 6, 8]) { const c = at(k); if (c.rms < best.rms) best = c; }
    return best.factor > 1 && best.rms < 1.5 && best.rms < 0.6 * one.rms ? Object.assign(best, { rmsAt1: one.rms }) : one;
  }

  // ------------------------------------------------------------------
  // 6. Confidence: re-run the decision many times with small errors
  // ------------------------------------------------------------------
  // Every measurement has some error: the tracked ball positions and your
  // taps. We shake each of them a little, many times, re-fit, and count
  // how often the decision stays the same. That share is the confidence.

  function confidence(points, ev, taps, settings, runs, base) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    const N = runs || 120, rand = rng(12345), counts = {};
    const imgScale = Math.abs(taps.farR[0] - taps.farL[0]) || 50;
    // How wrong a tap can be, in video pixels. The app passes tapSigmaPx
    // from the screen size (a finger on a small screen is less precise).
    const tapSigma = Math.max(0.8, imgScale * 0.03, s.tapSigmaPx || 0);
    for (let k = 0; k < N; k++) {
      const jt = {};
      for (const key of Object.keys(taps)) jt[key] = [taps[key][0] + gauss(rand) * tapSigma, taps[key][1] + gauss(rand) * tapSigma];
      const ss = Object.assign({}, s, { restitution: 0.7 + 0.2 * rand(), releaseFromStumps: s.releaseFromStumps + (rand() - 0.5) * 1.0 });
      // In 'single' mode the camera position is only a guess: shake it too,
      // so the confidence honestly reflects that.
      if (s.calMode === 'single') {
        ss.cameraBehind = Math.max(0.5, s.cameraBehind * (1 + 0.5 * (2 * rand() - 1)));
        ss.cameraHeight = Math.max(0.3, s.cameraHeight * (1 + 0.5 * (2 * rand() - 1)));
      }
      const cal = makeCalibration(jt, ss, base && base.cam && s.calMode !== 'single' ? base.cam.params : null);
      if (!cal) continue;
      const pts = points.map(p => {
        const sig = Math.max(0.5, 0.25 * (p.r || 2));
        return Object.assign({}, p, { x: p.x + gauss(rand) * sig, y: p.y + gauss(rand) * sig });
      });
      const r = analyse(pts, ev, cal, ss, base && base.flight ? { flightInit: base.flight } : null);
      if (!r.ok) continue;
      counts[r.decision] = (counts[r.decision] || 0) + 1;
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0) || 1;
    const shares = {};
    for (const k of Object.keys(counts)) shares[k] = counts[k] / total;
    return shares;
  }


  const api = {
    DEFAULTS, solve, polyfit, polyval, median, rng, gauss,
    homography, applyH, invert3, makeCalibration, toGround, toImage, lateralAt, lm, cameraFromParams, fitCamera, flightPos, fitFlight,
    ColorTracker, regionReader, detectEvents, toGray, estimateMotion, MotionTracker, applySim, composeSim, invertSim, IDENTITY_SIM, analyseWithKnownSpeed, nearDistanceFor, analyse, sanityProblems, checkTaps, BallFinder, AUTO_W, tapsFromBaseTop, detectSlowMotion, confidence, circleRectOverlap, lineVerdict, decide, sideOf,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PlumbCore = api;
})(typeof self !== 'undefined' ? self : this);
