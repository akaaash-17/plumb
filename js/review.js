/*
 * Review graphics: draws the tracked path, the pitch strip, the predicted
 * path and the three decision panels on a canvas, and can record the whole
 * animation as a video file you can share.
 */
(function (root) {
  'use strict';
  const COL = { red: '#ff4d5e', green: '#2ed47a', amber: '#ffb020', blue: '#38bdf8', yellow: '#ffd23c', navy: '#06090f' };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));

  // Colour for each check: red = goes against the batter, green = saves him,
  // amber = too close to call.
  function verdictStyle(kind, v, s) {
    if (kind === 'pitching') {
      if (v.zone === 'full toss') return { text: 'FULL TOSS', col: COL.red };
      if (v.zone === 'in line') return { text: 'IN LINE', col: COL.red };
      if (v.side === 'leg' && v.zone === 'outside') return { text: 'OUTSIDE LEG', col: COL.green };
      if (v.side === 'leg') return { text: "UMPIRE'S CALL", col: COL.amber };
      return { text: 'OUTSIDE OFF', col: COL.red };
    }
    if (kind === 'impact') {
      if (v.zone === 'in line') return { text: 'IN LINE', col: COL.red };
      if (v.zone === 'umpires call') return { text: "UMPIRE'S CALL", col: COL.amber };
      const saves = v.side === 'leg' || s.shotPlayed;
      return { text: 'OUTSIDE ' + v.side.toUpperCase(), col: saves ? COL.green : COL.red };
    }
    if (v === 'hitting') return { text: 'HITTING', col: COL.red };
    if (v === 'umpires call') return { text: "UMPIRE'S CALL", col: COL.amber };
    return { text: 'MISSING', col: COL.green };
  }
  function decisionColour(d) { return d === 'OUT' ? COL.red : d === 'NOT OUT' ? COL.green : COL.amber; }

  function pill(ctx, x, y, w, h, col, text, label) {
    ctx.fillStyle = 'rgba(6,9,15,0.86)';
    roundRect(ctx, x, y, w, h, h * 0.18); ctx.fill();
    ctx.fillStyle = '#9fb0d4'; ctx.font = `600 ${Math.round(h * 0.2)}px system-ui, sans-serif`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText(label, x + h * 0.15, y + h * 0.1);
    ctx.fillStyle = col; roundRect(ctx, x + h * 0.12, y + h * 0.42, w - h * 0.24, h * 0.46, h * 0.1); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = `800 ${Math.round(h * 0.25)}px system-ui, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, x + w / 2, y + h * 0.65);
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  function polyline(ctx, pts, sc, col, width, dash) {
    if (!pts || pts.length < 2) return;
    ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath(); ctx.moveTo(pts[0][0] * sc, pts[0][1] * sc);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * sc, pts[i][1] * sc);
    ctx.stroke(); ctx.restore();
  }
  function ring(ctx, p, sc, r, col, w) {
    ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = w; ctx.beginPath(); ctx.arc(p[0] * sc, p[1] * sc, r, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
  }

  // The ground strip between the stump lines, from the stumps towards the camera.
  function stripPolygon(d) {
    const s = d.settings, w = s.stumpWidth / 2, Core = root.PlumbCore;
    const far = d.cal.cam ? (P) => d.cal.cam.project(P) : (P) => Core.toImage(d.cal, [P[0], P[1]]);
    const Y1 = Math.min(d.cal.nearDistance || s.nearDistance, s.pitchLength);
    return [far([-w, 0, 0]), far([w, 0, 0]), far([w, Y1, 0]), far([-w, Y1, 0])];
  }

  function drawStatic(ctx, d, sc, opts) {
    const W = ctx.canvas.width, H = ctx.canvas.height, r = d.result;
    // dim the picture a little so the graphics stand out
    ctx.fillStyle = 'rgba(0,0,0,0.25)'; ctx.fillRect(0, 0, W, H);
    // pitch strip
    const poly = stripPolygon(d);
    ctx.save(); ctx.fillStyle = 'rgba(255,255,255,0.22)'; ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = Math.max(1, W / 900);
    ctx.beginPath(); poly.forEach((p, i) => i ? ctx.lineTo(p[0] * sc, p[1] * sc) : ctx.moveTo(p[0] * sc, p[1] * sc)); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore();
    // wicket
    const wk = d.cal.wicket;
    ctx.save(); ctx.fillStyle = 'rgba(255,220,60,0.28)'; ctx.strokeStyle = COL.yellow; ctx.lineWidth = Math.max(1.5, W / 700);
    ctx.fillRect(wk.x0 * sc, wk.yTop * sc, (wk.x1 - wk.x0) * sc, (wk.yBase - wk.yTop) * sc);
    ctx.strokeRect(wk.x0 * sc, wk.yTop * sc, (wk.x1 - wk.x0) * sc, (wk.yBase - wk.yTop) * sc); ctx.restore();
    // tracked flight
    const lw = Math.max(3, W / 260);
    polyline(ctx, r.flightPath || d.points.slice(0, r.impactPoint.index + 1).map(p => [p.x, p.y]), sc, COL.blue, lw);
    if (r.bounce && r.bounce.img) ring(ctx, r.bounce.img, sc, Math.max(6, W / 120), '#fff', Math.max(2, W / 500));
    ring(ctx, r.impactPoint.img, sc, Math.max(7, W / 100), COL.red, Math.max(2, W / 500));
    // predicted path (animated part)
    const k = opts && opts.predFrac != null ? opts.predFrac : 1;
    const n = Math.max(2, Math.round(r.path.length * k));
    polyline(ctx, r.path.slice(0, n), sc, COL.yellow, lw, [lw * 2, lw * 1.6]);
    if (k >= 1) {
      const p = r.atStumps, rr = Math.max(4, r.ballRadiusAtStumps * sc);
      ctx.save(); ctx.fillStyle = 'rgba(228,50,60,0.9)'; ctx.strokeStyle = '#fff'; ctx.lineWidth = Math.max(1.5, W / 800);
      ctx.beginPath(); ctx.arc(p[0] * sc, p[1] * sc, rr, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); ctx.restore();
    }
  }

  function drawPanels(ctx, d, nShown, showDecision) {
    const W = ctx.canvas.width, H = ctx.canvas.height, r = d.result, s = d.settings;
    const h = Math.round(Math.min(H * 0.19, W * 0.105)), gap = Math.round(h * 0.13);
    const w = Math.round(Math.min(W * 0.34, h * 3));
    const x = W - w - gap;
    const rows = [
      ['PITCHING', verdictStyle('pitching', r.pitching, s)],
      ['IMPACT', verdictStyle('impact', r.impact, s)],
      ['WICKETS', verdictStyle('wickets', r.wickets, s)],
    ];
    for (let i = 0; i < Math.min(nShown, 3); i++) pill(ctx, x, gap + i * (h + gap), w, h, rows[i][1].col, rows[i][1].text, rows[i][0]);
    if (showDecision) {
      const y = gap + 3 * (h + gap);
      ctx.fillStyle = decisionColour(r.decision); roundRect(ctx, x, y, w, h * 1.15, h * 0.18); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `600 ${Math.round(h * 0.2)}px system-ui, sans-serif`; ctx.fillText('DECISION', x + w / 2, y + h * 0.25);
      ctx.font = `900 ${Math.round(h * (r.decision.length > 8 ? 0.32 : 0.45))}px system-ui, sans-serif`; ctx.fillText(r.decision, x + w / 2, y + h * 0.72);
      // speed + confidence strip at the bottom-left
      const conf = d.conf && d.conf[r.decision] != null ? Math.round(100 * d.conf[r.decision]) + '%' : '—';
      const t = `${r.speedKmh.toFixed(0)} km/h   ·   confidence ${conf}`;
      ctx.font = `700 ${Math.round(h * 0.26)}px system-ui, sans-serif`;
      const tw = ctx.measureText(t).width + h * 0.5;
      ctx.fillStyle = 'rgba(6,9,15,0.86)'; roundRect(ctx, gap, H - gap - h * 0.55, tw, h * 0.55, h * 0.12); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.textAlign = 'left'; ctx.fillText(t, gap + h * 0.25, H - gap - h * 0.27);
    }
    // brand
    ctx.font = `800 ${Math.round(h * 0.24)}px system-ui, sans-serif`; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.fillText('PLUMB', gap, gap);
    ctx.font = `500 ${Math.round(h * 0.16)}px system-ui, sans-serif`; ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillText(d.mode === 'single' ? 'single-camera estimate · stumps only' : 'single-camera estimate', gap, gap + h * 0.3);
  }

  /**
   * play(d) — d = { canvas, video, seek(t), points, result, cal, conf, settings, mediaTime(p) , record }
   * Resolves with a Blob if record is true.
   */
  async function play(d) {
    const cv = d.canvas, ctx = cv.getContext('2d');
    const vw = d.video.videoWidth, vh = d.video.videoHeight;
    const maxW = d.record ? 1280 : 1280;
    cv.width = Math.min(vw, maxW); cv.height = Math.round(cv.width * vh / vw);
    const sc = cv.width / vw;
    let rec = null, chunks = [];
    if (d.record && cv.captureStream && window.MediaRecorder) {
      const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
      const mime = types.find(t => MediaRecorder.isTypeSupported(t)) || '';
      rec = new MediaRecorder(cv.captureStream(30), mime ? { mimeType: mime, videoBitsPerSecond: 6e6 } : undefined);
      rec.ondataavailable = e => e.data.size && chunks.push(e.data);
      rec.start(200);
    }
    const r = d.result, P = d.points, last = Math.min(P.length - 1, r.impactPoint.index + 2);
    const toFrame = d.refToFrame || ((k, p) => p);
    // Phase A: the delivery in slow motion with the tracked path growing.
    // (If the camera moved, earlier positions are moved into this frame.)
    const step = Math.max(1, Math.ceil((last + 1) / 60));
    for (let i = 0; i <= last; i += step) {
      await d.seek(d.mediaTime(P[i]));
      ctx.drawImage(d.video, 0, 0, cv.width, cv.height);
      polyline(ctx, P.slice(0, i + 1).map(p => toFrame(P[i].frame, [p.x, p.y])), sc, COL.blue, Math.max(3, cv.width / 260));
      drawPanels(ctx, d, 0, false);
      await wait(60);
    }
    // Phase B: freeze on the frame the pitch was marked on (all the
    // geometry lives in that frame) and show the strip and predicted path.
    await d.seek(d.refTime != null ? d.refTime : d.mediaTime(P[r.impactPoint.index]));
    const frozen = document.createElement('canvas'); frozen.width = cv.width; frozen.height = cv.height;
    frozen.getContext('2d').drawImage(d.video, 0, 0, cv.width, cv.height);
    for (let k = 0; k <= 30; k++) {
      ctx.drawImage(frozen, 0, 0); drawStatic(ctx, d, sc, { predFrac: k / 30 }); drawPanels(ctx, d, 0, false);
      await wait(35);
    }
    // Phase C: the three checks, then the decision.
    for (let n = 1; n <= 3; n++) {
      ctx.drawImage(frozen, 0, 0); drawStatic(ctx, d, sc); drawPanels(ctx, d, n, false);
      await wait(800);
    }
    ctx.drawImage(frozen, 0, 0); drawStatic(ctx, d, sc); drawPanels(ctx, d, 3, true);
    await wait(rec ? 3000 : 50);
    if (!rec) return null;
    await new Promise(res => { rec.onstop = res; rec.stop(); });
    return new Blob(chunks, { type: rec.mimeType || 'video/webm' });
  }

  root.PlumbReview = { play, verdictStyle, decisionColour, drawStatic, drawPanels, COL };
})(typeof self !== 'undefined' ? self : this);
