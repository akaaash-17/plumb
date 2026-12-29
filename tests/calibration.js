// Is the confidence figure honest? Group deliveries by how confident Plumb
// was, and check how often it was actually right in each group.
// Run: node tests/calibration.js
const Core = require('../js/plumb-core.js');
const Sim = require('../js/plumb-sim.js');
const N = +(process.env.N || 150);
const s = Object.assign({}, Core.DEFAULTS, { nearDistance: 12, imageW: 1920, imageH: 1080, tapSigmaPx: +(process.env.TAP_SIGMA || 1.5) });
const cam = Sim.makeCamera({ pitchLength: s.pitchLength });
const out = {};
for (const fps of [30, 60, 240]) {
  const rand = Core.rng(500 + fps);
  const buckets = { 'very sure (>= 90%)': [0, 0], 'fairly sure (60-90%)': [0, 0], 'unsure (< 60%)': [0, 0] };
  for (let i = 0; i < N; i++) {
    const dl = Sim.makeDelivery(rand, { settings: s });
    const pts = Sim.film(dl, cam, rand, { fps });
    const taps = Sim.tapsFor(cam, s, rand);
    const cal = Core.makeCalibration(taps, s);
    const ev = Core.detectEvents(pts);
    const r = Core.analyse(ev.points, ev, cal, s);
    if (!r.ok) continue;
    const c = Core.confidence(ev.points, { bounce: ev.bounce, impact: r.impactPoint.index }, taps, s, 60, { cam: cal.cam, flight: r.flight });
    const conf = c[r.decision] || 0;
    const key = conf >= 0.9 ? 'very sure (>= 90%)' : conf >= 0.6 ? 'fairly sure (60-90%)' : 'unsure (< 60%)';
    buckets[key][0] += r.decision === dl.truth.decision ? 1 : 0; buckets[key][1]++;
  }
  console.log(`\n${fps} fps`);
  for (const [k, [right, n]] of Object.entries(buckets)) console.log(`  ${k.padEnd(22)} ${String(n).padStart(4)} balls, right ${n ? (100 * right / n).toFixed(0) : '-'}%`);
  out[fps] = buckets;
}
if (process.argv.includes('--json')) require('fs').writeFileSync(require('path').join(__dirname, '..', 'docs', 'calibration.json'), JSON.stringify(out, null, 2));
