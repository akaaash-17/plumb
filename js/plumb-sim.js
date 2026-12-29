/*
 * Plumb simulator — makes fake deliveries where we KNOW the true answer.
 *
 * Real clips have no ground truth: nobody knows for sure whether the ball
 * would have hit the stumps. So, to measure Plumb honestly, we build a
 * virtual camera, throw virtual balls with real physics (gravity, bounce),
 * film them at 30 / 60 / 240 fps with a little pixel noise, and check
 * Plumb's answer against the truth. See docs/EVALUATION.md.
 */
(function (root) {
  'use strict';
  const Core = (typeof module !== 'undefined' && module.exports) ? require('./plumb-core.js') : root.PlumbCore;
  const G = 9.81;

  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };

  // A pinhole camera standing behind the bowler's stumps, looking down the pitch.
  function makeCamera(o) {
    const C = [o.camX || 0, o.pitchLength + (o.camBehind || 3), o.camHeight || 1.5];
    const target = [0, 0, o.lookHeight || 0.35];
    const f = norm(sub(target, C));
    const right = norm(cross([0, 0, 1], f));
    const down = cross(right, f);
    const W = o.width || 1920, H = o.height || 1080, fpx = o.focalPx || 2800;
    function project(P) {
      const v = sub(P, C);
      const zc = dot(v, f);
      return { u: W / 2 + fpx * dot(v, right) / zc, v: H / 2 + fpx * dot(v, down) / zc, depth: zc };
    }
    return { C, W, H, fpx, project };
  }

  // One delivery with physics. Returns the true path and the true verdict.
  function makeDelivery(rand, o) {
    const s = Object.assign({}, Core.DEFAULTS, o.settings || {});
    const rb = s.ballDiameter / 2;
    const speed = (o.speedKmh || (70 + 70 * rand())) / 3.6;
    const release = [(rand() - 0.5) * 0.6, s.pitchLength - s.releaseFromStumps + (rand() - 0.5) * 0.4, 2.0 + (rand() - 0.5) * 0.3];
    const bounce = [o.bounceX != null ? o.bounceX : (rand() - 0.5) * 0.7, o.bounceY != null ? o.bounceY : 2 + 6 * rand(), rb];
    const padY = o.padY != null ? o.padY : 0.3 + 1.3 * rand();
    const eh = o.trueRestitution || (0.7 + 0.2 * rand());   // speed kept after bounce (truth)
    const ez = 0.45 + 0.2 * rand();                          // bounciness (truth)
    const drift = (rand() - 0.5) * 0.25;                     // sideways movement off the pitch (seam/spin), m/s
    const dh = Math.hypot(bounce[0] - release[0], bounce[1] - release[1]);
    const t1 = dh / speed;
    const vx = (bounce[0] - release[0]) / t1, vy = (bounce[1] - release[1]) / t1;
    const vz0 = (rb - release[2] + 0.5 * G * t1 * t1) / t1;
    const vzB = vz0 - G * t1;
    const vx2 = vx * eh + drift, vy2 = vy * eh, vz2 = -vzB * ez;
    function pos(t) {
      if (t <= t1) return [release[0] + vx * t, release[1] + vy * t, release[2] + vz0 * t - 0.5 * G * t * t];
      const u = t - t1;
      return [bounce[0] + vx2 * u, bounce[1] + vy2 * u, Math.max(rb, rb + vz2 * u - 0.5 * G * u * u)];
    }
    const tPad = t1 + (bounce[1] - padY) / -vy2;
    const tStumps = t1 + bounce[1] / -vy2;
    const atPad = pos(tPad), atStumps = pos(tStumps);
    // Truth, decided by the same rules Plumb uses.
    const pitching = Core.lineVerdict(bounce[0], s);
    const impact = Core.lineVerdict(atPad[0], s);
    const frac = Core.circleRectOverlap(atStumps[0], -atStumps[2], rb, -s.stumpWidth / 2, s.stumpWidth / 2, -s.stumpHeight, 0);
    const wickets = frac >= 0.5 ? 'hitting' : frac > 0 ? 'umpires call' : 'missing';
    let missSide = null;
    if (wickets !== 'hitting') missSide = atStumps[2] > s.stumpHeight ? 'over' : Core.sideOf(atStumps[0], s);
    const truth = Core.decide(pitching, impact, wickets, missSide, s);
    return { s, pos, t1, tPad, tStumps, release, bounce, padY, atPad, atStumps, speedAvg: speed, pitching, impact, wickets, frac, truth };
  }

  // Film a delivery: tracked points as a perfect tracker would see them,
  // plus pixel noise, missed frames and a few frames after the pad hit.
  function film(dl, cam, rand, o) {
    const fps = o.fps || 30, noise = o.noisePx == null ? 0.6 : o.noisePx, miss = o.missRate || 0.03;
    const pts = [];
    const phase = rand() / fps;
    const rb = dl.s.ballDiameter / 2;
    for (let t = phase; t <= dl.tPad + 4 / fps; t += 1 / fps) {
      let P = dl.pos(Math.min(t, dl.tPad));
      if (t > dl.tPad) { const u = t - dl.tPad; P = [P[0] - 3 * u, P[1] + 1.5 * u, P[2] + 0.5 * u]; } // knocked away by the pad
      const pr = cam.project(P);
      if (pr.u < 0 || pr.v < 0 || pr.u > cam.W || pr.v > cam.H) continue;
      const r = cam.fpx * rb / pr.depth;
      const sig = noise + 0.08 * r * (fps <= 30 ? 1 : 0.5);   // motion blur makes the centre less precise
      if (pts.length > 2 && rand() < miss) continue;
      pts.push({ t, x: pr.u + Core.gauss(rand) * sig, y: pr.v + Core.gauss(rand) * sig, r, found: true });
    }
    return pts;
  }

  function tapsFor(cam, s, rand, tapNoise) {
    const n = () => Core.gauss(rand) * (tapNoise == null ? 1.5 : tapNoise);
    const w = s.stumpWidth / 2, D = s.nearDistance;
    const P = (X, Y, Z) => { const p = cam.project([X, Y, Z]); return [p.u + n(), p.v + n()]; };
    return { farL: P(-w, 0, 0), farR: P(w, 0, 0), nearR: P(w, D, 0), nearL: P(-w, D, 0), top: P(0, 0, s.stumpHeight) };
  }

  const api = { makeCamera, makeDelivery, film, tapsFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PlumbSim = api;
})(typeof self !== 'undefined' ? self : this);
