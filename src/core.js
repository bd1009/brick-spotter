/* Brick Spotter core: colour, segmentation, shape features, matching, camera
   motion and the pile catalogue. No DOM access, so it also runs under node. */
(function (root) {
  'use strict';
  const BS = {};

  // ---------------------------------------------------------------- colour
  function lin(c) { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  function fLab(t) { return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; }
  function rgb2lab(r, g, b) {
    const R = lin(r), G = lin(g), B = lin(b);
    const fx = fLab((0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047);
    const fy = fLab(0.2126729 * R + 0.7151522 * G + 0.0721750 * B);
    const fz = fLab((0.0193339 * R + 0.1191920 * G + 0.9503041 * B) / 1.08883);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }
  function lab2rgb(L, a, b) {
    const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
    const inv = (f) => (f * f * f > 0.008856 ? f * f * f : (f - 16 / 116) / 7.787);
    const X = inv(fx) * 0.95047, Y = inv(fy), Z = inv(fz) * 1.08883;
    const gam = (c) => {
      c = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
      return Math.max(0, Math.min(255, Math.round(c * 255)));
    };
    return [
      gam(3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z),
      gam(-0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z),
      gam(0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z),
    ];
  }
  // 64^3 lookup from RGB to Lab: the per-pixel conversion is the hot path.
  let LUT = null;
  function labLUT() {
    if (LUT) return LUT;
    LUT = new Float32Array(262144 * 3);
    let k = 0;
    for (let r = 0; r < 64; r++) for (let g = 0; g < 64; g++) for (let b = 0; b < 64; b++) {
      const v = rgb2lab(r * 4 + 2, g * 4 + 2, b * 4 + 2);
      LUT[k++] = v[0]; LUT[k++] = v[1]; LUT[k++] = v[2];
    }
    return LUT;
  }
  BS.rgb2lab = rgb2lab; BS.lab2rgb = lab2rgb;

  // Common brick colours (approximate sRGB under neutral light).
  const PALETTE_SRC = [
    ['White', 'F4F4F4'], ['Light grey', 'A3A8AB'], ['Dark grey', '6B6E6B'], ['Black', '1D1D1F'],
    ['Silver', '8D8E8F'], ['Red', 'C91A09'], ['Dark red', '720E0F'], ['Orange', 'FE8A18'],
    ['Light orange', 'F8BB3D'], ['Yellow', 'F2CD37'], ['Lime', 'B5DC10'], ['Bright green', '4B9F4A'],
    ['Green', '237841'], ['Dark green', '184632'], ['Sand green', 'A0BCAC'], ['Teal', '008F9B'],
    ['Azure', '36AEBF'], ['Blue', '0055BF'], ['Medium blue', '5A93DB'], ['Dark blue', '0A3463'],
    ['Purple', '4B3A91'], ['Lavender', 'AC91D4'], ['Magenta', '923978'], ['Pink', 'E08CB8'],
    ['Tan', 'E4CD9E'], ['Dark tan', '958A73'], ['Nougat', 'AA7D55'], ['Brown', '582A12'], ['Gold', 'AA7F2E'],
  ];
  BS.PALETTE = PALETTE_SRC.map(([name, hex], i) => {
    const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
    return { i, name, hex: '#' + hex, lab: rgb2lab(r, g, b) };
  });
  // Lightness counts less than hue for coloured plastic (shading, gloss), but
  // it is all there is for white, grey and black.
  function colourDist(L1, a1, b1, L2, a2, b2) {
    const c = Math.min(Math.hypot(a1, b1), Math.hypot(a2, b2));
    const wl = c > 16 ? 0.35 : c > 8 ? 0.55 : 0.8;
    const dl = (L1 - L2) * wl, da = a1 - a2, db = b1 - b2;
    return Math.sqrt(dl * dl + da * da + db * db);
  }
  BS.colourDist = colourDist;
  // The same, for a colour seen by the camera (1) against a colour from the parts catalogue (2).
  // Catalogue colours are purer than a camera ever shows them, so the hue is compared closely
  // and the strength of the colour loosely, most of all when the camera shows it weaker.
  function colourDistListed(L1, a1, b1, L2, a2, b2) {
    const c1 = Math.hypot(a1, b1), c2 = Math.hypot(a2, b2);
    if (c2 < 14) return colourDist(L1, a1, b1, L2, a2, b2);
    const dl = (L1 - L2) * 0.35, dc = (c1 - c2) * (c1 < c2 ? 0.35 : 0.7), da = a1 - a2, db = b1 - b2;
    return Math.sqrt(dl * dl + dc * dc + Math.max(0, da * da + db * db - (c1 - c2) * (c1 - c2)));
  }
  BS.colourDistListed = colourDistListed;
  BS.nearestPalette = function (L, a, b) {
    let best = 0, bd = 1e9;
    for (const p of BS.PALETTE) {
      const d = colourDist(L, a, b, p.lab[0], p.lab[1], p.lab[2]);
      if (d < bd) { bd = d; best = p.i; }
    }
    return best;
  };

  // ------------------------------------------------------- shape of a mask
  // Features are rotation and scale free: [aspect, solidity, rectFill, hullRoundness].
  const scratch = { rowMin: new Int32Array(0), rowMax: new Int32Array(0), colMin: new Int32Array(0), colMax: new Int32Array(0),
    px: new Float32Array(0), py: new Float32Array(0), hx: new Float32Array(0), hy: new Float32Array(0) };
  function maskFeatures(mask, bw, bh) {
    if (scratch.rowMin.length < bh) {
      scratch.rowMin = new Int32Array(bh * 2); scratch.rowMax = new Int32Array(bh * 2);
      scratch.px = new Float32Array(bh * 4 + 8); scratch.py = new Float32Array(bh * 4 + 8);
      scratch.hx = new Float32Array(bh * 8 + 16); scratch.hy = new Float32Array(bh * 8 + 16);
    }
    if (scratch.colMin.length < bw) { scratch.colMin = new Int32Array(bw * 2); scratch.colMax = new Int32Array(bw * 2); }
    const { rowMin, rowMax, colMin, colMax, px, py, hx, hy } = scratch;
    for (let x = 0; x < bw; x++) { colMin[x] = 1e9; colMax[x] = -1; }
    for (let y = 0; y < bh; y++) {
      let mn = 1e9, mx = -1;
      const o = y * bw;
      for (let x = 0; x < bw; x++) if (mask[o + x]) {
        if (x < mn) mn = x; mx = x;
        if (y < colMin[x]) colMin[x] = y; colMax[x] = y;
      }
      rowMin[y] = mn; rowMax[y] = mx;
    }
    // Area with holes and glare spots filled in: inside both the row and column spans.
    // Outline points (left and right end of every row) come out sorted by y, then x.
    let m00 = 0, m10 = 0, m01 = 0, np = 0, first = -1, last = -1;
    for (let y = 0; y < bh; y++) {
      const x0 = rowMin[y], x1 = rowMax[y];
      if (x1 < 0) continue;
      if (first < 0) { first = y; px[np] = x0; py[np++] = y; px[np] = x1 + 1; py[np++] = y; }
      last = y;
      px[np] = x0; py[np++] = y + 0.5; px[np] = x1 + 1; py[np++] = y + 0.5;
      for (let x = x0; x <= x1; x++) if (y >= colMin[x] && y <= colMax[x]) { m00++; m10 += x; m01 += y; }
    }
    if (m00 < 4) return null;
    px[np] = rowMin[last]; py[np++] = last + 1; px[np] = rowMax[last] + 1; py[np++] = last + 1;
    // Convex hull (monotone chain over the y-sorted points).
    let nh = 0;
    for (let i = 0; i < np; i++) {
      while (nh >= 2 && (hy[nh - 1] - hy[nh - 2]) * (px[i] - hx[nh - 2]) - (hx[nh - 1] - hx[nh - 2]) * (py[i] - hy[nh - 2]) <= 0) nh--;
      hx[nh] = px[i]; hy[nh++] = py[i];
    }
    const t = nh + 1;
    for (let i = np - 2; i >= 0; i--) {
      while (nh >= t && (hy[nh - 1] - hy[nh - 2]) * (px[i] - hx[nh - 2]) - (hx[nh - 1] - hx[nh - 2]) * (py[i] - hy[nh - 2]) <= 0) nh--;
      hx[nh] = px[i]; hy[nh++] = py[i];
    }
    nh--;
    let hArea = 0, hPer = 0;
    for (let i = 0; i < nh; i++) {
      const j = i + 1 === nh ? 0 : i + 1;
      hArea += hx[i] * hy[j] - hx[j] * hy[i];
      hPer += Math.hypot(hx[j] - hx[i], hy[j] - hy[i]);
    }
    hArea = Math.abs(hArea) / 2;
    // Minimum-area bounding rectangle over hull edge directions.
    let best = 1e18, bl = 1, bs = 1, bang = 0;
    for (let i = 0; i < nh; i++) {
      const j = i + 1 === nh ? 0 : i + 1;
      const ex = hx[j] - hx[i], ey = hy[j] - hy[i], len = Math.sqrt(ex * ex + ey * ey);
      if (len < 0.75) continue;
      const ux = ex / len, uy = ey / len;
      let a0 = 1e9, a1 = -1e9, b0 = 1e9, b1 = -1e9;
      for (let k = 0; k < nh; k++) {
        const u = hx[k] * ux + hy[k] * uy, v = hy[k] * ux - hx[k] * uy;
        if (u < a0) a0 = u; if (u > a1) a1 = u; if (v < b0) b0 = v; if (v > b1) b1 = v;
      }
      const A = (a1 - a0) * (b1 - b0);
      if (A < best) {
        best = A;
        if (a1 - a0 >= b1 - b0) { bl = a1 - a0; bs = b1 - b0; bang = Math.atan2(uy, ux); }
        else { bl = b1 - b0; bs = a1 - a0; bang = Math.atan2(ux, -uy); }
      }
    }
    return {
      feat: [bs / bl, Math.min(1, m00 / Math.max(1, hArea)), Math.min(1, m00 / Math.max(1, bl * bs)),
        Math.min(1, 4 * Math.PI * hArea / Math.max(1, hPer * hPer))],
      area: m00, size: Math.sqrt(m00), cx: m10 / m00, cy: m01 / m00, long: bl, short: bs, angle: bang,
    };
  }
  BS.maskFeatures = maskFeatures;

  // ---------------------------------------------------------- segmentation
  // Every pixel is classed into a colour family (red, dark grey, ...) through
  // a lookup table; touching pixels of one family form a patch. A patch that
  // is not too small, not too big and not cut by the frame edge is a
  // candidate piece. Classing by absolute colour keeps patches from bleeding
  // into each other through shadows, which a dense pile is full of.
  const FAMILY = { 'White': 0, 'Light grey': 1, 'Silver': 1, 'Dark grey': 2, 'Black': 3, 'Red': 4, 'Dark red': 4, 'Orange': 5,
    'Light orange': 6, 'Yellow': 6, 'Lime': 7, 'Bright green': 8, 'Green': 8, 'Dark green': 8, 'Sand green': 9, 'Teal': 10,
    'Azure': 10, 'Blue': 11, 'Medium blue': 11, 'Dark blue': 12, 'Purple': 13, 'Lavender': 14, 'Magenta': 15, 'Pink': 16,
    'Tan': 17, 'Dark tan': 18, 'Nougat': 18, 'Brown': 19, 'Gold': 20 };
  let FAM_LUT = null;
  function famLUT() {
    if (FAM_LUT) return FAM_LUT;
    const lut = labLUT();
    FAM_LUT = new Uint8Array(262144);
    for (let k = 0; k < 262144; k++) {
      const L = lut[k * 3], a = lut[k * 3 + 1], b = lut[k * 3 + 2];
      FAM_LUT[k] = L < 17 ? 3 : FAMILY[BS.PALETTE[BS.nearestPalette(L, a, b)].name];
    }
    return FAM_LUT;
  }
  function Segmenter() { this.n = 0; }
  Segmenter.prototype.ensure = function (w, h) {
    const n = w * h;
    if (n === this.n && w === this.w) return;
    this.n = n; this.w = w; this.h = h;
    this.fam = new Uint8Array(n); this.lum = new Uint8Array(n);
    this.parent = new Int32Array(n); this.count = new Int32Array(n); this.label = new Int32Array(n);
    this.mask = new Uint8Array(n);
  };
  Segmenter.prototype.run = function (data, w, h, opt) {
    this.ensure(w, h);
    const n = w * h, fam = this.fam, lum = this.lum, parent = this.parent, count = this.count, label = this.label, fl = famLUT();
    // A sharp step in brightness inside one colour is a crease or shadow line
    // between two pieces (or two faces of one), so patches do not join across it.
    const E = opt.edge || 255;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = data[p], g = data[p + 1], b = data[p + 2];
      fam[i] = fl[((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2)];
      lum[i] = (r * 2 + g * 5 + b) >> 3;
    }
    // Connected components (union-find, raster order so roots stay small).
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        const f = fam[i];
        let r = i;
        const l = lum[i];
        let d = l - lum[i - 1];
        if (x > 0 && fam[i - 1] === f && d < E && d > -E) r = parent[i - 1];
        d = y > 0 ? l - lum[i - w] : 255;
        if (y > 0 && fam[i - w] === f && d < E && d > -E) {
          let u = i - w;
          while (parent[u] !== u) { parent[u] = parent[parent[u]]; u = parent[u]; }
          if (r === i) r = u;
          else {
            while (parent[r] !== r) { parent[r] = parent[parent[r]]; r = parent[r]; }
            if (u < r) { parent[r] = u; r = u; } else if (r < u) parent[u] = r;
          }
        }
        parent[i] = r;
      }
    }
    count.fill(0);
    for (let i = 0; i < n; i++) {
      let r = parent[i];
      while (parent[r] !== r) r = parent[r];
      parent[i] = r; count[r]++;
    }
    const minA = opt.minArea, maxA = opt.maxArea;
    const regs = [];
    for (let i = 0; i < n; i++) {
      const r = parent[i], c = count[r];
      if (c < minA || c > maxA) { label[i] = -1; continue; }
      let id;
      if (r === i) { id = regs.length; regs.push({ n: 0, sx: 0, sr: 0, sg: 0, sb: 0, x0: 1e9, x1: -1, y0: 1e9, y1: -1, fam: fam[i] }); }
      else id = label[r];
      label[i] = id;
      const g = regs[id], x = i % w, y = (i - x) / w, p = i * 4;
      g.n++; g.sr += data[p]; g.sg += data[p + 1]; g.sb += data[p + 2];
      if (x < g.x0) g.x0 = x; if (x > g.x1) g.x1 = x; if (y < g.y0) g.y0 = y; if (y > g.y1) g.y1 = y;
    }
    const out = [];
    const mask = this.mask;
    for (let id = 0; id < regs.length; id++) {
      const g = regs[id];
      const bw = g.x1 - g.x0 + 1, bh = g.y1 - g.y0 + 1;
      if (bw * bh > maxA * 6) continue;
      for (let y = 0; y < bh; y++) {
        const o = (g.y0 + y) * w + g.x0, m = y * bw;
        for (let x = 0; x < bw; x++) mask[m + x] = label[o + x] === id ? 1 : 0;
      }
      const f = maskFeatures(mask, bw, bh);
      if (!f) continue;
      const lab = rgb2lab(g.sr / g.n, g.sg / g.n, g.sb / g.n);
      out.push({
        id, n: g.n, area: f.area, size: f.size, cx: g.x0 + f.cx, cy: g.y0 + f.cy,
        x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1, L: lab[0], a: lab[1], b: lab[2], fam: g.fam,
        edge: g.x0 <= 1 || g.y0 <= 1 || g.x1 >= w - 2 || g.y1 >= h - 2,
        feat: f.feat, long: f.long, short: f.short, angle: f.angle,
      });
    }
    return out;
  };
  BS.Segmenter = Segmenter;

  // ------------------------------------------- picking the piece in a photo
  // The user taps the piece. Try growing boxes around the tap; inside each,
  // whatever differs from the box's border colour is "object". Accept the
  // first box that holds the tapped object whole.
  BS.selectPiece = function (data, w, h, tx, ty, sens) {
    const lut = labLUT(), n = w * h;
    const L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const k = (((data[p] >> 2) << 12) | ((data[p + 1] >> 2) << 6) | (data[p + 2] >> 2)) * 3;
      L[i] = lut[k]; A[i] = lut[k + 1]; B[i] = lut[k + 2];
    }
    const med = (arr) => { arr.sort((a, b) => a - b); return arr[arr.length >> 1]; };
    const m = Math.min(w, h);
    const fracs = [0.07, 0.11, 0.16, 0.23, 0.32, 0.45, 0.7, 2];
    for (const f of fracs) {
      const half = Math.round(m * f);
      const x0 = Math.max(0, tx - half), x1 = Math.min(w - 1, tx + half), y0 = Math.max(0, ty - half), y1 = Math.min(h - 1, ty + half);
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (bw < 12 || bh < 12) continue;
      const bl = [], ba = [], bb = [];
      const edge = (x, y) => { const i = y * w + x; bl.push(L[i]); ba.push(A[i]); bb.push(B[i]); };
      for (let x = x0; x <= x1; x++) { edge(x, y0); edge(x, y1); }
      for (let y = y0; y <= y1; y++) { edge(x0, y); edge(x1, y); }
      const gL = med(bl), gA = med(ba), gB = med(bb);
      // 0 = background colour, 1 = differs, 2 = background reached from the box border
      const st = new Uint8Array(bw * bh);
      const thr2 = sens * sens;
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        const i = (y0 + y) * w + x0 + x, dl = (L[i] - gL) * 0.7, da = A[i] - gA, db = B[i] - gB;
        st[y * bw + x] = dl * dl + da * da + db * db > thr2 ? 1 : 0;
      }
      const stack = [];
      const push = (x, y) => { const k = y * bw + x; if (st[k] === 0) { st[k] = 2; stack.push(k); } };
      for (let x = 0; x < bw; x++) { push(x, 0); push(x, bh - 1); }
      for (let y = 0; y < bh; y++) { push(0, y); push(bw - 1, y); }
      while (stack.length) {
        const k = stack.pop(), x = k % bw, y = (k - x) / bw;
        if (x > 0) push(x - 1, y); if (x < bw - 1) push(x + 1, y); if (y > 0) push(x, y - 1); if (y < bh - 1) push(x, y + 1);
      }
      // Object = everything the border flood did not reach. Find it at the tap.
      const lx = tx - x0, ly = ty - y0;
      let seed = -1;
      const R = Math.max(3, Math.round(m * 0.03));
      for (let r = 0; r <= R && seed < 0; r++) {
        for (let dy = -r; dy <= r && seed < 0; dy++) for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const x = lx + dx, y = ly + dy;
          if (x < 0 || y < 0 || x >= bw || y >= bh) continue;
          if (st[y * bw + x] !== 2) { seed = y * bw + x; break; }
        }
      }
      if (seed < 0) continue;
      const comp = new Uint8Array(bw * bh);
      const q = [seed]; comp[seed] = 1;
      let touches = false, cnt = 0, cx0 = 1e9, cx1 = -1, cy0 = 1e9, cy1 = -1;
      const cl = [], ca = [], cb = [];
      while (q.length) {
        const k = q.pop(), x = k % bw, y = (k - x) / bw;
        cnt++;
        if (x === 0 || y === 0 || x === bw - 1 || y === bh - 1) touches = true;
        if (x < cx0) cx0 = x; if (x > cx1) cx1 = x; if (y < cy0) cy0 = y; if (y > cy1) cy1 = y;
        if (st[k] === 1) { const i = (y0 + y) * w + x0 + x; cl.push(L[i]); ca.push(A[i]); cb.push(B[i]); }
        const tryN = (kk) => { if (!comp[kk] && st[kk] !== 2) { comp[kk] = 1; q.push(kk); } };
        if (x > 0) tryN(k - 1); if (x < bw - 1) tryN(k + 1); if (y > 0) tryN(k - bw); if (y < bh - 1) tryN(k + bw);
      }
      const whole = f >= 2;
      if (touches && !whole) continue;
      if (cnt < 60 || cnt < bw * bh * 0.004) continue;
      if (whole && cnt > bw * bh * 0.9) continue;
      const cw = cx1 - cx0 + 1, ch = cy1 - cy0 + 1;
      const sub = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) sub[y * cw + x] = comp[(cy0 + y) * bw + cx0 + x];
      const feat = maskFeatures(sub, cw, ch);
      if (!feat || !cl.length) continue;
      // Colour of the piece: trim the darkest fifth (outlines, shadow) then take medians.
      const idx = cl.map((v, i) => i).sort((p, q2) => cl[p] - cl[q2]).slice(Math.floor(cl.length * 0.2));
      const lab = [med(idx.map((i) => cl[i])), med(idx.map((i) => ca[i])), med(idx.map((i) => cb[i]))];
      return { x: x0 + cx0, y: y0 + cy0, w: cw, h: ch, mask: sub, lab, feat: feat.feat, size: feat.size, area: feat.area, touches };
    }
    return null;
  };

  // Second way to pick the piece, for a piece lying among others: take the
  // patch of even colour under the tap, exactly as the live search sees it.
  BS.selectPatch = function (data, w, h, tx, ty) {
    const sg = new Segmenter();
    const regs = sg.run(data, w, h, { minArea: 30, maxArea: w * h * 0.5, edge: 12 });
    let id = -1;
    const R = Math.max(2, Math.round(Math.min(w, h) * 0.012));
    for (let r = 0; r <= R && id < 0; r++) {
      for (let dy = -r; dy <= r && id < 0; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = tx + dx, y = ty + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        if (sg.label[y * w + x] >= 0) { id = sg.label[y * w + x]; break; }
      }
    }
    const g = regs.find((q) => q.id === id);
    if (!g) return null;
    const bw = g.x1 - g.x0 + 1, bh = g.y1 - g.y0 + 1, raw = new Uint8Array(bw * bh);
    const rmin = new Int32Array(bh).fill(1e9), rmax = new Int32Array(bh).fill(-1), cmin = new Int32Array(bw).fill(1e9), cmax = new Int32Array(bw).fill(-1);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (sg.label[(g.y0 + y) * w + g.x0 + x] === id) {
      raw[y * bw + x] = 1;
      if (x < rmin[y]) rmin[y] = x; if (x > rmax[y]) rmax[y] = x; if (y < cmin[x]) cmin[x] = y; if (y > cmax[x]) cmax[x] = y;
    }
    // Fill glare spots and stud shadows so the outline is solid.
    const mask = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = rmin[y]; x <= rmax[y]; x++) if (y >= cmin[x] && y <= cmax[x]) mask[y * bw + x] = 1;
    return { x: g.x0, y: g.y0, w: bw, h: bh, mask, lab: [g.L, g.a, g.b], feat: g.feat, size: g.size, area: g.area, touches: g.edge };
  };

  // --------------------------------------------------------------- scoring
  const SHAPE_SIGMA = [0.24, 0.16, 0.2, 0.13];
  // target: {lab:[L,a,b], views:[feat...], size:number|0}
  // The three parts of a match, each 0..1: colour, outline, size. Null when the colour is far off.
  BS.scoreParts = function (r, target, opt) {
    const dc = (target.listed ? colourDistListed : colourDist)(r.L, r.a, r.b, target.lab[0], target.lab[1], target.lab[2]);
    const sc = Math.exp(-0.5 * (dc / opt.colourTol) * (dc / opt.colourTol));
    if (sc < 0.05) return null;
    let ss = target.views.length ? 0 : 0.5;   // no outline to go on: neither for nor against
    for (const v of target.views) {
      let d = 0;
      for (let i = 0; i < 4; i++) { const e = (r.feat[i] - v[i]) / SHAPE_SIGMA[i]; d += e * e; }
      const s = Math.exp(-0.5 * d / 2);
      if (s > ss) ss = s;
    }
    let sz = 1;
    if (target.size > 0) { const e = Math.log(r.size / target.size) / opt.sizeTol; sz = Math.exp(-0.5 * e * e); }
    return { colour: sc, shape: ss, size: sz };
  };
  // v is the stud verdict (1 fits, -1 does not, 0 not seen); leave it out when studs are not in play.
  // With studs in play the outline counts for less: a booklet drawing and a real piece seen from
  // above have different outlines, while the stud count and the size in studs hold from any side.
  BS.combine = function (p, v) {
    if (!p) return 0;
    const plain = p.colour * (0.4 + 0.6 * p.shape) * p.size;
    return v === undefined ? plain : v > 0 ? p.colour * p.size * (0.85 + 0.15 * p.shape) : v < 0 ? plain * 0.25 : p.colour * p.size * (0.7 + 0.3 * p.shape);
  };
  BS.score = function (r, target, opt) { return BS.combine(BS.scoreParts(r, target, opt)); };

  // ------------------------------------------------------------------ studs
  // Finds the round bumps (studs) in a small grey picture. Every edge pixel
  // votes for the circle centres it could belong to, and remembers which
  // side of the centre it lies on; a centre counts when it is supported most
  // of the way round. Working by direction rather than by vote count keeps
  // clutter and straight edges from adding up to a circle.
  const ST = { n: 0, cap: 0 };
  const POP = new Uint8Array(65536);
  for (let i = 1; i < 65536; i++) POP[i] = POP[i >> 1] + (i & 1);
  BS.findStuds = function (g, w, h, rMin, rMax, mask, cover, pairs) {
    const n = w * h, none = { count: 0, r: 0, circles: [], all: [] };
    rMin = Math.max(2, Math.floor(rMin)); rMax = Math.max(rMin, Math.ceil(rMax));
    const nr = rMax - rMin + 1;
    if (w < 8 || h < 8) return none;
    if (ST.n < n) { ST.ux = new Float32Array(n); ST.uy = new Float32Array(n); ST.mg = new Float32Array(n); ST.n = n; }
    if (ST.cap < n * nr) { ST.acc = new Uint16Array(n * nr); ST.cap = n * nr; }
    const ux = ST.ux, uy = ST.uy, mg = ST.mg, acc = ST.acc;
    acc.fill(0, 0, n * nr); mg.fill(0, 0, n);
    let sum = 0, sum2 = 0, cnt = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = (g[i - w + 1] + 2 * g[i + 1] + g[i + w + 1]) - (g[i - w - 1] + 2 * g[i - 1] + g[i + w - 1]);
      const gy = (g[i + w - 1] + 2 * g[i + w] + g[i + w + 1]) - (g[i - w - 1] + 2 * g[i - w] + g[i - w + 1]);
      const m = Math.sqrt(gx * gx + gy * gy) / 8;
      mg[i] = m;
      if (m > 0) { ux[i] = gx / (8 * m); uy[i] = gy / (8 * m); }
      sum += m; sum2 += m * m; cnt++;
    }
    const mean = sum / cnt, thr = Math.max(3, mean + 0.3 * Math.sqrt(Math.max(0, sum2 / cnt - mean * mean)));
    for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
      const i = y * w + x, m = mg[i];
      if (m < thr) continue;
      const dx = ux[i], dy = uy[i];
      // Keep only the crest of each edge.
      const sx = dx > 0.38 ? 1 : dx < -0.38 ? -1 : 0, sy = dy > 0.38 ? 1 : dy < -0.38 ? -1 : 0;
      if (mg[i + sy * w + sx] > m || mg[i - sy * w - sx] >= m) continue;
      const sA = Math.floor((Math.atan2(-dy, -dx) + Math.PI) * 2.5464790894703255) & 15, bA = 1 << sA, bB = 1 << ((sA + 8) & 15);
      for (let ri = 0; ri < nr; ri++) {
        const r = rMin + ri, o = ri * n;
        let cx = Math.round(x + dx * r), cy = Math.round(y + dy * r);
        if (cx >= 0 && cy >= 0 && cx < w && cy < h) acc[o + cy * w + cx] |= bA;
        cx = Math.round(x - dx * r); cy = Math.round(y - dy * r);
        if (cx >= 0 && cy >= 0 && cx < w && cy < h) acc[o + cy * w + cx] |= bB;
      }
    }
    const peaks = [], minPc = Math.ceil((cover || 0.69) * 16), minPairs = pairs || 0;
    for (let ri = 0; ri < nr; ri++) {
      const r = rMin + ri, o = ri * n;
      for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
        const i = y * w + x, a = o + i;
        if (mask && !mask[i]) continue;
        const m = acc[a - w - 1] | acc[a - w] | acc[a - w + 1] | acc[a - 1] | acc[a] | acc[a + 1] | acc[a + w - 1] | acc[a + w] | acc[a + w + 1];
        const pc = POP[m];
        if (pc < minPc) continue;
        // A stud lit from one side shows as two arcs facing each other, so support has to come from opposite sides.
        if (POP[m & (m >> 8) & 255] < minPairs) continue;
        const conc = POP[acc[a]] * 2 + POP[acc[a - 1]] + POP[acc[a + 1]] + POP[acc[a - w]] + POP[acc[a + w]];
        peaks.push({ x, y, r, cover: pc / 16, s: pc + conc * 0.02 + r * 0.001 });
      }
    }
    if (!peaks.length) return none;
    peaks.sort((a, b) => b.s - a.s);
    const all = [];
    for (let k = 0; k < peaks.length && all.length < 80; k++) {
      const p = peaks[k];
      let clash = false;
      for (const q of all) { const dx = p.x - q.x, dy = p.y - q.y, lim = 1.5 * Math.max(p.r, q.r); if (dx * dx + dy * dy < lim * lim) { clash = true; break; } }
      if (!clash) all.push(p);
    }
    // Sharpen each radius to a fraction of a pixel from how well its neighbours in size are supported.
    const pcAt = (x, y, ri) => {
      const a = ri * n + y * w + x;
      return POP[acc[a - w - 1] | acc[a - w] | acc[a - w + 1] | acc[a - 1] | acc[a] | acc[a + 1] | acc[a + w - 1] | acc[a + w] | acc[a + w + 1]];
    };
    for (const p of all) {
      const ri = p.r - rMin, c = pcAt(p.x, p.y, ri) - 6, lo = ri > 0 ? Math.max(0, pcAt(p.x, p.y, ri - 1) - 6) : 0, hi = ri < nr - 1 ? Math.max(0, pcAt(p.x, p.y, ri + 1) - 6) : 0;
      if (c > 0) p.r += (hi - lo) / (c + lo + hi);
    }
    // Studs on one piece are all the same size: keep the best-supported size.
    let best = [], bw = 0;
    for (const a of all) {
      const grp = all.filter((q) => Math.abs(q.r - a.r) <= Math.max(1, a.r * 0.22));
      const ws = grp.reduce((t, q) => t + q.cover, 0);
      if (ws > bw) { bw = ws; best = grp; }
    }
    return { count: best.length, r: best.reduce((t, q) => t + q.r, 0) / best.length, circles: best, all };
  };
  // Studs on one region. rgba holds a close-up of the region at (ax, ay) in a
  // picture aw pixels wide; close-up pixel (x, y) is frame pixel (x0 + x / sc,
  // y0 + y / sc). Only centres on the region itself count.
  const SG = { g: new Float32Array(0), m: new Uint8Array(0) };
  BS.studsInCrop = function (rgba, aw, ax, ay, cw, ch, label, pw, id, x0, y0, sc, rMin, rMax, cover, pairs) {
    if (SG.g.length < cw * ch) { SG.g = new Float32Array(cw * ch); SG.m = new Uint8Array(cw * ch); }
    const g = SG.g, mask = SG.m;
    const bw = Math.ceil(cw / sc) + 1, bh = Math.ceil(ch / sc) + 1, ph = (label.length / pw) | 0;
    const rmin = new Int32Array(bh).fill(1e9), rmax = new Int32Array(bh).fill(-1), cmin = new Int32Array(bw).fill(1e9), cmax = new Int32Array(bw).fill(-1);
    for (let y = 0; y < bh && y0 + y < ph; y++) for (let x = 0; x < bw && x0 + x < pw; x++) if (label[(y0 + y) * pw + x0 + x] === id) {
      if (x < rmin[y]) rmin[y] = x; if (x > rmax[y]) rmax[y] = x; if (y < cmin[x]) cmin[x] = y; if (y > cmax[x]) cmax[x] = y;
    }
    for (let y = 0; y < ch; y++) {
      const py = Math.min(bh - 1, Math.floor(y / sc));
      for (let x = 0; x < cw; x++) {
        const px = Math.min(bw - 1, Math.floor(x / sc)), p = ((ay + y) * aw + ax + x) * 4;
        g[y * cw + x] = (2 * rgba[p] + 5 * rgba[p + 1] + rgba[p + 2]) / 8;
        mask[y * cw + x] = px >= rmin[py] && px <= rmax[py] && py >= cmin[px] && py <= cmax[px] ? 1 : 0;
      }
    }
    return BS.findStuds(g, cw, ch, rMin, rMax, mask, cover, pairs);
  };
  // Does the count fit a piece with N studs? 1 yes, -1 no (more than N were seen), 0 cannot tell:
  // seeing fewer proves little, because studs are easily hidden or washed out by glare.
  BS.studVerdict = function (c, N) { return N == null ? 0 : c > N ? -1 : c === N && N > 0 ? 1 : 0; };
  // How well a footprint of the given area suits a piece with N studs, 0..1, when a stud is found
  // with radius r (same units). Measured on real piles, studs sit about 2.85 found-radii apart, so
  // each stud stands for a cell of 8.1 r^2. Seen from above a piece covers one cell per stud; seen
  // at an angle its sides add to that, so too big is forgiven more than too small, and more still
  // once the studs on it have been counted and fit.
  BS.studFit = function (area, r, N, counted) {
    if (!(r > 0) || !(N > 0)) return 1;
    const d = Math.log(area / (8.1 * r * r) / ((counted ? 1.3 : 1.08) * N)), e = d / (counted || d > 0 ? 0.5 : 0.4);
    return Math.exp(-0.5 * e * e);
  };
  // Running guess of how big a stud looks, as a fraction of the frame width.
  function StudScale() { this.bins = new Float32Array(28); this.sums = new Float32Array(28); this.rho = 0; }
  StudScale.prototype.reset = function () { this.bins.fill(0); this.sums.fill(0); this.rho = 0; };
  StudScale.prototype.add = function (rf, wgt) {
    const b = Math.floor(Math.log(rf / 0.002) / Math.log(0.04 / 0.002) * 28);
    if (b < 0 || b >= 28) return;
    this.bins[b] += wgt; this.sums[b] += wgt * rf;
  };
  // Call once per sample taken: older evidence fades, then the best-supported size wins.
  StudScale.prototype.tick = function () {
    let best = 0, bi = -1, total = 0;
    for (let i = 0; i < 28; i++) {
      this.bins[i] *= 0.93; this.sums[i] *= 0.93; total += this.bins[i];
      const v = this.bins[i] + 0.5 * ((i > 0 ? this.bins[i - 1] : 0) + (i < 27 ? this.bins[i + 1] : 0));
      if (v > best) { best = v; bi = i; }
    }
    let w = 0, s = 0;
    for (let i = Math.max(0, bi - 1); i <= Math.min(27, bi + 1); i++) { w += this.bins[i]; s += this.sums[i]; }
    // Real studs are all one size, so they pile up in one place; chance circles are spread out.
    if (bi < 0 || w < 4 || w < 0.45 * total) { if (w < 1.5) this.rho = 0; return this.rho; }
    this.rho = s / w;
    return this.rho;
  };
  BS.StudScale = StudScale;

  // --------------------------------------------------------- camera motion
  // Follows how the view slides over the pile so positions can be kept in
  // pile coordinates while the phone moves. Translation only.
  function Motion() { this.key = null; this.ox = 0; this.oy = 0; this.kx = 0; this.ky = 0; this.ok = true; this.age = 0; }
  Motion.prototype.reset = function () { this.key = null; this.ox = this.oy = this.kx = this.ky = 0; };
  Motion.prototype.update = function (data, w, h) {
    const S = 4, cw = Math.floor(w / S), ch = Math.floor(h / S);
    const cur = new Float32Array(cw * ch);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      let s = 0;
      for (let k = 0; k < 4; k++) { const p = ((y * S + k) * w + x * S + ((k * 2 + 1) & 3)) * 4; s += data[p] + 2 * data[p + 1] + data[p + 2]; }
      cur[y * cw + x] = s / 16;
    }
    if (!this.key || this.cw !== cw || this.ch !== ch) { this.key = cur; this.cw = cw; this.ch = ch; this.kx = this.ox; this.ky = this.oy; this.age = 0; return; }
    const key = this.key, R = 12, BSZ = 16, W = 2 * R + 1;
    const nx = Math.min(6, Math.max(1, Math.floor((cw - 2 * R) / BSZ))), ny = Math.min(4, Math.max(1, Math.floor((ch - 2 * R) / BSZ)));
    const stepX = nx > 1 ? (cw - 2 * R - BSZ) / (nx - 1) : 0, stepY = ny > 1 ? (ch - 2 * R - BSZ) / (ny - 1) : 0;
    const vx = [], vy = [];
    const sad = this.sad || (this.sad = new Float32Array(W * W));
    for (let by = 0; by < ny; by++) for (let bx = 0; bx < nx; bx++) {
      const x0 = R + Math.round(bx * stepX), y0 = R + Math.round(by * stepY);
      let mean = 0, varr = 0;
      for (let y = 0; y < BSZ; y += 2) for (let x = 0; x < BSZ; x += 2) mean += cur[(y0 + y) * cw + x0 + x];
      mean /= 64;
      for (let y = 0; y < BSZ; y += 2) for (let x = 0; x < BSZ; x += 2) { const d = cur[(y0 + y) * cw + x0 + x] - mean; varr += d * d; }
      if (varr / 64 < 20) continue;
      sad.fill(-1);
      const cost = (dx, dy) => {
        const k = (dy + R) * W + dx + R;
        if (sad[k] >= 0) return sad[k];
        let s = 0;
        for (let y = 0; y < BSZ; y += 2) {
          const oc = (y0 + y) * cw + x0, ok = (y0 + y + dy) * cw + x0 + dx;
          for (let x = 0; x < BSZ; x += 2) { const d = cur[oc + x] - key[ok + x]; s += d < 0 ? -d : d; }
        }
        return (sad[k] = s);
      };
      // Coarse grid first, then refine around the best cell.
      let best = 1e18, bdx = 0, bdy = 0, sum = 0, cnt = 0;
      for (let dy = -R; dy <= R; dy += 3) for (let dx = -R; dx <= R; dx += 3) {
        const s = cost(dx, dy); sum += s; cnt++;
        if (s < best) { best = s; bdx = dx; bdy = dy; }
      }
      for (let pass = 0; pass < 2; pass++) {
        const cx0 = bdx, cy0 = bdy, rr = pass === 0 ? 2 : 1;
        for (let dy = Math.max(-R, cy0 - rr); dy <= Math.min(R, cy0 + rr); dy++) for (let dx = Math.max(-R, cx0 - rr); dx <= Math.min(R, cx0 + rr); dx++) {
          const s = cost(dx, dy);
          if (s < best) { best = s; bdx = dx; bdy = dy; }
        }
      }
      if (best > 0.55 * sum / cnt) continue; // no clear winner
      let fx = bdx, fy = bdy;
      if (bdx > -R && bdx < R) { const l = cost(bdx - 1, bdy), r = cost(bdx + 1, bdy), den = l - 2 * best + r; if (den > 1e-6) fx += 0.5 * (l - r) / den; }
      if (bdy > -R && bdy < R) { const u = cost(bdx, bdy - 1), d = cost(bdx, bdy + 1), den = u - 2 * best + d; if (den > 1e-6) fy += 0.5 * (u - d) / den; }
      vx.push(fx); vy.push(fy);
    }
    const medn = (a) => { const s = a.slice().sort((p, q) => p - q); return s[s.length >> 1]; };
    let good = false;
    if (vx.length >= 3) {
      const mx = medn(vx), my = medn(vy);
      let inl = 0;
      for (let i = 0; i < vx.length; i++) if (Math.abs(vx[i] - mx) <= 1.5 && Math.abs(vy[i] - my) <= 1.5) inl++;
      if (inl >= Math.max(3, vx.length * 0.4)) {
        good = true;
        this.ox = this.kx + mx * S; this.oy = this.ky + my * S;
        this.age++;
        if (Math.abs(mx) > R * 0.5 || Math.abs(my) > R * 0.5 || this.age > 12) { this.key = cur; this.kx = this.ox; this.ky = this.oy; this.age = 0; }
      }
    }
    this.ok = good;
    if (!good) { this.key = cur; this.kx = this.ox; this.ky = this.oy; this.age = 0; }
  };
  BS.Motion = Motion;

  // -------------------------------------------------------------- catalogue
  // Everything seen, in pile coordinates, with when it was last seen.
  function Catalogue() { this.items = []; this.nextId = 1; this.max = 2500; }
  Catalogue.prototype.clear = function () { this.items = []; };
  // regs: this frame's regions. ox, oy: camera offset. Returns newly confirmed items.
  Catalogue.prototype.update = function (regs, ox, oy, w, h, now, usePositions) {
    const CELL = 24, grid = new Map();
    const key = (x, y) => ((Math.floor(x / CELL) + 20000) * 40000) + Math.floor(y / CELL) + 20000;
    for (const it of this.items) {
      it.now = false;
      const k = key(it.x, it.y);
      let c = grid.get(k); if (!c) grid.set(k, c = []);
      c.push(it);
    }
    const fresh = [];
    for (const r of regs) {
      if (r.edge) { r.item = null; continue; }
      const mx = r.cx + ox, my = r.cy + oy;
      const rad = Math.max(7, r.size * 0.6);
      let best = null, bd = 1e9;
      const gx0 = Math.floor((mx - rad) / CELL), gx1 = Math.floor((mx + rad) / CELL), gy0 = Math.floor((my - rad) / CELL), gy1 = Math.floor((my + rad) / CELL);
      for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) {
        const c = grid.get((gx + 20000) * 40000 + gy + 20000);
        if (!c) continue;
        for (const it of c) {
          if (it.now) continue;
          const d = Math.hypot(it.x - mx, it.y - my);
          if (d > rad || d >= bd) continue;
          const ratio = r.size / it.size;
          if (ratio < 0.6 || ratio > 1.67) continue;
          if (colourDist(r.L, r.a, r.b, it.L, it.a, it.b) > 14) continue;
          best = it; bd = d;
        }
      }
      if (best) {
        const k = 0.35;
        best.x += (mx - best.x) * k; best.y += (my - best.y) * k;
        best.L += (r.L - best.L) * k; best.a += (r.a - best.a) * k; best.b += (r.b - best.b) * k;
        best.size += (r.size - best.size) * k;
        for (let i = 0; i < 4; i++) best.feat[i] += (r.feat[i] - best.feat[i]) * k;
        best.last = now; best.hits++; best.now = true; best.miss = 0; best.reg = r;
        r.item = best;
        if (best.hits === 3) { best.pal = BS.nearestPalette(best.L, best.a, best.b); fresh.push(best); }
      } else {
        const it = { id: this.nextId++, x: mx, y: my, L: r.L, a: r.a, b: r.b, size: r.size, feat: r.feat.slice(), first: now, last: now, hits: 1, now: true, miss: 0, pal: -1, reg: r, score: 0 };
        this.items.push(it);
        r.item = it;
      }
    }
    // Forget: never-confirmed blips, and confirmed items whose spot has been in
    // clear view without them for a while (they were moved or buried long ago).
    const keep = [];
    for (const it of this.items) {
      if (!it.now) {
        it.reg = null;
        if (it.hits < 3) { if (now - it.last > 1200) continue; }
        else {
          const vx = it.x - ox, vy = it.y - oy;
          if (usePositions && vx > 8 && vy > 8 && vx < w - 8 && vy < h - 8) it.miss += now - (it.tick || now);
          if (it.miss > 90000 || now - it.last > 900000) continue;
        }
      }
      it.tick = now;
      keep.push(it);
    }
    if (keep.length > this.max) { keep.sort((p, q) => q.last - p.last); keep.length = this.max; }
    this.items = keep;
    return fresh;
  };
  BS.Catalogue = Catalogue;

  // ------------------------------------------------------- real piece shapes
  // Directions a piece is looked at from when its shape data is made (tools/build-data.js)
  // and when it is matched here. Each is a unit vector from the piece towards the camera, in
  // the piece's own axes (y points down, one stud is 20 units). The first is straight down on
  // the studs. Looking from the opposite side gives the mirror outline, so only half the
  // sphere is listed; front and back differ only in how many studs show.
  BS.viewDirs = function () {
    const out = [[0, -1, 0], [1, 0, 0], [0, 0, 1]], n = 45, ga = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < n; i++) { const c = (i + 0.5) / n, s = Math.sqrt(1 - c * c), a = i * ga; out.push([s * Math.cos(a), -c, s * Math.sin(a)]); }
    return out;
  };
  BS.PITCH = 2.85;   // stud spacing, in found bump radii
  BS.NVIEW = 48; BS.VIEW_BYTES = 7; BS.SHAPE_BYTES = 1 + 48 * 7 + 5;
  // The three-quarter view that instruction booklets draw pieces from (also used for the thumbnails).
  BS.BOOK_DIR = (function () { const v = [0.62, -0.5, -0.6], l = Math.hypot(v[0], v[1], v[2]); return v.map((x) => x / l); })();
  // Lengths are stored in studs, one byte, about 3% per step.
  BS.packLen = function (x) { return Math.max(0, Math.min(255, Math.round(24 * Math.log2(Math.max(1e-6, x) / 0.2)))); };
  BS.unpackLen = function (q) { return 0.2 * Math.pow(2, q / 24); };
  // One shape's stored record -> its 48 views, each with its size in studs, outline features
  // and the studs that show from the front and from the back.
  BS.decodeShape = function (bytes, off) {
    const views = [];
    let maxA = 0;
    for (let v = 0; v < BS.NVIEW; v++) {
      const o = off + 1 + v * 7, long = BS.unpackLen(bytes[o]), short = Math.min(long, BS.unpackLen(bytes[o + 1]));
      const feat = [short / long, bytes[o + 2] / 255, bytes[o + 3] / 255, bytes[o + 4] / 255], area = long * short * feat[2];
      if (area > maxA) maxA = area;
      views.push({ long, short, feat, nf: bytes[o + 5], nb: bytes[o + 6], area, w: 1 });
    }
    // Loose pieces mostly lie showing a big face, so the broad views are a little more likely.
    for (const v of views) v.w = Math.pow(v.area / maxA, 0.5);
    const o = off + 1 + BS.NVIEW * 7, bl = BS.unpackLen(bytes[o]), bs = Math.min(bl, BS.unpackLen(bytes[o + 1]));
    return { studs: bytes[off], views, book: [bs / bl, bytes[o + 2] / 255, bytes[o + 3] / 255, bytes[o + 4] / 255] };
  };
  // How well a patch fits a known piece seen from its best-fitting side.
  //   long, short: the patch's bounding rectangle in pixels; feat: its outline features
  //   pitch: pixels per stud in this picture, or 0 when that is not known yet
  //   count: studs counted on the patch, or undefined when nobody looked
  // Returns size and shape (each 0..1) for the best side, n = studs that side should show,
  // v = what the stud count says (1 fits, -1 too many, 0 nothing), part = how well the patch
  // would fit as a piece that is partly hidden (0 when it would not), big = that hidden-piece
  // reading rests on a good share of a sizeable piece, and loose = the size score to use once
  // the stud count has confirmed the piece.
  // A patch in a pile is rarely cut out cleanly: it tends to take a rim of shadow or a sliver of
  // a neighbour with it, so it measures a little big (GROW) and never exactly.
  const DIM_SIGMA = 0.24, DIM_LOOSE = 0.42, GROW = 1.08;
  BS.matchShape = function (long, short, feat, model, pitch, count) {
    const L = pitch > 0 ? long / pitch : 0, Sh = pitch > 0 ? short / pitch : 0;
    let best = -1, bv = null, bsz = 0, bsh = 0, part = 0, big = false, loose = pitch > 0 ? 0 : 1;
    const tot = new Float32Array(BS.NVIEW);
    for (let k = 0; k < model.views.length; k++) {
      const v = model.views[k];
      let d = 0, sz = 1;
      for (let i = pitch > 0 ? 1 : 0; i < 4; i++) { const e = (feat[i] - v.feat[i]) / SHAPE_SIGMA[i]; d += e * e; }
      const sh = Math.exp(-0.5 * d / 2);
      if (pitch > 0) {
        const dl = Math.log(L / (v.long * GROW)), ds = Math.log(Sh / (v.short * GROW));
        sz = Math.exp(-0.5 * (dl * dl + ds * ds) / (DIM_SIGMA * DIM_SIGMA));
        if (v.nf || v.nb) { const lz = Math.exp(-0.5 * (dl * dl + ds * ds) / (DIM_LOOSE * DIM_LOOSE)) * (0.55 + 0.45 * v.w); if (lz > loose) loose = lz; }
        // Half hidden: no bigger than this side of the piece, one edge the full length, a fair share showing.
        if (L <= v.long * 1.12 && Sh <= v.short * 1.12) {
          const share = (L * Sh) / (v.long * v.short), edge = Math.min(Math.abs(dl), Math.abs(ds), Math.abs(Math.log(L / v.short)));
          if (share >= 0.3 && edge < 0.16) {
            const p = v.w * Math.min(1, share / 0.7) * Math.exp(-0.5 * (edge / 0.1) * (edge / 0.1));
            // Over half of a sizeable piece on show is evidence in its own right.
            if (p > part) { part = p; big = share >= 0.55 && L * Sh >= 3; }
          }
        }
      }
      // A narrow side of the piece is a less likely thing to be looking at, and tells less.
      const szw = sz * (0.55 + 0.45 * v.w), t = szw * (0.45 + 0.55 * sh);
      tot[k] = t;
      if (t > best) { best = t; bv = v; bsz = szw; bsh = sh; }
    }
    let n = Math.max(bv.nf, bv.nb), verdict = 0;
    if (count !== undefined) {
      // Any side that fits nearly as well as the best one may be the side on show.
      let most = 0, hit = false;
      for (let k = 0; k < model.views.length; k++) {
        if (tot[k] < best * 0.5) continue;
        const v = model.views[k];
        if (v.nf > most) most = v.nf; if (v.nb > most) most = v.nb;
        if (count > 0 && (count === v.nf || count === v.nb)) hit = true;
      }
      verdict = hit ? 1 : count > most ? -1 : 0;
      if (hit) n = count;
    }
    return { size: bsz, shape: bsh, n, v: verdict, part, big, loose };
  };

  // Which of the 256 parts-list files a set is in.
  BS.shard = function (setNum) {
    let h = 2166136261;
    for (let i = 0; i < setNum.length; i++) { h ^= setNum.charCodeAt(i); h = Math.imul(h, 16777619); }
    return ((h >>> 0) & 255).toString(16).padStart(2, '0');
  };

  root.BS = BS;
  if (typeof module !== 'undefined') module.exports = BS;
})(typeof window !== 'undefined' ? window : globalThis);
