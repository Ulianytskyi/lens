'use strict';
/* Lens — document scanner PWA (Office Lens–style). Saves scans only as JPEG photos. */

const $ = s => document.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const MODES = [
  { id: 'whiteboard', label: 'Дошка',    filter: 'whiteboard', detect: true,  hint: 'Наведіть камеру на дошку' },
  { id: 'document',   label: 'Документ', filter: 'document',   detect: true,  hint: 'Наведіть камеру на документ' },
  { id: 'card',       label: 'Візитка',  filter: 'document',   detect: true,  hint: 'Наведіть камеру на візитку' },
  { id: 'photo',      label: 'Фото',     filter: 'original',   detect: false, hint: '' },
];
const FILTERS = [
  { id: 'original',   label: 'Оригінал' },
  { id: 'document',   label: 'Документ' },
  { id: 'whiteboard', label: 'Дошка' },
  { id: 'gray',       label: 'Сірий' },
  { id: 'bw',         label: 'Ч/Б' },
  { id: 'light',      label: 'Яскравий' },
];
const MAX_DIM = 4000;      // cap for stored originals / outputs
const JPEG_Q = 0.92;
const DETECT_DIM = 360;    // live detection resolution
const ACCENT = '#E8542A';

const S = {
  screen: 'loading',
  mode: 'document',
  pages: [],
  cur: 0,
  cvReady: false,
  stream: null, track: null, torch: false,
  target: null, shown: null, miss: 0,
  busyCapture: false,
  nextId: 1,
};

/* ---------------- utilities ---------------- */
function lsGet(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

function show(name) {
  document.querySelectorAll('.screen').forEach(el => el.classList.toggle('active', el.id === 'screen-' + name));
  const prev = S.screen;
  S.screen = name;
  if (name === 'camera') onEnterCamera(); else if (prev === 'camera') onLeaveCamera();
}

let toastT;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2200);
}
function busy(on) { $('#busy').hidden = !on; }

function ask(title, msg, ok = 'Видалити', destructive = true) {
  return new Promise(res => {
    $('#dialogTitle').textContent = title; $('#dialogMsg').textContent = msg || '';
    const okB = $('#dialogOk'); okB.textContent = ok; okB.classList.toggle('destructive', destructive);
    $('#dialog').hidden = false;
    const done = v => { $('#dialog').hidden = true; okB.onclick = null; $('#dialogCancel').onclick = null; res(v); };
    okB.onclick = () => done(true); $('#dialogCancel').onclick = () => done(false);
  });
}

function canvasToBlob(c, type = 'image/jpeg', q = JPEG_Q) {
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('toBlob failed')), type, q));
}
function loadImage(src) {
  return new Promise((res, rej) => { const i = new Image(); i.decoding = 'async'; i.onload = () => res(i); i.onerror = rej; i.src = src; });
}
async function blobToCanvas(blob, maxDim = Infinity) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    const w = img.naturalWidth, h = img.naturalHeight;
    const s = Math.min(1, maxDim / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * s); c.height = Math.round(h * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally { URL.revokeObjectURL(url); }
}
function scaledCopy(src, maxDim) {
  const s = Math.min(1, maxDim / Math.max(src.width, src.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(src.width * s)); c.height = Math.max(1, Math.round(src.height * s));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c;
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function orderPoints(pts) {
  // returns [tl, tr, br, bl]
  const c = { x: pts.reduce((s, p) => s + p.x, 0) / 4, y: pts.reduce((s, p) => s + p.y, 0) / 4 };
  const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - c.y, a.x - c.x) - Math.atan2(b.y - c.y, b.x - c.x));
  // sorted clockwise starting from angle -PI (left). find tl = min(x+y)
  let tlIdx = 0, best = Infinity;
  sorted.forEach((p, i) => { if (p.x + p.y < best) { best = p.x + p.y; tlIdx = i; } });
  return [0, 1, 2, 3].map(k => sorted[(tlIdx + k) % 4]);
}
function isConvex(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const cr = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cr) < 1e-9) return false;
    const s = Math.sign(cr);
    if (!sign) sign = s; else if (s !== sign) return false;
  }
  return true;
}
const FULL_QUAD = () => [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];

/* ---------------- OpenCV ---------------- */
function waitForCv() {
  return new Promise((resolve, reject) => {
    let done = false;
    const ok = () => { if (!done) { done = true; resolve(); } };
    const ready = () => window.cv && typeof cv.Mat === 'function' && typeof cv.imread === 'function';
    const t0 = Date.now();
    const tick = () => {
      if (done) return;
      if (window.__cvScriptError) { done = true; return reject(new Error('opencv load error')); }
      if (window.cv && typeof cv.then === 'function' && !cv.__hooked) {
        cv.__hooked = true;
        cv.then(m => { if (!ready()) window.cv = m; if (ready()) ok(); });
      }
      if (window.cv && !cv.__rtHooked && !ready()) {
        cv.__rtHooked = true; const prev = cv.onRuntimeInitialized;
        cv.onRuntimeInitialized = () => { prev && prev(); ok(); };
      }
      if (ready()) return ok();
      if (Date.now() - t0 > 90000) { done = true; return reject(new Error('opencv timeout')); }
      setTimeout(tick, 80);
    };
    tick();
  });
}

