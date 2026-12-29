// Is the confidence honest in the quick flow (batter's stumps only)?
// The true camera is 1.2-2.4 m high and 1.5-4.5 m behind; Plumb always guesses 1.6 and 3.
const C = require('../js/plumb-core.js'), S = require('../js/plumb-sim.js');
const N = +(process.env.N || 250), rand = C.rng(4242), B = {};
let alarms = 0, n = 0;
for (let i = 0; i < N; i++) {
  const s = Object.assign({}, C.DEFAULTS, { imageW: 1920, imageH: 1080, calMode: 'single', cameraBehind: 3, cameraHeight: 1.6 });
  const cam = S.makeCamera({ pitchLength: 20.12, width: 1920, height: 1080, camBehind: 1.5 + 3 * rand(), camHeight: 1.2 + 1.2 * rand() });
  const d = S.makeDelivery(rand, { settings: s }), P = S.film(d, cam, rand, { fps: 60 }), t = S.tapsFor(cam, Object.assign({}, s, { nearDistance: 20.12 }), rand);
  const cal = C.makeCalibration(t, s); if (!cal || P.length < 8) continue;
  const m = C.detectSlowMotion(P, cal, s), r = C.analyse(m.points, m.ev, cal, s); if (!r.ok) continue;
  n++; if (r.problems.length) { alarms++; continue; }
  const c = C.confidence(m.points, { bounce: m.ev.bounce, impact: r.impactPoint.index }, t, s, 60, { cam: cal.cam, flight: r.flight })[r.decision] || 0;
  const b = c >= 0.9 ? '90-100%' : c >= 0.75 ? '75-90%' : c >= 0.6 ? '60-75%' : 'under 60%';
  (B[b] = B[b] || [0, 0])[0]++; if (r.decision === d.truth.decision) B[b][1]++;
}
console.log(`${n} deliveries, "Check setup" shown wrongly on ${(100 * alarms / n).toFixed(1)}%`);
for (const k of ['90-100%', '75-90%', '60-75%', 'under 60%']) if (B[k]) console.log(`confidence ${k.padEnd(10)} n=${String(B[k][0]).padEnd(4)} actually right ${(100 * B[k][1] / B[k][0]).toFixed(0)}%`);
