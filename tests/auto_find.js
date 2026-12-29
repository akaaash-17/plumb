// Run the automatic ball finder on a video file (decoded with ffmpeg).
//   node tests/auto_find.js video.mp4 [fromSec] [toSec]
const { spawnSync, execSync } = require('child_process');
const Core = require('../js/plumb-core.js');
const [, , file, from = '0', to = '99'] = process.argv;
const info = JSON.parse(execSync(`ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate -of json "${file}"`)).streams[0];
const [a, b] = info.r_frame_rate.split('/').map(Number), fps = a / b;
const W = Core.AUTO_W, H = Math.round(W * info.height / info.width / 2) * 2;
const raw = spawnSync('ffmpeg', ['-v', 'error', '-ss', from, '-to', to, '-i', file, '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 2e9 }).stdout;
const size = W * H * 4, n = raw.length / size, k0 = Math.round(+from * fps);
const bf = new Core.BallFinder(W, H);
const t0 = Date.now();
for (let i = 0; i < n; i++) bf.push({ data: raw.subarray(i * size, (i + 1) * size), width: W, height: H }, k0 + i, (k0 + i) / fps);
const picks = bf.finish();
const sc = info.width / W;
console.log(`${n} frames, ${bf.repeats} repeated, ${((Date.now() - t0) / n).toFixed(1)} ms/frame, ${bf.frames.reduce((s, f) => s + f.cands.length, 0)} candidates`);
for (const p of picks) console.log(`frames ${p.k0}-${p.k1}  pts ${p.pts.length}  score ${p.score.toFixed(1)}  start (${(p.pts[0].x * sc).toFixed(0)},${(p.pts[0].y * sc).toFixed(0)})  ` +
  p.pts.map(q => `${q.k}:${(q.x * sc).toFixed(0)},${(q.y * sc).toFixed(0)}r${q.r.toFixed(1)}`).join(" ") + ` shrink ${p.shrink} dev ${(p.dev||0).toFixed(2)} sp ${(p.meanSpeed||0).toFixed(1)} j ${p.jumps} fx ${p.flipsX}`);
