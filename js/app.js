/*
 * Plumb app: screens, taps and video. The thinking happens in plumb-core.js.
 */
(function () {
  'use strict';
  const Core = window.PlumbCore, Review = window.PlumbReview;
  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const buzz = () => { try { navigator.vibrate && navigator.vibrate(8); } catch (e) { /* no haptics */ } };

  // ================================================================ settings
  const SKEY = 'plumb.settings.v2', RKEY = 'plumb.reviews.v1';
  const defaults = { pitchLength: 20.12, stumpWidthCm: 22.86, stumpHeightCm: 71.1, ball: '0.072', hand: 'R', slowmo: '1', fpsFallback: '30',
    calMode: 'stumps', nearDistance: 12, cameraBehind: 3, cameraHeight: 1.5 };
  let settings = Object.assign({}, defaults, load(SKEY, {}));
  function load(k, d) { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage may be off */ } }
  function coreSettings() {
    return {
      pitchLength: +settings.pitchLength, nearDistance: +settings.nearDistance, calMode: settings.calMode,
      cameraBehind: +settings.cameraBehind, cameraHeight: +settings.cameraHeight,
      stumpWidth: settings.stumpWidthCm / 100, stumpHeight: settings.stumpHeightCm / 100,
      ballDiameter: +settings.ball, rightHanded: settings.hand !== 'L', shotPlayed: $('ev-shot').checked,
      imageW: video.videoWidth, imageH: video.videoHeight, tapSigmaPx: tapSigmaPx(),
    };
  }
  // A careful finger with the fine-adjust slide is good to about half a
  // screen pixel. Convert that to video pixels for the confidence runs.
  function tapSigmaPx() {
    const r = $('stage-cal').getBoundingClientRect();
    return r.width > 0 && video.videoWidth ? 0.5 * video.videoWidth / r.width : 0;
  }

  // ================================================================ state
  const st = { fps: 30, start: null, end: null, calFrame: 'end', motion: 'auto', taps: {}, ball: null,
               points: [], ev: null, result: null, conf: null, cal: null, review: null, checkQueue: [], motionUsed: false, timeScale: 1, refToFrame: (k, p) => p };
  const slow = () => +settings.slowmo || 1;
  const frameTime = (k) => (k + 0.5) / st.fps;                 // media time of frame k
  const frameOf = (t) => Math.max(0, Math.floor(t * st.fps + 1e-6));
  const mediaTime = (p) => p.mt;                                 // every point remembers its media time
  const refIdx = () => typeof st.calFrame === 'number' ? st.calFrame : st.calFrame === 'end' ? st.end : st.start;

  // ================================================================ navigation
  const SCREENS = {
    home: { title: 'Plumb', step: 0 }, record: { title: 'Record', step: 0 },
    find: { title: 'Finding the ball', step: 1, total: 2 }, stumps: { title: "Mark the batter's stumps", step: 2, total: 2 },
    trim: { title: 'Pick the delivery', step: 1 }, cal: { title: 'Set up the pitch', step: 2 },
    ball: { title: 'Find the ball', step: 3 }, events: { title: 'Check bounce and pad', step: 4 },
    result: { title: 'Review', step: 5 }, check: { title: 'Tracking check', step: 0 },
    stats: { title: 'Accuracy', step: 0 }, settings: { title: 'Settings', step: 0 },
  };
  const history = ['home'];
  function show(name, push) {
    if (name === 'home') { history.length = 0; push = true; }   // home is always the bottom of the stack
    document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === 's-' + name));
    const sc = SCREENS[name] || { title: 'Plumb', step: 0 };
    $('title').textContent = sc.title;
    if (sc.total) st.flowTotal = sc.total; else if (sc.step >= 1 && sc.step <= 4) st.flowTotal = 4;
    const total = st.flowTotal || 4;
    $('kicker').textContent = sc.step >= 1 && sc.step <= total ? `Step ${sc.step} of ${total}` : sc.step === 5 ? 'Ball-tracking review' : '';
    $('steps').hidden = !(sc.step >= 1);
    if ($('steps').children.length !== total) $('steps').innerHTML = '<i></i>'.repeat(total);
    $('steps').querySelectorAll('i').forEach((el, i) => el.classList.toggle('on', i < Math.min(sc.step, total)));
    if (name !== 'find') st.findRun = (st.findRun || 0) + 1;   // leaving: stop any running ball search
    if (push !== false && history[history.length - 1] !== name) history.push(name);
    // keep the button's space so the title stays centred; just hide it
    $('btn-back').style.visibility = history.length <= 1 ? 'hidden' : 'visible';
    window.scrollTo(0, 0);
    if (name !== 'record') stopCamera();
    if (name === 'home') renderRecent();
  }
  $('btn-back').onclick = () => { if (history.length > 1) { history.pop(); show(history[history.length - 1], false); redraw(); } };
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms || 2600);
  }
  function setSeg(id, attr, value) { $(id).querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset[attr] === value)); }

  // ================================================================ video helpers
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
    if (!isFinite(video.duration)) { video.currentTime = 1e7; await new Promise(r => video.addEventListener('seeked', r, { once: true })); }
    st.fps = (await detectFps()) || +settings.fpsFallback;
    st.start = st.end = null; st.points = []; st.result = null; st.taps = {};
    $('fps-label').textContent = `${video.videoHeight}p · ${st.fps} fps`;
    $('scrub').max = Math.max(1, Math.floor(video.duration * st.fps) - 1);
    $('scrub').value = 0;
    updateMarks();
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

  // ================================================================ stage drawing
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
    const W = ctx.canvas.width, k = Math.max(1, W / 900);
    ctx.save(); ctx.fillStyle = col; ctx.strokeStyle = 'rgba(0,0,0,.8)'; ctx.lineWidth = 1.5 * k;
    ctx.beginPath(); ctx.arc(p[0] * sc, p[1] * sc, r * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    if (label) { ctx.font = `800 ${Math.round(13 * k)}px system-ui`; ctx.lineWidth = 4 * k; ctx.strokeText(label, p[0] * sc + (r + 4) * k, p[1] * sc - r * k); ctx.fillStyle = '#fff'; ctx.fillText(label, p[0] * sc + (r + 4) * k, p[1] * sc - r * k); }
    ctx.restore();
  }
  function line(ctx, a, b, sc, col, w) { ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = (w || 2) * Math.max(1, ctx.canvas.width / 900); ctx.beginPath(); ctx.moveTo(a[0] * sc, a[1] * sc); ctx.lineTo(b[0] * sc, b[1] * sc); ctx.stroke(); ctx.restore(); }
  function ringAt(ctx, p, sc, col, r) { ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = 3 * Math.max(1, ctx.canvas.width / 900); ctx.beginPath(); ctx.arc(p[0] * sc, p[1] * sc, r * Math.max(1, ctx.canvas.width / 900), 0, 7); ctx.stroke(); ctx.restore(); }

  // Precise picking: press, slide to fine-tune with a magnifier, lift to set.
  function picker(id, onPick, drawBase) {
    const cv = $(id);
    let active = false, anchor = null, start = null, cur = null;
    const toVideo = (e) => {
      const rect = cv.getBoundingClientRect();
      const x = (e.clientX - rect.left) * (cv.width / rect.width), y = (e.clientY - rect.top) * (cv.height / rect.height);
      const sc = cv.width / video.videoWidth;
      return [x / sc, y / sc, x, y];
    };
    // Fine adjust: after the first touch, the point moves at a third of the
    // finger's speed, so you can place it more precisely than one screen pixel.
    const fine = (e) => {
      const rect = cv.getBoundingClientRect(), k = (video.videoWidth / rect.width) / 3;
      const x = anchor[0] + (e.clientX - start[0]) * k, y = anchor[1] + (e.clientY - start[1]) * k;
      const sc = cv.width / video.videoWidth;
      return [x, y, x * sc, y * sc];
    };
    const loupe = (p) => {
      drawBase();
      const ctx = cv.getContext('2d'), Z = 3, R = Math.round(cv.width * 0.13);
      const lx = p[2] < cv.width / 2 ? cv.width - R - 12 : R + 12, ly = R + 12;
      ctx.save(); ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.clip();
      const sc = cv.width / video.videoWidth, src = R / Z / sc;
      ctx.drawImage(video, p[0] - src, p[1] - src, src * 2, src * 2, lx - R, ly - R, R * 2, R * 2);
      ctx.restore();
      const k = Math.max(1, cv.width / 900);
      ctx.save(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 3 * k; ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2 * k; ctx.beginPath(); ctx.moveTo(lx - 14 * k, ly); ctx.lineTo(lx + 14 * k, ly); ctx.moveTo(lx, ly - 14 * k); ctx.lineTo(lx, ly + 14 * k); ctx.stroke();
      ctx.beginPath(); ctx.arc(p[2], p[3], 10 * k, 0, 7); ctx.stroke(); ctx.restore();
    };
    cv.addEventListener('pointerdown', (e) => { active = true; cv.setPointerCapture(e.pointerId); anchor = toVideo(e); start = [e.clientX, e.clientY]; cur = anchor; loupe(cur); e.preventDefault(); });
    cv.addEventListener('pointermove', (e) => { if (active) { cur = fine(e); loupe(cur); } });
    cv.addEventListener('pointerup', (e) => { if (!active) return; active = false; cur = fine(e); buzz(); onPick([cur[0], cur[1]]); });
    cv.addEventListener('pointercancel', () => { active = false; drawBase(); });
  }

  // ================================================================ HOME
  $('file-input').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { toast('Opening video…', 1500); await loadVideo(f); startQuick(); } catch (err) { toast(err.message); }
    e.target.value = '';
  };
  $('btn-stats').onclick = () => { show('stats'); drawStats(); };
  $('btn-settings').onclick = () => { fillSettings(); show('settings'); };
  function tagFor(d) { return d === 'OUT' ? 'red' : d === 'NOT OUT' ? 'green' : 'amber'; }
  function renderRecent() {
    const all = load(RKEY, []).slice(-6).reverse();
    $('recent').innerHTML = all.length ? all.map(r => `
      <div class="item"><span class="tag ${tagFor(r.decision)}">${r.decision}</span>
        <div><b>${r.reason || ''}</b><small>${new Date(r.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · ${r.mode ? modeName(r.mode) : ''}</small></div>
        <div class="mono">${Math.round(r.speedKmh)}<small>km/h</small></div></div>`).join('')
      : '<div class="empty">Your reviews will appear here.</div>';
  }

  // ================================================================ RECORD
  let camStream = null, recorder = null, recChunks = [];
  $('btn-record').onclick = async () => {
    show('record');
    try {
      camStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } } });
      $('live').srcObject = camStream;
      const fr = camStream.getVideoTracks()[0].getSettings().frameRate;
      $('rec-hint').textContent = `${Math.round(fr || 30)} fps · for best accuracy use your camera's slow-motion mode`;
    } catch (e) { toast('Camera not available. Choose a video instead.'); show('home'); }
  };
  $('btn-rec-toggle').onclick = async () => {
    if (!camStream) return;
    if (!recorder) {
      const types = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
      const mime = types.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
      recorder = new MediaRecorder(camStream, mime ? { mimeType: mime, videoBitsPerSecond: 12e6 } : undefined);
      recChunks = []; recorder.ondataavailable = e => e.data.size && recChunks.push(e.data);
      recorder.start(); $('btn-rec-toggle').textContent = 'Stop'; buzz();
    } else {
      await new Promise(r => { recorder.onstop = r; recorder.stop(); });
      const blob = new Blob(recChunks, { type: recorder.mimeType });
      recorder = null; $('btn-rec-toggle').textContent = 'Start recording';
      stopCamera();
      try { await loadVideo(blob); startQuick(); } catch (err) { toast(err.message); }
    }
  };
  function stopCamera() { if (camStream && !recorder) { camStream.getTracks().forEach(t => t.stop()); camStream = null; } }

  // ================================================================ 1 TRIM
  function updateMarks() {
    const f = (k) => `frame ${k} · ${(frameTime(k) / slow()).toFixed(2)} s`;
    $('lbl-start').textContent = st.start != null ? f(st.start) : 'Ball just left the hand';
    $('lbl-end').textContent = st.end != null ? f(st.end) : 'Just after it hits the batter';
    $('btn-set-start').classList.toggle('set', st.start != null);
    $('btn-set-end').classList.toggle('set', st.end != null);
    const max = +$('scrub').max || 1, band = $('range-band');
    if (st.start != null && st.end != null) { band.style.left = (100 * st.start / max) + '%'; band.style.width = (100 * (st.end - st.start) / max) + '%'; band.hidden = false; } else band.hidden = true;
    $('btn-trim-next').disabled = !(st.start != null && st.end != null && st.end > st.start + 3);
  }
  function drawTrim() {
    const { ctx } = stage('stage-trim');
    const k = frameOf(video.currentTime);
    $('time-label').textContent = `frame ${k} · ${(video.currentTime / slow()).toFixed(2)} s`;
    if (k === st.start || k === st.end) { ctx.fillStyle = k === st.start ? '#2ed47a' : '#ff4d5e'; ctx.fillRect(0, 0, ctx.canvas.width, 6); }
    document.querySelectorAll('#filmstrip img').forEach(img => img.classList.toggle('cur', Math.abs(+img.dataset.k - k) <= +img.dataset.span / 2));
  }
  async function buildFilmstrip() {
    const fs = $('filmstrip'); fs.innerHTML = '';
    const n = 10, max = +$('scrub').max, c = document.createElement('canvas'); c.width = 192; c.height = Math.round(192 * video.videoHeight / video.videoWidth);
    const span = Math.max(1, Math.floor(max / n));
    for (let i = 0; i < n; i++) {
      const k = Math.min(max, Math.round((i + 0.5) * max / n));
      await seek(frameTime(k));
      c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
      const img = new Image(); img.src = c.toDataURL('image/jpeg', 0.6); img.dataset.k = k; img.dataset.span = span; img.alt = `Frame ${k}`;
      img.onclick = () => goFrame(k);
      fs.appendChild(img);
    }
    await goFrame(0);
  }
  async function goFrame(k) { k = Math.max(0, Math.min(+$('scrub').max, k)); $('scrub').value = k; await seek(frameTime(k)); drawTrim(); }
  $('scrub').oninput = () => goFrame(+$('scrub').value);
  $('btn-prev').onclick = () => goFrame(frameOf(video.currentTime) - 1);
  $('btn-next').onclick = () => goFrame(frameOf(video.currentTime) + 1);
  let playing = false;
  $('btn-play').onclick = async () => {
    if (playing) { video.pause(); return; }
    playing = true; $('play-icon').innerHTML = '<use href="#i-pause"/>';
    video.playbackRate = 0.25;
    const tick = () => { drawTrim(); $('scrub').value = frameOf(video.currentTime); if (!video.paused && !video.ended) requestAnimationFrame(tick); };
    video.onpause = video.onended = () => { playing = false; $('play-icon').innerHTML = '<use href="#i-play"/>'; video.playbackRate = 1; drawTrim(); };
    await video.play().catch(() => {}); tick();
  };
  $('btn-set-start').onclick = () => { st.start = frameOf(video.currentTime); buzz(); updateMarks(); drawTrim(); };
  $('btn-set-end').onclick = () => { st.end = frameOf(video.currentTime); buzz(); updateMarks(); drawTrim(); };
  $('btn-trim-next').onclick = async () => { st.quick = false; st.autoSlow = 1; video.pause(); st.taps = {}; await seek(frameTime(refIdx())); show('cal'); setupCal(); };

  // ================================================================ 2 SETUP
  const MODES = {
    stumps: { note: 'Both sets of stumps are visible — the usual TV view. Most accurate.',
      steps: [['farL', "Batter's stumps · left edge at the ground"], ['farR', "Batter's stumps · right edge at the ground"],
              ['nearR', "Bowler's stumps · right edge at the ground"], ['nearL', "Bowler's stumps · left edge at the ground"], ['top', "Top of the batter's stumps"]] },
    markers: { note: 'Put two markers (shoes, cones) in line with the stumps at a measured distance.',
      steps: [['farL', "Batter's stumps · left edge at the ground"], ['farR', "Batter's stumps · right edge at the ground"],
              ['nearR', 'Right marker (in line with the right stump edge)'], ['nearL', 'Left marker (in line with the left stump edge)'], ['top', "Top of the batter's stumps"]] },
    single: { note: 'Only the batter’s stumps are visible. Works on almost any clip; Plumb guesses where the camera stands, so the confidence will be lower.',
      steps: [['farL', "Batter's stumps · left edge at the ground"], ['farR', "Batter's stumps · right edge at the ground"], ['top', "Top of the batter's stumps"]] },
  };
  const modeName = (m) => ({ stumps: 'Both stumps', markers: 'Stumps + markers', single: "Batter's stumps only" }[m] || m);
  const steps = () => MODES[settings.calMode].steps;
  function setupCal() {
    setSeg('mode-seg', 'mode', settings.calMode); setSeg('frame-seg', 'f', st.calFrame); setSeg('motion-seg', 'm', st.motion);
    $('mode-note').textContent = MODES[settings.calMode].note;
    renderModeExtra(); drawCal();
  }
  function renderModeExtra() {
    const m = settings.calMode, box = $('mode-extra');
    if (m === 'stumps') box.innerHTML = `<div class="field-row"><span>Pitch length</span><b>${(+settings.pitchLength).toFixed(2)} m</b></div><p class="hint">Change it in Settings if your pitch is shorter.</p>`;
    else if (m === 'markers') box.innerHTML = `<label class="field">Markers' distance from the batter's stumps (m)<input type="number" step="any" inputmode="decimal" id="in-near" value="${settings.nearDistance}"></label>`;
    else box.innerHTML = `<div class="field-row"><span>Where was the camera?</span></div>
      <div class="presets"><button data-p="phone">Phone behind bowler</button><button data-p="tv">TV end-on camera</button></div>
      <div class="two"><label class="field">Behind bowler's stumps (m)<input type="number" step="any" inputmode="decimal" id="in-behind" value="${settings.cameraBehind}"></label>
      <label class="field">Height (m)<input type="number" step="any" inputmode="decimal" id="in-height" value="${settings.cameraHeight}"></label></div>`;
    const sync = () => { if ($('in-near')) settings.nearDistance = +$('in-near').value || settings.nearDistance;
      if ($('in-behind')) { settings.cameraBehind = +$('in-behind').value || settings.cameraBehind; settings.cameraHeight = +$('in-height').value || settings.cameraHeight; }
      save(SKEY, settings); markPreset(); };
    box.querySelectorAll('input').forEach(i => i.oninput = sync);
    box.querySelectorAll('.presets button').forEach(b => b.onclick = () => {
      const p = b.dataset.p === 'tv' ? [60, 6] : [3, 1.5];
      settings.cameraBehind = p[0]; settings.cameraHeight = p[1]; $('in-behind').value = p[0]; $('in-height').value = p[1]; save(SKEY, settings); markPreset(); buzz();
    });
    function markPreset() { box.querySelectorAll('.presets button').forEach(b => b.classList.toggle('on', (b.dataset.p === 'tv' && +settings.cameraBehind === 60 && +settings.cameraHeight === 6) || (b.dataset.p === 'phone' && +settings.cameraBehind === 3 && Math.abs(settings.cameraHeight - 1.55) < 0.06))); }
    markPreset();
  }
  $('mode-seg').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    settings.calMode = b.dataset.mode; save(SKEY, settings);
    const keep = new Set(steps().map(s => s[0]));
    for (const k of Object.keys(st.taps)) if (!keep.has(k)) delete st.taps[k];
    buzz(); setupCal();
  };
  $('frame-seg').onclick = async (e) => {
    const b = e.target.closest('button'); if (!b || b.dataset.f === st.calFrame) return;
    st.calFrame = b.dataset.f; st.taps = {}; await seek(frameTime(refIdx())); setupCal();
    toast('Points cleared — mark them on this frame.');
  };
  $('motion-seg').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; st.motion = b.dataset.m; setSeg('motion-seg', 'm', st.motion); buzz(); };
  function nextStep() { return steps().find(s => !st.taps[s[0]]); }
  function drawCal() {
    const { ctx, sc } = stage('stage-cal');
    const T = st.taps, Y = '#ffd23c';
    if (T.farL && T.farR) line(ctx, T.farL, T.farR, sc, Y, 2.5);
    if (T.farL && T.nearL) line(ctx, T.farL, T.nearL, sc, Y, 2);
    if (T.farR && T.nearR) line(ctx, T.farR, T.nearR, sc, Y, 2);
    if (T.nearL && T.nearR) line(ctx, T.nearL, T.nearR, sc, Y, 2);
    if (T.top && T.farL && T.farR) {
      const base = (T.farL[1] + T.farR[1]) / 2;
      ctx.save(); ctx.strokeStyle = Y; ctx.lineWidth = 2 * Math.max(1, ctx.canvas.width / 900); ctx.strokeRect(T.farL[0] * sc, T.top[1] * sc, (T.farR[0] - T.farL[0]) * sc, (base - T.top[1]) * sc); ctx.restore();
    }
    steps().forEach((s, i) => { if (T[s[0]]) dot(ctx, T[s[0]], sc, Y, 5, String(i + 1)); });
    const nx = nextStep(), all = steps();
    const tapWarn = nx ? null : Core.checkTaps(T, settings.calMode);
    $('cal-prompt').textContent = nx ? `${all.indexOf(nx) + 1} · ${nx[1]}` : tapWarn ? '⚠ ' + tapWarn : 'All set — check the yellow lines follow the stumps';
    $('cal-prompt').classList.toggle('warn', !!tapWarn);
    $('cal-frame-lbl').textContent = st.calFrame === 'end' ? 'After-pad frame' : 'Release frame';
    $('cal-check').innerHTML = all.map((s, i) => `<span class="${T[s[0]] ? 'done' : nx === s ? 'now' : ''}" title="${s[1]}">${i + 1}</span>`).join('');
    $('btn-cal-next').disabled = !!nx || !!tapWarn;
  }
  picker('stage-cal', (p) => { const nx = nextStep(); if (nx) st.taps[nx[0]] = p; drawCal(); }, drawCal);
  $('btn-cal-undo').onclick = () => {
    const done = steps().filter(s => st.taps[s[0]]); const last = done[done.length - 1];
    if (last) delete st.taps[last[0]]; drawCal();
  };
  $('btn-cal-next').onclick = async () => {
    const cal = Core.makeCalibration(st.taps, coreSettings());
    if (!cal) { toast('Those points don’t make a sensible pitch. Undo and try again.'); return; }
    st.ball = null; $('btn-track').disabled = true; $('ball-swatch').hidden = true;
    await seek(frameTime(st.start)); show('ball'); drawBall();
  };

  // ================================================================ 3 BALL + TRACK
  function drawBall() {
    const { ctx, sc } = stage('stage-ball');
    if (st.ball) ringAt(ctx, st.ball, sc, '#38bdf8', 12);
  }
  picker('stage-ball', (p) => {
    st.ball = p; $('btn-track').disabled = false;
    const px = gctxSample(p);
    $('ball-swatch').hidden = false; $('ball-swatch').firstElementChild.style.background = `rgb(${px[0]},${px[1]},${px[2]})`;
    $('ball-prompt').textContent = 'Got it — tap Track';
    drawBall();
  }, drawBall);
  function gctxSample(p) { const g = grabFrame(); const d = g(Math.round(p[0]) - 1, Math.round(p[1]) - 1, 3, 3).data; return [d[16], d[17], d[18]]; }

  // Full-resolution frame grabber: draw the frame once, then read only
  // small windows of it (see ColorTracker in plumb-core.js).
  const grab = document.createElement('canvas');
  const gctx = grab.getContext('2d', { willReadFrequently: true });
  function grabFrame() {
    if (grab.width !== video.videoWidth) { grab.width = video.videoWidth; grab.height = video.videoHeight; }
    gctx.drawImage(video, 0, 0);
    return (x0, y0, w, h) => gctx.getImageData(x0, y0, Math.max(1, w), Math.max(1, h));
  }
  const fullFrame = () => gctx.getImageData(0, 0, grab.width, grab.height);

  // guide (optional): ball positions found by the automatic search, by
  // frame. Where there is one, the precise tracker only looks near it, and
  // falls back to it if it sees nothing; after it, the tracker carries on
  // by itself.
  async function track(tol, onProgress, guide) {
    const W = video.videoWidth, H = video.videoHeight;
    // Always follow the camera in small steps (unless told it is still).
    // Comparing far-apart frames can lock on to captions, which never move.
    const motionOn = st.motion !== 'off';
    const tr = new Core.ColorTracker({ tolerance: tol, width: W, height: H });
    await seek(frameTime(st.start));
    tr.init(grabFrame(), st.ball[0], st.ball[1]);
    let mt = null; const Ms = {};
    if (motionOn) { mt = new Core.MotionTracker(fullFrame(), { avoid: { x: st.ball[0], y: st.ball[1], r: 0.12 * W } }); Ms[st.start] = Core.IDENTITY_SIM; }
    const raw = [{ k: st.start, x: tr.hist[0].x, y: tr.hist[0].y, r: tr.hist[0].r }];
    st.repeatedFrames = 0;
    let lost = 0, k;
    for (k = st.start + 1; k <= st.end; k++) {
      await seek(frameTime(k));
      const g = guide && guide.get(k);
      let d;
      if (guide && !g && k <= guide.k1) { if (mt) { grabFrame(); mt.track(fullFrame()); Ms[k] = mt.M.slice(); } continue; }   // a repeat the search skipped
      if (g) {
        d = tr.detect(grabFrame(), g, Math.max(8, 1.2 * g.r + 4));
        if (!d || Math.hypot(d.x - g.x, d.y - g.y) > Math.min(6, 0.3 * g.r) + 2) d = { x: g.x, y: g.y, r: 0.6 * g.r };   // trust the search's position
        tr.hist.push(d); tr.misses = 0;
      } else d = tr.step(grabFrame());
      if (mt) { mt.track(fullFrame()); Ms[k] = mt.M.slice(); }
      if (d && d.dup) { st.repeatedFrames++; continue; }   // a repeated frame: no new information
      if (d) { raw.push({ k, x: d.x, y: d.y, r: d.r }); lost = 0; } else if (++lost > 6) break;
      onProgress && onProgress((k - st.start) / (st.end - st.start), raw);
    }
    // Keep following the camera up to the frame the pitch was marked on.
    const ref = refIdx();
    if (mt) for (let j = k; j <= ref; j++) { if (Ms[j]) continue; await seek(frameTime(j)); grabFrame(); mt.track(fullFrame()); Ms[j] = mt.M.slice(); }
    // The stumps may be marked on a frame BEFORE the release: follow back.
    if (mt && ref < st.start) {
      await seek(frameTime(st.start)); grabFrame();
      const back = new Core.MotionTracker(fullFrame(), { avoid: { x: st.ball[0], y: st.ball[1], r: 0.12 * W } });
      for (let j = st.start - 1; j >= ref; j--) { await seek(frameTime(j)); grabFrame(); back.track(fullFrame()); Ms[j] = back.M.slice(); }
    }
    // 'auto': if the picture never really moved, don't add measuring noise.
    if (mt && st.motion === 'auto') {
      const moved = Object.values(Ms).some(M => [[0, 0], [W, 0], [0, H], [W, H]].some(c => { const q = Core.applySim(M, c); return Math.hypot(q[0] - c[0], q[1] - c[1]) > 5; }));
      if (!moved) mt = null;
    }
    // Map every ball position into the frame the pitch was marked on.
    const Mref = mt ? (Ms[ref] || mt.M) : Core.IDENTITY_SIM, sRef = Math.hypot(Mref[0], Mref[1]);
    st.motionUsed = !!mt;
    // Where a point marked in the reference frame appears in frame k.
    const MrefInv = Core.invertSim(Mref);
    st.refToFrame = (kk, p) => mt ? Core.applySim(Ms[kk] || mt.M, Core.applySim(MrefInv, p)) : p;
    return raw.map(p => {
      let q = [p.x, p.y], r = p.r;
      if (mt) {
        const Mk = Ms[p.k] || Core.IDENTITY_SIM;
        q = Core.applySim(Mref, Core.applySim(Core.invertSim(Mk), q));
        r = p.r * sRef / Math.hypot(Mk[0], Mk[1]);
      }
      return { t: frameTime(p.k) / slow(), mt: frameTime(p.k), x: q[0], y: q[1], r, rawX: p.x, rawY: p.y, rawR: p.r, found: true, frame: p.k };
    });
  }
  $('btn-track').onclick = async () => {
    const btn = $('btn-track'), fill = btn.querySelector('.fill'), txt = btn.querySelector('.txt');
    btn.disabled = true; txt.textContent = 'Tracking…';
    st.points = await track(+$('tol').value / 100, (f, raw) => {
      fill.style.width = (100 * f) + '%';
      if (raw.length % 3 === 0) { const { ctx, sc } = stage('stage-ball'); raw.forEach(p => dot(ctx, [p.x, p.y], sc, '#38bdf8', 3)); }
    });
    fill.style.width = '0'; txt.textContent = 'Track the ball'; btn.disabled = false;
    if (st.points.length < 6) { toast('Lost the ball too early. Tap it again, change the tolerance, or set the release later.', 4000); return; }
    if (st.motionUsed) toast('Camera movement detected and corrected', 2500);
    st.ev = Core.detectEvents(st.points);
    setupEvents();
    show('events'); await drawEvents(true);
  };

  // ================================================================ 4 CHECK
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
    // Drawn on the pad frame itself, so show every position as it appears in that frame.
    const { ctx, sc } = stage('stage-events');
    const toFrame = (p) => st.refToFrame(P[ii].frame, [p.x, p.y]);
    for (let i = 0; i < P.length; i++) dot(ctx, toFrame(P[i]), sc, i <= ii ? '#38bdf8' : 'rgba(255,255,255,0.35)', 3);
    if (!$('ev-fulltoss').checked) ringAt(ctx, toFrame(P[bi]), sc, '#fff', 14);
    ringAt(ctx, toFrame(P[ii]), sc, '#ff4d5e', 16);
    $('ev-bounce-l').textContent = `frame ${P[bi].frame}`;
    $('ev-impact-l').textContent = `frame ${P[ii].frame}`;
    $('ev-bounce').disabled = $('ev-fulltoss').checked;
  }
  $('ev-bounce').oninput = () => drawEvents(false);
  $('ev-impact').oninput = () => drawEvents(true);
  $('ev-fulltoss').onchange = () => drawEvents(false);

  function runAnalysis(ev, s) {
    const tapWarn = Core.checkTaps(st.taps, s.calMode);
    if (tapWarn) return { error: tapWarn };
    const cal = Core.makeCalibration(st.taps, s);
    if (!cal) return { error: 'The pitch marks do not work. Go back and re-tap them.' };
    const tv = +$('ev-tvspeed').value;
    let res, pts = st.points, timeScale = 1;
    // TV speed guns show RELEASE speed; Plumb measures the AVERAGE to the
    // bounce, typically about 5% lower because of air drag.
    if (tv > 20) { const k = Core.analyseWithKnownSpeed(st.points, ev, cal, s, tv * 0.95); res = k.result; pts = k.points; timeScale = k.timeScale; }
    else res = Core.analyse(st.points, ev, cal, s);
    return { cal, res, pts, timeScale };
  }
  $('btn-analyse').onclick = () => {
    const ev = { bounce: $('ev-fulltoss').checked ? -1 : +$('ev-bounce').value, impact: +$('ev-impact').value };
    if (ev.bounce >= ev.impact) { toast('The bounce must come before the pad.'); return; }
    return analyseAndShow(ev);
  };
  async function analyseAndShow(ev) {
    let s = coreSettings();
    let a = runAnalysis(ev, s);
    st.autoPitch = null;
    const bad = (x) => x.error || !x.res.ok || x.res.problems.length;
    // Impossible on a full-length pitch, but the stumps look right? Gully
    // pitches are shorter: try those before giving up. (In this mode the
    // pitch length scales distances and speed; it hardly affects the verdict.)
    if (st.quick && !a.error && a.res.ok && bad(a) && !(st.sizeRatio > 1.9)) for (const L of [16, 14, 12]) {
      if (L >= s.pitchLength) continue;
      const s2 = Object.assign({}, s, { pitchLength: L }), a2 = runAnalysis(ev, s2);
      if (!bad(a2)) { s = s2; a = a2; st.autoPitch = L; break; }
    }
    if (a.error) { toast(a.error); return; }
    if (!a.res.ok) { toast(a.res.notes[0] || 'Could not decide.'); return; }
    Object.assign(st, { cal: a.cal, result: a.res, settingsUsed: s, conf: null, timeScale: a.timeScale, analysedPoints: a.pts });
    show('result');
    if (st.quick && st.sizeRatio > 1.9) a.res.problems.push(`The ball looks ${st.sizeRatio.toFixed(1)}× too big next to the stumps you marked. You may have tapped a glove or bat instead of the top of the stump.`);
    if (a.res.problems.length) { renderProblems(); return; }   // impossible answer: show what to fix, no decision
    renderVerdict();
    await new Promise(r => setTimeout(r, 30));
    st.conf = capConfidence(Core.confidence(a.pts, { bounce: ev.bounce, impact: a.res.impactPoint.index }, st.taps, s, 120, { cam: a.cal.cam, flight: a.res.flight }), a.res);
    saveReview(); renderVerdict();
    await playReview(false);
  }

  // ================================================================ QUICK FLOW
  // Choose a video -> Plumb finds the ball by itself -> you tap the bottom
  // and top of the batter's stumps -> decision. The step-by-step screens
  // (trim, cal, ball, events) stay available as "Adjust".
  const QCAM = { phone: [3, 1.6], tv: [60, 6] };
  const small = document.createElement('canvas'), sctx = small.getContext('2d', { willReadFrequently: true });
  function startQuick() {
    st.deliveries = []; st.taps = {}; st.qBase = st.qTop = null; st.calFrame = 'start'; st.motion = 'auto';
    show('find'); findBall();
  }
  async function findBall() {
    const run = st.findRun = (st.findRun || 0) + 1;
    const W = Core.AUTO_W, H = Math.round(W * video.videoHeight / video.videoWidth / 2) * 2;
    small.width = W; small.height = H;
    const sx = video.videoWidth / W, sy = video.videoHeight / H;
    const bf = new Core.BallFinder(W, H);
    const n = Math.max(1, Math.floor(video.duration * st.fps) - 1);
    const btn = $('btn-find-next'), fill = btn.querySelector('.fill'), txt = btn.querySelector('.txt');
    btn.disabled = true; txt.textContent = 'Finding the ball…'; $('delivery-seg').hidden = true;
    $('find-prompt').textContent = n > 1800 ? 'Long video: this takes a while. Trimming it to the delivery is faster.' : 'Looking for the ball…';
    $('find-prompt').classList.remove('warn');
    // Read the frames while the video PLAYS (fast) instead of jumping to
    // each one (slow: the browser re-decodes from the last keyframe every
    // time). The speed adapts so every frame gets processed.
    sctx.imageSmoothingEnabled = true; sctx.imageSmoothingQuality = 'high';
    let procMs = 12, lastK = -1, shown = 0, lastSeen = -1, slowdown = 1;
    await seek(0);
    const finished = await new Promise((resolve) => {
      if (!('requestVideoFrameCallback' in video)) { resolve(false); return; }
      const done = () => { video.pause(); video.playbackRate = 1; resolve(true); };
      const cb = (now, meta) => {
        if (run !== st.findRun) { video.pause(); video.playbackRate = 1; resolve(false); return; }
        const k = Math.min(n, Math.floor(meta.mediaTime * st.fps + 1e-3));
        if (k > lastK) {
          const t0 = performance.now();
          sctx.drawImage(video, 0, 0, W, H);
          bf.push(sctx.getImageData(0, 0, W, H), k, frameTime(k));
          procMs = 0.8 * procMs + 0.2 * (performance.now() - t0);
          lastK = k;
          if (++shown % 4 === 0) {
            fill.style.width = (100 * k / n) + '%';
            $('find-label').textContent = `frame ${k} / ${n}`;
            const { ctx, sc } = stage('stage-find');
            bf.frames.slice(-12).forEach(f => f.cands.forEach(c => dot(ctx, [c.x * sx, c.y * sy], sc, 'rgba(56,189,248,.55)', 2)));
          }
          // keep about 2x headroom: frame interval (at this speed) > processing
          // time; and if a frame was skipped anyway, slow down further
          if (k > lastSeen + 1 && lastSeen >= 0) slowdown *= 0.75;
          lastSeen = k;
          video.playbackRate = Math.max(0.0625, Math.min(0.5, slowdown * (1000 / st.fps) / (2 * (procMs + 8))));
        }
        if (video.ended || k >= n) { done(); return; }
        video.requestVideoFrameCallback(cb);
      };
      video.requestVideoFrameCallback(cb);
      video.muted = true; video.playbackRate = 0.25;
      video.onended = () => setTimeout(done, 100);
      video.play().catch(() => resolve(false));
    });
    video.onended = null;
    if (run !== st.findRun) return;
    if (!finished) {   // no frame callbacks (old browser): step through frames instead
      for (let k = 0; k < n; k++) {
        if (run !== st.findRun) return;
        await seek(frameTime(k));
        sctx.drawImage(video, 0, 0, W, H);
        bf.push(sctx.getImageData(0, 0, W, H), k, frameTime(k));
        if (k % 4 === 0) fill.style.width = (100 * k / n) + '%';
      }
    }
    fill.style.width = '0';
    if (/[?&]debug/.test(location.search) || window.PlumbTest) window.PlumbDebug = bf;
    const picks = bf.finish();
    st.repeatedFrames = bf.repeats;
    st.deliveries = picks.map((p, i) => ({ k0: p.k0, k1: p.k1, best: i === 0, pts: p.pts.map(q => ({ k: q.k, x: q.x * sx, y: q.y * sy, r: q.r * sx })) }))
      .sort((a, b) => a.k0 - b.k0);   // shown in time order; the most ball-like one is picked first
    if (!st.deliveries.length) {
      txt.textContent = 'No ball found'; btn.disabled = true;
      $('find-prompt').textContent = "Couldn't find the ball automatically. Mark the delivery yourself below.";
      $('find-prompt').classList.add('warn');
      return;
    }
    $('find-prompt').textContent = st.deliveries.length > 1 ? `Found ${st.deliveries.length} possible deliveries. Tap through them and pick the one where the blue path follows the ball.` : 'Found the ball. Check the blue path follows it.';
    if (st.deliveries.length > 1) {
      $('delivery-seg').hidden = false;
      $('delivery-seg').innerHTML = st.deliveries.map((d, i) => `<button data-i="${i}">${(d.k0 / st.fps).toFixed(1)} s${d.best ? ' ★' : ''}</button>`).join('');
      $('delivery-seg').querySelectorAll('button').forEach(b => b.onclick = () => selectDelivery(+b.dataset.i));
    }
    txt.textContent = 'Next: mark the stumps'; btn.disabled = false;
    await selectDelivery(Math.max(0, st.deliveries.findIndex(d => d.best)));
  }
  async function selectDelivery(i) {
    const d = st.deliveries[i]; st.delivery = i;
    setSeg('delivery-seg', 'i', String(i));
    const last = Math.max(1, Math.floor(video.duration * st.fps) - 1);
    // The automatic track may stop at the bounce; give the precise tracker
    // room to reach the pad. It stops by itself when it loses the ball, and
    // the pad is found from where the smooth path breaks.
    st.start = d.k0; st.end = Math.min(last, d.k1 + Math.round(0.6 * st.fps));
    st.ball = [d.pts[0].x, d.pts[0].y];
    await seek(frameTime(d.k0));
    drawFind();
  }
  function drawFind() {
    const d = st.deliveries[st.delivery]; if (!d) return;
    const { ctx, sc } = stage('stage-find');
    for (let j = 1; j < d.pts.length; j++) line(ctx, [d.pts[j - 1].x, d.pts[j - 1].y], [d.pts[j].x, d.pts[j].y], sc, '#38bdf8', 3);
    d.pts.forEach(p => dot(ctx, [p.x, p.y], sc, '#38bdf8', 3));
    ringAt(ctx, [d.pts[0].x, d.pts[0].y], sc, '#2ed47a', 16);
    $('find-label').textContent = `${d.pts.length} positions · ${((d.k1 - d.k0) / st.fps).toFixed(2)} s`;
  }
  $('btn-find-manual').onclick = async () => { st.findRun++; video.pause(); show('trim'); await seek(frameTime(st.start || 0)); drawTrim(); buildFilmstrip(); };
  $('btn-find-next').onclick = async () => {
    st.qBase = st.qTop = null;
    st.which = 'left'; setSeg('which-seg', 'w', st.which);
    st.calFrame = st.start;
    $('q-frame').min = Math.max(0, st.start - Math.round(2 * st.fps)); $('q-frame').max = st.end; $('q-frame').value = st.start;
    const cam = +settings.cameraBehind === 60 ? 'tv' : 'phone';
    setSeg('qcam-seg', 'c', cam);
    setSeg('qpitch-seg', 'p', String(+settings.pitchLength));
    $('q-tvspeed').value = '';
    show('stumps'); await seek(frameTime(refIdx())); drawStumps();
  };
  function drawStumps() {
    const { ctx, sc } = stage('stage-stumps');
    const Y = '#ffd23c';
    if (st.qBase) dot(ctx, st.qBase, sc, Y, 5, '1');
    if (st.qTop) dot(ctx, st.qTop, sc, Y, 5, '2');
    if (st.qBase && st.qTop) {
      const t = Core.tapsFromBaseTop(st.qBase, st.qTop, { stumpWidth: settings.stumpWidthCm / 100, stumpHeight: settings.stumpHeightCm / 100 }, st.which);
      if (t) { line(ctx, t.farL, t.farR, sc, Y, 2.5); line(ctx, t.farL, [t.farL[0], t.top[1]], sc, Y, 2); line(ctx, t.farR, [t.farR[0], t.top[1]], sc, Y, 2); line(ctx, [t.farL[0], t.top[1]], [t.farR[0], t.top[1]], sc, Y, 2); }
    }
    const bad = st.qBase && st.qTop && !Core.tapsFromBaseTop(st.qBase, st.qTop, {});
    $('stumps-prompt').textContent = !st.qBase ? '1 · Tap the bottom of a stump you can see fully'
      : !st.qTop ? '2 · Tap the top of that same stump, not a glove or bat covering it'
      : bad ? '⚠ The top must be above the bottom. Undo and tap again.' : 'All set: the yellow box should cover the stumps';
    $('stumps-prompt').classList.toggle('warn', !!bad);
    $('stumps-check').innerHTML = ['Bottom', 'Top'].map((l, i) => `<span class="${(i ? st.qTop : st.qBase) ? 'done' : (i ? st.qBase : true) ? 'now' : ''}" title="${l}">${i + 1}</span>`).join('');
    $('stumps-frame-lbl').textContent = `frame ${refIdx()}`;
    $('btn-stumps-go').disabled = !(st.qBase && st.qTop) || bad;
  }
  picker('stage-stumps', (p) => { if (!st.qBase) st.qBase = p; else if (!st.qTop) st.qTop = p; drawStumps(); }, drawStumps);
  $('btn-stumps-undo').onclick = () => { if (st.qTop) st.qTop = null; else st.qBase = null; drawStumps(); };
  let qSeeking = false;
  $('q-frame').oninput = async () => {
    st.calFrame = +$('q-frame').value; st.qBase = st.qTop = null;
    if (qSeeking) return; qSeeking = true;
    let done; do { done = refIdx(); await seek(frameTime(done)); } while (done !== refIdx());
    qSeeking = false; drawStumps();
  };
  $('which-seg').querySelectorAll('button').forEach(b => b.onclick = () => { st.which = b.dataset.w; setSeg('which-seg', 'w', st.which); drawStumps(); });
  $('qcam-seg').querySelectorAll('button').forEach(b => b.onclick = () => { const c = QCAM[b.dataset.c]; settings.cameraBehind = c[0]; settings.cameraHeight = c[1]; save(SKEY, settings); setSeg('qcam-seg', 'c', b.dataset.c); });
  $('qpitch-seg').querySelectorAll('button').forEach(b => b.onclick = () => { settings.pitchLength = +b.dataset.p; save(SKEY, settings); setSeg('qpitch-seg', 'p', b.dataset.p); });
  $('btn-stumps-go').onclick = () => quickDecide();
  async function quickDecide() {
    const t = Core.tapsFromBaseTop(st.qBase, st.qTop, { stumpWidth: settings.stumpWidthCm / 100, stumpHeight: settings.stumpHeightCm / 100 }, st.which);
    if (!t) { toast('Tap the bottom first, then the top.'); return; }
    st.quick = true; st.taps = t; settings.calMode = 'single'; save(SKEY, settings);
    $('ev-tvspeed').value = $('q-tvspeed').value;
    const btn = $('btn-stumps-go'), fill = btn.querySelector('.fill'), txt = btn.querySelector('.txt');
    btn.disabled = true; txt.textContent = 'Tracking the ball…';
    const d = st.deliveries[st.delivery];
    try {
      const guide = d ? new Map(d.pts.map(p => [p.k, p])) : null;
      if (guide) guide.k1 = d.k1;
      st.points = await track(+$('tol').value / 100, (f) => { fill.style.width = (100 * f) + '%'; }, guide);
    } finally { fill.style.width = '0'; txt.textContent = 'Get the decision'; btn.disabled = false; }
    if (st.points.length < 6) { toast('Lost the ball too early. Adjust it by hand.', 3500); show('ball'); drawBall && drawBall(); return; }
    // Slow-motion replay? Gravity tells; then put the dots on real time.
    const s0 = coreSettings(), sm = Core.detectSlowMotion(st.points, Core.makeCalibration(st.taps, s0), s0);
    st.points = sm.points; st.ev = sm.ev; st.autoSlow = sm.factor;
    // The ball next to the stumps gives a second opinion on their size.
    const gp = d && d.pts.slice(-4), low = d ? Math.max(...d.pts.map(p => p.y)) : 0;
    st.sizeRatio = d && low - gp[3].y > 0.03 * video.videoHeight ? Core.median(gp.map(p => p.r)) / (Math.hypot(t.top[0] - (t.farL[0] + t.farR[0]) / 2, t.top[1] - (t.farL[1] + t.farR[1]) / 2) / s0.stumpHeight * s0.ballDiameter / 2) : null;
    setupEvents();
    return analyseAndShow({ bounce: st.ev.bounce, impact: st.ev.impact });
  }
  $('btn-adjust').onclick = async () => { show('events'); await drawEvents(true); };

  // ================================================================ RESULT
  // The simpler fallback method was right about 84–91% of the time in the
  // benchmark, so it never claims more than 80% — the shaking test alone
  // cannot see its systematic errors.
  const SIMPLE_CAP = 0.8;
  function capConfidence(conf, res) {
    if (!conf) return conf;
    // Measured in tests/calibration_single.js: with the camera position only
    // guessed, answers at 90%+ were right, but those below 90% were right
    // only about 60% of the time. So show no more than that.
    const top = conf[res.decision] || 0, cap = settings.calMode === 'single' && (top < 0.9 || res.method === 'simple') ? 0.6 : res.method === 'simple' ? SIMPLE_CAP : 1;
    if (top > cap) { conf[res.decision] = cap; conf.uncertain = (conf.uncertain || 0) + top - cap; }
    return conf;
  }
  function renderProblems() {
    const r = st.result, cal = settings.calMode;
    const fixes = [];
    if (cal !== 'single') fixes.push(`<li><b>Pitch marks.</b> ${cal === 'stumps' ? "Points 3–4 must be the bottom of the <i>bowler's</i> stumps. If they aren't in the video, choose <b>Batter's stumps only</b>." : 'Points 3–4 must be your two markers, and their distance must be right.'}${cal === 'stumps' ? ` Pitch length is set to ${(+settings.pitchLength).toFixed(1)} m — gully pitches are often shorter (Settings).` : ''}</li>`);
    else if (st.quick) fixes.push(`<li><b>Stumps.</b> Slide to a frame where one stump is visible from the ground to its top, then tap both ends of it. A glove or bat often covers the top.</li>`);
    else fixes.push(`<li><b>Pitch marks.</b> Tap the bottom-left and bottom-right of the batter's stumps, then the top. Check the camera distance and the pitch length (Settings).</li>`);
    fixes.push(`<li><b>Delivery marks.</b> Release = first frame the ball is out of the hand. After the pad = 2–3 frames after it hits, not later.</li>`);
    fixes.push(`<li><b>Bounce and pad.</b> On step 4, the white ring must be where the ball hits the ground and the red ring where it hits the pad.</li>`);
    $('verdict').className = 'verdict-card call';
    $('verdict').innerHTML = `
      <div class="vtop"><div><div class="vlabel">No decision</div><div class="vdecision">Check setup</div>
      <div class="vreason">The tracking gave an answer that can't happen in cricket, so Plumb won't show OUT or NOT OUT.</div></div></div>
      <div class="notes">${r.problems.map(n => `<p>⚠ ${n}</p>`).join('')}</div>
      <div class="notes"><p><b>Most likely fix:</b></p><ul class="fixlist">${fixes.join('')}</ul></div>
      <div class="row gap"><button class="btn ghost" id="btn-fix-cal">Fix pitch marks</button><button class="btn ghost" id="btn-fix-trim">Fix delivery marks</button></div>`;
    $('btn-fix-cal').onclick = async () => { if (st.quick) { st.qBase = st.qTop = null; show('stumps'); await seek(frameTime(refIdx())); drawStumps(); } else { show('cal'); setupCal(); } };
    $('btn-fix-trim').onclick = () => show(st.quick ? 'find' : 'trim');
    $('btn-replay').disabled = $('btn-save').disabled = true;
    // Show what was tracked and marked, so the mistake is visible.
    seek(frameTime(refIdx())).then(() => {
      const { ctx, sc } = stage('stage-result'), T = st.taps, Y = '#ffd23c';
      st.points.forEach(p => dot(ctx, [p.x, p.y], sc, '#38bdf8', 3));
      if (T.farL && T.top) { line(ctx, T.farL, T.farR, sc, Y, 3); line(ctx, [(T.farL[0] + T.farR[0]) / 2, (T.farL[1] + T.farR[1]) / 2], T.top, sc, Y, 3); }
    });
  }
  function reviewData(record) {
    return { canvas: $('stage-result'), video, seek, mediaTime, points: st.analysedPoints, result: st.result, cal: st.cal, conf: st.conf,
             settings: st.settingsUsed, record, refTime: frameTime(refIdx()), mode: settings.calMode, refToFrame: st.refToFrame };
  }
  async function playReview(record) {
    $('btn-replay').disabled = $('btn-save').disabled = true;
    try { return await Review.play(reviewData(record)); } finally { $('btn-replay').disabled = $('btn-save').disabled = false; }
  }
  function renderVerdict() {
    const r = st.result, s = st.settingsUsed;
    const cls = r.decision === 'OUT' ? 'out' : r.decision === 'NOT OUT' ? 'notout' : 'call';
    const tag = (kind, v) => { const x = Review.verdictStyle(kind, v, s); return `<span class="tag ${x.col === Review.COL.red ? 'red' : x.col === Review.COL.green ? 'green' : 'amber'}">${x.text}</span>`; };
    const c = st.conf ? Math.round(100 * (st.conf[r.decision] || 0)) : null;
    const circ = 2 * Math.PI * 34, col = cls === 'out' ? 'var(--out)' : cls === 'notout' ? 'var(--notout)' : 'var(--call)';
    const ring = `<div class="ring"><svg viewBox="0 0 84 84"><circle cx="42" cy="42" r="34" fill="none" stroke="var(--surface-3)" stroke-width="8"/>
      <circle cx="42" cy="42" r="34" fill="none" stroke="${col}" stroke-width="8" stroke-linecap="round" stroke-dasharray="${circ}" stroke-dashoffset="${circ * (1 - (c || 0) / 100)}"/></svg>
      <b>${c == null ? '…' : c + '%'}</b><small>confidence</small></div>`;
    const lowConf = c != null && c < 90;
    const g = (a) => a ? `${(a[0] * 100).toFixed(0)} cm across, ${a[1].toFixed(2)} m from the stumps` : '—';
    const speedLabel = st.timeScale !== 1 ? 'Speed (from TV)' : 'Ball speed';
    const speedVal = st.timeScale !== 1 ? +$('ev-tvspeed').value : r.speedKmh;
    $('verdict').className = 'verdict-card ' + cls;
    $('verdict').innerHTML = `
      <div class="vtop"><div><div class="vlabel">Decision</div><div class="vdecision">${r.decision}</div><div class="vreason">${r.reason}${lowConf ? " · treat as umpire's call" : ''}</div></div>${ring}</div>
      <div class="checks">
        <div class="check"><span>Pitching</span>${tag('pitching', r.pitching)}</div>
        <div class="check"><span>Impact</span>${tag('impact', r.impact)}</div>
        <div class="check"><span>Wickets</span>${tag('wickets', r.wickets)}</div>
      </div>
      <div class="metrics">
        <div class="metric"><small>${speedLabel}</small><b>${Math.round(speedVal)}<span>km/h</span></b></div>
        <div class="metric"><small>Setup</small><b style="font-size:15px">${modeName(settings.calMode)}</b><small>${st.motionUsed ? 'moving camera corrected' : 'still camera'}</small></div>
      </div>
      ${r.notes.length || st.autoSlow > 1 || st.autoPitch || st.result.method === 'simple' ? `<div class="notes">${st.autoPitch ? `<p>A ${(+settings.pitchLength).toFixed(0)} m pitch gave an impossible answer, so Plumb assumed ${st.autoPitch} m. The speed depends on this: set the real length for a better one.</p>` : ''}${st.autoSlow > 1 && st.timeScale === 1 ? `<p>This looks like a slow-motion replay (about ${st.autoSlow}× slower), so the speed was corrected.</p>` : ''}${r.notes.map(n => `<p>⚠ ${n}</p>`).join('')}${st.result.method === 'simple' ? '<p>⚠ The ball’s flight didn’t match a clean gravity path (a light ball, or a shaky track), so Plumb used its simpler, less precise method, and limits its confidence.</p>' : ''}</div>` : ''}
      <details class="details"><summary>How Plumb got this</summary><p class="mono">
        Bounce: ${r.bounce ? g(r.bounce.ground) : 'none (full toss)'}<br>
        Pad: ${g(r.impactPoint.ground)}<br>
        Ball inside the stumps: ${(100 * r.wicketFraction).toFixed(0)}%<br>
        Method: ${r.method}${r.fitRms != null ? `, flight fit error ${r.fitRms.toFixed(2)}` : ''}<br>
        Camera: ${st.cal.cam ? `${(st.cal.cam.C[1] - s.pitchLength).toFixed(1)} m behind the bowler's stumps, ${st.cal.cam.C[2].toFixed(1)} m high${st.cal.cam.assumed ? ' (assumed)' : ''}` : 'not fitted'}<br>
        Frames: ${st.points.length} at ${st.fps} fps${st.repeatedFrames ? ` (${st.repeatedFrames} repeated frames skipped)` : ''}${st.timeScale !== 1 ? `; replay was slowed about ${(st.timeScale).toFixed(1)}×` : ''}${slow() > 1 ? `; file slowed ${slow()}×` : ''}<br>
        Confidence: ${st.conf ? Object.entries(st.conf).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${Math.round(100 * v)}%`).join(' · ') : 'calculating…'}</p></details>`;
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
  $('btn-new').onclick = () => show('home');

  // ================================================================ FEEDBACK + EVALUATION DATA
  function saveReview() {
    const r = st.result, all = load(RKEY, []);
    st.review = { id: Date.now(), at: new Date().toISOString(), decision: r.decision, reason: r.reason, method: r.method, mode: settings.calMode, moving: st.motionUsed,
      confidence: st.conf ? st.conf[r.decision] || 0 : null, speedKmh: +r.speedKmh.toFixed(1), fps: st.fps * slow(), frames: st.points.length, verdict: null, checks: [] };
    all.push(st.review); save(RKEY, all);
  }
  function updateReview() { const all = load(RKEY, []); const i = all.findIndex(x => x.id === st.review.id); if (i >= 0) { all[i] = st.review; save(RKEY, all); } }
  function vote(v) { st.review.verdict = v; updateReview(); buzz(); $('btn-agree').classList.toggle('on', v === 'agree'); $('btn-disagree').classList.toggle('on', v === 'disagree'); toast(v === 'agree' ? 'Saved — thanks!' : 'Saved. Disagreements show where Plumb needs work.'); }
  $('btn-agree').onclick = () => vote('agree');
  $('btn-disagree').onclick = () => vote('disagree');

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
    st.review.checks.push({ frame: q.frame, err: Math.hypot(p[0] - q.rawX, p[1] - q.rawY), r: q.rawR });
    await nextCheck();
  }, () => stage('stage-check'));
  $('btn-check-skip').onclick = async () => { const i = st.checkQueue.shift(); st.review.checks.push({ frame: st.points[i].frame, err: null }); await nextCheck(); };

  function drawStats() {
    const all = load(RKEY, []);
    const judged = all.filter(r => r.verdict), agree = judged.filter(r => r.verdict === 'agree').length;
    const errs = all.flatMap(r => r.checks || []).filter(c => c.err != null);
    const med = errs.length ? Core.median(errs.map(c => c.err)) : null;
    const rel = errs.length ? Core.median(errs.map(c => c.err / Math.max(1, c.r))) : null;
    const byConf = (lo, hi) => { const g = judged.filter(r => r.confidence != null && r.confidence >= lo && r.confidence < hi); return g.length ? `${Math.round(100 * g.filter(r => r.verdict === 'agree').length / g.length)}%<small>of ${g.length}</small>` : '—'; };
    $('stats-panel').innerHTML = `
      <div class="statgrid">
        <div class="stat"><small>Reviews</small><b>${all.length}</b></div>
        <div class="stat"><small>You agreed</small><b>${judged.length ? Math.round(100 * agree / judged.length) + '%' : '—'}</b><small>${judged.length} votes</small></div>
        <div class="stat"><small>Agreed when ≥ 90% sure</small><b>${byConf(0.9, 1.01)}</b></div>
        <div class="stat"><small>Agreed when less sure</small><b>${byConf(0, 0.9)}</b></div>
        <div class="stat"><small>Tracking error (median)</small><b>${med == null ? '—' : med.toFixed(1) + '<small>px</small>'}</b><small>${rel == null ? '' : (rel / 2).toFixed(2) + ' ball widths'}</small></div>
        <div class="stat"><small>Average speed</small><b>${all.length ? (all.reduce((a, r) => a + r.speedKmh, 0) / all.length).toFixed(0) + '<small>km/h</small>' : '—'}</b></div>
      </div>
      <p class="hint">If Plumb is well calibrated, you agree more often when it is confident. Simulated results are in the project's EVALUATION.md.</p>`;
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

  // ================================================================ SETTINGS
  const FORM_KEYS = ['pitchLength', 'stumpWidthCm', 'stumpHeightCm', 'ball', 'hand', 'slowmo', 'fpsFallback'];
  function fillSettings() { const f = $('settings-form'); for (const k of FORM_KEYS) if (f[k]) f[k].value = settings[k]; }
  $('settings-form').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    for (const k of FORM_KEYS) if (f[k] && f[k].value !== '') settings[k] = f[k].value;
    save(SKEY, settings); toast('Settings saved');
    $('btn-back').click();
  };

  function redraw() {
    const a = document.querySelector('.screen.active'); if (!a || !video.videoWidth) return;
    ({ 's-trim': drawTrim, 's-cal': drawCal, 's-ball': drawBall, 's-events': () => drawEvents(false), 's-find': drawFind, 's-stumps': drawStumps }[a.id] || (() => {}))();
  }
  window.addEventListener('resize', redraw);
  renderRecent();

  if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !/[?&]nosw/.test(location.search)) navigator.serviceWorker.register('sw.js').catch(() => {});

  window.PlumbState = st;   // handy in the browser console for the curious

  // ================================================================ test hook
  // Lets the automated browser test drive the same pipeline without taps.
  window.PlumbTest = {
    // The quick flow, as a user would do it: automatic ball search, then
    // two taps on the stumps.
    async quick(url, o) {
      Object.assign(settings, o.settings || {});
      await loadVideo(await (await fetch(url)).blob());
      if (o.fps) st.fps = o.fps;
      startQuick();
      while (!st.deliveries || (!st.deliveries.length && $('btn-find-next').querySelector('.txt').textContent === 'Finding the ball…')) await new Promise(r => setTimeout(r, 200));
      await new Promise(r => setTimeout(r, 300));
      if (!st.deliveries.length) return { failed: true, notes: 'no ball found' };
      const found = st.deliveries.map(d => [d.k0, d.k1, d.pts.length, d.best ? 'best' : '']);
      if (o.delivery != null) await selectDelivery(o.delivery);
      if (o.deliveryAt != null) { let bi = 0; st.deliveries.forEach((d, i) => { if (Math.abs(d.k0 - o.deliveryAt) < Math.abs(st.deliveries[bi].k0 - o.deliveryAt)) bi = i; }); await selectDelivery(bi); }
      if (o.calFrame) st.calFrame = o.calFrame;
      st.qBase = o.base; st.qTop = o.top; st.which = o.which || 'middle';
      $('q-tvspeed').value = o.tvSpeed || '';
      await quickDecide();
      const r = st.result;
      return { found, start: st.start, end: st.end, ball: st.ball, decision: st.result && st.result.problems && st.result.problems.length ? 'CHECK SETUP' : r && r.decision,
               reason: r && r.reason, problems: r && r.problems, speedKmh: r && r.speedKmh, method: r && r.method, conf: st.conf, autoPitch: st.autoPitch, autoSlow: st.autoSlow, sizeRatio: st.sizeRatio, points: st.points.length, repeatedFrames: st.repeatedFrames,
               bounce: r && r.bounce && r.bounce.ground, impact: r && r.impactPoint && r.impactPoint.ground, motionUsed: st.motionUsed };
    },
    async run(url, o) {
      Object.assign(settings, o.settings || {});
      await loadVideo(await (await fetch(url)).blob());   // load it as a local file, like 'Choose video'
      if (o.fps) st.fps = o.fps;
      st.start = o.start; st.end = o.end; st.taps = o.taps; st.ball = o.ball;
      st.calFrame = o.calFrame || 'start'; st.motion = o.motion || 'auto';
      st.points = await track(o.tolerance || 0.12);
      st.ev = Core.detectEvents(st.points);
      setupEvents();
      $('ev-shot').checked = o.shotPlayed !== false;
      $('ev-tvspeed').value = o.tvSpeed || '';
      const s = coreSettings();
      const ev = { bounce: st.ev.bounce, impact: st.ev.impact };
      const a = runAnalysis(ev, s);
      if (a.error || !a.res.ok) return { failed: true, notes: a.error || a.res.notes, motionUsed: st.motionUsed };
      Object.assign(st, { cal: a.cal, result: a.res, settingsUsed: s, timeScale: a.timeScale, analysedPoints: a.pts });
      if (a.res.problems.length) { show('result'); renderProblems(); return { decision: 'CHECK SETUP', problems: a.res.problems, speedKmh: a.res.speedKmh, method: a.res.method, repeatedFrames: st.repeatedFrames, points: st.points.length }; }
      st.conf = capConfidence(Core.confidence(a.pts, { bounce: ev.bounce, impact: a.res.impactPoint.index }, st.taps, s, 60, { cam: a.cal.cam, flight: a.res.flight }), a.res);
      saveReview(); show('result'); renderVerdict();
      if (o.playReview) await playReview(false);
      return { fps: st.fps, points: st.points.length, motionUsed: st.motionUsed, timeScale: st.timeScale, decision: a.res.decision, reason: a.res.reason,
               speedKmh: a.res.speedKmh, method: a.res.method, conf: st.conf, repeatedFrames: st.repeatedFrames, bounce: a.res.bounce && a.res.bounce.ground, impact: a.res.impactPoint.ground };
    },
  };
})();