/* Find the document quadrilateral in an RGBA Mat. Returns normalized [tl,tr,br,bl] or null. */
function findQuad(src, minFrac = 0.12) {
  const W = src.cols, H = src.rows, area = W * H;
  const mats = [];
  const M = () => { const m = new cv.Mat(); mats.push(m); return m; };
  let best = null, bestArea = 0;
  try {
    const gray = M(); cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    const blur = M(); cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
    const kern = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)); mats.push(kern);

    const consider = bin => {
      const contours = new cv.MatVector(), hier = new cv.Mat();
      cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i);
        const ca = Math.abs(cv.contourArea(c));
        if (ca < area * minFrac) { c.delete(); continue; }
        const hull = new cv.Mat(); cv.convexHull(c, hull, false, true);
        const ha = Math.abs(cv.contourArea(hull));
        if (ha > area * 0.985 || ca / ha < 0.75) { hull.delete(); c.delete(); continue; }
        const peri = cv.arcLength(hull, true);
        const approx = new cv.Mat();
        for (const eps of [0.015, 0.025, 0.04, 0.06]) {
          cv.approxPolyDP(hull, approx, eps * peri, true);
          if (approx.rows === 4) break;
          if (approx.rows < 4) break;
        }
        if (approx.rows === 4 && cv.isContourConvex(approx)) {
          const qa = Math.abs(cv.contourArea(approx));
          const d = approx.data32S;
          const pts = [0, 1, 2, 3].map(k => ({ x: d[k * 2], y: d[k * 2 + 1] }));
          // reject degenerate (very thin) quads
          const o = orderPoints(pts);
          const minSide = Math.min(dist(o[0], o[1]), dist(o[1], o[2]), dist(o[2], o[3]), dist(o[3], o[0]));
          if (qa > bestArea && minSide > Math.min(W, H) * 0.12) { bestArea = qa; best = o; }
        }
        approx.delete(); hull.delete(); c.delete();
      }
      contours.delete(); hier.delete();
    };

    // pass 1: Canny edges
    const med = medianOf(blur);
    const edges = M(); cv.Canny(blur, edges, Math.max(10, 0.5 * med), Math.min(255, 1.2 * med + 20));
    cv.dilate(edges, edges, kern);
    consider(edges);
    // pass 2: Otsu threshold (light paper on darker background)
    const th = M(); cv.threshold(blur, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(th, th, cv.MORPH_OPEN, kern);
    consider(th);
    // pass 3: low-threshold canny for weak contrast
    if (!best) {
      const e2 = M(); cv.Canny(blur, e2, 8, 30); cv.dilate(e2, e2, kern); cv.dilate(e2, e2, kern);
      consider(e2);
    }
  } finally {
    mats.forEach(m => m.delete());
  }
  if (!best) return null;
  const cx = best.reduce((s, p) => s + p.x, 0) / 4, cy = best.reduce((s, p) => s + p.y, 0) / 4;
  const k = 0.006; // pull corners inward a hair so the background edge doesn't show
  return best.map(p => ({ x: Math.min(1, Math.max(0, (p.x + (cx - p.x) * k) / W)), y: Math.min(1, Math.max(0, (p.y + (cy - p.y) * k) / H)) }));
}
function medianOf(mat) {
  const d = mat.data, hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 7) hist[d[i]]++;
  const total = Math.ceil(d.length / 7); let acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total / 2) return v; }
  return 128;
}
function detectOnCanvas(canvas, minFrac) {
  if (!S.cvReady) return null;
  const src = cv.imread(canvas);
  try { return findQuad(src, minFrac); } catch (e) { console.warn(e); return null; } finally { src.delete(); }
}

/* --- image processing --- */
function bgEstimate(ch, k) {
  // paper/background brightness map: work at ~320px, max-filter away ink & colour blocks, then smooth
  const s = Math.max(1, Math.max(ch.cols, ch.rows) / 320);
  const small = new cv.Mat(), big = new cv.Mat();
  cv.resize(ch, small, new cv.Size(Math.max(8, Math.round(ch.cols / s)), Math.max(8, Math.round(ch.rows / s))), 0, 0, cv.INTER_AREA);
  const kern = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k));
  cv.dilate(small, small, kern);
  cv.medianBlur(small, small, 15);
  cv.GaussianBlur(small, small, new cv.Size(0, 0), k / 3);
  cv.resize(small, big, new cv.Size(ch.cols, ch.rows), 0, 0, cv.INTER_LINEAR);
  kern.delete(); small.delete();
  return big;
}
function flattenChannel(ch, k, contrast) {
  const bg = bgEstimate(ch, k);
  const out = new cv.Mat();
  cv.divide(ch, bg, out, 255);
  bg.delete();
  out.convertTo(out, -1, contrast, 255 - contrast * 255);
  return out;
}
function applyFilter(rgb, filter) {
  // rgb: CV_8UC3. returns new Mat (8UC3 or 8UC1)
  const out = new cv.Mat();
  switch (filter) {
    case 'document':
    case 'whiteboard': {
      const wb = filter === 'whiteboard';
      const chans = new cv.MatVector(); cv.split(rgb, chans);
      const res = new cv.MatVector();
      for (let i = 0; i < 3; i++) {
        const c = chans.get(i);
        const f = flattenChannel(c, wb ? 25 : 31, wb ? 1.45 : 1.3);
        res.push_back(f); c.delete(); f.delete();
      }
      cv.merge(res, out); chans.delete(); res.delete();
      if (wb) boostSaturation(out, 1.8); else boostSaturation(out, 1.15);
      break;
    }
    case 'gray': {
      cv.cvtColor(rgb, out, cv.COLOR_RGB2GRAY);
      out.convertTo(out, -1, 1.1, -8);
      break;
    }
    case 'bw': {
      const g = new cv.Mat(); cv.cvtColor(rgb, g, cv.COLOR_RGB2GRAY);
      const f = flattenChannel(g, 31, 1.0); g.delete();
      let block = Math.round(Math.min(f.cols, f.rows) / 30) | 1; if (block < 11) block = 11;
      cv.adaptiveThreshold(f, out, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, 14);
      f.delete();
      break;
    }
    case 'light': {
      rgb.convertTo(out, -1, 1.12, 22);
      boostSaturation(out, 1.1);
      break;
    }
    default: rgb.copyTo(out);
  }
  return out;
}
function boostSaturation(rgb, k) {
  const hsv = new cv.Mat(); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
  const ch = new cv.MatVector(); cv.split(hsv, ch);
  const s = ch.get(1); s.convertTo(s, -1, k, -(k - 1) * 30); // boost colour, but kill faint tints in white areas
  const v = new cv.MatVector(); v.push_back(ch.get(0)); v.push_back(s); v.push_back(ch.get(2));
  cv.merge(v, hsv); cv.cvtColor(hsv, rgb, cv.COLOR_HSV2RGB);
  for (let i = 0; i < 3; i++) ch.get(i).delete();
  s.delete(); ch.delete(); v.delete(); hsv.delete();
}

/* Real width/height ratio of a rectangle seen in perspective (Zhang & He, "Whiteboard scanning").
   p = [tl,tr,br,bl] in pixels, image W x H. Returns ratio or null. */
