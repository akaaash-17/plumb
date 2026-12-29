// Unit tests for the maths. Run: node tests/test_core.js
// Each test checks one idea from docs/LESSONS.md against a known answer.
const assert = require('assert');
const Core = require('../js/plumb-core.js');
const Sim = require('../js/plumb-sim.js');
let passed = 0;
function test(name, fn) { try { fn(); passed++; console.log('  ok  ', name); } catch (e) { console.error('  FAIL', name, '\n      ', e.message); process.exitCode = 1; } }
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b}, got ${a} (tolerance ${tol})`);

test('polyfit recovers a parabola exactly', () => {
  const ts = [0.80, 0.81, 0.82, 0.83, 0.84], ys = ts.map(t => 3 - 2 * t + 5 * t * t);
  const c = Core.polyfit(ts, ys, 2);
  near(Core.polyval(c, 0.9), 3 - 1.8 + 4.05, 1e-6);
});

test('homography maps four points and inverts', () => {
  const src = [[100, 400], [140, 400], [260, 700], [20, 700]], dst = [[-0.1, 0], [0.1, 0], [0.1, 12], [-0.1, 12]];
  const H = Core.homography(src, dst), Hi = Core.invert3(H);
  src.forEach((p, i) => { const g = Core.applyH(H, p); near(g[0], dst[i][0], 1e-9); near(g[1], dst[i][1], 1e-9); });
  const back = Core.applyH(Hi, Core.applyH(H, [150, 555])); near(back[0], 150, 1e-6); near(back[1], 555, 1e-6);
});

test('camera fit recovers where the phone is (from 5 taps)', () => {
  const s = Object.assign({}, Core.DEFAULTS, { nearDistance: 12, imageW: 1920, imageH: 1080 });
  const cam = Sim.makeCamera({ pitchLength: s.pitchLength });
  const cal = Core.makeCalibration(Sim.tapsFor(cam, s, Core.rng(1), 0), s);
  assert.ok(cal.cam, 'camera fit failed');
  near(cal.cam.C[1], cam.C[1], 0.05, 'distance');
  near(cal.cam.C[2], cam.C[2], 0.02, 'height');
  near(cal.cam.f, cam.fpx, 10, 'zoom');
});

test('tracker follows a red ball across synthetic frames', () => {
  const W = 320, H = 240;
  const frame = (bx, by) => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, inBall = (x - bx) ** 2 + (y - by) ** 2 <= 16;
      data[i] = inBall ? 200 : 60; data[i + 1] = inBall ? 30 : 120; data[i + 2] = inBall ? 35 : 60; data[i + 3] = 255;
    }
    return Core.regionReader({ data, width: W, height: H });
  };
  const tr = new Core.ColorTracker({ width: W, height: H });
  tr.init(frame(40, 200), 40, 200);
  for (let k = 1; k <= 20; k++) {
    const x = 40 + 10 * k, y = 200 - 6 * k + 0.2 * k * k;
    const d = tr.step(frame(x, y));
    assert.ok(d, 'lost the ball at step ' + k);
    near(d.x, x, 1, 'x'); near(d.y, y, 1, 'y');
  }
});

test('bounce and impact are found on a clean delivery', () => {
  const s = Object.assign({}, Core.DEFAULTS, { nearDistance: 12 });
  const cam = Sim.makeCamera({ pitchLength: s.pitchLength });
  const rand = Core.rng(7);
  const dl = Sim.makeDelivery(rand, { settings: s, bounceY: 5, bounceX: 0, padY: 0.8 });
  const pts = Sim.film(dl, cam, rand, { fps: 120, noisePx: 0, missRate: 0 });
  const ev = Core.detectEvents(pts);
  assert.ok(ev.bounce > 0, 'no bounce found');
  near(pts[ev.bounce].t, dl.t1, 1.5 / 120, 'bounce time');
});

test('physics fit gets a straight, full ball right (OUT) and the speed within 3%', () => {
  const s = Object.assign({}, Core.DEFAULTS, { nearDistance: 12, imageW: 1920, imageH: 1080 });
  const cam = Sim.makeCamera({ pitchLength: s.pitchLength });
  const rand = Core.rng(7);
  const dl = Sim.makeDelivery(rand, { settings: s, bounceY: 5, bounceX: 0, padY: 0.8, speedKmh: 110 });
  const pts = Sim.film(dl, cam, rand, { fps: 120 });
  const ev = Core.detectEvents(pts);
  const r = Core.analyse(ev.points, ev, Core.makeCalibration(Sim.tapsFor(cam, s, rand), s), s);
  assert.strictEqual(dl.truth.decision, 'OUT');
  assert.strictEqual(r.method, 'physics');
  assert.strictEqual(r.decision, 'OUT');
  near(r.speedKmh, dl.speedAvg * 3.6, 0.03 * dl.speedAvg * 3.6, 'speed');
});

test('LBW rules: pitched outside leg is never out', () => {
  const s = Object.assign({}, Core.DEFAULTS);
  const d = Core.decide({ zone: 'outside', side: 'leg' }, { zone: 'in line' }, 'hitting', null, s);
  assert.strictEqual(d.decision, 'NOT OUT');
});

test('LBW rules: outside off with no shot can still be out', () => {
  const s = Object.assign({}, Core.DEFAULTS, { shotPlayed: false });
  const d = Core.decide({ zone: 'in line' }, { zone: 'outside', side: 'off' }, 'hitting', null, s);
  assert.strictEqual(d.decision, 'OUT');
});

test("LBW rules: clipping the stumps is umpire's call", () => {
  const s = Object.assign({}, Core.DEFAULTS);
  const d = Core.decide({ zone: 'in line' }, { zone: 'in line' }, 'umpires call', 'leg', s);
  assert.strictEqual(d.decision, "UMPIRE'S CALL");
});

test('off and leg swap for a left-hander', () => {
  assert.strictEqual(Core.sideOf(-0.3, { rightHanded: true }), 'off');
  assert.strictEqual(Core.sideOf(-0.3, { rightHanded: false }), 'leg');
});

test("wrong bowler's-stumps taps are caught before analysis", () => {
  const far = { farL: [1032, 540], farR: [1054, 540] };
  assert.ok(Core.checkTaps(Object.assign({ nearL: [950, 470], nearR: [1150, 470] }, far), 'stumps'), 'near pair above the batter');
  assert.ok(Core.checkTaps(Object.assign({ nearL: [1035, 700], nearR: [1050, 700] }, far), 'stumps'), 'near pair narrower');
  assert.strictEqual(Core.checkTaps(Object.assign({ nearL: [700, 1000], nearR: [1200, 1000] }, far), 'stumps'), null);
  assert.strictEqual(Core.checkTaps(far, 'single'), null);
});

test('impossible answers are flagged instead of decided', () => {
  const s = Object.assign({}, Core.DEFAULTS);
  const bad = { speedKmh: -855, bounce: { ground: [0.05, 23.8] }, impactPoint: { ground: [0.3, 28.6] } };
  assert.ok(Core.sanityProblems(bad, s).length >= 2, 'bounce beyond the pitch and a negative speed');
  const good = { speedKmh: 120, bounce: { ground: [0.05, 5.2] }, impactPoint: { ground: [0.02, 1.6] } };
  assert.strictEqual(Core.sanityProblems(good, s).length, 0);
});

console.log(`\n${passed} tests passed`);
