/*
 * Plumb app: screens, taps and video. The thinking happens in plumb-core.js.
 */
(function () {
  'use strict';
  const Core = window.PlumbCore, Review = window.PlumbReview;
  const $ = (id) => document.getElementById(id);
  const video = $('video');

  // ---------------------------------------------------------------- settings
  const SKEY = 'plumb.settings.v1', RKEY = 'plumb.reviews.v1';
  const defaults = { pitchLength: 20.12, nearDistance: 20.12, stumpWidthCm: 22.86, stumpHeightCm: 71.1, ball: '0.072', hand: 'R', slowmo: '1', fpsFallback: '30' };
  let settings = Object.assign({}, defaults, load(SKEY, {}));
  function load(k, d) { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage may be off */ } }
  function coreSettings() {
    return {
      pitchLength: +settings.pitchLength, nearDistance: +settings.nearDistance,
      stumpWidth: settings.stumpWidthCm / 100, stumpHeight: settings.stumpHeightCm / 100,
      ballDiameter: +settings.ball, rightHanded: settings.hand !== 'L', shotPlayed: $('ev-shot').checked,
      imageW: video.videoWidth, imageH: video.videoHeight,
      tapSigmaPx: tapSigmaPx(),
    };
  }
  // A careful finger with the fine-adjust slide is good to about half a
  // screen pixel. Convert that to video pixels for the confidence runs.
  function tapSigmaPx() {
    const r = $('stage-cal').getBoundingClientRect();
    return r.width > 0 && video.videoWidth ? 0.5 * video.videoWidth / r.width : 0;
  }

  // ---------------------------------------------------------------- state
  const st = { fps: 30, start: null, end: null, calFrame: 'start', taps: {}, tapOrder: [], ball: null,
               points: [], ev: null, result: null, conf: null, cal: null, review: null, checkQueue: [] };
  const slow = () => +settings.slowmo || 1;
  const frameTime = (k) => (k + 0.5) / st.fps;                 // media time of frame k
  const frameOf = (t) => Math.max(0, Math.floor(t * st.fps + 1e-6));
  const mediaTime = (p) => p.t * slow();                         // our points store real time

  // ---------------------------------------------------------------- navigation
  const titles = { home: 'Plumb', record: 'Record', trim: '1 · Pick the delivery', cal: '2 · Mark the pitch', ball: '3 · Find the ball',
    events: '4 · Check bounce and pad', result: 'Review', check: 'Tracking check', stats: 'My reviews', settings: 'Settings' };
  const history = ['home'];
  function show(name, push) {
    document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === 's-' + name));
    $('title').textContent = titles[name] || 'Plumb';
    if (push !== false && history[history.length - 1] !== name) history.push(name);
    $('btn-back').hidden = history.length <= 1;
    window.scrollTo(0, 0);
    if (name !== 'record') stopCamera();
  }
  $('btn-back').onclick = () => { if (history.length > 1) { history.pop(); show(history[history.length - 1], false); redraw(); } };
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms || 2600);
  }

  // ---------------------------------------------------------------- video helpers
  // Seeking is the slippery part of browser video: 'seeked' can fire
  // before the new picture is ready. Where the browser supports it we also
  // wait for requestVideoFrameCallback, which fires once the frame is shown.
  function seek(t) {
    return new Promise((resolve) => {
      t = Math.max(0, Math.min(video.duration - 1e-3, t));
      if (Math.abs(video.currentTime - t) < 1e-6) { resolve(); return; }
      let seeked = false, shown = !('requestVideoFrameCallback' in video), finished = false;
      const finish = () => { if (finished || !seeked || !shown) return; finished = true; video.removeEventListener('seeked', onSeeked); resolve(); };
      const onSeeked = () => { seeked = true; finish(); };
      if (!shown) video.requestVideoFrameCallback(() => { shown = true; finish(); });
      video.addEventListener('seeked', onSeeked);
      setTimeout(() => { shown = true; seeked = true; finish(); }, 1500);
      video.currentTime = t;
    });
  }
  async function loadVideo(src) {
    video.src = typeof src === 'string' ? src : URL.createObjectURL(src);
    await new Promise((res, rej) => { video.onloadeddata = res; video.onerror = () => rej(new Error('This video could not be opened.')); });
    if (!isFinite(video.duration)) { // some recordings report Infinity until scanned
      video.currentTime = 1e7; await new Promise(r => video.addEventListener('seeked', r, { once: true }));
    }
    st.fps = (await detectFps()) || +settings.fpsFallback;
    st.start = st.end = null; st.points = []; st.result = null; st.taps = {}; st.tapOrder = [];
    $('fps-label').textContent = `${video.videoWidth}×${video.videoHeight}, ${st.fps} fps detected` + (slow() > 1 ? `, slowed ${slow()}x` : '');
    $('scrub').max = Math.floor(video.duration * st.fps) - 1;
    $('scrub').value = 0;
    updateTrimLabel();
    await seek(frameTime(0));
  }
  // Frame rate: play a moment and read the time stamp of every frame shown.
  async function detectFps() {
    if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) return null;
    const times = [];
    await seek(0);
    await new Promise((resolve) => {
      let n = 0;
      const cb = (now, meta) => { times.push(meta.mediaTime); if (++n < 24 && !video.paused) video.requestVideoFrameCallback(cb); else resolve(); };
      video.requestVideoFrameCallback(cb);
      video.playbackRate = 0.5;
      video.play().catch(resolve);
      setTimeout(resolve, 2500);
    });
    video.pause(); video.playbackRate = 1;
    const d = []; for (let i = 1; i < times.length; i++) if (times[i] > times[i - 1]) d.push(times[i] - times[i - 1]);
    if (d.length < 4) return null;
    const raw = 1 / Core.median(d);
    const common = [24, 25, 30, 48, 50, 60, 90, 100, 120, 240];
    const best = common.reduce((a, b) => Math.abs(b - raw) < Math.abs(a - raw) ? b : a);
    return Math.abs(best - raw) / best < 0.12 ? best : Math.round(raw);
  }

  // ---------------------------------------------------------------- stage drawing
  // A stage is a canvas showing the current video frame with overlays.
  function stage(id) {
    const cv = $(id), ctx = cv.getContext('2d');
    const vw = video.videoWidth || 16, vh = video.videoHeight || 9;
    const w = Math.min(vw, 1280);
    if (cv.width !== w) { cv.width = w; cv.height = Math.round(w * vh / vw); }
    const sc = cv.width / vw;
    ctx.drawImage(video, 0, 0, cv.width, cv.height);
    return { cv, ctx, sc };
  }
  function dot(ctx, p, sc, col, r, label) {
    ctx.save(); ctx.fillStyle = col; ctx.strokeStyle = '#000'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(p[0] * sc, p[1] * sc, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    if (label) { ctx.font = '600 14px system-ui'; ctx.fillStyle = '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 3; ctx.strokeText(label, p[0] * sc + r + 3, p[1] * sc - r); ctx.fillText(label, p[0] * sc + r + 3, p[1] * sc - r); }
    ctx.restore();
  }
  function line(ctx, a, b, sc, col, w) { ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = w || 2; ctx.beginPath(); ctx.moveTo(a[0] * sc, a[1] * sc); ctx.lineTo(b[0] * sc, b[1] * sc); ctx.stroke(); ctx.restore(); }

  // Precise picking: press, drag to aim with a magnifier, lift to set.
  function picker(id, onPick, drawBase) {
    const cv = $(id);
    let active = false;
    const toVideo = (e) => {
      const rect = cv.getBoundingClientRect();
      const x = (e.clientX - rect.left) * (cv.width / rect.width), y = (e.clientY - rect.top) * (cv.height / rect.height);
      const sc = cv.width / video.videoWidth;
      return [x / sc, y / sc, x, y];
    };
    const loupe = (p) => {
      drawBase();
      const ctx = cv.getContext('2d'), Z = 3, R = Math.round(cv.width * 0.12);
      const lx = p[2] < cv.width / 2 ? cv.width - R - 10 : R + 10, ly = R + 10;
      ctx.save(); ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.clip();
      const sc = cv.width / video.videoWidth, src = R / Z / sc;
      ctx.drawImage(video, p[0] - src, p[1] - src, src * 2, src * 2, lx - R, ly - R, R * 2, R * 2);
      ctx.restore();
      ctx.save(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = '#e4323c'; ctx.beginPath(); ctx.moveTo(lx - 10, ly); ctx.lineTo(lx + 10, ly); ctx.moveTo(lx, ly - 10); ctx.lineTo(lx, ly + 10); ctx.stroke(); ctx.restore();
    };
    // Fine adjust: after the first touch, the point moves at a third of the
    // finger's speed, so you can place it more precisely than one screen pixel.
    let anchor = null, start = null, cur = null;
    const fine = (e) => {
      const rect = cv.getBoundingClientRect(), k = (video.videoWidth / rect.width) / 3;
      const x = anchor[0] + (e.clientX - start[0]) * k, y = anchor[1] + (e.clientY - start[1]) * k;
      const sc = cv.width / video.videoWidth;
      return [x, y, x * sc, y * sc];
    };
    cv.addEventListener('pointerdown', (e) => { active = true; cv.setPointerCapture(e.pointerId); anchor = toVideo(e); start = [e.clientX, e.clientY]; cur = anchor; loupe(cur); e.preventDefault(); });
    cv.addEventListener('pointermove', (e) => { if (active) { cur = fine(e); loupe(cur); } });
    cv.addEventListener('pointerup', (e) => { if (!active) return; active = false; cur = fine(e); onPick([cur[0], cur[1]]); });
    cv.addEventListener('pointercancel', () => { active = false; drawBase(); });
  }

  // ---------------------------------------------------------------- HOME
  $('file-input').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { await loadVideo(f); show('trim'); drawTrim(); } catch (err) { toast(err.message); }
    e.target.value = '';
  };
  $('btn-stats').onclick = () => { show('stats'); drawStats(); };
  $('btn-settings').onclick = () => { fillSettings(); show('settings'); };

  // ---------------------------------------------------------------- RECORD
  let camStream = null, recorder = null, recChunks = [];
  $('btn-record').onclick = async () => {
    show('record');
    try {
      camStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } } });
      $('live').srcObject = camStream;
      const fr = camStream.getVideoTracks()[0].getSettings().frameRate;
      $('rec-hint').textContent = `Camera running at about ${Math.round(fr || 30)} fps. For more accuracy, record in your camera app's slow-motion mode and open the file instead.`;
    } catch (e) { toast('Camera not available here. Open a video instead.'); show('home'); }
  };
  $('btn-rec-toggle').onclick = async () => {
    if (!camStream) return;
    if (!recorder) {
      const types = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
      const mime = types.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
      recorder = new MediaRecorder(camStream, mime ? { mimeType: mime, videoBitsPerSecond: 12e6 } : undefined);
      recChunks = []; recorder.ondataavailable = e => e.data.size && recChunks.push(e.data);
      recorder.start(); $('btn-rec-toggle').textContent = 'Stop';
    } else {
      await new Promise(r => { recorder.onstop = r; recorder.stop(); });
      const blob = new Blob(recChunks, { type: recorder.mimeType });
      recorder = null; $('btn-rec-toggle').textContent = 'Start';
      stopCamera();
      try { await loadVideo(blob); show('trim'); drawTrim(); } catch (err) { toast(err.message); }
    }
  };
  function stopCamera() { if (camStream && !recorder) { camStream.getTracks().forEach(t => t.stop()); camStream = null; } }

  // ---------------------------------------------------------------- TRIM
  function updateTrimLabel() {
    const f = (k) => k == null ? '—' : `frame ${k} (${(frameTime(k) / slow()).toFixed(3)} s)`;
    $('trim-label').innerHTML = `Start: ${f(st.start)} &nbsp; End: ${f(st.end)}`;
    $('btn-trim-next').disabled = !(st.start != null && st.end != null && st.end > st.start + 3);
  }
  function drawTrim() {
    const { ctx, sc } = stage('stage-trim');
    $('time-label').textContent = `frame ${frameOf(video.currentTime)}`;
    const k = frameOf(video.currentTime);
    if (k === st.start || k === st.end) { ctx.fillStyle = k === st.start ? '#1fa463' : '#e4323c'; ctx.fillRect(0, 0, 10, ctx.canvas.height); }
  }
  async function goFrame(k) { k = Math.max(0, Math.min(+$('scrub').max, k)); $('scrub').value = k; await seek(frameTime(k)); drawTrim(); }
  $('scrub').oninput = () => goFrame(+$('scrub').value);
  $('btn-prev').onclick = () => goFrame(frameOf(video.currentTime) - 1);
  $('btn-next').onclick = () => goFrame(frameOf(video.currentTime) + 1);
  $('btn-set-start').onclick = () => { st.start = frameOf(video.currentTime); updateTrimLabel(); };
  $('btn-set-end').onclick = () => { st.end = frameOf(video.currentTime); updateTrimLabel(); };
  $('btn-trim-next').onclick = async () => { st.calFrame = 'start'; await seek(frameTime(st.start)); show('cal'); drawCal(); };

  // ---------------------------------------------------------------- CALIBRATE
  const CAL_STEPS = [
    ['farL', "Tap the batter's stumps: LEFT edge, where it meets the ground"],
    ['farR', "Tap the batter's stumps: RIGHT edge, where it meets the ground"],
    ['nearR', 'Tap the near point on the RIGHT stump line (bowler\'s stumps or your marker)'],
    ['nearL', 'Tap the near point on the LEFT stump line'],
    ['top', "Tap the TOP of the batter's stumps"],
  ];
  function drawCal() {
    const { ctx, sc } = stage('stage-cal');
    const T = st.taps;
    if (T.farL && T.nearL) line(ctx, T.farL, T.nearL, sc, '#ffd23c', 2);
    if (T.farR && T.nearR) line(ctx, T.farR, T.nearR, sc, '#ffd23c', 2);
    if (T.farL && T.farR) line(ctx, T.farL, T.farR, sc, '#ffd23c', 2);
    if (T.nearL && T.nearR) line(ctx, T.nearL, T.nearR, sc, '#ffd23c', 2);
    if (T.top && T.farL && T.farR) {
      const y = T.top[1];
      ctx.save(); ctx.strokeStyle = '#ffd23c'; ctx.lineWidth = 2; ctx.strokeRect(T.farL[0] * sc, y * sc, (T.farR[0] - T.farL[0]) * sc, ((T.farL[1] + T.farR[1]) / 2 - y) * sc); ctx.restore();
    }
    const names = { farL: '1', farR: '2', nearR: '3', nearL: '4', top: '5' };
    for (const k of Object.keys(T)) dot(ctx, T[k], sc, '#ffd23c', 5, names[k]);
    const next = CAL_STEPS[st.tapOrder.length];
    $('cal-prompt').textContent = next ? `${st.tapOrder.length + 1} of 5 · ${next[1]}` : 'All five points set. Check the yellow lines follow the stumps.';
    $('btn-cal-next').disabled = st.tapOrder.length < 5;
    $('btn-cal-frame').textContent = st.calFrame === 'start' ? 'Use end frame' : 'Use start frame';
  }
  picker('stage-cal', (p) => {
    const next = CAL_STEPS[st.tapOrder.length];
    if (next) { st.taps[next[0]] = p; st.tapOrder.push(next[0]); }
    drawCal();
  }, drawCal);
  $('btn-cal-undo').onclick = () => { const k = st.tapOrder.pop(); if (k) delete st.taps[k]; drawCal(); };
  $('btn-cal-frame').onclick = async () => { st.calFrame = st.calFrame === 'start' ? 'end' : 'start'; await seek(frameTime(st.calFrame === 'start' ? st.start : st.end)); drawCal(); };
  $('btn-cal-next').onclick = async () => {
    const cal = Core.makeCalibration(st.taps, Object.assign(coreSettings(), {}));
    if (!cal) { toast('Those points do not make a sensible pitch. Undo and try again.'); return; }
    st.ball = null; $('btn-track').disabled = true;
    await seek(frameTime(st.start)); show('ball'); drawBall();
  };

  // ---------------------------------------------------------------- BALL + TRACK
  function drawBall() {
    const { ctx, sc } = stage('stage-ball');
    if (st.ball) dot(ctx, st.ball, sc, 'rgba(60,156,255,0.9)', 7);
  }
  picker('stage-ball', (p) => { st.ball = p; $('btn-track').disabled = false; drawBall(); }, drawBall);

  // Full-resolution frame grabber: draw the frame once, then read only
  // small windows of it (see ColorTracker in plumb-core.js).
  const grab = document.createElement('canvas');
  const gctx = grab.getContext('2d', { willReadFrequently: true });
  function grabFrame() {
    if (grab.width !== video.videoWidth) { grab.width = video.videoWidth; grab.height = video.videoHeight; }
    gctx.drawImage(video, 0, 0);
    return (x0, y0, w, h) => gctx.getImageData(x0, y0, Math.max(1, w), Math.max(1, h));
  }

  async function track(tol) {
    const tr = new Core.ColorTracker({ tolerance: tol, width: video.videoWidth, height: video.videoHeight });
    await seek(frameTime(st.start));
    tr.init(grabFrame(), st.ball[0], st.ball[1]);
    const pts = [{ t: frameTime(st.start) / slow(), x: tr.hist[0].x, y: tr.hist[0].y, r: tr.hist[0].r, found: true, frame: st.start }];
    let lost = 0;
    const bar = $('track-progress'); bar.hidden = false;
    for (let k = st.start + 1; k <= st.end; k++) {
      await seek(frameTime(k));
      const d = tr.step(grabFrame());
      if (d) { pts.push({ t: frameTime(k) / slow(), x: d.x, y: d.y, r: d.r, found: true, frame: k }); lost = 0; }
      else if (++lost > 6) break;
      bar.firstElementChild.style.width = (100 * (k - st.start) / (st.end - st.start)) + '%';
      if (k % 3 === 0 && $('s-ball').classList.contains('active')) {
        const { ctx, sc } = stage('stage-ball');
        for (const p of pts) dot(ctx, [p.x, p.y], sc, '#3c9cff', 3);
      }
    }
    bar.hidden = true;
    return pts;
  }
  $('btn-track').onclick = async () => {
    $('btn-track').disabled = true;
    st.points = await track(+$('tol').value / 100);
    $('btn-track').disabled = false;
    if (st.points.length < 6) { toast('Lost the ball too early. Tap it again, try a different tolerance, or set Start later.'); return; }
    st.ev = Core.detectEvents(st.points);
    setupEvents();
    show('events'); await drawEvents(true);
  };

  // ---------------------------------------------------------------- EVENTS
  function setupEvents() {
    const n = st.points.length;
    $('ev-bounce').max = $('ev-impact').max = n - 1;
    $('ev-fulltoss').checked = st.ev.bounce < 0;
    $('ev-bounce').value = st.ev.bounce < 0 ? Math.floor(n / 2) : st.ev.bounce;
    $('ev-impact').value = st.ev.impact;
  }
  async function drawEvents(reseek) {
    const P = st.points, bi = +$('ev-bounce').value, ii = +$('ev-impact').value;
    if (reseek !== false) await seek(mediaTime(P[ii]));
    const { ctx, sc } = stage('stage-events');
    for (let i = 0; i < P.length; i++) dot(ctx, [P[i].x, P[i].y], sc, i <= ii ? '#3c9cff' : 'rgba(255,255,255,0.4)', 3);
    if (!$('ev-fulltoss').checked) { ctx.save(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(P[bi].x * sc, P[bi].y * sc, 12, 0, 7); ctx.stroke(); ctx.restore(); }
    ctx.save(); ctx.strokeStyle = '#e4323c'; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(P[ii].x * sc, P[ii].y * sc, 14, 0, 7); ctx.stroke(); ctx.restore();
    $('ev-bounce-l').textContent = `frame ${P[bi].frame}`;
    $('ev-impact-l').textContent = `frame ${P[ii].frame}`;
    $('ev-bounce').disabled = $('ev-fulltoss').checked;
  }
  $('ev-bounce').oninput = () => drawEvents(false);
  $('ev-impact').oninput = () => drawEvents(true);
  $('ev-fulltoss').onchange = () => drawEvents(false);

  $('btn-analyse').onclick = async () => {
    const s = coreSettings();
    const ev = { bounce: $('ev-fulltoss').checked ? -1 : +$('ev-bounce').value, impact: +$('ev-impact').value };
    if (ev.bounce >= ev.impact) { toast('The bounce must come before the pad.'); return; }
    const cal = Core.makeCalibration(st.taps, s);
    if (!cal) { toast('The pitch marks do not work. Go back and re-tap them.'); return; }
    const res = Core.analyse(st.points, ev, cal, s);
    if (!res.ok) { toast(res.notes[0] || 'Could not decide.'); return; }
    st.cal = cal; st.result = res; st.settingsUsed = s; st.conf = null;
    show('result'); renderPanel(); toast('Working out the confidence…', 1500);
    await new Promise(r => setTimeout(r, 30));
    st.conf = Core.confidence(st.points, { bounce: ev.bounce, impact: res.impactPoint.index }, st.taps, s, 120, { cam: cal.cam, flight: res.flight });
    saveReview(); renderPanel();
    await playReview(false);
  };

  // ---------------------------------------------------------------- RESULT
  function reviewData(record) {
    return { canvas: $('stage-result'), video, seek, mediaTime, points: st.points, result: st.result, cal: st.cal, conf: st.conf, settings: st.settingsUsed, record };
  }
  async function playReview(record) {
    $('btn-replay').disabled = $('btn-save').disabled = true;
    try { return await Review.play(reviewData(record)); } finally { $('btn-replay').disabled = $('btn-save').disabled = false; }
  }
  function label(v) { return v.zone === 'full toss' ? 'Full toss' : v.zone === 'in line' ? 'In line' : v.zone === 'umpires call' ? "Umpire's call (" + v.side + ')' : 'Outside ' + v.side; }
  function renderPanel() {
    const r = st.result, s = st.settingsUsed;
    const pc = (v, kind) => { const st2 = Review.verdictStyle(kind, v, s); return `<span class="pill ${st2.col === '#e4323c' ? 'red' : st2.col === '#1fa463' ? 'green' : 'amber'}">${st2.text}</span>`; };
    const conf = st.conf ? Object.entries(st.conf).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${Math.round(100 * v)}%`).join(' · ') : 'calculating…';
    const cls = r.decision === 'OUT' ? 'out' : r.decision === 'NOT OUT' ? 'notout' : 'call';
    const g = (a) => a ? `${(a[0] * 100).toFixed(0)} cm sideways, ${a[1].toFixed(2)} m from the stumps` : '';
    $('result-panel').innerHTML = `
      <div class="decision ${cls}">${r.decision}</div>
      <div class="small">${r.reason}</div>
      <div class="verdict" style="margin-top:10px">
        <span>Pitching</span>${pc(r.pitching, 'pitching')}
        <span>Impact</span>${pc(r.impact, 'impact')}
        <span>Wickets</span>${pc(r.wickets, 'wickets')}
        <span>Ball speed</span><b>${r.speedKmh.toFixed(0)} km/h</b>
        <span>Confidence</span><b class="small">${conf}</b>
      </div>
      <details style="margin-top:10px"><summary class="small">Details for the curious</summary>
        <p class="small mono">Method: ${r.method}${r.fitRms != null ? ` (flight fit error ${r.fitRms.toFixed(2)})` : ''}<br>
        Bounce: ${r.bounce ? g(r.bounce.ground) : 'none (full toss)'}<br>
        Pad: ${g(r.impactPoint.ground)}<br>
        Ball inside the stumps: ${(100 * r.wicketFraction).toFixed(0)}%<br>
        Camera fit: ${st.cal.cam ? `${st.cal.cam.rms.toFixed(1)} px, phone ${(st.cal.cam.C[1] - s.pitchLength).toFixed(1)} m behind the bowler's stumps, ${st.cal.cam.C[2].toFixed(1)} m high` : 'not used'}<br>
        Frames: ${st.points.length} tracked at ${st.fps} fps${slow() > 1 ? ` (slowed ${slow()}x)` : ''}</p>
        ${r.notes.map(n => `<p class="small">⚠ ${n}</p>`).join('')}
      </details>`;
  }
  $('btn-replay').onclick = () => playReview(false);
  $('btn-save').onclick = async () => {
    toast('Recording the review video…', 4000);
    const blob = await playReview(true);
    if (!blob) { toast('This browser cannot record video. Try Chrome.'); return; }
    const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
    const file = new File([blob], `plumb-review.${ext}`, { type: blob.type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: 'Plumb review' }); return; } catch (e) { /* fall back to download */ } }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
  };
  $('btn-new').onclick = () => { history.length = 1; show('home', false); };

  // ---------------------------------------------------------------- FEEDBACK + EVALUATION DATA
  function saveReview() {
    const r = st.result, all = load(RKEY, []);
    st.review = { id: Date.now(), at: new Date().toISOString(), decision: r.decision, reason: r.reason, method: r.method,
      confidence: st.conf ? st.conf[r.decision] || 0 : null, speedKmh: +r.speedKmh.toFixed(1), fps: st.fps * slow(), frames: st.points.length, verdict: null, checks: [] };
    all.push(st.review); save(RKEY, all);
  }
  function updateReview() { const all = load(RKEY, []); const i = all.findIndex(x => x.id === st.review.id); if (i >= 0) { all[i] = st.review; save(RKEY, all); } }
  $('btn-agree').onclick = () => { st.review.verdict = 'agree'; updateReview(); toast('Saved: you agree.'); };
  $('btn-disagree').onclick = () => { st.review.verdict = 'disagree'; updateReview(); toast('Saved: you disagree. This is how Plumb learns where it goes wrong.'); };

  // Tracking check: you mark the real ball in 5 random frames; we measure
  // how far the tracker was from your tap. This is a tiny "gold set".
  $('btn-check').onclick = async () => {
    const idx = st.points.map((_, i) => i).filter(i => i > 0 && i <= st.result.impactPoint.index);
    const rand = Core.rng(st.review.id % 100000);
    st.checkQueue = [];
    while (st.checkQueue.length < Math.min(5, idx.length)) { const k = idx[Math.floor(rand() * idx.length)]; if (!st.checkQueue.includes(k)) st.checkQueue.push(k); }
    show('check'); await nextCheck();
  };
  async function nextCheck() {
    if (!st.checkQueue.length) {
      updateReview();
      const errs = st.review.checks.filter(c => c.err != null).map(c => c.err);
      toast(errs.length ? `Average tracking error: ${(errs.reduce((a, b) => a + b, 0) / errs.length).toFixed(1)} px` : 'No checks saved.', 3500);
      history.pop(); show('result', false); return;
    }
    await seek(mediaTime(st.points[st.checkQueue[0]]));
    stage('stage-check');
    $('check-prompt').textContent = `${st.checkQueue.length} left · tap the centre of the ball`;
  }
  picker('stage-check', async (p) => {
    const i = st.checkQueue.shift(), q = st.points[i];
    st.review.checks.push({ frame: q.frame, err: Math.hypot(p[0] - q.x, p[1] - q.y), r: q.r });
    await nextCheck();
  }, () => stage('stage-check'));
  $('btn-check-skip').onclick = async () => { const i = st.checkQueue.shift(); st.review.checks.push({ frame: st.points[i].frame, err: null }); await nextCheck(); };

  function drawStats() {
    const all = load(RKEY, []);
    const judged = all.filter(r => r.verdict), agree = judged.filter(r => r.verdict === 'agree').length;
    const errs = all.flatMap(r => r.checks || []).filter(c => c.err != null);
    const med = errs.length ? Core.median(errs.map(c => c.err)) : null;
    const rel = errs.length ? Core.median(errs.map(c => c.err / Math.max(1, c.r))) : null;
    const byConf = (lo, hi) => { const g = judged.filter(r => r.confidence != null && r.confidence >= lo && r.confidence < hi); return g.length ? `${Math.round(100 * g.filter(r => r.verdict === 'agree').length / g.length)}% of ${g.length}` : '—'; };
    $('stats-panel').innerHTML = `<h2>How Plumb is doing in your games</h2>
      <table class="stats">
        <tr><td>Reviews</td><td>${all.length}</td></tr>
        <tr><td>You agreed</td><td>${judged.length ? Math.round(100 * agree / judged.length) + '% of ' + judged.length : '—'}</td></tr>
        <tr><td>…when Plumb was ≥ 90% confident</td><td>${byConf(0.9, 1.01)}</td></tr>
        <tr><td>…when Plumb was less sure</td><td>${byConf(0, 0.9)}</td></tr>
        <tr><td>Tracking error (median)</td><td>${med == null ? '—' : med.toFixed(1) + ' px'}</td></tr>
        <tr><td>…in ball widths</td><td>${rel == null ? '—' : (rel / 2).toFixed(2)}</td></tr>
        <tr><td>Average speed</td><td>${all.length ? (all.reduce((a, r) => a + r.speedKmh, 0) / all.length).toFixed(0) + ' km/h' : '—'}</td></tr>
      </table>
      <p class="small">If Plumb is well calibrated, you should agree more often when it is confident. See docs/EVALUATION.md.</p>`;
  }
  $('btn-export').onclick = () => {
    const blob = new Blob([JSON.stringify(load(RKEY, []), null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'plumb-reviews.json'; a.click();
  };
  let clearArmed = false;
  $('btn-clear').onclick = () => {
    if (!clearArmed) { clearArmed = true; $('btn-clear').textContent = 'Tap again to clear'; setTimeout(() => { clearArmed = false; $('btn-clear').textContent = 'Clear'; }, 3000); return; }
    save(RKEY, []); drawStats(); clearArmed = false; $('btn-clear').textContent = 'Clear';
  };

  // ---------------------------------------------------------------- SETTINGS
  function fillSettings() { const f = $('settings-form'); for (const k of Object.keys(defaults)) if (f[k]) f[k].value = settings[k]; }
  $('settings-form').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    for (const k of Object.keys(defaults)) if (f[k]) settings[k] = f[k].value;
    save(SKEY, settings); toast('Settings saved.');
    $('btn-back').click();
  };

  function redraw() {
    const a = document.querySelector('.screen.active'); if (!a || !video.videoWidth) return;
    ({ 's-trim': drawTrim, 's-cal': drawCal, 's-ball': drawBall, 's-events': () => drawEvents(false) }[a.id] || (() => {}))();
  }
  window.addEventListener('resize', redraw);

  if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !/[?&]nosw/.test(location.search)) navigator.serviceWorker.register('sw.js').catch(() => {});

  window.PlumbState = st;   // handy in the browser console for the curious

  // ---------------------------------------------------------------- test hook
  // Lets the automated browser test drive the same pipeline without taps.
  window.PlumbTest = {
    async run(url, o) {
      Object.assign(settings, o.settings || {});
      // Load it as a local file, exactly like 'Open a video' does.
      await loadVideo(await (await fetch(url)).blob());
      if (o.fps) st.fps = o.fps;
      st.start = o.start; st.end = o.end; st.taps = o.taps; st.ball = o.ball;
      st.points = await track(o.tolerance || 0.12);
      st.ev = Core.detectEvents(st.points);
      setupEvents();
      $('ev-shot').checked = o.shotPlayed !== false;
      const s = coreSettings();
      const cal = Core.makeCalibration(st.taps, s);
      const ev = { bounce: st.ev.bounce, impact: st.ev.impact };
      const res = Core.analyse(st.points, ev, cal, s);
      if (!res.ok) return { failed: true, notes: res.notes, pts: st.points, ev, fps: st.fps };
      st.cal = cal; st.result = res; st.settingsUsed = s;
      st.conf = Core.confidence(st.points, { bounce: ev.bounce, impact: res.impactPoint.index }, st.taps, s, 60, { cam: cal.cam, flight: res.flight });
      saveReview(); show('result'); renderPanel();
      if (o.playReview) await playReview(false);
      return { pts: st.points, cam: cal.cam && { C: cal.cam.C, f: cal.cam.f, rms: cal.cam.rms }, fullResult: o.debug ? res : null, fps: st.fps, points: st.points.length, ev: st.ev && { bounce: st.ev.bounce, impact: st.ev.impact }, decision: res.decision, reason: res.reason, speedKmh: res.speedKmh, method: res.method, conf: st.conf, bounce: res.bounce && res.bounce.ground, impact: res.impactPoint.ground };
    },
  };
})();