function estimateAspect(p, W, H) {
  const u0 = W / 2, v0 = H / 2;
  const m1 = [p[0].x, p[0].y, 1], m2 = [p[1].x, p[1].y, 1], m3 = [p[3].x, p[3].y, 1], m4 = [p[2].x, p[2].y, 1];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k2 = dot(cross(m1, m4), m3) / dot(cross(m2, m4), m3);
  const k3 = dot(cross(m1, m4), m2) / dot(cross(m3, m4), m2);
  const n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 * m2[2] - m1[2]];
  const n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 * m3[2] - m1[2]];
  let r2;
  const nz = n2[2] * n3[2];
  const f2 = Math.abs(nz) > 1e-9 ? -((n2[0] * n3[0] - (n2[0] * n3[2] + n2[2] * n3[0]) * u0 + nz * u0 * u0) +
                                    (n2[1] * n3[1] - (n2[1] * n3[2] + n2[2] * n3[1]) * v0 + nz * v0 * v0)) / nz : -1;
  const f = Math.sqrt(f2);
  const diag = Math.hypot(W, H);
  if (f2 > 0 && f > diag * 0.3 && f < diag * 4) {
    // B = A^-T A^-1, evaluated as quadratic form
    const q = n => { const x = (n[0] - u0 * n[2]) / f, y = (n[1] - v0 * n[2]) / f; return x * x + y * y + n[2] * n[2]; };
    r2 = q(n2) / q(n3);
  } else {
    // near fronto-parallel: plain lengths
    r2 = (n2[0] ** 2 + n2[1] ** 2) / (n3[0] ** 2 + n3[1] ** 2);
  }
  const r = Math.sqrt(r2);
  if (!isFinite(r) || r < 0.15 || r > 7) return null;
  // guard: never deviate wildly from the naive estimate
  const naive = Math.max(dist(p[0], p[1]), dist(p[3], p[2])) / Math.max(dist(p[0], p[3]), dist(p[1], p[2]));
  if (r / naive > 2.2 || naive / r > 2.2) return null;
  return r;
}

/* full pipeline: source canvas -> output canvas */
function renderPage(srcCanvas, quad, filter, rot, maxDim = MAX_DIM) {
  const rgba = cv.imread(srcCanvas);
  const rgb = new cv.Mat(); cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB); rgba.delete();
  let cur = rgb;
  const W = srcCanvas.width, H = srcCanvas.height;
  const isFull = !quad || quad.every((p, i) => { const f = FULL_QUAD()[i]; return Math.abs(p.x - f.x) < 1e-4 && Math.abs(p.y - f.y) < 1e-4; });
  if (!isFull) {
    const p = quad.map(q => ({ x: q.x * W, y: q.y * H }));
    let ow = Math.max(dist(p[0], p[1]), dist(p[3], p[2]));
    let oh = Math.max(dist(p[0], p[3]), dist(p[1], p[2]));
    const ar = estimateAspect(p, W, H);
    if (ar) { const area = ow * oh; ow = Math.sqrt(area * ar); oh = ow / ar; }
    const s = Math.min(1, maxDim / Math.max(ow, oh));
    ow = Math.max(2, Math.round(ow * s)); oh = Math.max(2, Math.round(oh * s));
    const srcT = cv.matFromArray(4, 1, cv.CV_32FC2, [p[0].x, p[0].y, p[1].x, p[1].y, p[2].x, p[2].y, p[3].x, p[3].y]);
    const dstT = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, ow - 1, 0, ow - 1, oh - 1, 0, oh - 1]);
    const Mx = cv.getPerspectiveTransform(srcT, dstT);
    const warped = new cv.Mat();
    cv.warpPerspective(cur, warped, Mx, new cv.Size(ow, oh), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
    srcT.delete(); dstT.delete(); Mx.delete(); cur.delete(); cur = warped;
  } else if (Math.max(W, H) > maxDim) {
    const s = maxDim / Math.max(W, H); const r = new cv.Mat();
    cv.resize(cur, r, new cv.Size(Math.round(W * s), Math.round(H * s)), 0, 0, cv.INTER_AREA);
    cur.delete(); cur = r;
  }
  const filtered = applyFilter(cur, filter); cur.delete(); cur = filtered;
  if (rot) {
    const r = new cv.Mat();
    cv.rotate(cur, r, rot === 90 ? cv.ROTATE_90_CLOCKWISE : rot === 180 ? cv.ROTATE_180 : cv.ROTATE_90_COUNTERCLOCKWISE);
    cur.delete(); cur = r;
  }
  const out = document.createElement('canvas');
  cv.imshow(out, cur); cur.delete();
  return out;
}

/* ---------------- pages & processing queue ---------------- */
function newPage(origBlob, w, h, quad, mode) {
  const m = MODES.find(x => x.id === mode);
  return { id: S.nextId++, orig: origBlob, w, h, quad: quad || FULL_QUAD(), autoQuad: quad || null,
           filter: m.filter, rot: 0, mode, ver: 1, doneVer: 0, outBlob: null, outURL: null, thumbURL: null,
           previews: {}, previewKey: '' };
}
const srcCache = new Map(); // page.id -> canvas (keep a couple)
async function getSrcCanvas(page) {
  if (srcCache.has(page.id)) { const c = srcCache.get(page.id); srcCache.delete(page.id); srcCache.set(page.id, c); return c; }
  const c = await blobToCanvas(page.orig);
  srcCache.set(page.id, c);
  while (srcCache.size > 2) { const k = srcCache.keys().next().value; srcCache.delete(k); }
  return c;
}
let queueRunning = false;
function schedule(page) { page.ver++; runQueue(); }
async function runQueue() {
  if (queueRunning) return; queueRunning = true;
  try {
    for (;;) {
      const page = S.pages.find(p => p.doneVer < p.ver);
      if (!page) break;
      const ver = page.ver;
      try {
        await sleep(0);
        const src = await getSrcCanvas(page);
        const out = renderPage(src, page.quad, page.filter, page.rot);
        const blob = await canvasToBlob(out);
        const thumb = scaledCopy(out, 320);
        const tblob = await canvasToBlob(thumb, 'image/jpeg', 0.8);
        if (page.outURL) URL.revokeObjectURL(page.outURL);
        if (page.thumbURL) URL.revokeObjectURL(page.thumbURL);
        page.outBlob = blob; page.outURL = URL.createObjectURL(blob); page.thumbURL = URL.createObjectURL(tblob);
        out.width = out.height = 0;
      } catch (e) { console.error('process failed', e); toast('Помилка обробки'); }
      page.doneVer = ver;
      onPageProcessed(page);
    }
  } finally { queueRunning = false; }
}
function onPageProcessed(page) {
  updateThumb();
  if (S.screen === 'review') updateSlide(page);
  if (S.screen === 'pages') renderPagesGrid();
  saveSessionSoon();
}
const allDone = () => S.pages.every(p => p.doneVer >= p.ver && p.outBlob);

