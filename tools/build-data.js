#!/usr/bin/env node
/* Builds the files in data/ that let Brick Spotter know real pieces.

   Inputs (downloaded separately, not kept in this repository):
     RB = folder with the Rebrickable CSV dumps (sets, inventories, inventory_parts,
          inventory_minifigs, parts, colors, part_relationships; .csv.gz)
     LD = an LDraw parts library folder (the one holding parts/ and p/)

   Steps:
     node tools/build-data.js catalog RB LD OUT   parts lists, part names, which shape each part uses
     node tools/build-data.js shapes  LD OUT k n  slice k of n: outlines from 48 sides + a thumbnail per shape
     node tools/build-data.js merge   OUT n       joins the slices into views.bin and shapes.txt

   All 3D work happens here, once. The app only reads the small tables this writes. */
'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const BS = require('../src/core.js');

// ------------------------------------------------------------------- csv
function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (c !== '\r') f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const readGz = (dir, name) => zlib.gunzipSync(fs.readFileSync(path.join(dir, name + '.csv.gz'))).toString('utf8');
const clean = (s) => s.replace(/[|\n]/g, '/').trim();

// --------------------------------------------------------------- catalog
function catalog(RB, LD, OUT) {
  fs.mkdirSync(path.join(OUT, 'inv'), { recursive: true });
  // colours
  const colours = {};
  for (const r of parseCSV(readGz(RB, 'colors')).slice(1)) if (r.length > 3) colours[r[0]] = [r[1], r[2].toUpperCase(), r[3][0] === 'T' || r[3][0] === 't' ? 1 : 0];
  fs.writeFileSync(path.join(OUT, 'colors.json'), JSON.stringify(colours));
  // newest list of each set and each minifigure
  const latest = new Map();
  for (const r of parseCSV(readGz(RB, 'inventories')).slice(1)) {
    if (r.length < 3) continue;
    const cur = latest.get(r[2]);
    if (!cur || +r[1] > cur.v) latest.set(r[2], { v: +r[1], id: r[0] });
  }
  const invOwner = new Map();
  for (const [num, o] of latest) invOwner.set(o.id, num);
  const lists = new Map();   // set or fig number -> Map('part:colour' -> qty)
  const txt = readGz(RB, 'inventory_parts');
  let pos = txt.indexOf('\n') + 1, rows = 0;
  while (pos < txt.length) {
    let e = txt.indexOf('\n', pos); if (e < 0) e = txt.length;
    const c1 = txt.indexOf(',', pos), c2 = txt.indexOf(',', c1 + 1), c3 = txt.indexOf(',', c2 + 1), c4 = txt.indexOf(',', c3 + 1), c5 = txt.indexOf(',', c4 + 1);
    const owner = invOwner.get(txt.slice(pos, c1));
    if (owner !== undefined && txt[c4 + 1] !== 'T' && txt[c4 + 1] !== 't') {
      let m = lists.get(owner); if (!m) lists.set(owner, m = new Map());
      const key = txt.slice(c1 + 1, c2) + ':' + txt.slice(c2 + 1, c3);
      m.set(key, (m.get(key) || 0) + Number(txt.slice(c3 + 1, c4)));
      rows++;
    }
    pos = e + 1; void c5;
  }
  // minifigures bring their own parts
  const figs = new Map();
  for (const r of parseCSV(readGz(RB, 'inventory_minifigs')).slice(1)) {
    const owner = invOwner.get(r[0]);
    if (owner === undefined || r.length < 3) continue;
    if (!figs.has(owner)) figs.set(owner, []);
    figs.get(owner).push([r[1], +r[2]]);
  }
  for (const [setNum, fl] of figs) {
    let m = lists.get(setNum); if (!m) lists.set(setNum, m = new Map());
    for (const [fig, q] of fl) { const fm = lists.get(fig); if (fm) for (const [k, n] of fm) m.set(k, (m.get(k) || 0) + n * q); }
  }
  // sets and their lists
  const used = new Set(), shards = new Map(), setLines = [];
  let nSets = 0;
  for (const r of parseCSV(readGz(RB, 'sets')).slice(1)) {
    const m = lists.get(r[0]);
    if (!m || !m.size) continue;
    let total = 0; const items = [];
    for (const [k, q] of m) { total += q; items.push(k + ':' + q); used.add(k.slice(0, k.indexOf(':'))); }
    setLines.push(r[0] + '|' + clean(r[1]) + '|' + r[2] + '|' + total);
    const sh = BS.shard(r[0]);
    if (!shards.has(sh)) shards.set(sh, []);
    shards.get(sh).push(r[0] + '|' + items.join(','));
    nSets++;
  }
  fs.writeFileSync(path.join(OUT, 'sets.txt'), setLines.join('\n') + '\n');
  for (const [sh, lines] of shards) fs.writeFileSync(path.join(OUT, 'inv', sh + '.txt'), lines.join('\n') + '\n');
  // which shape file each part uses
  const files = new Set(fs.readdirSync(path.join(LD, 'parts')).filter((f) => f.endsWith('.dat')).map((f) => f.slice(0, -4).toLowerCase()));
  const moved = new Map();
  function settle(name) {   // follow "~Moved to" notes to the current file
    for (let hop = 0; hop < 5; hop++) {
      if (moved.has(name)) { const to = moved.get(name); if (!to) return name; name = to; continue; }
      const fd = fs.openSync(path.join(LD, 'parts', name + '.dat'), 'r'), buf = Buffer.alloc(160);
      fs.readSync(fd, buf, 0, 160, 0); fs.closeSync(fd);
      const m = /^0\s+~Moved to\s+(\S+)/i.exec(buf.toString('latin1'));
      const to = m && files.has(m[1].toLowerCase()) ? m[1].toLowerCase() : null;
      moved.set(name, to);
      if (!to) return name;
      name = to;
    }
    return name;
  }
  const up = new Map(), side = new Map();
  const link = (m, a, b) => { if (!m.has(a)) m.set(a, []); m.get(a).push(b); };
  for (const r of parseCSV(readGz(RB, 'part_relationships')).slice(1)) {
    if (r[0] === 'P' || r[0] === 'T') link(up, r[1], r[2]);
    else if (r[0] === 'M' || r[0] === 'A') { link(side, r[1], r[2]); link(side, r[2], r[1]); }
  }
  const guesses = (p) => {
    const out = [];
    const m = /^(\d+[a-z]?)(?:pr|pat|pb|px|ps|p)[0-9a-z]+$/.exec(p) || /^(\d+[a-z]?)c\d+$/.exec(p);
    const bases = m ? [m[1]] : [];
    bases.push(p);
    const lead = /^(\d{3,6})[a-z]/.exec(p);   // last resort: the plain mould a longer number starts with
    if (lead) bases.push(lead[1]);
    for (const b of bases) {
      if (b !== p) out.push(b);
      if (/^\d+[a-z]$/.test(b)) out.push(b.slice(0, -1));
      if (/^\d+$/.test(b)) for (const l of 'abcd') out.push(b + l);
    }
    return out;
  };
  function shapeOf(part) {
    const p0 = part.toLowerCase();
    if (files.has(p0)) return settle(p0);
    const seen = new Set([part]); let layer = [part];
    for (let depth = 0; depth < 3 && layer.length; depth++) {
      const next = [];
      for (const p of layer) for (const q of (up.get(p) || []).concat(side.get(p) || [])) {
        if (seen.has(q)) continue; seen.add(q);
        if (files.has(q.toLowerCase())) return settle(q.toLowerCase());
        next.push(q);
      }
      layer = next;
    }
    for (const q of seen) for (const g of guesses(q.toLowerCase())) if (files.has(g)) return settle(g);
    return '';
  }
  const names = new Map();
  for (const r of parseCSV(readGz(RB, 'parts')).slice(1)) names.set(r[0], r[1]);
  const need = new Set(), partLines = [];
  let withShape = 0;
  for (const p of [...used].sort()) {
    if (/[|:,]/.test(p)) throw new Error('odd part number ' + p);
    const s = shapeOf(p);
    if (s) { need.add(s); withShape++; }
    partLines.push(p + '|' + clean(names.get(p) || '') + '|' + s);
  }
  fs.writeFileSync(path.join(OUT, 'parts.txt'), partLines.join('\n') + '\n');
  fs.writeFileSync(path.join(OUT, 'shapes-needed.txt'), [...need].sort().join('\n') + '\n');
  console.log(JSON.stringify({ sets: nSets, rows, parts: used.size, withShape, shapes: need.size }));
}

