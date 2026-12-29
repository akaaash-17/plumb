// Synthetic benchmark: how often does Plumb get the decision right?
// Run:  node tests/benchmark.js            (prints a report)
//       node tests/benchmark.js --json     (also writes docs/benchmark.json)
const Core = require('../js/plumb-core.js');
const Sim = require('../js/plumb-sim.js');

const N = +(process.env.N || 400);
const settings = Object.assign({}, Core.DEFAULTS, { nearDistance: 12, imageW: 1920, imageH: 1080 });
const cam = Sim.makeCamera({ pitchLength: settings.pitchLength, camBehind: 3, camHeight: 1.5, focalPx: 2800, width: 1920, height: 1080 });
const LABELS = ['OUT', "UMPIRE'S CALL", 'NOT OUT'];

function run(fps, seed, method) {
  const rand = Core.rng(seed);
  const conf = {}; LABELS.forEach(a => { conf[a] = {}; LABELS.forEach(b => conf[a][b] = 0); conf[a].FAILED = 0; });
  const speedErr = [], bounceErr = [];
  let n = 0; const methods = {};
  for (let i = 0; i < N; i++) {
    const dl = Sim.makeDelivery(rand, { settings });
    const pts = Sim.film(dl, cam, rand, { fps });
    const taps = Sim.tapsFor(cam, settings, rand);
    const cal = Core.makeCalibration(taps, settings);
    const ev = Core.detectEvents(pts);
    const res = Core.analyse(ev.points, ev, cal, settings, method === 'simple' ? { simpleOnly: true } : null);
    if (res.method) methods[res.method] = (methods[res.method] || 0) + 1;
    n++;
    if (!res.ok) { conf[dl.truth.decision].FAILED++; continue; }
    conf[dl.truth.decision][res.decision]++;
    speedErr.push(Math.abs(res.speedKmh - dl.speedAvg * 3.6) / (dl.speedAvg * 3.6));
    if (res.bounce) bounceErr.push(Math.hypot(res.bounce.ground[0] - dl.bounce[0], res.bounce.ground[1] - dl.bounce[1]));
  }
  const clear = ['OUT', 'NOT OUT'];
  let right = 0, total = 0, flipped = 0;
  for (const t of clear) for (const p of LABELS) { total += conf[t][p]; if (p === t) right += conf[t][p]; if (clear.includes(p) && p !== t) flipped += conf[t][p]; }
  const pct = (a) => (100 * a).toFixed(1) + '%';
  const q = (a, k) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(k * (s.length - 1))]; };
  return {
    fps, method, methods, n, conf,
    clearCaseAccuracy: right / total,
    wrongWayRate: flipped / total,
    speedErrMedian: q(speedErr, 0.5), speedErrP90: q(speedErr, 0.9),
    bounceErrMedianCm: 100 * q(bounceErr, 0.5), bounceErrP90Cm: 100 * q(bounceErr, 0.9),
    print() {
      console.log(`\n=== ${method} method, ${fps} fps, ${n} deliveries (used: ${JSON.stringify(methods)}) ===`);
      console.log('truth \\ Plumb'.padEnd(16) + LABELS.map(l => l.padEnd(15)).join('') + 'FAILED');
      for (const t of LABELS) console.log(t.padEnd(16) + LABELS.map(p => String(conf[t][p]).padEnd(15)).join('') + conf[t].FAILED);
      console.log(`Clear-case accuracy (truth OUT or NOT OUT, Plumb agrees): ${pct(this.clearCaseAccuracy)}`);
      console.log(`Wrong-way calls (OUT given as NOT OUT or vice versa):   ${pct(this.wrongWayRate)}`);
      console.log(`Speed error: median ${pct(this.speedErrMedian)}, 90% of balls within ${pct(this.speedErrP90)}`);
      console.log(`Bounce spot error: median ${this.bounceErrMedianCm.toFixed(1)} cm, 90% within ${this.bounceErrP90Cm.toFixed(1)} cm`);
    },
  };
}

const results = [];
for (const m of (process.env.METHODS || 'simple,physics').split(',')) for (const f of [30, 60, 120, 240]) results.push(run(f, 1000 + f, m));
results.forEach(r => r.print());
if (process.argv.includes('--json')) {
  require('fs').writeFileSync(require('path').join(__dirname, '..', 'docs', 'benchmark.json'),
    JSON.stringify(results.map(({ print, ...r }) => r), null, 2));
  console.log('\nSaved docs/benchmark.json');
}