/* ---------------- camera ---------------- */
const video = $('#video'), overlay = $('#overlay'), octx = overlay.getContext('2d');
const det = document.createElement('canvas'), dctx = det.getContext('2d', { willReadFrequently: true });
let rafId = 0, detTimer = 0;

async function startCamera() {
  $('#camError').hidden = true;
  if (S.stream && S.stream.active) return true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } },
    });
    S.stream = stream; S.track = stream.getVideoTracks()[0];
    video.srcObject = stream;
    await video.play().catch(() => {});
    await new Promise(r => { if (video.videoWidth) r(); else video.onloadedmetadata = () => r(); });
    layoutVideo();
    let caps = {};
    try { caps = S.track.getCapabilities ? S.track.getCapabilities() : {}; } catch {}
    $('#btnFlash').style.visibility = caps.torch ? 'visible' : 'hidden';
    S.torch = false; $('#btnFlash').classList.remove('on');
    return true;
  } catch (e) {
    console.warn('camera', e);
    $('#camError').hidden = false;
    return false;
  }
}
function layoutVideo() {
  const vp = $('#viewport'), W = vp.clientWidth, H = vp.clientHeight;
  const vw = video.videoWidth || 3, vh = video.videoHeight || 4;
  const s = Math.min(W / vw, H / vh);
  const dw = Math.round(vw * s), dh = Math.round(vh * s);
  const l = Math.round((W - dw) / 2), t = Math.round((H - dh) / 2);
  for (const el of [video, overlay]) Object.assign(el.style, { left: l + 'px', top: t + 'px', width: dw + 'px', height: dh + 'px' });
  const dpr = window.devicePixelRatio || 1;
  overlay.width = dw * dpr; overlay.height = dh * dpr;
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', () => { if (S.screen === 'camera') layoutVideo(); if (S.screen === 'crop') layoutCrop(); });

async function onEnterCamera() {
  renderModes();
  updateThumb();
  const ok = await startCamera();
  if (!ok || S.screen !== 'camera') return;
  layoutVideo();
  if (video.paused) video.play().catch(() => {});
  S.target = S.shown = null; S.miss = 0;
  cancelAnimationFrame(rafId); rafId = requestAnimationFrame(drawLoop);
  clearTimeout(detTimer); detTimer = setTimeout(detectLoop, 200);
}
function onLeaveCamera() {
  cancelAnimationFrame(rafId); clearTimeout(detTimer);
  if (S.torch) setTorch(false);
}
function curMode() { return MODES.find(m => m.id === S.mode); }

function detectLoop() {
  if (S.screen !== 'camera') return;
  const t0 = performance.now();
  if (S.cvReady && curMode().detect && video.videoWidth && !S.busyCapture) {
    const vw = video.videoWidth, vh = video.videoHeight, s = DETECT_DIM / Math.max(vw, vh);
    const w = Math.round(vw * s), h = Math.round(vh * s);
    if (det.width !== w || det.height !== h) { det.width = w; det.height = h; }
    dctx.drawImage(video, 0, 0, w, h);
    const q = detectOnCanvas(det, S.mode === 'card' ? 0.06 : 0.12);
    if (q) { S.target = q; S.miss = 0; if (!S.shown) S.shown = q.map(p => ({ ...p })); }
    else if (++S.miss > 4) { S.target = null; }
  } else if (!curMode().detect) { S.target = null; }
  updateHint();
  const dt = performance.now() - t0;
  detTimer = setTimeout(detectLoop, Math.max(60, 140 - dt));
}
function drawLoop() {
  if (S.screen !== 'camera') return;
  const w = overlay.clientWidth, h = overlay.clientHeight;
  octx.clearRect(0, 0, w, h);
  if (S.target) {
    if (!S.shown) S.shown = S.target.map(p => ({ ...p }));
    for (let i = 0; i < 4; i++) {
      S.shown[i].x += (S.target[i].x - S.shown[i].x) * 0.35;
      S.shown[i].y += (S.target[i].y - S.shown[i].y) * 0.35;
    }
    const p = S.shown.map(q => ({ x: q.x * w, y: q.y * h }));
    octx.beginPath(); octx.moveTo(p[0].x, p[0].y); for (let i = 1; i < 4; i++) octx.lineTo(p[i].x, p[i].y); octx.closePath();
    octx.fillStyle = 'rgba(232,84,42,0.22)'; octx.fill();
    octx.lineWidth = 3; octx.strokeStyle = ACCENT; octx.lineJoin = 'round'; octx.stroke();
    octx.fillStyle = '#fff';
    for (const q of p) { octx.beginPath(); octx.arc(q.x, q.y, 6, 0, Math.PI * 2); octx.fill(); octx.lineWidth = 2.5; octx.stroke(); }
  } else S.shown = null;
  rafId = requestAnimationFrame(drawLoop);
}
function updateHint() {
  const m = curMode();
  let t = '';
  if (!S.cvReady && m.detect) t = 'Підготовка…';
  else if (m.detect) t = S.target ? '' : m.hint;
  const el = $('#hint'); if (el.textContent !== t) el.textContent = t;
}

async function setTorch(on) {
  try { await S.track.applyConstraints({ advanced: [{ torch: on }] }); S.torch = on; }
  catch { S.torch = false; }
  $('#btnFlash').classList.toggle('on', S.torch);
}

/* modes strip */
function renderModes() {
  const box = $('#modes');
  if (!box.children.length) {
    for (const m of MODES) {
      const b = document.createElement('button'); b.textContent = m.label; b.dataset.mode = m.id;
      b.onclick = () => setMode(m.id); box.appendChild(b);
    }
  }
  [...box.children].forEach(b => b.classList.toggle('active', b.dataset.mode === S.mode));
  requestAnimationFrame(() => {
    const a = box.querySelector('.active'); if (!a) return;
    const wrapW = $('#modesWrap').clientWidth;
    box.style.transform = `translateX(${Math.round(wrapW / 2 - (a.offsetLeft + a.offsetWidth / 2))}px)`;
  });
  $('#camTitle').textContent = curMode().label.toUpperCase();
}
function setMode(id) {
  if (S.mode === id) return;
  S.mode = id; lsSet('lens.mode', id);
  S.target = null; S.shown = null;
  renderModes(); updateHint();
}
(function swipeModes() {
  const vp = $('#viewport'); let sx = 0, sy = 0, tracking = false;
  vp.addEventListener('pointerdown', e => { sx = e.clientX; sy = e.clientY; tracking = true; });
  vp.addEventListener('pointerup', e => {
    if (!tracking) return; tracking = false;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      const i = MODES.findIndex(m => m.id === S.mode);
      const ni = Math.min(MODES.length - 1, Math.max(0, i + (dx < 0 ? 1 : -1)));
      setMode(MODES[ni].id);
    }
  });
  vp.addEventListener('pointercancel', () => tracking = false);
})();