// ------------------------------------------------------------- 3D shapes
const TOP_STUDS = new Set(['stud', 'studa', 'stud2', 'stud2a', 'studp01', 'studel', 'stud6', 'stud6a', 'stud9', 'stud10', 'stud13', 'stud15', 'stud17', 'stud17a', 'stud26', 'stud2hr']);
function Loader(LD) {
  const prims = new Map();
  let local = new Map(), missing = 0;
  function read(ref) {
    const c = prims.get(ref) || local.get(ref);
    if (c !== undefined) return c;
    let file = null, prim = false;
    for (const [dir, isPrim] of [['parts', false], ['p', true]]) { const f = path.join(LD, dir, ref); if (fs.existsSync(f)) { file = f; prim = isPrim; break; } }
    let rec = null;
    if (file) {
      rec = { tri: [], lin: [], refs: [] };
      for (const line of fs.readFileSync(file, 'latin1').split('\n')) {
        const t = line.trim(), k = t.charCodeAt(0);
        if (k < 49 || k > 52 || t.charCodeAt(1) > 32) continue;
        const a = t.split(/\s+/);
        if (k === 49) { if (a.length >= 15) rec.refs.push({ m: a.slice(2, 14).map(Number), name: a.slice(14).join(' ').toLowerCase().replace(/\\/g, '/') }); }
        else if (k === 50) { for (let i = 2; i < 8; i++) rec.lin.push(+a[i]); }
        else if (k === 51) { for (let i = 2; i < 11; i++) rec.tri.push(+a[i]); }
        else { const v = a.slice(2, 14).map(Number); rec.tri.push(v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8], v[0], v[1], v[2], v[6], v[7], v[8], v[9], v[10], v[11]); }
      }
    } else missing++;
    (prim ? prims : local).set(ref, rec);
    return rec;
  }
  // m = [x y z a b c d e f g h i]: world = A * p + t
  function emit(ref, m, out, depth) {
    const rec = read(ref);
    if (!rec || depth > 12) return;
    const [tx, ty, tz, a, b, c, d, e, f, g, h, i] = m;
    const T = rec.tri, L = rec.lin;
    for (let k = 0; k < T.length; k += 3) { const x = T[k], y = T[k + 1], z = T[k + 2]; out.tri.push(a * x + b * y + c * z + tx, d * x + e * y + f * z + ty, g * x + h * y + i * z + tz); }
    for (let k = 0; k < L.length; k += 3) { const x = L[k], y = L[k + 1], z = L[k + 2]; out.lin.push(a * x + b * y + c * z + tx, d * x + e * y + f * z + ty, g * x + h * y + i * z + tz); }
    for (const r of rec.refs) {
      const n = r.m, w = [
        a * n[0] + b * n[1] + c * n[2] + tx, d * n[0] + e * n[1] + f * n[2] + ty, g * n[0] + h * n[1] + i * n[2] + tz,
        a * n[3] + b * n[6] + c * n[9], a * n[4] + b * n[7] + c * n[10], a * n[5] + b * n[8] + c * n[11],
        d * n[3] + e * n[6] + f * n[9], d * n[4] + e * n[7] + f * n[10], d * n[5] + e * n[8] + f * n[11],
        g * n[3] + h * n[6] + i * n[9], g * n[4] + h * n[7] + i * n[10], g * n[5] + h * n[8] + i * n[11]];
      const base = r.name.slice(r.name.lastIndexOf('/') + 1).replace(/\.dat$/, '');
      if (TOP_STUDS.has(base)) {
        // top centre of the stud and the way it points; only normal-size studs count
        const ax = -w[4], ay = -w[7], az = -w[10], al = Math.hypot(ax, ay, az), rl = Math.hypot(w[3], w[6], w[9]);
        if (al > 0.85 && al < 1.15 && rl > 0.85 && rl < 1.15) out.studs.push(w[0] + 4 * ax, w[1] + 4 * ay, w[2] + 4 * az, ax / al, ay / al, az / al);
      }
      emit(r.name, w, out, depth + 1);
    }
  }
  return {
    load(name) {
      local = new Map(); missing = 0;
      const out = { tri: [], lin: [], studs: [] };
      emit(name + '.dat', [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], out, 0);
      return { tri: Float64Array.from(out.tri), lin: Float64Array.from(out.lin), studs: out.studs, missing };
    },
  };
}
function basis(d) {
  // u to the right, v down the picture, with the piece's "up" (-y) towards the top where that means anything
  let ux = -d[2], uy = 0, uz = d[0], l = Math.hypot(ux, uz);
  if (l < 1e-6) { ux = 1; uz = 0; l = 1; }
  ux /= l; uz /= l;
  const vx = d[1] * uz - d[2] * uy, vy = d[2] * ux - d[0] * uz, vz = d[0] * uy - d[1] * ux;
  return vy >= 0 ? [ux, uy, uz, vx, vy, vz] : [-ux, -uy, -uz, -vx, -vy, -vz];
}
// Draw the triangles into depth buffers. zmax is what a camera at +d sees, zmin what one at -d sees.
function raster(P, n, W, H, zmax, zmin, shade, shadeBuf) {
  for (let t = 0; t < n; t++) {
    const o = t * 9, x0 = P[o], y0 = P[o + 1], z0 = P[o + 2], x1 = P[o + 3], y1 = P[o + 4], z1 = P[o + 5], x2 = P[o + 6], y2 = P[o + 7], z2 = P[o + 8];
    let xa = Math.floor(Math.min(x0, x1, x2)), xb = Math.ceil(Math.max(x0, x1, x2)), ya = Math.floor(Math.min(y0, y1, y2)), yb = Math.ceil(Math.max(y0, y1, y2));
    if (xa < 0) xa = 0; if (ya < 0) ya = 0; if (xb > W - 1) xb = W - 1; if (yb > H - 1) yb = H - 1;
    const den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(den) < 1e-9) continue;
    const inv = 1 / den, s = shade ? shade[t] : 0;
    for (let y = ya; y <= yb; y++) {
      const py = y + 0.5;
      for (let x = xa; x <= xb; x++) {
        const px = x + 0.5;
        const l0 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) * inv, l1 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) * inv, l2 = 1 - l0 - l1;
        if (l0 < -1e-4 || l1 < -1e-4 || l2 < -1e-4) continue;
        const z = l0 * z0 + l1 * z1 + l2 * z2, i = y * W + x;
        if (z > zmax[i]) { zmax[i] = z; if (shadeBuf) shadeBuf[i] = s; }
        if (zmin && z < zmin[i]) zmin[i] = z;
      }
    }
  }
}
const G = 128, DIRS = BS.viewDirs();
const gz = new Float32Array(G * G), gzm = new Float32Array(G * G), gmask = new Uint8Array(G * G);
function project(mesh, d, size, cap) {
  const [ux, uy, uz, vx, vy, vz] = basis(d), T = mesh.tri, n = T.length / 3;
  const P = new Float64Array(T.length);
  let x0 = 1e18, x1 = -1e18, y0 = 1e18, y1 = -1e18;
  for (let k = 0; k < n; k++) {
    const x = T[k * 3], y = T[k * 3 + 1], z = T[k * 3 + 2];
    const px = x * ux + y * uy + z * uz, py = x * vx + y * vy + z * vz;
    P[k * 3] = px; P[k * 3 + 1] = py; P[k * 3 + 2] = x * d[0] + y * d[1] + z * d[2];
    if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
  }
  const sc = Math.min(cap || 1e9, (size - 8) / Math.max(1e-6, x1 - x0, y1 - y0));
  const ox = size / 2 - sc * (x0 + x1) / 2, oy = size / 2 - sc * (y0 + y1) / 2;
  for (let k = 0; k < n; k++) { P[k * 3] = P[k * 3] * sc + ox; P[k * 3 + 1] = P[k * 3 + 1] * sc + oy; }
  return { P, n: n / 3, sc, ox, oy, b: [ux, uy, uz, vx, vy, vz] };
}
function viewOf(mesh, d) {
  const pr = project(mesh, d, G);
  gz.fill(-1e18); gzm.fill(1e18);
  raster(pr.P, pr.n, G, G, gz, gzm, null, null);
  for (let i = 0; i < G * G; i++) gmask[i] = gz[i] > -1e17 ? 1 : 0;
  const f = BS.maskFeatures(gmask, G, G);
  if (!f) return null;
  let nf = 0, nb = 0;
  const S = mesh.studs, eps = 2 + 2 / pr.sc, b = pr.b;
  for (let k = 0; k < S.length; k += 6) {
    const a = S[k + 3] * d[0] + S[k + 4] * d[1] + S[k + 5] * d[2];
    if (Math.abs(a) < 0.5) continue;
    const x = Math.floor((S[k] * b[0] + S[k + 1] * b[1] + S[k + 2] * b[2]) * pr.sc + pr.ox), y = Math.floor((S[k] * b[3] + S[k + 1] * b[4] + S[k + 2] * b[5]) * pr.sc + pr.oy);
    if (x < 0 || y < 0 || x >= G || y >= G) continue;
    const z = S[k] * d[0] + S[k + 1] * d[1] + S[k + 2] * d[2], i = y * G + x;
    if (a > 0) { if (gz[i] <= z + eps) nf++; } else if (gzm[i] >= z - eps) nb++;
  }
  const u = 1 / pr.sc / 20;
  return [BS.packLen(f.long * u), BS.packLen(f.short * u), Math.round(f.feat[1] * 255), Math.round(f.feat[2] * 255), Math.round(f.feat[3] * 255), Math.min(255, nf), Math.min(255, nb)];
}

