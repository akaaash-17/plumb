// Export one simulated delivery (per-frame ball positions, scene geometry,
// the five calibration taps and the true answer) for make_test_video.py.
// Usage: node tests/sim_export.js <seed> <fps> <width> <height> > scene.json
const Core = require('../js/plumb-core.js');
const Sim = require('../js/plumb-sim.js');
const [seed, fps, W, H] = process.argv.slice(2).map(Number);
const s = Object.assign({}, Core.DEFAULTS, { nearDistance: 12 });
const cam = Sim.makeCamera({ pitchLength: s.pitchLength, width: W, height: H, focalPx: 2800 * W / 1920 });
const rand = Core.rng(seed);
const dl = Sim.makeDelivery(rand, { settings: s, bounceX: (rand() - 0.5) * 0.5 });
const frames = [];
const lead = 0.25, tail = 0.4, total = lead + dl.tPad + tail, rb = s.ballDiameter / 2;
for (let k = 0; k * (1 / fps) < total; k++) {
  const t = (k + 0.5) / fps - lead;       // centre of frame k
  let P = null;
  if (t >= 0) {
    P = dl.pos(Math.min(t, dl.tPad));
    if (t > dl.tPad) { const u = t - dl.tPad; P = [P[0] - 3 * u, P[1] + 1.5 * u, Math.max(rb, P[2] + 0.5 * u - 4.9 * u * u)]; }
  }
  if (!P) { frames.push(null); continue; }
  const pr = cam.project(P);
  frames.push({ u: pr.u, v: pr.v, r: cam.fpx * rb / pr.depth });
}
const proj = (X, Y, Z) => { const p = cam.project([X, Y, Z]); return [p.u, p.v]; };
const w = s.stumpWidth / 2, h = s.stumpHeight, L = s.pitchLength;
const stumpRects = [];
for (const Y of [0, L]) for (const X of [-w + 0.018, 0, w - 0.018]) stumpRects.push([proj(X - 0.018, Y, 0), proj(X + 0.018, Y, 0), proj(X + 0.018, Y, h), proj(X - 0.018, Y, h)]);
const pitch = [proj(-1.5, -1, 0), proj(1.5, -1, 0), proj(1.5, L + 1.5, 0), proj(-1.5, L + 1.5, 0)];
const markers = [proj(-w, s.nearDistance, 0), proj(w, s.nearDistance, 0)];
const taps = Sim.tapsFor(cam, s, Core.rng(1), 0.8);
const firstVisible = frames.findIndex(f => f && f.u > 0 && f.v > 0 && f.u < W && f.v < H);
const padFrame = Math.floor((dl.tPad + lead) * fps);
console.log(JSON.stringify({
  fps, W, H, frames, stumpRects, pitch, markers, taps,
  startFrame: firstVisible, endFrame: padFrame + 3, ball: frames[firstVisible] && [frames[firstVisible].u, frames[firstVisible].v],
  truth: { decision: dl.truth.decision, reason: dl.truth.reason, speedKmh: dl.speedAvg * 3.6, bounce: [dl.bounce[0], dl.bounce[1]], pad: [dl.atPad[0], dl.padY] },
  settings: { pitchLength: s.pitchLength, nearDistance: s.nearDistance },
}));