/* capture */
async function capture() {
  if (S.busyCapture || !video.videoWidth) return;
  S.busyCapture = true; $('#btnShutter').disabled = true;
  try {
    const fl = $('#shutterFlash'); fl.classList.remove('go'); void fl.offsetWidth; fl.classList.add('go');
    const vw = video.videoWidth, vh = video.videoHeight, s = Math.min(1, MAX_DIM / Math.max(vw, vh));
    const c = document.createElement('canvas'); c.width = Math.round(vw * s); c.height = Math.round(vh * s);
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    const liveQ = S.target ? S.target.map(p => ({ ...p })) : null;
    let quad = null;
    if (curMode().detect) {
      if (S.cvReady) quad = detectOnCanvas(scaledCopy(c, 720), S.mode === 'card' ? 0.06 : 0.12);
      if (!quad) quad = liveQ;
    }
    const blob = await canvasToBlob(c, 'image/jpeg', 0.95);
    const page = newPage(blob, c.width, c.height, quad, S.mode);
    srcCache.set(page.id, c);
    S.pages.push(page); S.cur = S.pages.length - 1;
    updateThumb();
    if (S.cvReady) schedule(page);
    openReview(S.cur);
  } catch (e) { console.error(e); toast('Не вдалося зробити знімок'); }
  finally { S.busyCapture = false; $('#btnShutter').disabled = false; }
}

async function importFiles(files) {
  if (!files.length) return;
  busy(true);
  try {
    for (const f of files) {
      try {
        const c = await blobToCanvas(f, MAX_DIM);
        let quad = null;
        if (curMode().detect && S.cvReady) quad = detectOnCanvas(scaledCopy(c, 720), S.mode === 'card' ? 0.06 : 0.12);
        const blob = await canvasToBlob(c, 'image/jpeg', 0.95);
        const page = newPage(blob, c.width, c.height, quad, S.mode);
        S.pages.push(page);
        if (S.cvReady) schedule(page);
      } catch (e) { console.warn(e); toast('Не вдалося відкрити файл'); }
    }
  } finally { busy(false); }
  if (S.pages.length) { updateThumb(); openReview(S.pages.length - 1); }
}

function updateThumb() {
  const n = S.pages.length;
  $('#btnThumb').hidden = !n; $('#thumbSpacer').hidden = !!n;
  if (!n) return;
  const last = S.pages[n - 1];
  const img = $('#thumbImg');
  if (last.thumbURL && img.getAttribute('src') !== last.thumbURL) img.src = last.thumbURL;
  if (!last.thumbURL) img.removeAttribute('src');
  $('#thumbBadge').textContent = n;
}

/* ---------------- review ---------------- */
const pager = $('#pager');
function openReview(idx) {
  closeFilters();
  S.cur = Math.max(0, Math.min(idx, S.pages.length - 1));
  show('review');
  renderReview();
  requestAnimationFrame(() => { pager.scrollLeft = S.cur * pager.clientWidth; });
}
function renderReview() {
  pager.innerHTML = '';
  for (const p of S.pages) {
    const sl = document.createElement('div'); sl.className = 'slide'; sl.dataset.id = p.id;
    pager.appendChild(sl); updateSlide(p, sl);
  }
  updateReviewChrome();
}
function updateSlide(page, sl) {
  sl = sl || pager.querySelector(`.slide[data-id="${page.id}"]`);
  if (!sl) return;
  const pending = page.doneVer < page.ver || !page.outURL;
  let img = sl.querySelector('img');
  if (page.outURL) {
    if (!img) { img = document.createElement('img'); sl.appendChild(img); }
    if (img.getAttribute('src') !== page.outURL) { img.src = page.outURL; img.style.transform = ''; }
  }
  let sp = sl.querySelector('.spinner');
  if (pending && !sp) { sp = document.createElement('div'); sp.className = 'spinner'; sl.appendChild(sp); }
  if (!pending && sp) sp.remove();
  if (!pending && img) img.style.transform = '';
}
function updateReviewChrome() {
  const n = S.pages.length;
  $('#pageIndicator').textContent = `${S.cur + 1} / ${n}`;
  $('#doneCount').textContent = `(${n})`;
}
pager.addEventListener('scroll', () => {
  const i = Math.round(pager.scrollLeft / Math.max(1, pager.clientWidth));
  if (i !== S.cur && i >= 0 && i < S.pages.length) { S.cur = i; updateReviewChrome(); if (filtersOpen()) renderFilterList(); }
}, { passive: true });
const curPage = () => S.pages[S.cur];

$('#toolAdd').onclick = () => { closeFilters(); show('camera'); };
$('#toolRotate').onclick = () => {
  const p = curPage(); if (!p) return;
  p.rot = (p.rot + 90) % 360;
  const img = pager.querySelector(`.slide[data-id="${p.id}"] img`);
  if (img) { const cur = parseInt((img.style.transform.match(/-?\d+/) || [0])[0], 10); img.style.transform = `rotate(${cur + 90}deg)`; }
  p.previews = {}; schedule(p); updateSlide(p);
};
$('#toolDelete').onclick = async () => {
  const p = curPage(); if (!p) return;
  if (!await ask('Видалити це зображення?', '')) return;
  removePage(p);
  if (!S.pages.length) { show('camera'); return; }
  openReview(Math.min(S.cur, S.pages.length - 1));
};
function removePage(p) {
  if (p.outURL) URL.revokeObjectURL(p.outURL);
  if (p.thumbURL) URL.revokeObjectURL(p.thumbURL);
  Object.values(p.previews).forEach(u => URL.revokeObjectURL(u));
  srcCache.delete(p.id);
  S.pages.splice(S.pages.indexOf(p), 1);
  updateThumb(); saveSessionSoon();
}
$('#btnReviewBack').onclick = async () => {
  closeFilters();
  if (!await ask('Скасувати сканування?', 'Усі зняті зображення буде видалено.', 'Видалити')) return;
  clearAll(); show('camera');
};
function clearAll() {
  S.pages.slice().forEach(removePage);
  S.pages = []; S.cur = 0; clearSession();
}
$('#pageIndicator').onclick = () => { closeFilters(); openPages(); };
$('#toolPages').onclick = () => { closeFilters(); openPages(); };
$('#toolCrop').onclick = () => { closeFilters(); openCrop(); };
$('#btnDone').onclick = () => { closeFilters(); openExport(); };