// ----------------------------------------------------------- thumbnails
const TH = 80, SS = 4, TS = TH * SS;
const tz = new Float32Array(TS * TS), tsh = new Float32Array(TS * TS), tline = new Uint8Array(TS * TS);
function thumbnail(mesh) {
  const d = BS.BOOK_DIR, pr = project(mesh, d, TS, SS * 26 / 20), P = pr.P, T = mesh.tri, b = pr.b;
  // light from above, a little to the left and from the camera
  let lx = d[0] * 0.45 - b[0] * 0.35, ly = -0.8 + d[1] * 0.45 - b[1] * 0.35, lz = d[2] * 0.45 - b[2] * 0.35;
  { const l = Math.hypot(lx, ly, lz); lx /= l; ly /= l; lz /= l; }
  const shade = new Float32Array(pr.n);
  for (let t = 0; t < pr.n; t++) {
    const o = t * 9, ax = T[o + 3] - T[o], ay = T[o + 4] - T[o + 1], az = T[o + 5] - T[o + 2], bx = T[o + 6] - T[o], by = T[o + 7] - T[o + 1], bz = T[o + 8] - T[o + 2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    if (nx * d[0] + ny * d[1] + nz * d[2] < 0) { nx = -nx; ny = -ny; nz = -nz; }
    shade[t] = 0.56 + 0.44 * Math.max(0, nx * lx + ny * ly + nz * lz);
  }
  tz.fill(-1e18); tsh.fill(0); tline.fill(0);
  raster(P, pr.n, TS, TS, tz, null, shade, tsh);
  // the part's own edge lines, where they are not hidden
  const L = mesh.lin, eps = 1.2 + 1.5 / pr.sc;
  for (let k = 0; k < L.length; k += 6) {
    const xa = (L[k] * b[0] + L[k + 1] * b[1] + L[k + 2] * b[2]) * pr.sc + pr.ox, ya = (L[k] * b[3] + L[k + 1] * b[4] + L[k + 2] * b[5]) * pr.sc + pr.oy, za = L[k] * d[0] + L[k + 1] * d[1] + L[k + 2] * d[2];
    const xb = (L[k + 3] * b[0] + L[k + 4] * b[1] + L[k + 5] * b[2]) * pr.sc + pr.ox, yb = (L[k + 3] * b[3] + L[k + 4] * b[4] + L[k + 5] * b[5]) * pr.sc + pr.oy, zb = L[k + 3] * d[0] + L[k + 4] * d[1] + L[k + 5] * d[2];
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(xb - xa), Math.abs(yb - ya)) * 1.5));
    for (let s = 0; s <= steps; s++) {
      const f = s / steps, x = Math.floor(xa + (xb - xa) * f), y = Math.floor(ya + (yb - ya) * f), z = za + (zb - za) * f;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= TS || Y >= TS) continue;
        const i = Y * TS + X;
        if (tz[i] <= z + eps) tline[i] = 1;
      }
    }
  }
  // outline round the whole piece
  for (let y = 1; y < TS - 1; y++) for (let x = 1; x < TS - 1; x++) {
    const i = y * TS + x;
    if (tz[i] > -1e17 && (tz[i - 1] < -1e17 || tz[i + 1] < -1e17 || tz[i - TS] < -1e17 || tz[i + TS] < -1e17 || tz[i - 2] < -1e17 || tz[i + 2] < -1e17 || tz[i - 2 * TS] < -1e17 || tz[i + 2 * TS] < -1e17)) tline[i] = 1;
  }
  const out = Buffer.alloc(TH * (1 + TH * 2));
  for (let y = 0; y < TH; y++) {
    const row = y * (1 + TH * 2);
    out[row] = 0;
    for (let x = 0; x < TH; x++) {
      let cov = 0, g = 0;
      for (let dy = 0; dy < SS; dy++) for (let dx = 0; dx < SS; dx++) {
        const i = (y * SS + dy) * TS + x * SS + dx;
        if (tz[i] > -1e17) { cov++; g += tline[i] ? 0.3 : tsh[i]; }
      }
      out[row + 1 + x * 2] = cov ? Math.round(255 * g / cov) : 0;
      out[row + 2 + x * 2] = Math.round(255 * cov / (SS * SS));
    }
  }
  return png(TH, TH, out);
}
function png(w, h, raw) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]), crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 4;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function shapeRecord(mesh) {
  const rec = Buffer.alloc(BS.SHAPE_BYTES);
  rec[0] = Math.min(255, mesh.studs.length / 6);
  for (let v = 0; v < DIRS.length; v++) {
    const f = viewOf(mesh, DIRS[v]);
    if (!f) return null;
    for (let j = 0; j < 7; j++) rec[1 + v * 7 + j] = f[j];
  }
  const f = viewOf(mesh, BS.BOOK_DIR);
  if (!f) return null;
  for (let j = 0; j < 5; j++) rec[1 + 48 * 7 + j] = f[j];
  return rec;
}
function shapes(LD, OUT, k, n) {
  const names = fs.readFileSync(path.join(OUT, 'shapes-needed.txt'), 'utf8').split('\n').filter(Boolean);
  const loader = Loader(LD), outNames = [], recs = [];
  fs.mkdirSync(path.join(OUT, 'thumb'), { recursive: true });
  let done = 0, t0 = Date.now(), incomplete = 0;
  for (let i = k; i < names.length; i += n) {
    const mesh = loader.load(names[i]);
    if (mesh.missing) incomplete++;
    if (mesh.tri.length >= 9) {
      const rec = shapeRecord(mesh);
      if (rec) { outNames.push(names[i]); recs.push(rec); fs.writeFileSync(path.join(OUT, 'thumb', names[i] + '.png'), thumbnail(mesh)); }
    }
    if (++done % 200 === 0) console.log(k, done, Math.round((Date.now() - t0) / 1000) + 's');
  }
  fs.writeFileSync(path.join(OUT, 'views.' + k + '.bin'), Buffer.concat(recs));
  fs.writeFileSync(path.join(OUT, 'shapes.' + k + '.txt'), outNames.join('\n') + '\n');
  console.log(JSON.stringify({ slice: k, shapes: outNames.length, incomplete }));
}
function merge(OUT, n) {
  const all = [];
  for (let k = 0; k < n; k++) {
    const names = fs.readFileSync(path.join(OUT, 'shapes.' + k + '.txt'), 'utf8').split('\n').filter(Boolean), bin = fs.readFileSync(path.join(OUT, 'views.' + k + '.bin'));
    names.forEach((nm, i) => all.push([nm, bin.subarray(i * BS.SHAPE_BYTES, (i + 1) * BS.SHAPE_BYTES)]));
    fs.unlinkSync(path.join(OUT, 'shapes.' + k + '.txt')); fs.unlinkSync(path.join(OUT, 'views.' + k + '.bin'));
  }
  all.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  fs.writeFileSync(path.join(OUT, 'shapes.txt'), all.map((a) => a[0]).join('\n') + '\n');
  fs.writeFileSync(path.join(OUT, 'views.bin'), Buffer.concat(all.map((a) => a[1])));
  // parts whose shape could not be made lose their link to it
  const ok = new Set(all.map((a) => a[0])), pf = path.join(OUT, 'parts.txt');
  fs.writeFileSync(pf, fs.readFileSync(pf, 'utf8').split('\n').filter(Boolean).map((l) => { const a = l.split('|'); if (a[2] && !ok.has(a[2])) a[2] = ''; return a.join('|'); }).join('\n') + '\n');
  fs.unlinkSync(path.join(OUT, 'shapes-needed.txt'));
  console.log(JSON.stringify({ shapes: all.length }));
}

module.exports = { Loader, viewOf, thumbnail, shapeRecord, DIRS };
if (require.main === module) {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === 'catalog') catalog(a[0], a[1], a[2]);
  else if (cmd === 'shapes') shapes(a[0], a[1], +a[2], +a[3]);
  else if (cmd === 'merge') merge(a[0], +a[1]);
  else { console.error('usage: build-data.js catalog RB LD OUT | shapes LD OUT k n | merge OUT n'); process.exit(1); }
}
