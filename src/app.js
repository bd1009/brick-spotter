(function () {
  'use strict';
  const BS = window.BS;
  const $ = (id) => document.getElementById(id);

  // ------------------------------------------------------------- settings
  const DEFAULTS = { strict: 52, tol: 11, detail: 640, beep: true, maybe: true, haptic: true, sound: true };
  let settings = Object.assign({}, DEFAULTS);
  try { Object.assign(settings, JSON.parse(localStorage.getItem('brickspotter.settings') || '{}')); } catch (e) { /* private mode */ }
  const save = () => { try { localStorage.setItem('brickspotter.settings', JSON.stringify(settings)); } catch (e) { /* ignore */ } };

  const S = {
    running: false, paused: false, kind: null, mode: 'pile', facing: 'environment', stream: null, img: null,
    sw: 0, sh: 0, pw: 0, ph: 0, ox: 0, oy: 0, regs: [], matches: [], data: null, target: null, ask: null, pick: false,
    chip: -1, ghostUntil: 0, lastBeep: 0, prev: [], fps: 0, found: 0, wake: null, frame: 0, scan: 0, learn: 0, hints: [],
  };
  const seg = new BS.Segmenter(), motion = new BS.Motion(), cat = new BS.Catalogue(), studScale = new BS.StudScale();
  // Close-ups of candidate pieces (for counting bumps) and a sample tile (for judging how big a bump looks).
  const atlas = document.createElement('canvas'), actx = atlas.getContext('2d', { willReadFrequently: true });
  atlas.width = 512; atlas.height = 384;
  const tile = document.createElement('canvas'), tctx = tile.getContext('2d', { willReadFrequently: true }), tileG = new Float32Array(256 * 256);
  tile.width = tile.height = 256;
  const proc = document.createElement('canvas'), pctx = proc.getContext('2d', { willReadFrequently: true });
  const view = $('view'), vctx = view.getContext('2d');
  const video = $('video');
  let Kit = null;   // the set being rebuilt: its parts list and what has been found
  window.__bs = { S, cat, motion, settings, scale: studScale, kit: () => Kit, pick: (part, colour) => Data.common().then(() => useItem(Data.item(part, colour, 1))) };

  // ---------------------------------------------------------------- sound
  const Sound = {
    ctx: null,
    ensure() {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!this.ctx) this.ctx = new AC();
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    },
    ok() { return settings.sound && this.ctx && this.ctx.state === 'running'; },
    tone(f0, f1, t0, dur, gain, type) {
      const c = this.ctx, o = c.createOscillator(), g = c.createGain();
      o.type = type; o.frequency.setValueAtTime(f0, t0);
      if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain, t0 + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(c.destination);
      o.start(t0); o.stop(t0 + dur + 0.03);
    },
    // "Bzz": a possible match, not a sure one.
    buzz() {
      if (settings.haptic && navigator.vibrate) { try { navigator.vibrate(25); } catch (e) { /* ignore */ } }
      if (!settings.beep || !this.ok()) return;
      const t = this.ctx.currentTime;
      for (let i = 0; i < 5; i++) this.tone(430 + Math.random() * 60, 240, t + i * 0.022, 0.02, 0.14, 'triangle');
    },
    // Two-note blip: a likely match. Higher pitch for a better one.
    match(score) {
      if (settings.haptic && navigator.vibrate) { try { navigator.vibrate([45, 40, 45]); } catch (e) { /* ignore */ } }
      if (!settings.beep || !this.ok()) return;
      const t = this.ctx.currentTime, f = 880 + 500 * Math.max(0, Math.min(1, (score - 0.4) / 0.5));
      this.tone(f, f, t, 0.09, 0.3, 'sine'); this.tone(f * 1.5, f * 1.5, t + 0.1, 0.13, 0.3, 'sine');
    },
    found() {
      if (!this.ok()) return;
      const t = this.ctx.currentTime;
      [784, 988, 1175, 1568].forEach((f, i) => this.tone(f, f, t + i * 0.09, 0.16, 0.28, 'sine'));
    },
  };

  // --------------------------------------------------------------- source
  function camMsg(text) { const m = $('cam-msg'); m.textContent = text; m.hidden = !text; }
  function stopSource() {
    if (S.stream) { S.stream.getTracks().forEach((t) => t.stop()); S.stream = null; }
    video.pause(); video.srcObject = null;
    if (video.src) { URL.revokeObjectURL(video.src); video.removeAttribute('src'); video.load(); }
    S.img = null; S.kind = null;
  }
  async function startCamera() {
    Sound.ensure(); camMsg('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      camMsg('This page cannot reach a camera here. Browsers only allow it when the page is opened over https. You can still use a photo or video.');
      return;
    }
    try {
      stopSource();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: S.facing }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      S.stream = stream; video.srcObject = stream; video.loop = false;
      await video.play();
      S.kind = 'camera'; begin();
    } catch (e) {
      end();
      camMsg(e && e.name === 'NotAllowedError' ? 'The camera is blocked here. If this page is open inside another app or a preview, open it directly in Safari or Chrome and allow the camera. Until then you can film the pile and load the video with the button above.'
        : e && e.name === 'NotFoundError' ? 'No camera was found on this device. You can use a photo or video instead.'
          : 'The camera could not be started (' + (e && e.message ? e.message : 'unknown reason') + ').');
    }
  }
  function loadFileSource(file) {
    Sound.ensure(); camMsg('');
    stopSource();
    const url = URL.createObjectURL(file);
    if (file.type.startsWith('video')) {
      video.src = url; video.loop = true;
      video.play().then(() => { S.kind = 'video'; begin(); }).catch(() => { end(); camMsg('That video could not be played here.'); });
    } else {
      const img = new Image();
      img.onload = () => { S.img = img; S.kind = 'image'; begin(); };
      img.onerror = () => { end(); camMsg('That file could not be opened as a picture.'); };
      img.src = url;
    }
  }
  function begin() {
    S.running = true; S.paused = false; S.sw = S.sh = 0;
    motion.reset(); cat.clear(); studScale.reset(); S.prev = []; S.matches = []; S.regs = [];
    $('intro').hidden = true; view.hidden = false; $('hud').hidden = false; $('runrow').hidden = false;
    $('btn-flip').hidden = S.kind !== 'camera'; $('btn-pause').textContent = 'Pause';
    $('ref-live').disabled = false;
    if (navigator.wakeLock) navigator.wakeLock.request('screen').then((w) => { S.wake = w; }).catch(() => {});
    requestAnimationFrame(loop);
    refreshPanels();
  }
  function end() {
    S.running = false; stopSource();
    $('intro').hidden = false; view.hidden = true; $('hud').hidden = true; $('runrow').hidden = true;
    $('banner').hidden = true; $('ask').hidden = true; S.pick = false; S.ask = null;
    $('ref-live').disabled = true;
    if (S.wake) { S.wake.release().catch(() => {}); S.wake = null; }
  }
  function layout() {
    const scale = settings.detail / Math.max(S.sw, S.sh);
    const pw = Math.max(64, Math.round(S.sw * scale)), ph = Math.max(64, Math.round(S.sh * scale));
    if (pw !== S.pw || ph !== S.ph) { S.pw = pw; S.ph = ph; proc.width = pw; proc.height = ph; motion.reset(); cat.clear(); studScale.reset(); S.prev = []; }
    const availW = $('stage').clientWidth - 2, maxH = Math.max(240, window.innerHeight * 0.62);
    const cssW = Math.min(availW, maxH * S.sw / S.sh), cssH = cssW * S.sh / S.sw;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    view.style.width = cssW + 'px'; view.style.height = cssH + 'px';
    view.width = Math.round(cssW * dpr); view.height = Math.round(cssH * dpr);
  }

  // ----------------------------------------------------------- frame loop
  let lastT = 0;
  function loop(ts) {
    if (!S.running) return;
    requestAnimationFrame(loop);
    const src = S.kind === 'image' ? S.img : video;
    if (S.kind !== 'image' && video.readyState < 2) return;
    const sw = src.videoWidth || src.naturalWidth, sh = src.videoHeight || src.naturalHeight;
    if (!sw || !sh) return;
    if (sw !== S.sw || sh !== S.sh) { S.sw = sw; S.sh = sh; layout(); }
    if (S.paused) { if (performance.now() < S.ghostUntil + 100) draw(proc); return; }
    if (ts - lastT < (S.kind === 'image' ? 180 : 50)) return;
    S.fps = S.fps * 0.85 + (1000 / Math.max(1, ts - lastT)) * 0.15; lastT = ts;
    pctx.drawImage(src, 0, 0, S.pw, S.ph);
    const im = pctx.getImageData(0, 0, S.pw, S.ph);
    S.data = im.data;
    step(im.data, Date.now());
    draw(src);
  }
  const scoreOpt = () => ({ colourTol: settings.tol, sizeTol: 0.38 });
  function step(data, now) {
    const w = S.pw, h = S.ph, pile = S.mode === 'pile';
    const regs = seg.run(data, w, h, { minArea: Math.max(24, Math.round(34 * (w * h) / (640 * 480))), maxArea: w * h * 0.2, edge: 12 });
    let ox = 0, oy = 0;
    if (pile) { motion.update(data, w, h); ox = motion.ox; oy = motion.oy; }
    cat.update(regs, ox, oy, w, h, now, pile);
    S.regs = regs; S.ox = ox; S.oy = oy;
    const t = S.target, matches = [];
    if (t) {
      t.size = t.sizeFrac > 0 ? t.sizeFrac * w : 0;
      const opt = scoreOpt(), thr = settings.strict / 100, model = t.model || null, bumps = !!model || t.studs != null;
      // With the bump size known, a piece is sized in bumps instead of pixels, so it holds at any distance.
      const rhoP = bumps && (model || t.studs > 0) ? studScale.rho * w : 0, pitch = model ? rhoP * BS.PITCH : 0;
      const cands = [];
      for (const r of regs) {
        r.sure = false; r.m = null;
        r.parts = r.edge ? null : BS.scoreParts(r, t, opt);
        let near = 0;
        if (r.parts && model) {
          // A piece from a set's list: measure the patch against the real piece, seen from whichever side fits best.
          r.m = BS.matchShape(r.long, r.short, r.feat, model, pitch);
          r.parts.shape = r.m.shape; r.parts.size = r.m.size;
          near = r.parts.colour * Math.sqrt(r.m.size);
        } else if (r.parts) {
          if (rhoP > 0) r.parts.size = BS.studFit(r.long * r.short, rhoP, t.studs, false);
          near = r.parts.colour * (rhoP > 0 ? BS.studFit(r.long * r.short, rhoP, t.studs, true) : r.parts.size);
        }
        r.base = BS.combine(r.parts);
        const it = r.item;
        // Worth a close look: the right colour and roughly the right size, whatever the outline. Pieces looked at least get priority.
        if (bumps && r.parts && near >= thr * 0.9 && !(it && it.rejected)) { r.pri = r.base - 0.06 * Math.min(8, it ? it.sn || 0 : 0); cands.push(r); }
      }
      if (bumps) {
        S.frame++;
        if (S.frame % (studScale.rho > 0 ? 6 : 2) === 0) { scanScale(); studScale.tick(); }
        // Until the bump size is known pieces cannot be sized, so hold the alerts for a few seconds.
        if (studScale.rho > 0 || (!model && t.studs === 0)) S.learn = 0; else if (!S.learn) S.learn = now;
        cands.sort((a, b) => b.pri - a.pri);
        countBumps(cands, t, pitch);
      }
      const hints = [];
      for (const r of regs) {
        if (r.edge) {
          // Cut off by the edge of the picture: it cannot be measured, but it can still be part of a big piece.
          r.score = 0;
          if (model && pitch > 0) {
            const p = BS.scoreParts(r, t, opt), m = p ? BS.matchShape(r.long, r.short, r.feat, model, pitch) : null;
            if (m && m.part > 0) { r.parts = p; r.m = m; r.hint = p.colour * m.part; if (r.hint >= 0.3) hints.push(r); }
          }
          continue;
        }
        const it = r.item;
        let s = r.base;
        if (bumps) {
          let v = r.v === undefined ? 0 : r.v;
          if (it) {
            if (r.v !== undefined) { it.sv = (it.sv || 0) * 0.85 + r.v; it.sn = (it.sn || 0) + 1; }
            // A piece that stays put is judged on several looks, not one.
            // Once made, a call stands until the evidence has clearly faded.
            if (it.sn >= 2) v = it.sv > 1 || (it.v > 0 && it.sv > 0.4) ? 1 : it.sv < -1 || (it.v < 0 && it.sv < -0.4) ? -1 : 0;
            else if (r.v === undefined && it.sn) v = Math.sign(it.sv);
            it.v = v;
          }
          if (v > 0 && rhoP > 0) r.parts.size = model ? Math.max(r.parts.size, r.m.loose) : BS.studFit(r.long * r.short, rhoP, t.studs, true);
          // Without the bump size a listed piece cannot be measured; then its outline is all there is, so it counts in full.
          s = model && !(pitch > 0) && v >= 0 ? r.base : BS.combine(r.parts, v);
          // Some of the bumps this side should show were seen: not proof, but better than none.
          if (model && v === 0 && r.m && r.bumps > 0 && r.bumps < r.m.n) s = Math.min(1, s * 1.12);
          // Likely: the bumps were counted and fit. A piece that has no bumps at all can only
          // earn it on size and outline, so the bar is higher.
          r.sure = s >= thr && (v > 0 || (v === 0 && !!model && model.studs === 0 && pitch > 0 && s >= Math.min(0.9, thr + 0.2)));
        } else r.sure = s >= Math.min(0.9, thr + 0.2);
        r.score = s;
        if (it) { it.score = it.hits <= 1 ? s : it.score * 0.5 + s * 0.5; if (it.rejected) continue; }
        if (s >= thr && (r.sure || settings.maybe)) matches.push(r);
        else if (r.m && r.m.part > 0 && it && it.hits >= 3 && !(it.v < 0)) {
          r.hint = r.parts.colour * r.m.part;
          // Most of a big piece showing, the rest covered: a possible match in its own right.
          if (r.m.big && r.hint >= thr + 0.08 && settings.maybe) { r.score = r.hint * 0.9; it.score = Math.max(it.score, r.score); matches.push(r); }
          else if (r.hint >= 0.3) hints.push(r);
        }
      }
      // With nothing better in view, point at the few patches that could be the piece half buried.
      hints.sort((a, b) => b.hint - a.hint);
      S.hints = matches.length || !settings.maybe ? [] : hints.slice(0, 3);
      matches.sort((a, b) => (b.sure - a.sure) || (b.score - a.score));
      // For a known piece keep the possibles to the best few, so the screen stays readable.
      if (model) { let poss = 0; for (let i = 0; i < matches.length; i++) if (!matches[i].sure && ++poss > 6) { matches.length = i; break; } }
      // A piece from a set's list is not shown at all until it can be sized; the wait is a few seconds at most.
      if (model && S.learn && now - S.learn < 4000) { matches.length = 0; S.hints = []; }
      else if (!(bumps && S.learn && now - S.learn < 4000)) alertMatches(matches, now);
    }
    else S.hints = [];
    S.matches = matches;
  }
  // Count the bumps on the best candidates, each in a close-up taken from the full-size frame.
  function countBumps(cands, t, pitch) {
    const src = S.kind === 'image' ? S.img : video, f = S.sw / S.pw, rhoP = studScale.rho * S.pw, n = rhoP > 0 ? Math.min(cands.length, 12) : 0, jobs = [];
    for (let i = 0; i < n; i++) {
      const r = cands[i], m = Math.round(0.12 * r.short + 1);
      const x0 = Math.max(0, r.x0 - m), y0 = Math.max(0, r.y0 - m), x1 = Math.min(S.pw - 1, r.x1 + m), y1 = Math.min(S.ph - 1, r.y1 + m);
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      // Zoom each close-up so a bump is about 10 pixels in radius.
      const want = Math.min(10 / rhoP, 1.5 * f, 126 / Math.max(bw, bh));
      const cw = Math.max(8, Math.round(bw * want)), ch = Math.max(8, Math.round(bh * want)), ax = (i % 4) * 128, ay = (i >> 2) * 128;
      actx.drawImage(src, x0 * f, y0 * f, bw * f, bh * f, ax, ay, cw, ch);
      jobs.push({ r, x0, y0, sc: cw / bw, cw, ch, ax, ay });
    }
    if (!n) return;
    const d = actx.getImageData(0, 0, 512, (((n - 1) >> 2) + 1) * 128).data;
    for (const j of jobs) {
      const rExp = rhoP * j.sc;
      let res = null;
      // Hollow bumps show their inner ring, which is smaller, so look a little below the expected size too.
      if (rExp >= 3.2) res = BS.studsInCrop(d, 512, j.ax, j.ay, j.cw, j.ch, seg.label, S.pw, j.r.id, j.x0, j.y0, j.sc, Math.floor(rExp * 0.6), Math.ceil(rExp * 1.35), 0.62);
      j.r.bumps = res ? res.count : 0;
      j.r.v = t.model ? (res ? BS.matchShape(j.r.long, j.r.short, j.r.feat, t.model, pitch, j.r.bumps).v : 0) : BS.studVerdict(j.r.bumps, t.studs);
    }
  }
  // Look for bumps of any colour in one part of the frame, to learn how big a bump looks from here.
  // Three sizes of sample area take turns, so it works both far from the pile and close up.
  function scanScale() {
    const src = S.kind === 'image' ? S.img : video, k = S.scan++, frac = [0.14, 0.24, 0.4][k % 3], side = frac * S.sw, g = ((k / 3) | 0) % 9;
    if (side < 60) return;
    tctx.drawImage(src, (S.sw - side) * (0.15 + 0.35 * (g % 3)), Math.max(0, (S.sh - side) * (0.15 + 0.35 * ((g / 3) | 0))), side, side, 0, 0, 256, 256);
    const d = tctx.getImageData(0, 0, 256, 256).data;
    for (let i = 0, p = 0; i < 65536; i++, p += 4) tileG[i] = (2 * d[p] + 5 * d[p + 1] + d[p + 2]) / 8;
    // Radii under 6 pixels are too coarse to measure a size from; bigger circles are less often chance.
    const res = BS.findStuds(tileG, 256, 256, 6, 20, null, 0.69);
    // A circle found at the very end of the size range may really be smaller or bigger, so it says nothing.
    for (const q of res.all) if (q.cover >= 0.75 && q.r > 6.6 && q.r < 19.4) studScale.add(q.r / 256 * frac, q.r / 6);
  }
  // Beep once for each new likely match. A match counts once it has held for a
  // few frames: either as the same remembered piece, or by showing up close to
  // where one was in the frame before, which still works while the camera or
  // the pieces are moving.
  function alertMatches(matches, now) {
    const pour = S.mode === 'pour', D = S.pw * 0.22, carry = pour ? D : S.pw * 0.1, need = pour ? 2 : 3, next = [];
    let ring = null, ringLvl = 0;
    for (const r of matches) {
      const it = r.item;
      let near = null, nd = D;
      for (const p of S.prev) {
        const d = Math.hypot(p.x - r.cx, p.y - r.cy);
        if (d < nd && Math.abs(Math.log(p.size / r.size)) < 0.5) { near = p; nd = d; }
      }
      const streak = near ? near.streak + 1 : 1;
      // 1 = buzzed as possible, 2 = blipped as likely. A possible match that firms up still gets its blip.
      const lvl = r.sure ? 2 : 1;
      let had = Math.max(it ? it.beeped || 0 : 0, near && nd < carry ? near.beeped : 0);
      if (had < lvl && (streak >= need || (!!it && it.hits >= need))) { had = lvl; if (lvl > ringLvl) { ring = r; ringLvl = lvl; } }
      if (it) it.beeped = Math.max(it.beeped || 0, had);
      next.push({ x: r.cx, y: r.cy, size: r.size, beeped: had, streak });
    }
    S.prev = next;
    if (ring && now - S.lastBeep > 450) {
      S.lastBeep = now;
      if (ringLvl === 2) Sound.match(ring.score); else Sound.buzz();
      snapshot(ring, now, ringLvl === 2);
    }
  }
  function rescoreAll() {
    const t = S.target;
    if (!t) return;
    t.size = t.sizeFrac > 0 ? t.sizeFrac * (S.pw || 640) : 0;
    const opt = scoreOpt(), model = t.model || null;
    const rhoP = model || t.studs > 0 ? studScale.rho * (S.pw || 640) : 0;
    for (const it of cat.items) {
      const p = BS.scoreParts(it, t, opt), rect = it.size * it.size / Math.max(0.3, it.feat[2]);
      if (p && model) {
        const long = Math.sqrt(rect / Math.max(0.05, it.feat[0])), m = BS.matchShape(long, long * it.feat[0], it.feat, model, rhoP * BS.PITCH);
        p.shape = m.shape; p.size = it.v > 0 ? Math.max(m.size, m.loose) : m.size;
      } else if (p && rhoP > 0) p.size = BS.studFit(rect, rhoP, t.studs, it.v > 0);
      it.score = BS.combine(p, model || t.studs != null ? it.v || 0 : undefined); it.beeped = 0;
    }
    S.prev = []; S.hints = [];
  }

  // -------------------------------------------------------------- drawing
  function roundRect(c, x, y, w, h, r) {
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }
  function draw(src) {
    const W = view.width, H = view.height, k = W / S.pw, c = vctx, u = W / 640;
    c.setLineDash([]); c.globalAlpha = 1;
    c.drawImage(src, 0, 0, W, H);
    const thr = settings.strict / 100, now = Date.now();
    if (S.chip >= 0) {
      c.lineWidth = 2 * u; c.strokeStyle = '#ffffff';
      for (const it of cat.items) {
        if (it.pal !== S.chip || it.hits < 3) continue;
        c.globalAlpha = it.now ? 0.95 : 0.5;
        c.beginPath(); c.arc((it.x - S.ox) * k, (it.y - S.oy) * k, Math.max(5 * u, it.size * 0.55 * k), 0, 6.283); c.stroke();
      }
      c.globalAlpha = 1;
    }
    if (S.target && S.mode === 'pile') {
      // Places where a likely match was seen earlier but is not visible now.
      const off = [];
      c.font = '600 ' + Math.round(11 * u) + 'px system-ui, sans-serif'; c.textAlign = 'center';
      for (const it of cat.items) {
        if (it.now || it.hits < 3 || it.rejected || it.score < thr) continue;
        const x = (it.x - S.ox) * k, y = (it.y - S.oy) * k;
        if (x < 0 || y < 0 || x > W || y > H) { off.push(it); continue; }
        const rad = Math.max(9 * u, it.size * 0.75 * k);
        c.setLineDash([5 * u, 4 * u]);
        c.lineWidth = 4 * u; c.strokeStyle = 'rgba(0,0,0,0.7)'; c.beginPath(); c.arc(x, y, rad, 0, 6.283); c.stroke();
        c.lineWidth = 2 * u; c.strokeStyle = '#f2cd37'; c.beginPath(); c.arc(x, y, rad, 0, 6.283); c.stroke();
        c.setLineDash([]);
        const age = ago(now - it.last);
        c.lineWidth = 3 * u; c.strokeStyle = 'rgba(0,0,0,0.8)'; c.strokeText(age, x, y - rad - 4 * u);
        c.fillStyle = '#f2cd37'; c.fillText(age, x, y - rad - 4 * u);
      }
      off.sort((a, b) => b.score - a.score);
      for (const it of off.slice(0, 5)) {
        const dx = (it.x - S.ox) * k - W / 2, dy = (it.y - S.oy) * k - H / 2;
        const m = 20 * u, s = Math.min((W / 2 - m) / Math.abs(dx || 1e-6), (H / 2 - m) / Math.abs(dy || 1e-6));
        const x = W / 2 + dx * s, y = H / 2 + dy * s, a = Math.atan2(dy, dx);
        c.save(); c.translate(x, y); c.rotate(a);
        c.beginPath(); c.moveTo(13 * u, 0); c.lineTo(-9 * u, -10 * u); c.lineTo(-4 * u, 0); c.lineTo(-9 * u, 10 * u); c.closePath();
        c.fillStyle = '#f2cd37'; c.strokeStyle = 'rgba(0,0,0,0.85)'; c.lineWidth = 2.5 * u; c.stroke(); c.fill();
        c.restore();
      }
    }
    // Patches that might be the piece half buried: faint, and only when nothing better is in view.
    for (const r of S.hints) {
      const pad = 4 * u;
      roundRect(c, r.x0 * k - pad, r.y0 * k - pad, (r.x1 - r.x0 + 1) * k + 2 * pad, (r.y1 - r.y0 + 1) * k + 2 * pad, 5 * u);
      c.setLineDash([4 * u, 5 * u]);
      c.lineWidth = 3.5 * u; c.strokeStyle = 'rgba(0,0,0,0.6)'; c.stroke();
      c.lineWidth = 1.5 * u; c.strokeStyle = '#c3cee0'; c.stroke();
      c.setLineDash([]);
    }
    // Likely matches in view right now.
    const list = S.matches;
    for (let i = Math.min(list.length, 30) - 1; i >= 0; i--) {
      const r = list[i], strong = r.sure;
      const pad = 4 * u, x = r.x0 * k - pad, y = r.y0 * k - pad, w = (r.x1 - r.x0 + 1) * k + 2 * pad, h = (r.y1 - r.y0 + 1) * k + 2 * pad;
      roundRect(c, x, y, w, h, 5 * u);
      c.lineWidth = (strong ? 6 : 4.5) * u; c.strokeStyle = 'rgba(0,0,0,0.8)'; c.stroke();
      c.lineWidth = (strong ? 3.2 : 1.8) * u; c.strokeStyle = strong ? '#f2cd37' : '#ffffff'; c.stroke();
    }
    if (S.ask) {
      const a = S.ask, x = (a.x - S.ox) * k, y = (a.y - S.oy) * k, rad = Math.max(14 * u, a.size * 0.9 * k);
      c.lineWidth = 6 * u; c.strokeStyle = 'rgba(0,0,0,0.8)'; c.beginPath(); c.arc(x, y, rad, 0, 6.283); c.stroke();
      c.lineWidth = 3 * u; c.strokeStyle = '#7ef0ff'; c.beginPath(); c.arc(x, y, rad, 0, 6.283); c.stroke();
    }
    const t = S.target;
    if (t && t.sizeFrac > 0 && performance.now() < S.ghostUntil) {
      const sc = (t.sizeFrac * S.pw * k) / Math.sqrt(t.area), gw = t.mw * sc, gh = t.mh * sc;
      c.globalAlpha = 0.85; c.imageSmoothingEnabled = true;
      c.drawImage(t.maskCanvas, W / 2 - gw / 2, H / 2 - gh / 2, gw, gh);
      c.globalAlpha = 1; c.setLineDash([6 * u, 5 * u]); c.lineWidth = 2 * u; c.strokeStyle = '#ffffff';
      c.strokeRect(W / 2 - gw / 2 - 6 * u, H / 2 - gh / 2 - 6 * u, gw + 12 * u, gh + 12 * u); c.setLineDash([]);
    }
    const hud = $('hud');
    const lost = S.mode === 'pile' && !motion.ok && S.kind !== 'image';
    hud.textContent = Math.round(S.fps) + ' fps · ' + S.regs.length + ' patches' + (t && (t.model || t.studs > 0) && S.learn ? (Date.now() - S.learn < 4000 ? ' · measuring the bumps' : ' · bumps too small to measure, move closer') : '') +
      (lost ? ' · moved too fast, map may be off' : '');
    hud.classList.toggle('lost', lost);
  }
  function ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? s + 's' : Math.round(s / 60) + 'm';
  }
  // A still of the moment it beeped, with the piece ringed.
  function snapshot(r, now, sure) {
    const src = S.kind === 'image' ? S.img : video, f = S.sw / S.pw;
    const side = Math.max(S.pw * 0.26, Math.max(r.x1 - r.x0, r.y1 - r.y0) * 2.6);
    const cv = document.createElement('canvas'); cv.width = cv.height = 208;
    const c = cv.getContext('2d');
    c.fillStyle = '#0d0f14'; c.fillRect(0, 0, 208, 208);
    c.drawImage(src, (r.cx - side / 2) * f, (r.cy - side / 2) * f, side * f, side * f, 0, 0, 208, 208);
    const rad = Math.max(16, Math.max(r.x1 - r.x0, r.y1 - r.y0) * 0.62 * 208 / side);
    c.lineWidth = 7; c.strokeStyle = 'rgba(0,0,0,0.8)'; c.beginPath(); c.arc(104, 104, rad, 0, 6.283); c.stroke();
    c.lineWidth = 3.5; c.strokeStyle = sure ? '#f2cd37' : '#ffffff'; c.beginPath(); c.arc(104, 104, rad, 0, 6.283); c.stroke();
    const fig = document.createElement('figure'), cap = document.createElement('figcaption');
    cap.dataset.t = String(now); cap.textContent = 'just now';
    fig.appendChild(cv); fig.appendChild(cap);
    const box = $('hits');
    box.insertBefore(fig, box.firstChild);
    while (box.children.length > 8) box.removeChild(box.lastChild);
    $('hits-empty').hidden = true;
  }

  // ------------------------------------------------------ panels & status
  function refreshPanels() {
    const now = Date.now(), thr = settings.strict / 100, t = S.target;
    for (const cap of $('hits').querySelectorAll('figcaption')) cap.textContent = ago(now - Number(cap.dataset.t)) + ' ago';
    // status line
    let status;
    if (!t) status = 'Choose a piece to start looking.';
    else if (!S.running) status = 'Start the camera to look for it.';
    else {
      let rem = 0;
      if (S.mode === 'pile') for (const it of cat.items) if (!it.now && it.hits >= 3 && !it.rejected && it.score >= thr) rem++;
      const n = S.matches.length, sure = S.matches.filter((r) => r.sure).length, poss = n - sure;
      status = (n ? (sure ? sure + ' likely' : '') + (sure && poss ? ', ' : '') + (poss ? poss + ' possible' : '') + ' in view' : S.hints.length ? 'Nothing certain in view, ' + S.hints.length + (S.hints.length === 1 ? ' spot' : ' spots') + ' worth a dig' : 'Nothing like it in view') +
        (rem ? ' · ' + rem + ' remembered' : '') + (S.found ? ' · ' + S.found + ' found' : '');
      if (n > 12 && !t.sizeFrac && t.studs == null && !t.model) status += '. Set the bumps or the size to narrow it down.';
    }
    $('t-status').textContent = status;
    // catalogue
    const counts = new Map();
    let total = 0;
    for (const it of cat.items) if (it.hits >= 3 && it.pal >= 0) { counts.set(it.pal, (counts.get(it.pal) || 0) + 1); total++; }
    $('cat-count').textContent = String(total);
    $('cat-hint').hidden = total > 0;
    const showMap = total > 0 && S.mode === 'pile';
    $('map').hidden = !showMap; $('map-legend').hidden = !showMap;
    const chips = $('chips'), order = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const want = order.map(([p, n]) => p + ':' + n).join(',') + '|' + S.chip;
    if (chips.dataset.sig !== want) {
      chips.dataset.sig = want;
      chips.textContent = '';
      for (const [p, n] of order) {
        const b = document.createElement('button'), sw = document.createElement('span');
        b.type = 'button'; b.className = 'chip' + (S.chip === p ? ' on' : ''); b.setAttribute('aria-pressed', String(S.chip === p));
        sw.className = 'sw'; sw.style.background = BS.PALETTE[p].hex;
        b.appendChild(sw); b.appendChild(document.createTextNode(BS.PALETTE[p].name + ' ' + n));
        b.addEventListener('click', () => { S.chip = S.chip === p ? -1 : p; refreshPanels(); });
        chips.appendChild(b);
      }
    }
    if (showMap) drawMap(thr);
  }
  function drawMap(thr) {
    const cv = $('map'), c = cv.getContext('2d'), W = cv.width, H = cv.height;
    let x0 = S.ox, y0 = S.oy, x1 = S.ox + S.pw, y1 = S.oy + S.ph;
    for (const it of cat.items) { if (it.hits < 3) continue; if (it.x < x0) x0 = it.x; if (it.x > x1) x1 = it.x; if (it.y < y0) y0 = it.y; if (it.y > y1) y1 = it.y; }
    const pad = 14, sc = Math.min((W - 2 * pad) / (x1 - x0), (H - 2 * pad) / (y1 - y0));
    const tx = (W - (x1 - x0) * sc) / 2 - x0 * sc, ty = (H - (y1 - y0) * sc) / 2 - y0 * sc;
    c.fillStyle = '#0d0f14'; c.fillRect(0, 0, W, H);
    for (const it of cat.items) {
      if (it.hits < 3 || it.pal < 0) continue;
      c.globalAlpha = S.chip >= 0 ? (it.pal === S.chip ? 1 : 0.12) : it.now ? 1 : 0.5;
      c.fillStyle = BS.PALETTE[it.pal].hex;
      c.beginPath(); c.arc(it.x * sc + tx, it.y * sc + ty, Math.max(1.6, it.size * 0.4 * sc), 0, 6.283); c.fill();
    }
    c.globalAlpha = 1;
    if (S.target) {
      c.strokeStyle = '#f2cd37'; c.lineWidth = 2;
      for (const it of cat.items) {
        if (it.hits < 3 || it.rejected || it.score < thr) continue;
        c.beginPath(); c.arc(it.x * sc + tx, it.y * sc + ty, Math.max(5, it.size * 0.4 * sc + 3.5), 0, 6.283); c.stroke();
      }
    }
    c.strokeStyle = '#ffffff'; c.lineWidth = 1.5;
    c.strokeRect(S.ox * sc + tx, S.oy * sc + ty, S.pw * sc, S.ph * sc);
  }
  setInterval(refreshPanels, 500);

  // ------------------------------------------------------------ the target
  function paintMask(t) {
    const cv = t.maskCanvas || (t.maskCanvas = document.createElement('canvas'));
    cv.width = t.mw; cv.height = t.mh;
    const c = cv.getContext('2d'), im = c.createImageData(t.mw, t.mh), rgb = BS.lab2rgb(t.lab[0], t.lab[1], t.lab[2]);
    for (let i = 0; i < t.mask.length; i++) if (t.mask[i]) { im.data[i * 4] = rgb[0]; im.data[i * 4 + 1] = rgb[1]; im.data[i * 4 + 2] = rgb[2]; im.data[i * 4 + 3] = 255; }
    c.putImageData(im, 0, 0);
  }
  function updateTargetUI() {
    const t = S.target, th = $('thumb'), c = th.getContext('2d');
    c.clearRect(0, 0, 112, 112);
    c.fillStyle = '#566078'; c.fillRect(0, 0, 112, 112);
    const listed = !!(t && t.item);
    $('btn-colour').disabled = !t; $('btn-size').disabled = !t || listed; $('btn-studs').disabled = !t || (listed && !!t.model);
    if (!t) return;
    if (listed) {
      paintThumb(th, t.item.shape, t.item.col);
      $('t-name').textContent = t.item.name + ' · ' + t.item.col.name + (Kit && Kit.items.includes(t.item) ? ' · ' + (Kit.found[t.item.key] || 0) + ' of ' + t.item.qty + ' found' : '');
    } else {
      paintMask(t);
      const s = Math.min(88 / t.mw, 88 / t.mh);
      c.imageSmoothingEnabled = true;
      c.drawImage(t.maskCanvas, 56 - t.mw * s / 2, 56 - t.mh * s / 2, t.mw * s, t.mh * s);
      $('t-name').textContent = t.colourName + ' piece';
    }
    $('btn-piece').textContent = 'Next piece';
    $('btn-size').textContent = t.model ? 'Size: known' : t.sizeFrac > 0 ? 'Size: set' : 'Size: any';
    $('btn-studs').textContent = 'Bumps: ' + (t.studs == null ? 'any' : t.studs);
    showBarStuds();
    for (const b of $('palette').children) b.classList.toggle('on', Number(b.dataset.p) === t.pal);
  }
  function setColour(lab, name, pal) {
    const t = S.target;
    if (!t) return;
    t.lab = lab.slice(); t.colourName = name; t.pal = pal; t.listed = false;
    rescoreAll(); updateTargetUI();
  }

  // ------------------------------------------------------- choosing a piece
  const ref = $('ref'), rctx = ref.getContext('2d', { willReadFrequently: true });
  const R = { img: null, sel: null, tap: null, live: false, flip: false, studs: null };
  function loadRef(source, sw, sh, live) {
    const s = Math.min(1, 900 / Math.max(sw, sh));
    ref.width = Math.round(sw * s); ref.height = Math.round(sh * s);
    rctx.drawImage(source, 0, 0, ref.width, ref.height);
    R.img = rctx.getImageData(0, 0, ref.width, ref.height); R.sel = null; R.tap = null; R.live = live; R.flip = false;
    ref.hidden = false; $('ref-tools').hidden = true; $('ref-suggest').hidden = true; $('ref-go').disabled = true; $('ref-go-colour').disabled = true;
    $('ref-hint').textContent = 'Tap the piece you are after.';
  }
  function runSel() {
    if (!R.img || !R.tap) return;
    const w = ref.width, h = ref.height;
    // Two ways to outline: against a plain background (booklets, a piece on a table),
    // or the patch of even colour under the tap (a piece lying among others).
    const byEdge = () => BS.selectPiece(R.img.data, w, h, R.tap[0], R.tap[1], Number($('ref-sens').value));
    const byPatch = () => BS.selectPatch(R.img.data, w, h, R.tap[0], R.tap[1]);
    const patchFirst = R.live !== R.flip;
    R.sel = patchFirst ? (byPatch() || byEdge()) : (byEdge() || byPatch());
    const out = new ImageData(new Uint8ClampedArray(R.img.data), w, h), d = out.data, s = R.sel;
    if (s) {
      const inside = (x, y) => x >= s.x && y >= s.y && x < s.x + s.w && y < s.y + s.h && s.mask[(y - s.y) * s.w + x - s.x] === 1;
      for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i += 4) {
        if (inside(x, y)) continue;
        const near = inside(x - 2, y) || inside(x + 2, y) || inside(x, y - 2) || inside(x, y + 2) || inside(x - 1, y - 1) || inside(x + 1, y + 1) || inside(x - 1, y + 1) || inside(x + 1, y - 1);
        if (near) { d[i] = 242; d[i + 1] = 205; d[i + 2] = 55; } else { d[i] *= 0.38; d[i + 1] *= 0.38; d[i + 2] *= 0.38; }
      }
    }
    rctx.putImageData(out, 0, 0);
    R.studs = s ? countRefBumps(s) : null; showRefStuds();
    $('ref-tools').hidden = false; $('ref-go').disabled = !s; $('ref-go-colour').disabled = !s;
    suggestFromKit(s);
    $('ref-result').className = s ? 'hint' : 'msg';
    $('ref-result').textContent = s
      ? 'Looks like ' + BS.PALETTE[BS.nearestPalette(s.lab[0], s.lab[1], s.lab[2])].name.toLowerCase() + (R.studs ? ' with ' + R.studs + (R.studs === 1 ? ' bump' : ' bumps') : '') +
        '. If the outline is off, tap again or move the slider.'
      : 'No clear outline there. Tap the middle of the piece, or move the slider.';
  }
  // Count the bumps on the chosen piece in the photo (works on real pieces; drawings usually need it set by hand).
  function countRefBumps(s) {
    const w = ref.width, short = Math.sqrt(Math.max(1, s.area * s.feat[0] / Math.max(0.2, s.feat[2])));
    const k = Math.min(1.5, 80 / short), cw = Math.max(8, Math.round(s.w * k)), ch = Math.max(8, Math.round(s.h * k));
    if (cw * ch > 90000) return null;
    const g = new Float32Array(cw * ch), mask = new Uint8Array(cw * ch), d = R.img.data;
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const px = Math.min(s.w - 1, Math.floor(x / k)), py = Math.min(s.h - 1, Math.floor(y / k)), p = ((s.y + py) * w + s.x + px) * 4;
      g[y * cw + x] = (2 * d[p] + 5 * d[p + 1] + d[p + 2]) / 8;
      mask[y * cw + x] = s.mask[py * s.w + px];
    }
    const res = BS.findStuds(g, cw, ch, Math.max(3, 0.07 * short * k), Math.min(40, 0.42 * short * k), mask, 0.69);
    return res.count > 0 ? res.count : null;
  }
  // A small "- n +" control for the number of bumps; null means not set.
  function stepper(el, get, set) {
    const out = el.querySelector('output');
    el.addEventListener('click', (e) => {
      const d = e.target.dataset.d;
      if (d === undefined) return;
      const v = get();
      set(d === 'x' ? null : v == null ? (d === '1' ? 1 : 0) : Math.max(0, Math.min(48, v + Number(d))));
    });
    return () => { const v = get(); out.textContent = v == null ? 'any' : String(v); };
  }
  const showRefStuds = stepper($('ref-studs'), () => R.studs, (v) => { R.studs = v; showRefStuds(); });
  const showBarStuds = stepper($('studbar'), () => (S.target ? S.target.studs : null), (v) => {
    if (!S.target) return;
    S.target.studs = v;
    for (const it of cat.items) { it.sv = 0; it.sn = 0; it.v = 0; }
    rescoreAll(); updateTargetUI();
  });
  $('btn-studs').addEventListener('click', () => { $('studbar').hidden = !$('studbar').hidden; $('sizebar').hidden = true; });
  $('studs-done').addEventListener('click', () => { $('studbar').hidden = true; });
  ref.addEventListener('click', (e) => {
    const b = ref.getBoundingClientRect();
    R.tap = [Math.round((e.clientX - b.left) / b.width * ref.width), Math.round((e.clientY - b.top) / b.height * ref.height)];
    runSel();
  });
  $('ref-sens').addEventListener('input', runSel);
  $('ref-other').addEventListener('click', () => { R.flip = !R.flip; runSel(); });
  function refFromFile(file) {
    if (!file) return;
    const img = new Image();
    img.onload = () => { loadRef(img, img.naturalWidth, img.naturalHeight, false); URL.revokeObjectURL(img.src); };
    img.onerror = () => { $('ref-hint').textContent = 'That file could not be opened as a picture.'; };
    img.src = URL.createObjectURL(file);
  }
  $('ref-take').addEventListener('click', () => $('file-ref-cam').click());
  $('ref-choose').addEventListener('click', () => $('file-ref').click());
  $('file-ref').addEventListener('change', (e) => { refFromFile(e.target.files[0]); e.target.value = ''; });
  $('file-ref-cam').addEventListener('change', (e) => { refFromFile(e.target.files[0]); e.target.value = ''; });
  $('ref-live').addEventListener('click', () => {
    if (!S.running) return;
    const src = S.kind === 'image' ? S.img : video;
    loadRef(src, S.sw, S.sh, true);
  });
  $('ref-go').addEventListener('click', () => useSelection(false));
  $('ref-go-colour').addEventListener('click', () => useSelection(true));
  function useSelection(askColour) {
    const s = R.sel;
    if (!s) return;
    const pal = BS.nearestPalette(s.lab[0], s.lab[1], s.lab[2]);
    S.target = {
      mask: s.mask, mw: s.w, mh: s.h, area: s.area, scanLab: s.lab.slice(), views: [s.feat.slice()],
      // A scan from the live view shares the pile's light and distance, so keep its exact colour and size.
      lab: R.live ? s.lab.slice() : BS.PALETTE[pal].lab.slice(), colourName: BS.PALETTE[pal].name, pal,
      sizeFrac: R.live ? s.size / ref.width : 0, size: 0, maskCanvas: null, studs: R.studs,
    };
    S.found = 0;
    for (const it of cat.items) { it.sv = 0; it.sn = 0; it.v = 0; }
    rescoreAll(); updateTargetUI(); closeSheets(); refreshPanels();
    if (askColour) openSheet('sheet-colour');
  }

  // ------------------------------------------------- sets and real pieces
  // The parts lists and piece shapes are plain files stored next to this page (the data folder).
  const Data = {
    base: new URL('data/', document.baseURI).href, sets: null, parts: null, shapes: null, views: null, colours: null, pIndex: null, pCommon: null,
    async get(name, bin) {
      const r = await fetch(this.base + name);
      if (!r.ok) throw new Error(name + ': ' + r.status);
      return bin ? new Uint8Array(await r.arrayBuffer()) : r.text();
    },
    once(key, make) { return this[key] || (this[key] = make().catch((e) => { this[key] = null; throw e; })); },
    index() {
      return this.once('pIndex', async () => {
        this.sets = (await this.get('sets.txt')).split('\n').filter(Boolean).map((l) => { const a = l.split('|'); return { num: a[0], name: a[1], year: a[2], n: Number(a[3]), key: (a[0] + ' ' + a[1]).toLowerCase() }; });
      });
    },
    common() {
      return this.once('pCommon', async () => {
        const [parts, shapes, views, colours] = await Promise.all([this.get('parts.txt'), this.get('shapes.txt'), this.get('views.bin', true), this.get('colors.json')]);
        this.parts = new Map();
        for (const l of parts.split('\n')) { const a = l.split('|'); if (a[0]) this.parts.set(a[0], a); }
        this.shapes = new Map(); shapes.split('\n').forEach((n, i) => { if (n) this.shapes.set(n, i); });
        this.views = views; this.colours = JSON.parse(colours);
      });
    },
    async set(num) {
      await this.common();
      const line = (await this.get('inv/' + BS.shard(num) + '.txt')).split('\n').find((l) => l.startsWith(num + '|'));
      if (!line) throw new Error('no list for ' + num);
      return line.slice(num.length + 1).split(',').map((e) => { const [part, colour, qty] = e.split(':'); return this.item(part, colour, qty); });
    },
    item(part, colour, qty) {
      {
        const info = this.parts.get(part) || [part, '', ''], c = this.colours[colour] || ['Unknown colour', '888888', 0];
        const rgb = [parseInt(c[1].slice(0, 2), 16), parseInt(c[1].slice(2, 4), 16), parseInt(c[1].slice(4, 6), 16)], lab = BS.rgb2lab(rgb[0], rgb[1], rgb[2]);
        return { key: part + ':' + colour, part, qty: Number(qty), name: info[1] || 'Part ' + part, shape: this.shapes.has(info[2]) ? info[2] : '',
          col: { name: c[0], hex: '#' + c[1], rgb, trans: !!c[2], lab, pal: BS.nearestPalette(lab[0], lab[1], lab[2]) }, model: undefined };
      }
    },
    model(it) {
      if (it.model === undefined) it.model = it.shape ? BS.decodeShape(this.views, this.shapes.get(it.shape) * BS.SHAPE_BYTES) : null;
      return it.model;
    },
  };
  const store = {
    get(k, d) { try { const v = localStorage.getItem('brickspotter.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('brickspotter.' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
  };
  // Piece pictures are stored grey; colour them here.
  const thumbs = new Map(), tint = document.createElement('canvas'), tintc = tint.getContext('2d');
  tint.width = tint.height = 80;
  function thumbImg(shape) {
    let pr = thumbs.get(shape);
    if (!pr) {
      pr = new Promise((ok, fail) => { const im = new Image(); im.onload = () => ok(im); im.onerror = fail; im.src = Data.base + 'thumb/' + encodeURIComponent(shape) + '.png'; });
      thumbs.set(shape, pr);
    }
    return pr;
  }
  function paintThumb(cv, shape, col) {
    const c = cv.getContext('2d'), W = cv.width, H = cv.height;
    cv.dataset.want = shape + col.hex;
    c.globalAlpha = 1; c.fillStyle = '#d5dbe6'; c.fillRect(0, 0, W, H);
    if (!shape) {
      c.fillStyle = col.hex; c.strokeStyle = 'rgba(0,0,0,0.5)'; c.lineWidth = W / 40;
      c.beginPath(); c.arc(W / 2, H / 2, W * 0.24, 0, 6.283); c.fill(); c.stroke();
      return;
    }
    thumbImg(shape).then((im) => {
      if (cv.dataset.want !== shape + col.hex) return;
      tintc.globalCompositeOperation = 'source-over'; tintc.clearRect(0, 0, 80, 80); tintc.drawImage(im, 0, 0);
      tintc.globalCompositeOperation = 'multiply'; tintc.fillStyle = 'rgb(' + (Math.max(col.rgb[0], col.rgb[1], col.rgb[2]) < 70 ? col.rgb.map((v) => v + 50) : col.rgb).join(',') + ')'; tintc.fillRect(0, 0, 80, 80);
      tintc.globalCompositeOperation = 'destination-in'; tintc.drawImage(im, 0, 0);
      c.fillStyle = '#d5dbe6'; c.fillRect(0, 0, W, H);
      c.globalAlpha = col.trans ? 0.72 : 1; c.imageSmoothingEnabled = true;
      c.drawImage(tint, W * 0.04, H * 0.04, W * 0.92, H * 0.92); c.globalAlpha = 1;
    }).catch(() => {});
  }
  const lazy = 'IntersectionObserver' in window ? new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) { lazy.unobserve(e.target); const it = e.target.__it; paintThumb(e.target, it.shape, it.col); }
  }, { rootMargin: '200px' }) : null;
  // One row of a parts list: picture, name, colour and how many are found.
  function partRow(it, counts) {
    const row = document.createElement('div'), go = document.createElement('button'), cv = document.createElement('canvas'), info = document.createElement('div'),
      nm = document.createElement('div'), cl = document.createElement('div'), sw = document.createElement('span');
    row.className = 'part'; row.__it = it; go.type = 'button'; go.className = 'pgo';
    cv.width = cv.height = 104; cv.className = 'pthumb'; cv.__it = it;
    if (lazy) lazy.observe(cv); else paintThumb(cv, it.shape, it.col);
    info.className = 'pinfo'; nm.className = 'pname'; nm.textContent = it.name;
    cl.className = 'pcol'; sw.className = 'sw'; sw.style.background = it.col.hex;
    cl.appendChild(sw); cl.appendChild(document.createTextNode(it.col.name + ' · ' + it.part + (it.shape ? '' : ' · shape not known')));
    info.appendChild(nm); info.appendChild(cl); go.appendChild(cv); go.appendChild(info); row.appendChild(go);
    go.addEventListener('click', () => useItem(it));
    if (counts) {
      const pc = document.createElement('div'), minus = document.createElement('button'), n = document.createElement('span'), plus = document.createElement('button');
      pc.className = 'pcount'; minus.type = plus.type = 'button'; minus.textContent = '\u2212'; plus.textContent = '+';
      minus.setAttribute('aria-label', 'One fewer found: ' + it.name); plus.setAttribute('aria-label', 'One more found: ' + it.name);
      minus.addEventListener('click', () => { tick(it, -1); }); plus.addEventListener('click', () => { tick(it, 1); });
      pc.appendChild(minus); pc.appendChild(n); pc.appendChild(plus); row.appendChild(pc);
      row.__n = n;
    }
    return row;
  }
  function showCounts() {
    if (!Kit) return;
    let found = 0, total = 0;
    for (const it of Kit.items) { found += Math.min(it.qty, Kit.found[it.key] || 0); total += it.qty; }
    $('set-title').textContent = Kit.num.replace(/-1$/, '') + ' ' + Kit.name;
    $('set-sub').textContent = total + ' pieces of ' + Kit.items.length + ' kinds · ' + found + ' found';
    for (const row of $('set-parts').children) {
      const it = row.__it, f = Kit.found[it.key] || 0;
      row.__n.textContent = f + '/' + it.qty;
      row.classList.toggle('done', f >= it.qty);
      row.classList.toggle('on', !!S.target && S.target.item === it);
    }
  }
  // Mark one more (or one fewer) of a piece as found. Returns the new count.
  function tick(it, d) {
    const n = Math.max(0, Math.min(it.qty, (Kit.found[it.key] || 0) + d));
    Kit.found[it.key] = n; store.set('found.' + Kit.num, Kit.found);
    showCounts(); if (S.target && S.target.item === it) updateTargetUI();
    return n;
  }
  function showKit() {
    $('set-find').hidden = !!Kit; $('set-loaded').hidden = !Kit;
    if (!Kit) return;
    const box = $('set-parts');
    box.textContent = ''; $('set-filter').value = '';
    for (const it of Kit.items) box.appendChild(partRow(it, true));
    showCounts();
  }
  async function loadKit(set) {
    const msg = $('set-msg');
    msg.className = 'hint'; msg.textContent = 'Getting the parts list of ' + set.num.replace(/-1$/, '') + ' ' + set.name + '. The first time also brings the piece shapes, a few megabytes.';
    try {
      const items = await Data.set(set.num);
      items.sort((a, b) => (a.col.name < b.col.name ? -1 : a.col.name > b.col.name ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      Kit = { num: set.num, name: set.name, year: set.year, items, found: store.get('found.' + set.num, {}) };
      store.set('kit', { num: set.num, name: set.name, year: set.year });
      msg.textContent = '';
      showKit();
    } catch (e) { dataTrouble(msg); }
  }
  function dataTrouble(msg) {
    msg.className = 'msg';
    msg.textContent = location.protocol === 'file:' ? 'Parts lists only load when this page is opened from its web address, not from a saved file.' : 'The parts lists could not be loaded. Check the connection and try again.';
  }
  function searchSets() {
    const q = $('set-q').value.trim().toLowerCase(), box = $('set-results'), msg = $('set-msg');
    box.textContent = '';
    if (!Data.sets) return;
    msg.className = 'hint';
    if (q.length < 2) { msg.textContent = 'The number is on the box and on the front of the instruction booklet.'; return; }
    const words = q.split(/\s+/), hits = [];
    for (const s of Data.sets) {
      if (!words.every((w) => s.key.includes(w))) continue;
      hits.push([s.num === q || s.num === q + '-1' ? 0 : s.num.startsWith(q) ? 1 : 2, s]);
    }
    hits.sort((a, b) => a[0] - b[0] || b[1].year - a[1].year || b[1].n - a[1].n);
    msg.textContent = hits.length ? (hits.length > 40 ? 'Showing 40 of ' + hits.length + '. Type more to narrow it down.' : '') : 'No set found with that number or name.';
    for (const [, s] of hits.slice(0, 40)) {
      const b = document.createElement('button'), n = document.createElement('span'), m = document.createElement('span');
      b.type = 'button'; n.className = 'num'; n.textContent = s.num.replace(/-1$/, ''); m.className = 'meta'; m.textContent = s.year + ' · ' + s.n + ' pcs';
      b.appendChild(n); b.appendChild(document.createTextNode(s.name)); b.appendChild(m);
      b.addEventListener('click', () => loadKit(s));
      box.appendChild(b);
    }
  }
  function openKitSheet() {
    openSheet('sheet-set'); showKit();
    if (Kit) return;
    const msg = $('set-msg'), saved = store.get('kit', null);
    if (saved && saved.num) { loadKit(saved); return; }
    if (!Data.sets) { msg.className = 'hint'; msg.textContent = 'Getting the list of sets...'; }
    Data.index().then(() => { searchSets(); $('set-q').focus(); }, () => dataTrouble(msg));
  }
  $('set-q').addEventListener('input', searchSets);
  $('set-change').addEventListener('click', () => {
    Kit = null; store.set('kit', null); showKit(); $('set-q').value = '';
    const msg = $('set-msg');
    msg.className = 'hint'; msg.textContent = 'Getting the list of sets...';
    Data.index().then(() => { searchSets(); $('set-q').focus(); }, () => dataTrouble(msg));
  });
  $('set-filter').addEventListener('input', (e) => {
    const words = e.target.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    for (const row of $('set-parts').children) {
      const it = row.__it, key = (it.name + ' ' + it.col.name + ' ' + it.part).toLowerCase();
      row.hidden = !words.every((w) => key.includes(w));
    }
  });
  // Look for a piece from the set's list: the real piece, in its real colour.
  function useItem(it) {
    const model = Data.model(it);
    S.target = {
      item: it, model, views: [], mask: null, mw: 0, mh: 0, area: 0, lab: it.col.lab.slice(), scanLab: it.col.lab.slice(), colourName: it.col.name, pal: it.col.pal,
      sizeFrac: 0, size: 0, maskCanvas: null, studs: model ? model.studs : null, listed: true,
    };
    S.found = 0;
    for (const q of cat.items) { q.sv = 0; q.sn = 0; q.v = 0; }
    $('sizebar').hidden = true; $('studbar').hidden = true;
    rescoreAll(); updateTargetUI(); closeSheets(); refreshPanels();
  }
  // A scanned booklet picture, ranked against the pieces of the set: colour first, then outline and bumps.
  function suggestFromKit(sel) {
    const box = $('ref-suggest'), list = $('ref-suggest-list');
    box.hidden = true; list.textContent = '';
    if (!Kit || !sel) return;
    const ranked = [];
    for (const it of Kit.items) {
      const dc = BS.colourDist(sel.lab[0], sel.lab[1], sel.lab[2], it.col.lab[0], it.col.lab[1], it.col.lab[2]), sc = Math.exp(-0.5 * (dc / 20) * (dc / 20));
      if (sc < 0.08) continue;
      const model = Data.model(it);
      let sh = 0.3;
      if (model) {
        // Booklets draw pieces from above at an angle; allow the neighbouring angles too.
        const views = [model.book].concat(model.views.filter((v, i) => i >= 3 && DIRS[i][1] < -0.25 && DIRS[i][1] > -0.9).map((v) => v.feat));
        sh = 0;
        for (const f of views) {
          let d = 0;
          for (let i = 0; i < 4; i++) { const e = (sel.feat[i] - f[i]) / [0.2, 0.14, 0.18, 0.12][i]; d += e * e; }
          sh = Math.max(sh, Math.exp(-0.5 * d / 2) * (f === model.book ? 1 : 0.9));
        }
        if (R.studs != null && R.studs > 0) sh *= R.studs === model.studs ? 1.2 : R.studs > model.studs ? 0.6 : 0.9;
      }
      ranked.push([sc * (0.25 + 0.75 * sh) * ((Kit.found[it.key] || 0) >= it.qty ? 0.7 : 1), it]);
    }
    ranked.sort((a, b) => b[0] - a[0]);
    if (!ranked.length) return;
    $('ref-suggest-title').textContent = 'Closest pieces in set ' + Kit.num.replace(/-1$/, '');
    for (const [, it] of ranked.slice(0, 5)) list.appendChild(partRow(it, false));
    box.hidden = false;
  }
  const DIRS = BS.viewDirs();

  // ---------------------------------------------------------------- sheets
  function openSheet(id) { closeSheets(); $(id).hidden = false; }
  function closeSheets() { for (const s of document.querySelectorAll('.sheet')) s.hidden = true; }
  for (const s of document.querySelectorAll('.sheet')) s.addEventListener('click', (e) => { if (e.target === s || e.target.hasAttribute('data-close')) closeSheets(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });
  $('btn-piece').addEventListener('click', () => { if (Kit && S.target && S.target.item) openKitSheet(); else openSheet('sheet-piece'); });
  $('ref-set').addEventListener('click', openKitSheet);
  $('btn-colour').addEventListener('click', () => openSheet('sheet-colour'));
  $('btn-settings').addEventListener('click', () => openSheet('sheet-settings'));

  // palette
  for (const p of BS.PALETTE) {
    const b = document.createElement('button'), sw = document.createElement('span');
    b.type = 'button'; b.dataset.p = String(p.i);
    sw.className = 'sw'; sw.style.background = p.hex;
    b.appendChild(sw); b.appendChild(document.createTextNode(p.name));
    b.addEventListener('click', () => { setColour(p.lab, p.name, p.i); closeSheets(); });
    $('palette').appendChild(b);
  }
  $('col-scan').addEventListener('click', () => {
    const t = S.target;
    if (!t) return;
    const pal = BS.nearestPalette(t.scanLab[0], t.scanLab[1], t.scanLab[2]);
    setColour(t.scanLab, BS.PALETTE[pal].name + ' (as scanned)', pal); closeSheets();
    // For a piece from a set's list this goes back to the catalogue colour.
    if (t.item) { t.listed = true; rescoreAll(); }
  });
  $('col-pick').addEventListener('click', () => {
    closeSheets();
    if (!S.running) { camMsg('Start the camera first, then choose the colour from the video.'); return; }
    S.pick = true; $('ask').hidden = true; S.ask = null;
    $('banner-text').textContent = 'Tap a piece of the colour you want.'; $('banner').hidden = false;
  });
  $('banner-cancel').addEventListener('click', () => { S.pick = false; $('banner').hidden = true; });

  // size
  const sizeFromSlider = (v) => 0.012 * Math.pow(0.3 / 0.012, v / 100);
  $('btn-size').addEventListener('click', () => {
    const bar = $('sizebar'); bar.hidden = !bar.hidden; $('studbar').hidden = true;
    const t = S.target;
    if (!bar.hidden && t && t.sizeFrac > 0) $('size-range').value = String(Math.round(100 * Math.log(t.sizeFrac / 0.012) / Math.log(0.3 / 0.012)));
    if (!bar.hidden) S.ghostUntil = performance.now() + 2500;
  });
  $('size-range').addEventListener('input', (e) => {
    const t = S.target;
    if (!t) return;
    t.sizeFrac = sizeFromSlider(Number(e.target.value)); S.ghostUntil = performance.now() + 2200;
    rescoreAll(); updateTargetUI();
  });
  $('size-any').addEventListener('click', () => { if (S.target) { S.target.sizeFrac = 0; rescoreAll(); updateTargetUI(); } $('sizebar').hidden = true; });
  $('size-done').addEventListener('click', () => { $('sizebar').hidden = true; S.ghostUntil = 0; });

  // ---------------------------------------------------- taps on the video
  view.addEventListener('click', (e) => {
    if (!S.running || !S.pw) return;
    const b = view.getBoundingClientRect();
    const x = (e.clientX - b.left) / b.width * S.pw, y = (e.clientY - b.top) / b.height * S.ph;
    if (S.pick) {
      const xi = Math.max(2, Math.min(S.pw - 3, Math.round(x))), yi = Math.max(2, Math.min(S.ph - 3, Math.round(y)));
      const id = seg.label[yi * S.pw + xi], r = id >= 0 ? S.regs.find((q) => q.id === id) : null;
      let lab;
      if (r) lab = [r.L, r.a, r.b];
      else {
        let sr = 0, sg = 0, sb = 0;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const p = ((yi + dy) * S.pw + xi + dx) * 4; sr += S.data[p]; sg += S.data[p + 1]; sb += S.data[p + 2]; }
        lab = BS.rgb2lab(sr / 25, sg / 25, sb / 25);
      }
      const pal = BS.nearestPalette(lab[0], lab[1], lab[2]);
      setColour(lab, BS.PALETTE[pal].name + ' (from the video)', pal);
      S.pick = false; $('banner').hidden = true;
      return;
    }
    let best = null, bd = 1e9;
    const pad = Math.max(8, S.pw * 0.02);
    for (const r of S.matches.concat(S.hints)) {
      if (x < r.x0 - pad || x > r.x1 + pad || y < r.y0 - pad || y > r.y1 + pad) continue;
      const d = Math.hypot(r.cx - x, r.cy - y);
      if (d < bd) { bd = d; best = r; }
    }
    if (!best) { S.ask = null; $('ask').hidden = true; return; }
    S.ask = { item: best.item, lab: [best.L, best.a, best.b], feat: best.feat.slice(), size: best.size, x: best.cx + S.ox, y: best.cy + S.oy };
    $('ask').hidden = false;
    if (S.paused) draw(proc);
  });
  function closeAsk() { S.ask = null; $('ask').hidden = true; if (S.paused && S.running) draw(proc); }
  $('ask-close').addEventListener('click', closeAsk);
  $('ask-no').addEventListener('click', () => {
    if (S.ask && S.ask.item) S.ask.item.rejected = true;
    S.matches = S.matches.filter((r) => !(r.item && r.item.rejected)); S.hints = S.hints.filter((r) => !(r.item && r.item.rejected));
    closeAsk();
  });
  $('ask-yes').addEventListener('click', () => {
    const a = S.ask, t = S.target;
    if (!a || !t) return;
    // Learn what the real thing looks like here: its colour and, for a scanned piece, its size and outline.
    const pal = BS.nearestPalette(a.lab[0], a.lab[1], a.lab[2]);
    t.lab = a.lab.slice(); t.listed = false;
    if (!t.item) {
      t.pal = pal; t.colourName = BS.PALETTE[pal].name;
      t.sizeFrac = a.size / S.pw;
      t.views.push(a.feat); if (t.views.length > 4) t.views.splice(1, 1);
    }
    if (a.item) a.item.rejected = true;
    S.found++; Sound.found();
    let done = false;
    if (t.item && Kit && Kit.items.includes(t.item)) done = tick(t.item, 1) >= t.item.qty;
    rescoreAll(); updateTargetUI(); closeAsk(); refreshPanels();
    // All of this piece found: straight on to the next one.
    if (done) setTimeout(openKitSheet, 700);
  });

  // -------------------------------------------------------------- controls
  $('btn-start').addEventListener('click', startCamera);
  $('btn-file').addEventListener('click', () => $('file-src').click());
  $('file-src').addEventListener('change', (e) => { if (e.target.files[0]) loadFileSource(e.target.files[0]); e.target.value = ''; });
  $('btn-stop').addEventListener('click', end);
  $('btn-pause').addEventListener('click', () => {
    S.paused = !S.paused; $('btn-pause').textContent = S.paused ? 'Resume' : 'Pause';
  });
  $('btn-flip').addEventListener('click', () => { S.facing = S.facing === 'environment' ? 'user' : 'environment'; startCamera(); });
  $('btn-clear').addEventListener('click', () => { cat.clear(); motion.reset(); S.chip = -1; refreshPanels(); });
  function setMode(m) {
    S.mode = m; motion.reset(); cat.clear(); S.prev = [];
    $('mode-pile').classList.toggle('on', m === 'pile'); $('mode-pour').classList.toggle('on', m === 'pour');
    $('mode-pile').setAttribute('aria-pressed', String(m === 'pile')); $('mode-pour').setAttribute('aria-pressed', String(m === 'pour'));
    refreshPanels();
  }
  $('mode-pile').addEventListener('click', () => setMode('pile'));
  $('mode-pour').addEventListener('click', () => setMode('pour'));
  function syncSound() { const b = $('btn-sound'); b.textContent = settings.sound ? 'Sound' : 'Muted'; b.setAttribute('aria-pressed', String(settings.sound)); }
  $('btn-sound').addEventListener('click', () => { settings.sound = !settings.sound; save(); syncSound(); if (settings.sound) { Sound.ensure(); } });
  syncSound();
  // settings sheet
  const bind = (id, key, out, fmt) => {
    const el = $(id);
    if (el.type === 'checkbox') el.checked = !!settings[key]; else el.value = String(settings[key]);
    const show = () => { if (out) $(out).textContent = fmt(settings[key]); };
    show();
    el.addEventListener(el.type === 'range' ? 'input' : 'change', () => {
      settings[key] = el.type === 'checkbox' ? el.checked : Number(el.value);
      save(); show();
      if (key === 'detail' && S.running) layout();
      if (key === 'tol') rescoreAll();
    });
  };
  bind('set-strict', 'strict', 'out-strict', (v) => (v < 45 ? '(loose)' : v > 65 ? '(strict)' : '(medium)'));
  bind('set-tol', 'tol', 'out-tol', (v) => (v < 9 ? '(narrow)' : v > 14 ? '(wide)' : '(medium)'));
  bind('set-detail', 'detail'); bind('set-beep', 'beep'); bind('set-maybe', 'maybe'); bind('set-haptic', 'haptic');

  window.addEventListener('resize', () => { if (S.running && S.sw) { layout(); if (S.data) draw(proc); } });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.running && navigator.wakeLock) navigator.wakeLock.request('screen').then((w) => { S.wake = w; }).catch(() => {});
  });
  updateTargetUI();
})();