/* filters sheet */
const filtersOpen = () => $('#filterSheet').classList.contains('open');
$('#toolFilters').onclick = () => filtersOpen() ? closeFilters() : openFilters();
function openFilters() { $('#filterSheet').classList.add('open'); $('#toolFilters').classList.add('active'); renderFilterList(); }
function closeFilters() { $('#filterSheet').classList.remove('open'); $('#toolFilters').classList.remove('active'); }
pager.addEventListener('click', () => { if (filtersOpen()) closeFilters(); });

let previewJob = 0;
async function renderFilterList() {
  const p = curPage(); if (!p) return;
  const list = $('#filterList'); list.innerHTML = '';
  const key = JSON.stringify([p.quad, p.rot]);
  if (p.previewKey !== key) { Object.values(p.previews).forEach(u => URL.revokeObjectURL(u)); p.previews = {}; p.previewKey = key; }
  const items = {};
  for (const f of FILTERS) {
    const it = document.createElement('button'); it.className = 'fl-item' + (p.filter === f.id ? ' active' : '');
    const th = document.createElement('div'); th.className = 'fl-thumb';
    if (p.previews[f.id]) th.style.backgroundImage = `url(${p.previews[f.id]})`;
    else { const sp = document.createElement('div'); sp.className = 'spinner'; th.appendChild(sp); }
    const lb = document.createElement('span'); lb.textContent = f.label;
    it.append(th, lb);
    it.onclick = () => {
      if (p.filter === f.id) return;
      p.filter = f.id; schedule(p); updateSlide(p);
      list.querySelectorAll('.fl-item').forEach(x => x.classList.toggle('active', x === it));
    };
    list.appendChild(it); items[f.id] = th;
  }
  if (!S.cvReady) return;
  const job = ++previewJob;
  const missing = FILTERS.filter(f => !p.previews[f.id]);
  if (!missing.length) return;
  const src = scaledCopy(await getSrcCanvas(p), 900);
  for (const f of missing) {
    if (job !== previewJob || !filtersOpen()) return;
    await sleep(0);
    try {
      const out = renderPage(src, p.quad, f.id, p.rot, 260);
      const b = await canvasToBlob(out, 'image/jpeg', 0.8);
      p.previews[f.id] = URL.createObjectURL(b);
      const th = items[f.id]; th.innerHTML = ''; th.style.backgroundImage = `url(${p.previews[f.id]})`;
    } catch (e) { console.warn(e); }
  }
}

