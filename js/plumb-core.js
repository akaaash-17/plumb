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
  function makeCalibration(taps, settings, camInit) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    const w = s.stumpWidth, D = s.nearDistance;
    const src = [taps.farL, taps.farR, taps.nearR, taps.nearL];
    const dst = [[-w / 2, 0], [w / 2, 0], [w / 2, D], [-w / 2, D]];
    const H = homography(src, dst);          // image  -> ground
    const Hinv = H && invert3(H);            // ground -> image
    if (!H || !Hinv) return null;
    const baseY = (taps.farL[1] + taps.farR[1]) / 2;
    const wicketPx = Math.hypot(taps.farR[0] - taps.farL[0], taps.farR[1] - taps.farL[1]);
    const cal = {
      H, Hinv, taps,
      wicket: { x0: Math.min(taps.farL[0], taps.farR[0]), x1: Math.max(taps.farL[0], taps.farR[0]), yTop: taps.top[1], yBase: baseY },
      pxPerMetreAtStumps: wicketPx / w,
      cam: null,
    };
    // The full camera needs the picture size (to know where the centre is).
    if (s.imageW && s.imageH) {
      const cam = fitCamera(taps, s, s.imageW, s.imageH, camInit);
      // Only trust it if it explains the taps to within a few pixels and
      // the phone ends up behind the near points, above the ground.
      if (cam && cam.rms < Math.max(3, 0.15 * wicketPx) && cam.C[1] > D && cam.C[2] > 0.1) cal.cam = cam;
    }
    return cal;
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
      return out;
    };
    const fit = lm(res, q0, { iters: 100, steps: [1e-5, 1e-5, 1e-6, 1e-5, 1e-5, 1e-5, 1e-5, 1e-5, 1e-5] });
    return { q: fit.p, rms: fit.rms, R };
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
      this.hist = [];
      this.misses = 0;
    }
    init(getRegion, x, y) {
      const reg = getRegion(Math.round(x) - 3, Math.round(y) - 3, 7, 7);
      const rs = [], gs = [], bs = [];
      for (let i = 0; i < reg.width * reg.height; i++) { rs.push(reg.data[i * 4]); gs.push(reg.data[i * 4 + 1]); bs.push(reg.data[i * 4 + 2]); }
      this.target = chroma(median(rs), median(gs), median(bs));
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
        if (dist < this.tol && lr > 0.4 && lr < 2.5) mask[k] = 1;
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
    return out;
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
      tB = q[2]; bounceGround = [q[0], q[1]];
      pos = (t) => flightPos(q, t - q[2], R);
      // Speed: known distance (release crease to the fitted bounce spot)
      // divided by the time taken. More reliable than the fitted velocity,
      // because one camera judges distance along its own line of sight poorly.
      speed = (s.pitchLength - s.releaseFromStumps - q[1]) / Math.max(1e-3, q[2] - P[0].t);
      flight = q; rms = fl.rms;
    } else {
      const ft = fitFullToss(P, ev, cam, s);
      if (!(ft.q[4] < -0.5)) return null;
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
      return out;
    };
    const fit = lm(res, q0.slice(), { iters: 25, steps: [1e-5, 1e-5, 1e-6, 1e-5, 1e-5, 1e-5, 1e-5, 1e-5, 1e-5] });
    return { q: fit.p, rms: fit.rms, R };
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
      const cal = makeCalibration(jt, s, base && base.cam ? base.cam.params : null);
      if (!cal) continue;
      const pts = points.map(p => {
        const sig = Math.max(0.5, 0.25 * (p.r || 2));
        return Object.assign({}, p, { x: p.x + gauss(rand) * sig, y: p.y + gauss(rand) * sig });
      });
      const ss = Object.assign({}, s, { restitution: 0.7 + 0.2 * rand(), releaseFromStumps: s.releaseFromStumps + (rand() - 0.5) * 1.0 });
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
    homography, applyH, invert3, makeCalibration, toGround, toImage, lateralAt, lm, cameraFromParams, fitCamera, flightPos,
    ColorTracker, regionReader, detectEvents, analyse, confidence, circleRectOverlap, lineVerdict, decide, sideOf,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PlumbCore = api;
})(typeof self !== 'undefined' ? self : this);
