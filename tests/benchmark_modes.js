// How accurate is each setup mode, on the kinds of video people really have?
// Run: node tests/benchmark_modes.js        (add --json to save docs/benchmark_modes.json)
const Core = require('../js/plumb-core.js');
const Sim = require('../js/plumb-sim.js');
const N = +(process.env.N || 300);
const L = Core.DEFAULTS.pitchLength;

// Two kinds of camera:
//  phone: 3 m behind the bowler's stumps, chest height, zoomed about 2x
//  tv:    60 m behind, 6 m up, long zoom (like a broadcast end-on camera)
const CAMS = {
  phone: () => ({ camBehind: 3, camHeight: 1.5, focalPx: 2800 }),
  tv: () => ({ camBehind: 60, camHeight: 6, focalPx: 10500, lookHeight: 0.6 }),
};

const SCENARIOS = [
  { name: 'Phone, stumps + markers (12 m)', cam: 'phone', mode: 'markers', near: 12, fps: 60 },
  { name: 'TV view, both stumps', cam: 'tv', mode: 'stumps', fps: 50 },
  { name: 'Phone, batter\'s stumps only (camera position guessed)', cam: 'phone', mode: 'single', fps: 60, guess: { behind: 3, height: 1.5 }, truthRange: { behind: [1.5, 4.5], height: [1.0, 2.0] } },
  { name: 'TV view, batter\'s stumps only (camera position guessed)', cam: 'tv', mode: 'single', fps: 50, guess: { behind: 60, height: 6 }, truthRange: { behind: [40, 85], height: [4, 9] } },
  { name: 'TV replay slowed 4x, speed from the TV used', cam: 'tv', mode: 'stumps', fps: 50, slow: 4, knownSpeed: true },
];

function run(sc, seed) {
  const rand = Core.rng(seed);
  let right = 0, total = 0, wrongWay = 0, fails = 0, alarms = 0, runs = 0;
  const speedErr = [];
  for (let i = 0; i < N; i++) {
    const c = CAMS[sc.cam]();
    if (sc.truthRange) {
      c.camBehind = sc.truthRange.behind[0] + rand() * (sc.truthRange.behind[1] - sc.truthRange.behind[0]);
      c.camHeight = sc.truthRange.height[0] + rand() * (sc.truthRange.height[1] - sc.truthRange.height[0]);
      c.focalPx = c.focalPx * (L + c.camBehind) / (L + (sc.cam === 'tv' ? 60 : 3)); // keep the stumps about the same size
    }
    const cam = Sim.makeCamera(Object.assign({ pitchLength: L, width: 1920, height: 1080 }, c));
    const s = Object.assign({}, Core.DEFAULTS, { imageW: 1920, imageH: 1080, calMode: sc.mode, nearDistance: sc.near || L });
    if (sc.guess) { s.cameraBehind = sc.guess.behind; s.cameraHeight = sc.guess.height; }
    const dl = Sim.makeDelivery(rand, { settings: s });
    let pts = Sim.film(dl, cam, rand, { fps: sc.fps });
    const taps = Sim.tapsFor(cam, Object.assign({}, s, { nearDistance: Core.nearDistanceFor(s) }), rand);
    const cal = Core.makeCalibration(taps, s);
    if (!cal || pts.length < 8) { fails++; continue; }
    if (sc.slow) pts = pts.map(p => Object.assign({}, p, { t: p.t * sc.slow }));   // the video plays slowly
    const ev = Core.detectEvents(pts);
    let r;
    if (sc.knownSpeed) r = Core.analyseWithKnownSpeed(ev.points, ev, cal, s, dl.speedAvg * 3.6).result;
    else r = Core.analyse(ev.points, ev, cal, s);
    if (!r.ok) { fails++; continue; }
    // A valid setup should never trip the "check setup" alarms.
    runs++; if (r.problems.length || Core.checkTaps(taps, sc.mode)) { alarms++; if (process.env.WHY) console.log(sc.name.slice(0,12), Core.checkTaps(taps, sc.mode) ? "TAPS" : r.problems.join(" | ")); }
    const t = dl.truth.decision;
    if (t !== "UMPIRE'S CALL") {
      total++;
      if (r.decision === t) right++;
      if (r.decision !== t && r.decision !== "UMPIRE'S CALL") wrongWay++;
    }
    if (!sc.knownSpeed) speedErr.push(Math.abs(r.speedKmh - dl.speedAvg * 3.6) / (dl.speedAvg * 3.6));
  }
  const med = speedErr.length ? Core.median(speedErr) : null;
  return { name: sc.name, n: N, fails, clearCaseAccuracy: right / total, wrongWayRate: wrongWay / total, speedErrMedian: med, falseAlarmRate: alarms / runs };
}

const out = SCENARIOS.map((sc, i) => run(sc, 7000 + i));
const pct = (v) => v == null ? '—' : (100 * v).toFixed(1) + '%';
console.log('Scenario'.padEnd(58) + 'right'.padEnd(9) + 'wrong-way'.padEnd(11) + 'speed err'.padEnd(11) + 'failed'.padEnd(8) + 'false alarm');
for (const r of out) console.log(r.name.padEnd(58) + pct(r.clearCaseAccuracy).padEnd(9) + pct(r.wrongWayRate).padEnd(11) + pct(r.speedErrMedian).padEnd(11) + String(r.fails).padEnd(8) + pct(r.falseAlarmRate));
if (process.argv.includes('--json')) require('fs').writeFileSync(require('path').join(__dirname, '..', 'docs', 'benchmark_modes.json'), JSON.stringify(out, null, 2));