/* ---------------- crop ---------------- */
const CROP = { quad: null, page: null, imgW: 0, imgH: 0, url: null, drag: null };
const cropImg = $('#cropImg'), cropSvg = $('#cropSvg'), loupe = $('#loupe');
async function openCrop() {
  const p = curPage(); if (!p) return;
  CROP.page = p; CROP.quad = p.quad.map(q => ({ ...q }));
  CROP.imgW = p.w; CROP.imgH = p.h;
  if (CROP.url) URL.revokeObjectURL(CROP.url);
  CROP.url = URL.createObjectURL(p.orig);
  cropImg.src = CROP.url;
  loupe.style.backgroundImage = `url(${CROP.url})`;
  show('crop');
  layoutCrop();
}
function layoutCrop() {
  const st = $('#cropStage'), pad = 28;
  const W = st.clientWidth - pad * 2, H = st.clientHeight - pad * 2;
  const s = Math.min(W / CROP.imgW, H / CROP.imgH);
  const dw = CROP.imgW * s, dh = CROP.imgH * s;
  Object.assign($('#cropInner').style, { width: dw + 'px', height: dh + 'px', left: (st.clientWidth - dw) / 2 + 'px', top: (st.clientHeight - dh) / 2 + 'px' });
  CROP.dw = dw; CROP.dh = dh;
  drawCrop();
}
function drawCrop() {
  const o = 30, w = CROP.dw, h = CROP.dh;
  const P = CROP.quad.map(q => ({ x: o + q.x * w, y: o + q.y * h }));
  const poly = P.map(p => `${p.x},${p.y}`).join(' ');
  const mids = P.map((p, i) => { const n = P[(i + 1) % 4]; return { x: (p.x + n.x) / 2, y: (p.y + n.y) / 2 }; });
  cropSvg.setAttribute('viewBox', `0 0 ${w + 60} ${h + 60}`);
  cropSvg.innerHTML =
    `<path d="M${o},${o}h${w}v${h}h-${w}z M${poly.split(' ').join(' L')}z" fill="rgba(0,0,0,.55)" fill-rule="evenodd"/>` +
    `<polygon points="${poly}" fill="none" stroke="${ACCENT}" stroke-width="2.5" stroke-linejoin="round"/>` +
    mids.map((m, i) => `<circle class="handle-mid" data-mid="${i}" cx="${m.x}" cy="${m.y}" r="7"/>`).join('') +
    P.map((p, i) => `<circle class="handle" data-corner="${i}" cx="${p.x}" cy="${p.y}" r="11"/>`).join('');
}
(function cropDrag() {
  const st = $('#cropStage');
  const toNorm = e => {
    const r = $('#cropInner').getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const nearest = e => {
    // choose closest handle within 44px
    const r = $('#cropInner').getBoundingClientRect();
    const P = CROP.quad.map(q => ({ x: r.left + q.x * r.width, y: r.top + q.y * r.height }));
    let best = null, bd = 44;
    P.forEach((p, i) => { const d = Math.hypot(p.x - e.clientX, p.y - e.clientY); if (d < bd) { bd = d; best = { corner: i }; } });
    if (!best) P.forEach((p, i) => {
      const n = P[(i + 1) % 4]; const m = { x: (p.x + n.x) / 2, y: (p.y + n.y) / 2 };
      const d = Math.hypot(m.x - e.clientX, m.y - e.clientY); if (d < 36 && d < bd) { bd = d; best = { mid: i }; }
    });
    return best;
  };
  st.addEventListener('pointerdown', e => {
    const h = nearest(e); if (!h) return;
    e.preventDefault(); st.setPointerCapture(e.pointerId);
    const start = toNorm(e);
    CROP.drag = { ...h, start, orig: CROP.quad.map(q => ({ ...q })), off: null };
    if (h.corner != null) { const c = CROP.quad[h.corner]; CROP.drag.off = { x: c.x - start.x, y: c.y - start.y }; }
    updateLoupe(e);
  });
  st.addEventListener('pointermove', e => {
    const d = CROP.drag; if (!d) return;
    const n = toNorm(e);
    const cl = v => Math.min(1, Math.max(0, v));
    if (d.corner != null) {
      CROP.quad[d.corner] = { x: cl(n.x + d.off.x), y: cl(n.y + d.off.y) };
    } else {
      const dx = n.x - d.start.x, dy = n.y - d.start.y;
      const a = d.mid, b = (d.mid + 1) % 4;
      CROP.quad[a] = { x: cl(d.orig[a].x + dx), y: cl(d.orig[a].y + dy) };
      CROP.quad[b] = { x: cl(d.orig[b].x + dx), y: cl(d.orig[b].y + dy) };
    }
    drawCrop(); updateLoupe(e);
  });
  const end = () => { CROP.drag = null; loupe.classList.remove('show'); };
  st.addEventListener('pointerup', end); st.addEventListener('pointercancel', end);
})();
function updateLoupe(e) {
  const d = CROP.drag; if (!d) return;
  const pt = d.corner != null ? CROP.quad[d.corner] : (() => { const a = CROP.quad[d.mid], b = CROP.quad[(d.mid + 1) % 4]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; })();
  const Z = 2.6, L = 118;
  const bw = CROP.dw * Z, bh = CROP.dh * Z;
  loupe.style.backgroundSize = `${bw}px ${bh}px`;
  loupe.style.backgroundPosition = `${L / 2 - pt.x * bw}px ${L / 2 - pt.y * bh}px`;
  const st = $('#cropStage').getBoundingClientRect(), r = $('#cropInner').getBoundingClientRect();
  const px = r.left - st.left + pt.x * r.width, py = r.top - st.top + pt.y * r.height;
  let lx = px - L / 2, ly = py - L - 46;
  if (ly < 6) ly = py + 46;
  lx = Math.max(6, Math.min(st.width - L - 6, lx));
  loupe.style.left = lx + 'px'; loupe.style.top = ly + 'px';
  loupe.classList.add('show');
}
$('#btnCropCancel').onclick = () => openReview(S.cur);
$('#btnCropDone').onclick = () => {
  const p = CROP.page; if (!p) return;
  let q = CROP.quad;
  if (!isConvex(q)) q = orderPoints(q);
  if (!isConvex(q)) { toast('Некоректна рамка'); return; }
  p.quad = q.map(v => ({ ...v })); p.previews = {}; schedule(p);
  openReview(S.pages.indexOf(p));
};
$('#btnCropFull').onclick = () => { CROP.quad = FULL_QUAD(); drawCrop(); };
$('#btnCropAuto').onclick = async () => {
  const p = CROP.page; if (!p) return;
  if (!p.autoQuad && S.cvReady) {
    const c = await getSrcCanvas(p);
    p.autoQuad = detectOnCanvas(scaledCopy(c, 720), 0.05);
  }
  if (p.autoQuad) { CROP.quad = p.autoQuad.map(v => ({ ...v })); drawCrop(); }
  else toast('Межі документа не знайдено');
};

/* ---------------- pages grid (reorder) ---------------- */
function openPages() { show('pages'); renderPagesGrid(); }
function renderPagesGrid() {
  const g = $('#pagesGrid'); g.innerHTML = '';
  S.pages.forEach((p, i) => {
    const el = document.createElement('div'); el.className = 'pg'; el.dataset.id = p.id;
    if (p.thumbURL) { const im = document.createElement('img'); im.src = p.thumbURL; el.appendChild(im); }
    else { const sp = document.createElement('div'); sp.className = 'spinner'; el.appendChild(sp); }
    const n = document.createElement('span'); n.className = 'num'; n.textContent = i + 1; el.appendChild(n);
    g.appendChild(el);
  });
}
(function gridDrag() {
  const g = $('#pagesGrid');
  let pressT = 0, dragEl = null, startX = 0, startY = 0, moved = false, downEl = null;
  g.addEventListener('pointerdown', e => {
    const el = e.target.closest('.pg'); if (!el) return;
    downEl = el; startX = e.clientX; startY = e.clientY; moved = false;
    clearTimeout(pressT);
    pressT = setTimeout(() => { dragEl = el; el.classList.add('dragging'); try { g.setPointerCapture(e.pointerId); } catch {} }, 320);
  });
  g.addEventListener('pointermove', e => {
    if (!dragEl) { if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) { moved = true; clearTimeout(pressT); } return; }
    e.preventDefault();
    dragEl.style.transform = `translate(${e.clientX - startX}px, ${e.clientY - startY}px) scale(1.08)`;
    dragEl.style.visibility = 'hidden';
    const under = document.elementFromPoint(e.clientX, e.clientY);
    dragEl.style.visibility = '';
    const tgt = under && under.closest('.pg');
    if (tgt && tgt !== dragEl) {
      const from = S.pages.findIndex(p => p.id == dragEl.dataset.id);
      const to = S.pages.findIndex(p => p.id == tgt.dataset.id);
      const [pg] = S.pages.splice(from, 1); S.pages.splice(to, 0, pg);
      const r0 = dragEl.getBoundingClientRect();
      if (from < to) tgt.after(dragEl); else tgt.before(dragEl);
      const r1 = dragEl.getBoundingClientRect();
      startX += r1.left - r0.left; startY += r1.top - r0.top;
      dragEl.style.transform = `translate(${e.clientX - startX}px, ${e.clientY - startY}px) scale(1.08)`;
      [...g.children].forEach((c, i) => { c.querySelector('.num').textContent = i + 1; });
    }
  });
  const end = () => {
    clearTimeout(pressT);
    if (dragEl) { dragEl.classList.remove('dragging'); dragEl.style.transform = ''; dragEl = null; saveSessionSoon(); updateThumb(); }
    else if (downEl && !moved) { const idx = S.pages.findIndex(p => p.id == downEl.dataset.id); openReview(idx); }
    downEl = null;
  };
  g.addEventListener('pointerup', end);
  g.addEventListener('pointercancel', () => { clearTimeout(pressT); if (dragEl) { dragEl.classList.remove('dragging'); dragEl.style.transform = ''; dragEl = null; } downEl = null; });
  g.addEventListener('touchmove', e => { if (dragEl) e.preventDefault(); }, { passive: false });
  g.addEventListener('contextmenu', e => e.preventDefault());
})();
$('#btnPagesDone').onclick = () => openReview(Math.min(S.cur, S.pages.length - 1));

/* ---------------- export ---------------- */
function defaultTitle() {
  const d = new Date(), z = n => String(n).padStart(2, '0');
  return `Скан ${z(d.getDate())}.${z(d.getMonth() + 1)}.${d.getFullYear()} ${z(d.getHours())}-${z(d.getMinutes())}`;
}
let exportFiles = null;
function openExport() {
  show('export');
  const t = $('#titleInput'); if (!t.value) t.value = defaultTitle();
  const n = S.pages.length;
  $('#exportSub').textContent = `JPEG · ${n} ${plural(n, 'зображення', 'зображення', 'зображень')}`;
  prepareFiles();
}
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
function safeName(s) { return (s || 'Скан').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'Скан'; }
async function prepareFiles() {
  const btn = $('#btnSave');
  exportFiles = null;
  if (!allDone()) {
    btn.disabled = true; btn.textContent = 'Обробка…';
    while (!allDone()) { await sleep(150); if (S.screen !== 'export') return; }
  }
  buildFiles();
  btn.disabled = false; btn.textContent = 'Зберегти';
}
function buildFiles() {
  const base = safeName($('#titleInput').value);
  const n = S.pages.length;
  exportFiles = S.pages.map((p, i) => new File([p.outBlob], n > 1 ? `${base} ${i + 1}.jpg` : `${base}.jpg`, { type: 'image/jpeg', lastModified: Date.now() }));
}
$('#titleInput').addEventListener('input', () => { if (allDone()) buildFiles(); });
$('#titleInput').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });
$('#btnExportBack').onclick = () => openReview(S.cur);
$('#btnSave').onclick = async () => {
  if (!exportFiles) return;
  const files = exportFiles;
  const canShare = navigator.canShare && navigator.share && navigator.canShare({ files });
  if (canShare) {
    try {
      await navigator.share({ files });
      finishExport();
    } catch (e) {
      if (e && e.name === 'AbortError') return; // user cancelled
      console.warn(e); openManual(files);
    }
  } else openManual(files);
};
function finishExport() {
  toast('Збережено');
  clearAll(); $('#titleInput').value = '';
  show('camera');
}
let manualURLs = [];
function openManual(files) {
  manualURLs.forEach(u => URL.revokeObjectURL(u)); manualURLs = [];
  const box = $('#manualList'); box.innerHTML = '';
  for (const f of files) {
    const u = URL.createObjectURL(f); manualURLs.push(u);
    const im = document.createElement('img'); im.src = u; im.alt = f.name;
    const a = document.createElement('a'); a.href = u; a.download = f.name; a.textContent = 'Завантажити ' + f.name;
    box.append(im, a);
  }
  show('manual');
}
$('#btnManualBack').onclick = () => show('export');
$('#btnManualDone').onclick = () => finishExport();

/* ---------------- session persistence (IndexedDB) ---------------- */
let dbP = null;
function db() {
  if (!dbP) dbP = new Promise((res, rej) => {
    const r = indexedDB.open('lens', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbP;
}
async function idbPut(k, v) { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); }); }
async function idbGet(k) { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readonly'); const q = t.objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
let saveT = 0;
function saveSessionSoon() {
  clearTimeout(saveT);
  saveT = setTimeout(async () => {
    try {
      await idbPut('session', S.pages.map(p => ({ orig: p.orig, w: p.w, h: p.h, quad: p.quad, autoQuad: p.autoQuad, filter: p.filter, rot: p.rot, mode: p.mode })));
    } catch (e) { console.warn('session save', e); }
  }, 400);
}
function clearSession() { clearTimeout(saveT); idbPut('session', []).catch(() => {}); }
async function restoreSession() {
  try {
    const arr = await idbGet('session');
    if (!Array.isArray(arr) || !arr.length) return;
    for (const r of arr) {
      if (!(r.orig instanceof Blob)) continue;
      const p = newPage(r.orig, r.w, r.h, null, r.mode || 'document');
      Object.assign(p, { quad: r.quad, autoQuad: r.autoQuad, filter: r.filter, rot: r.rot || 0 });
      S.pages.push(p);
    }
  } catch (e) { console.warn('restore', e); }
}

/* ---------------- wiring & boot ---------------- */
$('#btnShutter').onclick = capture;
$('#btnImport').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = e => { const f = [...e.target.files]; e.target.value = ''; importFiles(f); };
$('#btnThumb').onclick = () => openReview(S.pages.length - 1);
$('#btnFlash').onclick = () => setTorch(!S.torch);
$('#btnRetryCam').onclick = () => onEnterCamera();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.screen === 'camera') {
    if (!S.stream || !S.stream.active) { S.stream = null; onEnterCamera(); }
    else video.play().catch(() => {});
  }
});
document.addEventListener('gesturestart', e => e.preventDefault());
document.addEventListener('dblclick', e => e.preventDefault(), { passive: false });

async function boot() {
  const m = lsGet('lens.mode', 'document'); if (MODES.some(x => x.id === m)) S.mode = m;
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  await restoreSession();
  const cvP = waitForCv().then(() => {
    S.cvReady = true;
    S.pages.forEach(p => { if (p.doneVer < p.ver) runQueue(); });
    runQueue();
  }).catch(e => {
    console.error(e);
    $('#loadingText').textContent = 'Не вдалося завантажити модуль обробки. Перевірте інтернет і перезапустіть.';
    throw e;
  });
  // Show camera quickly; OpenCV keeps loading in the background (first launch only is slow).
  const first = Promise.race([cvP.catch(() => {}), sleep(1500)]);
  await first;
  if (!S.cvReady) $('#loadingText').textContent = 'Перший запуск: завантаження модуля обробки…';
  try { await cvP; } catch { return; }
  show('camera');
}
boot();
