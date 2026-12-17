(async function () {
'use strict';

// ======================================================================
// helpers
// ======================================================================
const $ = (s, r = document) => r.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rad = d => d * Math.PI / 180;
const fmtDate = t => t ? new Date(t).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
const isTyping = e => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && e.target.type !== 'range';

function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
function pickFiles(input) {
  return new Promise(res => {
    input.value = '';
    input.onchange = () => res([...input.files]);
    input.click();
  });
}

// ======================================================================
// pdf.js (bundled inside this file)
// ======================================================================
function b64url(id) {
  const b = atob($('#' + id).textContent.replace(/\s+/g, ''));
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return URL.createObjectURL(new Blob([u], { type: 'text/javascript' }));
}
let pdfjsLib = null;
async function getPdfjs() {
  if (!pdfjsLib) {
    pdfjsLib = await import(b64url('pdfjs-lib'));
    pdfjsLib.GlobalWorkerOptions.workerSrc = b64url('pdfjs-worker');
  }
  return pdfjsLib;
}

// ======================================================================
// storage (IndexedDB)
// ======================================================================
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('drawing-photo-pins', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('projects', { keyPath: 'id' });
        d.createObjectStore('blobs', { keyPath: 'id' }).createIndex('project', 'project');
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(store, mode);
      let out; const r = fn(t.objectStore(store));
      if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('Storage aborted (disk full?)'));
    });
  },
  putProject(p) { return this.tx('projects', 'readwrite', s => s.put(p)); },
  getProject(id) { return this.tx('projects', 'readonly', s => s.get(id)); },
  listProjects() { return this.tx('projects', 'readonly', s => s.getAll()); },
  putBlob(project, id, blob) { return this.tx('blobs', 'readwrite', s => s.put({ id, project, blob })); },
  getBlob(id) { return this.tx('blobs', 'readonly', s => s.get(id)).then(r => r && r.blob); },
  deleteBlob(id) { return this.tx('blobs', 'readwrite', s => s.delete(id)); },
  async deleteProject(id) {
    await this.tx('projects', 'readwrite', s => s.delete(id));
    await new Promise((res, rej) => {
      const t = this.db.transaction('blobs', 'readwrite'); const st = t.objectStore('blobs');
      const r = st.index('project').openKeyCursor(IDBKeyRange.only(id));
      r.onsuccess = () => { const c = r.result; if (c) { st.delete(c.primaryKey); c.continue(); } };
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  }
};

// ======================================================================
// state
// ======================================================================
let P = null;               // current project
let curSheet = null;        // current sheet object
let selId = null;           // selected pin id
let mode = 'select';        // 'select' | 'add'
const urlCache = new Map(), pdfCache = new Map(), bmpCache = new Map();

const sheetById = id => P.sheets.find(s => s.id === id);
const pinById = id => P.pins.find(p => p.id === id);
const srcById = id => P.sources.find(s => s.id === id);
const selPin = () => selId ? pinById(selId) : null;

async function blobURL(id) {
  if (!urlCache.has(id)) {
    const b = await DB.getBlob(id);
    if (!b) return '';
    urlCache.set(id, URL.createObjectURL(b));
  }
  return urlCache.get(id);
}
function loadPdf(src) {
  if (!pdfCache.has(src.id)) pdfCache.set(src.id, (async () => {
    const lib = await getPdfjs();
    const b = await DB.getBlob(src.blobId);
    return lib.getDocument({ data: new Uint8Array(await b.arrayBuffer()), isEvalSupported: false }).promise;
  })());
  return pdfCache.get(src.id);
}
function loadBitmap(src) {
  if (!bmpCache.has(src.id)) bmpCache.set(src.id, DB.getBlob(src.blobId).then(b => createImageBitmap(b)));
  return bmpCache.get(src.id);
}

let saveTimer = null;
function setSaveState(s) { $('#saveState').textContent = s; }
function touch() {
  if (!P) return;
  P.updated = Date.now(); setSaveState('Saving…');
  clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 350);
}
async function flushSave() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!P) return;
  try { await DB.putProject(P); setSaveState('All changes saved'); }
  catch (e) { setSaveState('⚠ Not saved'); toast('Could not save: ' + e.message, 8000); }
}
document.addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) flushSave(); });
window.addEventListener('beforeunload', () => { if (saveTimer) flushSave(); });

// ======================================================================
// EXIF (photo date + compass heading)
// ======================================================================
async function readExif(file) {
  const out = { date: null, heading: null };
  try {
    const dv = new DataView(await file.slice(0, 262144).arrayBuffer());
    if (dv.getUint16(0) !== 0xFFD8) return out;
    let o = 2;
    while (o < dv.byteLength - 10) {
      const m = dv.getUint16(o), len = dv.getUint16(o + 2);
      if ((m & 0xFF00) !== 0xFF00) break;
      if (m === 0xFFE1 && dv.getUint32(o + 4) === 0x45786966) {
        const t = o + 10, le = dv.getUint16(t) === 0x4949;
        const g16 = p => dv.getUint16(p, le), g32 = p => dv.getUint32(p, le);
        const ifd = off => {
          const n = g16(t + off), r = {};
          for (let i = 0; i < n; i++) { const e = t + off + 2 + i * 12; r[g16(e)] = { count: g32(e + 4), vo: e + 8 }; }
          return r;
        };
        const str = en => {
          if (!en) return null;
          const p = en.count > 4 ? t + g32(en.vo) : en.vo; let s = '';
          for (let i = 0; i < en.count - 1; i++) s += String.fromCharCode(dv.getUint8(p + i));
          return s;
        };
        const i0 = ifd(g32(t + 4));
        let s = null;
        if (i0[0x8769]) { const ex = ifd(g32(i0[0x8769].vo)); s = str(ex[0x9003]) || str(ex[0x9004]); }
        s = s || str(i0[0x0132]);
        const mm = s && s.match(/(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/);
        if (mm) out.date = new Date(+mm[1], mm[2] - 1, +mm[3], +mm[4], +mm[5], +mm[6]).getTime();
        if (i0[0x8825]) {
          const gps = ifd(g32(i0[0x8825].vo));
          if (gps[0x11]) {
            const p = t + g32(gps[0x11].vo), den = g32(p + 4);
            if (den) out.heading = ((g32(p) / den) % 360 + 360) % 360;
          }
        }
        return out;
      }
      o += 2 + len;
    }
  } catch (e) { /* not fatal */ }
  return out;
}

// ======================================================================
// photos
// ======================================================================
async function decodeImage(file) {
  try { return await createImageBitmap(file); } catch (e) { /* fall through */ }
  const url = URL.createObjectURL(file);
  try { const img = new Image(); img.src = url; await img.decode(); return await createImageBitmap(img); }
  finally { URL.revokeObjectURL(url); }
}
function toJpeg(bmp, max, q) {
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  const x = c.getContext('2d'); x.imageSmoothingQuality = 'high';
  x.drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, 'image/jpeg', q));
}
async function importPhoto(f) {
  const ex = await readExif(f);
  const bmp = await decodeImage(f);
  const full = await toJpeg(bmp, 3200, 0.88), thumb = await toJpeg(bmp, 420, 0.8);
  const ph = { id: uid(), blobId: uid(), thumbId: uid(), name: f.name, taken: ex.date || f.lastModified || Date.now(), heading: ex.heading, w: bmp.width, h: bmp.height };
  bmp.close && bmp.close();
  await DB.putBlob(P.id, ph.blobId, full);
  await DB.putBlob(P.id, ph.thumbId, thumb);
  return ph;
}
const isImageFile = f => (f.type && f.type.startsWith('image/')) || /\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(f.name);
const isPdfFile = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

async function addPhotos(pin, files) {
  const imgs = [...files].filter(isImageFile);
  if (!imgs.length) return;
  toast(`Adding ${imgs.length} photo${imgs.length > 1 ? 's' : ''}…`, 120000);
  let ok = 0; const bad = [];
  for (const f of imgs) {
    try {
      const ph = await importPhoto(f);
      pin.photos.push(ph); ok++;
      const sh = sheetById(pin.sheetId);
      if (pin.dir == null && ph.heading != null && sh && sh.north != null) pin.dir = (ph.heading + sh.north + 360) % 360;
    } catch (e) { console.warn(e); bad.push(f.name); }
  }
  touch(); drawPins(); renderPinList();
  if (selId === pin.id) renderPanel();
  toast(bad.length ? `Added ${ok}. Could not read: ${bad.join(', ')} (HEIC? see the ? help)` : `Added ${ok} photo${ok !== 1 ? 's' : ''} to pin #${pin.no}. Tap 📄 Save PDF to export.`, bad.length ? 9000 : 3500);
}

// ======================================================================
// drawings
// ======================================================================
async function guessSheetNumber(page, vp) {
  // look for a sheet number like A-101 / S2.01 / M101 in the lower-right title block
  try {
    const tc = await page.getTextContent();
    let best = null;
    for (const it of tc.items) {
      const s = (it.str || '').trim();
      if (!/^[A-Z]{1,3}[-\s.]?\d{1,3}(\.\d{1,3})?[A-Z]?$/.test(s)) continue;
      const [x, y] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
      if (x < vp.width * 0.6 || y < vp.height * 0.6) continue;
      const size = Math.hypot(it.transform[0], it.transform[1]);
      if (!best || size > best.size) best = { s, size };
    }
    return best && best.s;
  } catch (e) { return null; }
}
async function addDrawingFiles(files) {
  let added = 0, firstId = null;
  toast('Reading drawings…', 120000);
  for (const f of files) {
    const pdf = isPdfFile(f), img = !pdf && isImageFile(f);
    if (!pdf && !img) { toast(`Skipped ${f.name} (not a PDF or image)`); continue; }
    const src = { id: uid(), name: f.name, type: pdf ? 'pdf' : 'image', blobId: uid() };
    await DB.putBlob(P.id, src.blobId, f);
    P.sources.push(src);
    const base = f.name.replace(/\.[^.]+$/, '');
    try {
      if (pdf) {
        const doc = await loadPdf(src);
        let labels = null; try { labels = await doc.getPageLabels(); } catch (e) { }
        for (let i = 1; i <= doc.numPages; i++) {
          const page = await doc.getPage(i), vp = page.getViewport({ scale: 1 });
          const num = await guessSheetNumber(page, vp);
          const name = num || (labels && labels[i - 1]) || (doc.numPages > 1 ? `${base} p${i}` : base);
          const sh = { id: uid(), sourceId: src.id, page: i, name, w: vp.width, h: vp.height, north: null };
          P.sheets.push(sh); added++; firstId = firstId || sh.id;
        }
      } else {
        const bmp = await loadBitmap(src);
        const sh = { id: uid(), sourceId: src.id, page: 0, name: base, w: bmp.width, h: bmp.height, north: null };
        P.sheets.push(sh); added++; firstId = firstId || sh.id;
      }
    } catch (e) {
      console.error(e);
      P.sources = P.sources.filter(s => s !== src); DB.deleteBlob(src.blobId);
      toast(`Could not open ${f.name}: ${e.message}`, 8000);
    }
  }
  touch(); await flushSave();
  if (added) toast(`Added ${added} sheet${added > 1 ? 's' : ''}`);
  return firstId;
}

// render a region of a sheet (x,y,w,h in sheet units) into a new canvas at rs pixels per unit
async function rasterRegion(sh, x, y, w, h, rs, onTask) {
  const src = srcById(sh.sourceId);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * rs)); c.height = Math.max(1, Math.round(h * rs));
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  if (src.type === 'pdf') {
    const doc = await loadPdf(src);
    const page = await doc.getPage(sh.page);
    const v = page.getViewport({ scale: rs, offsetX: -x * rs, offsetY: -y * rs });
    const task = page.render({ canvasContext: ctx, viewport: v });
    onTask && onTask(task);
    await task.promise;
  } else {
    const bmp = await loadBitmap(src), k = bmp.width / sh.w;
    const sx = Math.max(0, x), sy = Math.max(0, y), ex = Math.min(sh.w, x + w), ey = Math.min(sh.h, y + h);
    if (ex > sx && ey > sy) { ctx.imageSmoothingQuality = 'high'; ctx.drawImage(bmp, sx * k, sy * k, (ex - sx) * k, (ey - sy) * k, (sx - x) * rs, (sy - y) * rs, (ex - sx) * rs, (ey - sy) * rs); }
  }
  return c;
}
// iPad Safari refuses canvases over ~16.7 million pixels, so stay under that everywhere
const AREA_CAP = 15e6;
const capRS = (w, h) => Math.sqrt(AREA_CAP / (w * h));
function freeCanvas(c) { if (c) { c.remove(); c.width = c.height = 0; } }

// ======================================================================
// viewer: pan / zoom / render
// ======================================================================
const viewer = $('#viewer'), stage = $('#stage'), svg = $('#pins');
const view = { s: 1, x: 0, y: 0 };
// a "base" canvas covers the whole sheet at modest resolution; a "detail" canvas covers just what is on screen at full sharpness
let baseCanvas = null, baseRS = 0, baseTok = 0, baseTask = null;
let detailCanvas = null, detailTok = 0, detailTask = null, renderTimer = null;

const toPage = (cx, cy) => [(cx - view.x) / view.s, (cy - view.y) / view.s];
const toScreen = (px, py) => [px * view.s + view.x, py * view.s + view.y];
function vrect() { return viewer.getBoundingClientRect(); }
function local(e) { const r = vrect(); return [e.clientX - r.left, e.clientY - r.top]; }

function applyView(noRender) {
  stage.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.s})`;
  drawPins();
  if (!noRender) { clearTimeout(renderTimer); renderTimer = setTimeout(renderDetail, 200); }
}
function fitScale() { const r = vrect(); return Math.min((r.width - 40) / curSheet.w, (r.height - 40) / curSheet.h); }
function fit(noRender) {
  if (!curSheet) return;
  const r = vrect(), s = fitScale();
  view.s = s; view.x = (r.width - curSheet.w * s) / 2; view.y = (r.height - curSheet.h * s) / 2;
  applyView(noRender);
}
const maxScale = () => Math.max(fitScale() * 40, 10);
function zoomAt(cx, cy, k) {
  if (!curSheet) return;
  const ns = clamp(view.s * k, fitScale() * 0.3, maxScale());
  k = ns / view.s;
  view.x = cx - (cx - view.x) * k; view.y = cy - (cy - view.y) * k; view.s = ns;
  applyView();
}
function centerOn(px, py, minScale) {
  const r = vrect();
  if (minScale && view.s < minScale) view.s = minScale;
  view.x = r.width / 2 - px * view.s; view.y = r.height / 2 - py * view.s;
  applyView();
}
const isCancel = e => e && (e.name === 'RenderingCancelledException' || /cancel/i.test(e.message || ''));

async function renderBase() {
  const sh = curSheet; if (!sh) return;
  const dpr = window.devicePixelRatio || 1;
  const rs = Math.min(fitScale() * dpr * 1.5, capRS(sh.w, sh.h));
  const tok = ++baseTok;
  if (baseTask) { try { baseTask.cancel(); } catch (e) { } }
  $('#loading').hidden = false;
  let c;
  try { c = await rasterRegion(sh, 0, 0, sh.w, sh.h, rs, t => { baseTask = t; }); }
  catch (e) {
    if (tok === baseTok) $('#loading').hidden = true;
    if (!isCancel(e)) { console.error(e); toast('Could not render this sheet: ' + e.message, 8000); }
    return;
  }
  if (tok !== baseTok || sh !== curSheet) { freeCanvas(c); return; }
  baseTask = null;
  c.className = 'base'; c.style.width = sh.w + 'px'; c.style.height = sh.h + 'px';
  freeCanvas(baseCanvas); stage.prepend(c); baseCanvas = c; baseRS = rs;
  $('#loading').hidden = true;
  renderDetail();
}
async function renderDetail() {
  const sh = curSheet; if (!sh || !baseCanvas) return;
  const dpr = window.devicePixelRatio || 1, need = view.s * dpr;
  if (need <= baseRS * 1.15) { detailTok++; freeCanvas(detailCanvas); detailCanvas = null; return; }
  const r = vrect();
  let [x0, y0] = toPage(0, 0), [x1, y1] = toPage(r.width, r.height);
  const mx = (x1 - x0) * 0.12, my = (y1 - y0) * 0.12;
  x0 = Math.max(0, x0 - mx); y0 = Math.max(0, y0 - my); x1 = Math.min(sh.w, x1 + mx); y1 = Math.min(sh.h, y1 + my);
  if (x1 <= x0 || y1 <= y0) return;
  const rs = Math.min(need, capRS(x1 - x0, y1 - y0));
  const tok = ++detailTok;
  if (detailTask) { try { detailTask.cancel(); } catch (e) { } }
  let c;
  try { c = await rasterRegion(sh, x0, y0, x1 - x0, y1 - y0, rs, t => { detailTask = t; }); }
  catch (e) { if (!isCancel(e)) console.error(e); return; }
  if (tok !== detailTok || sh !== curSheet) { freeCanvas(c); return; }
  detailTask = null;
  c.className = 'detail';
  Object.assign(c.style, { left: x0 + 'px', top: y0 + 'px', width: (x1 - x0) + 'px', height: (y1 - y0) + 'px' });
  freeCanvas(detailCanvas); stage.appendChild(c); detailCanvas = c;
}
function clearCanvases() {
  baseTok++; detailTok++;
  freeCanvas(baseCanvas); freeCanvas(detailCanvas); baseCanvas = detailCanvas = null; baseRS = 0;
}

async function openSheet(id) {
  const sh = sheetById(id);
  if (!sh) return;
  curSheet = sh; P.lastSheet = id;
  if (selPin() && selPin().sheetId !== id) selId = null;
  clearCanvases();
  stage.style.width = sh.w + 'px'; stage.style.height = sh.h + 'px';
  stage.hidden = false; $('#emptyMsg').hidden = true;
  fit(true);
  renderSheetList(); renderPanel();
  closeDrawerIfNarrow(); gps.centered = false; updateGpsBadge();
  await renderBase();
}
function showEmptySheet() {
  curSheet = null; selId = null; clearCanvases();
  stage.hidden = true; svg.innerHTML = '';
  $('#emptyMsg').hidden = false; renderPanel(); renderSheetList();
}

// ---------- pins drawing ----------
function conePath(dir, fov, R) {
  const a1 = rad(dir - fov / 2), a2 = rad(dir + fov / 2);
  const large = fov > 180 ? 1 : 0;
  return `M0 0L${(R * Math.sin(a1)).toFixed(1)} ${(-R * Math.cos(a1)).toFixed(1)}A${R} ${R} 0 ${large} 1 ${(R * Math.sin(a2)).toFixed(1)} ${(-R * Math.cos(a2)).toFixed(1)}Z`;
}
const HANDLE_R = 100;
function drawPins() {
  if (!curSheet) { svg.innerHTML = ''; return; }
  let h = '';
  const pins = P.pins.filter(p => p.sheetId === curSheet.id);
  // selected pin last so it's on top
  pins.sort((a, b) => (a.id === selId) - (b.id === selId));
  for (const p of pins) {
    const [sx, sy] = toScreen(p.x * curSheet.w, p.y * curSheet.h);
    const sel = p.id === selId;
    h += `<g class="pin${sel ? ' sel' : ''}${p.photos.length ? ' has' : ''}" data-pin="${p.id}" transform="translate(${sx.toFixed(1)} ${sy.toFixed(1)})">`;
    h += `<title>#${p.no} ${esc(p.title || '')} (${p.photos.length} photo${p.photos.length !== 1 ? 's' : ''})</title>`;
    if (p.dir != null) h += `<path class="cone" d="${conePath(p.dir, p.fov || 60, sel ? 85 : 55)}"/>`;
    if (sel) {
      const d = rad(p.dir ?? 0), hx = (HANDLE_R * Math.sin(d)).toFixed(1), hy = (-HANDLE_R * Math.cos(d)).toFixed(1);
      h += `<line class="hline" x1="0" y1="0" x2="${hx}" y2="${hy}"/><circle class="hit" data-handle="1" cx="${hx}" cy="${hy}" r="24"/><circle class="handle${p.dir == null ? ' ghost' : ''}" data-handle="1" cx="${hx}" cy="${hy}" r="11"><title>Drag to set the direction you were facing</title></circle>`;
    }
    h += `<circle class="hit" r="24"/><circle class="dot" r="14"/><text class="num" dy="4.3">${p.no}</text></g>`;
  }
  svg.innerHTML = h + gpsSvg() + measureSvg();
}

// draw a pin onto a 2d canvas (locator maps + report)
function paintPin(ctx, x, y, p, k, label = true) {
  if (p.dir != null) {
    const R = 60 * k, a1 = rad(p.dir - (p.fov || 60) / 2 - 90), a2 = rad(p.dir + (p.fov || 60) / 2 - 90);
    ctx.beginPath(); ctx.moveTo(x, y); ctx.arc(x, y, R, a1, a2); ctx.closePath();
    ctx.fillStyle = 'rgba(37,99,235,.28)'; ctx.fill();
    ctx.lineWidth = 2 * k; ctx.strokeStyle = '#2563eb'; ctx.stroke();
  }
  ctx.beginPath(); ctx.arc(x, y, 13 * k, 0, Math.PI * 2);
  ctx.fillStyle = '#d97706'; ctx.fill(); ctx.lineWidth = 3 * k; ctx.strokeStyle = '#fff'; ctx.stroke();
  if (label) {
    ctx.fillStyle = '#fff'; ctx.font = `700 ${Math.round(13 * k)}px system-ui,sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(p.no), x, y + 0.5 * k);
  }
}
// a sharp crop of the sheet around a pin, with the pin drawn on it
async function locatorCanvas(sh, p, W, H, zoomFrac = 0.2) {
  const cropW = Math.min(sh.w, Math.max(sh.w, sh.h) * zoomFrac), cropH = cropW * H / W;
  const c = await rasterRegion(sh, p.x * sh.w - cropW / 2, p.y * sh.h - cropH / 2, cropW, cropH, W / cropW);
  paintPin(c.getContext('2d'), c.width / 2, c.height / 2, p, Math.max(1, W / 320));
  return c;
}

// ---------- pointer interaction ----------
const pointers = new Map();
let drag = null;
viewer.addEventListener('pointerdown', e => {
  if (!curSheet || e.target.closest('#zoomctl, .msg .btn')) return;
  if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
  const [cx, cy] = local(e);
  pointers.set(e.pointerId, { x: cx, y: cy });
  viewer.setPointerCapture(e.pointerId);
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    drag = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y), m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, s: view.s, vx: view.x, vy: view.y };
    return;
  }
  const handle = e.target.closest('[data-handle]'), pinEl = e.target.closest('[data-pin]');
  if (handle && selPin()) drag = { type: 'rotate', pin: selPin() };
  else if (pinEl && e.button === 0) {
    const p = pinById(pinEl.dataset.pin);
    // a pin can only be dragged once it is selected, so panning across pins never moves them by accident
    if (selId !== p.id) { select(p.id); drag = { type: 'pan', sx: cx, sy: cy, vx: view.x, vy: view.y, moved: false, picked: true }; }
    else drag = { type: 'movepin', pin: p, sx: cx, sy: cy, moved: false };
  } else drag = { type: 'pan', sx: cx, sy: cy, vx: view.x, vy: view.y, moved: false };
});
viewer.addEventListener('pointermove', e => {
  if (!pointers.has(e.pointerId)) return;
  const [cx, cy] = local(e);
  pointers.set(e.pointerId, { x: cx, y: cy });
  if (!drag) return;
  if (drag.type === 'pinch') {
    if (pointers.size < 2) return;
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y), m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const fs = fitScale();
    view.s = clamp(drag.s * d / drag.d, fs * 0.3, Math.max(fs * 60, 12));
    const k = view.s / drag.s;
    view.x = m.x - (drag.m.x - drag.vx) * k; view.y = m.y - (drag.m.y - drag.vy) * k;
    applyView();
  } else if (drag.type === 'pan') {
    if (!drag.moved && Math.hypot(cx - drag.sx, cy - drag.sy) > 4) { drag.moved = true; viewer.classList.add('panning'); }
    if (drag.moved) { view.x = drag.vx + cx - drag.sx; view.y = drag.vy + cy - drag.sy; applyView(); }
  } else if (drag.type === 'movepin') {
    if (!drag.moved && Math.hypot(cx - drag.sx, cy - drag.sy) > 4) drag.moved = true;
    if (drag.moved) {
      const [px, py] = toPage(cx, cy);
      drag.pin.x = clamp(px / curSheet.w, 0, 1); drag.pin.y = clamp(py / curSheet.h, 0, 1);
      drawPins();
    }
  } else if (drag.type === 'rotate') {
    const p = drag.pin, [sx, sy] = toScreen(p.x * curSheet.w, p.y * curSheet.h);
    let a = Math.atan2(cx - sx, -(cy - sy)) * 180 / Math.PI;
    if (!e.shiftKey) a = Math.round(a / 5) * 5;
    p.dir = (a + 360) % 360;
    drawPins(); updateDirUI();
  }
});
function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  const [cx, cy] = local(e);
  pointers.delete(e.pointerId);
  viewer.classList.remove('panning');
  const d = drag; drag = null;
  if (!d) return;
  if (d.type === 'pan' && !d.moved && !d.picked && e.type === 'pointerup') {
    if (mode === 'add') addPinAt(cx, cy);
    else if (mode === 'anchor') setAnchorAt(cx, cy);
    else if (mode === 'measure') measureTap(cx, cy);
    else if (selId) select(null);
  } else if ((d.type === 'movepin' && d.moved) || d.type === 'rotate') {
    touch(); renderPanelMetaOnly();
  }
}
viewer.addEventListener('pointerup', endPointer);
viewer.addEventListener('pointercancel', endPointer);
viewer.addEventListener('wheel', e => {
  if (!curSheet) return;
  e.preventDefault();
  const [cx, cy] = local(e);
  let dy = e.deltaY; if (e.deltaMode === 1) dy *= 16;
  zoomAt(cx, cy, Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018)));
}, { passive: false });
viewer.addEventListener('dblclick', e => {
  if (!curSheet || e.target.closest('[data-pin], #zoomctl')) return;
  const [cx, cy] = local(e); zoomAt(cx, cy, 2);
});
$('#zIn').onclick = () => { const r = vrect(); zoomAt(r.width / 2, r.height / 2, 1.5); };
$('#zOut').onclick = () => { const r = vrect(); zoomAt(r.width / 2, r.height / 2, 1 / 1.5); };
window.addEventListener('resize', () => { if (curSheet) applyView(); });

// ---------- pins ----------
const MODE_HINTS = { add: "Tap the drawing where you're standing", anchor: "Tap the spot on the drawing where you're standing now", measure: 'Tap one end of a known length' };
function setMode(m) {
  mode = m;
  viewer.classList.toggle('adding', m !== 'select');
  $('#btnPin').classList.toggle('on', m === 'add');
  $('#modeHint').hidden = m === 'select';
  if (MODE_HINTS[m]) $('#modeHint').textContent = MODE_HINTS[m] + ' · Esc to cancel';
  if (m !== 'measure' && measurePts.length) { measurePts = []; drawPins(); }
}
function addPinAt(cx, cy, files) {
  const [px, py] = toPage(cx, cy);
  if (px < 0 || py < 0 || px > curSheet.w || py > curSheet.h) { toast('Click on the drawing itself'); return null; }
  const pin = { id: uid(), no: P.nextPinNo++, sheetId: curSheet.id, x: px / curSheet.w, y: py / curSheet.h, dir: null, fov: 60, title: '', notes: '', created: Date.now(), photos: [] };
  P.pins.push(pin);
  setMode('select'); select(pin.id); touch(); renderPinList(); renderSheetList();
  if (files) addPhotos(pin, files);
  else pickFiles($('#fCamera')).then(fs => { if (fs.length) addPhotos(pin, fs); });
  return pin;
}
async function deletePin(p) {
  if (!confirm(`Delete pin #${p.no}${p.photos.length ? ` and its ${p.photos.length} photo${p.photos.length > 1 ? 's' : ''}` : ''}?`)) return;
  for (const ph of p.photos) { DB.deleteBlob(ph.blobId); DB.deleteBlob(ph.thumbId); }
  P.pins = P.pins.filter(x => x !== p);
  if (selId === p.id) selId = null;
  touch(); drawPins(); renderPanel(); renderPinList(); renderSheetList();
}
function select(id) {
  selId = id; drawPins(); renderPanel();
  document.querySelectorAll('#pinList li').forEach(li => li.classList.toggle('on', li.dataset.id === id));
}
function closeDrawerIfNarrow() { if (window.innerWidth < 1000) document.body.classList.remove('drawer'); }
$('#btnDrawer').onclick = () => document.body.classList.toggle('drawer');
async function goToPin(id) {
  const p = pinById(id); if (!p) return;
  if (!curSheet || curSheet.id !== p.sheetId) await openSheet(p.sheetId);
  select(id);
  centerOn(p.x * curSheet.w, p.y * curSheet.h, fitScale() * 2.5);
}

// ======================================================================
// GPS "you are here"
// One starting point (a spot on the drawing + the GPS fix taken there),
// the drawing scale (read off the sheet, picked, or measured) and plan north
// are enough to turn every new GPS fix into a spot on the drawing.
// ======================================================================
const FT_PER_M = 3.28084;
const gps = { on: false, watch: null, fix: null, recent: [], follow: false, centered: false };
const ARCH_SCALES = [[16, '1/16" = 1\'-0"'], [32 / 3, '3/32" = 1\'-0"'], [8, '1/8" = 1\'-0"'], [16 / 3, '3/16" = 1\'-0"'], [4, '1/4" = 1\'-0"'], [8 / 3, '3/8" = 1\'-0"'], [2, '1/2" = 1\'-0"'], [4 / 3, '3/4" = 1\'-0"'], [1, '1" = 1\'-0"']];
const ENG_SCALES = [10, 20, 30, 40, 50, 60, 80, 100, 200].map(n => [n, `1" = ${n}'`]);

// look for a drawing scale in the sheet's text, e.g. 1/8" = 1'-0", 1" = 20', 1:100
function scaleFromText(text) {
  const t = text.replace(/[\u201C\u201D\u2033]/g, '"').replace(/[\u2018\u2019\u2032]/g, "'").replace(/\s+/g, ' ');
  const found = new Map();
  const add = (ftPerIn, label) => { if (ftPerIn > 0 && ftPerIn < 2000) { const k = ftPerIn.toFixed(4); found.set(k, { ftPerIn, label, n: (found.get(k)?.n || 0) + 1 }); } };
  let m;
  const arch = /(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)\s*"\s*=\s*1\s*'\s*-?\s*0\s*"?/g;
  while ((m = arch.exec(t))) {
    const s = m[1].trim(); let v;
    if (/\s/.test(s)) { const [w, f] = s.split(/\s+/); const [a, b] = f.split('/'); v = +w + a / b; }
    else if (s.includes('/')) { const [a, b] = s.split('/'); v = a / b; } else v = +s;
    if (v) add(1 / v, `${s}" = 1'-0"`);
  }
  const eng = /\b1\s*"\s*=\s*(\d+(?:\.\d+)?)\s*'(?!\s*-?\s*0\s*")/g;
  while ((m = eng.exec(t))) add(+m[1], `1" = ${m[1]}'`);
  const ratio = /SCALE[^0-9]{0,6}1\s*:\s*(\d{2,4})\b/gi;
  while ((m = ratio.exec(t))) add(+m[1] / 12, `1:${m[1]}`);
  return [...found.values()].sort((a, b) => b.n - a.n)[0] || null;
}
async function ensureScaleGuess(sh) {
  if (sh.scaleGuess !== undefined) return sh.scaleGuess;
  sh.scaleGuess = null;
  const src = srcById(sh.sourceId);
  if (src.type === 'pdf') {
    try {
      const page = await (await loadPdf(src)).getPage(sh.page);
      const tc = await page.getTextContent();
      sh.scaleGuess = scaleFromText(tc.items.map(i => i.str).join(' '));
    } catch (e) { console.warn(e); }
  }
  // use it straight away if nothing has been chosen yet
  if (sh.scaleGuess && !sh.ftPerUnit) { sh.ftPerUnit = sh.scaleGuess.ftPerIn / 72; sh.scaleLabel = sh.scaleGuess.label + ' (read from drawing)'; }
  touch();
  return sh.scaleGuess;
}
const gpsReady = sh => !!(sh && sh.ftPerUnit && sh.north != null && sh.anchor);
const fmtFt = ft => ft >= 100 ? Math.round(ft) + ' ft' : ft.toFixed(0) + ' ft';
function parseFeet(s) {
  s = String(s || '').trim().replace(/[\u2018\u2019\u2032]/g, "'").replace(/[\u201C\u201D\u2033]/g, '"');
  let m = s.match(/^(\d+(?:\.\d+)?)\s*'\s*-?\s*(\d+(?:\.\d+)?)?\s*(?:"|in)?$/);
  if (m) return +m[1] + (m[2] ? m[2] / 12 : 0);
  m = s.match(/^(\d+(?:\.\d+)?)\s*(?:"|in)$/); if (m) return m[1] / 12;
  m = s.match(/^(\d+(?:\.\d+)?)\s*(?:ft|feet)?$/i); if (m) return +m[1];
  m = s.match(/^(\d+(?:\.\d+)?)\s*m$/i); if (m) return m[1] * FT_PER_M;
  return NaN;
}
function gpsToSheet(sh, lat, lon) {
  const a = sh.anchor, la = rad(a.lat);
  const mLat = 111132.92 - 559.82 * Math.cos(2 * la) + 1.175 * Math.cos(4 * la), mLon = 111412.84 * Math.cos(la) - 93.5 * Math.cos(3 * la);
  const E = (lon - a.lon) * mLon * FT_PER_M, N = (lat - a.lat) * mLat * FT_PER_M, th = rad(sh.north);
  const dx = E * Math.cos(th) + N * Math.sin(th), dy = E * Math.sin(th) - N * Math.cos(th);
  return [a.x * sh.w + dx / sh.ftPerUnit, a.y * sh.h + dy / sh.ftPerUnit];
}
function avgFix() {   // average of the last few seconds of fixes, better ones counting more
  const now = Date.now(), rs = gps.recent.filter(f => now - f.t < 10000);
  if (!rs.length) return null;
  let w = 0, lat = 0, lon = 0;
  for (const f of rs) { const k = 1 / Math.max(1, f.acc) ** 2; w += k; lat += f.lat * k; lon += f.lon * k; }
  return { lat: lat / w, lon: lon / w, acc: Math.min(...rs.map(f => f.acc)), n: rs.length };
}
function gpsStart() {
  if (!navigator.geolocation) { toast('This device has no location service', 6000); return false; }
  if (gps.on) return true;
  gps.on = true; gps.centered = false; $('#btnGps').classList.add('on');
  gps.watch = navigator.geolocation.watchPosition(onFix, onGpsErr, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  updateGpsBadge(); return true;
}
function gpsStop() {
  if (gps.watch != null) navigator.geolocation.clearWatch(gps.watch);
  Object.assign(gps, { on: false, watch: null, fix: null, recent: [] });
  $('#btnGps').classList.remove('on'); updateGpsBadge(); drawPins();
}
function onFix(pos) {
  const c = pos.coords;
  gps.fix = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, heading: c.heading, speed: c.speed, t: Date.now() };
  gps.recent.push(gps.fix); if (gps.recent.length > 30) gps.recent.shift();
  if (curSheet && gpsReady(curSheet)) {
    const [x, y] = gpsToSheet(curSheet, gps.fix.lat, gps.fix.lon);
    if (gps.follow || !gps.centered) { gps.centered = true; centerOn(x, y); }
  }
  drawPins(); updateGpsBadge();
}
function onGpsErr(e) {
  if (e.code === 1) { toast('Location is blocked. On the iPad: Settings › Privacy & Security › Location Services › Safari Websites › While Using the App.', 12000); gpsStop(); }
  else if (!gps.fix || Date.now() - gps.fix.t > 30000) toast('Still waiting for a GPS signal. Try outside, away from steel and concrete.', 5000);
}
function updateGpsBadge() {
  const b = $('#gpsBadge');
  if (!gps.on) { b.hidden = true; return; }
  b.hidden = false;
  const sh = curSheet;
  if (!sh || !gpsReady(sh)) { b.textContent = '🛰 GPS on · finish setup in the side panel'; b.className = 'warn'; return; }
  if (!gps.fix) { b.textContent = '🛰 Getting a GPS fix…'; b.className = ''; return; }
  const ft = gps.fix.acc * FT_PER_M;
  b.textContent = `🛰 You are here ±${fmtFt(ft)}` + (gps.follow ? ' · following' : '');
  b.className = ft > 60 ? 'warn' : '';
}
// the blue dot (called from drawPins)
function gpsSvg() {
  const sh = curSheet;
  let h = '';
  if (sh && sh.north != null) {   // north arrow in the corner
    h += `<g class="north" transform="translate(42 ${vrect().height - 46}) rotate(${sh.north})"><circle r="22"/><path d="M0 -17 L7 6 L0 1 L-7 6 Z"/><text y="-24" transform="rotate(${-sh.north} 0 -29)">N</text></g>`;
  }
  if (!gps.on || !gps.fix || !gpsReady(sh)) return h;
  if (sh.anchor) { const [ax, ay] = toScreen(sh.anchor.x * sh.w, sh.anchor.y * sh.h); h += `<g class="anchor" transform="translate(${ax.toFixed(1)} ${ay.toFixed(1)})"><path d="M-7 0H7M0 -7V7"/></g>`; }
  const [px, py] = gpsToSheet(sh, gps.fix.lat, gps.fix.lon), [sx, sy] = toScreen(px, py);
  const r = gps.fix.acc * FT_PER_M / sh.ftPerUnit * view.s;
  h += `<g class="me" transform="translate(${sx.toFixed(1)} ${sy.toFixed(1)})"><circle class="acc" r="${Math.max(10, r).toFixed(1)}"/>`;
  if (gps.fix.heading != null && !isNaN(gps.fix.heading) && gps.fix.speed > 0.4) h += `<path class="hd" transform="rotate(${(gps.fix.heading + sh.north) % 360})" d="M0 -26 L8 -12 L-8 -12 Z"/>`;
  h += `<circle class="dot" r="8"/></g>`;
  return h;
}
function myScreenPos() {
  if (!gps.on || !gps.fix || !gpsReady(curSheet)) return null;
  const [px, py] = gpsToSheet(curSheet, gps.fix.lat, gps.fix.lon);
  if (px < 0 || py < 0 || px > curSheet.w || py > curSheet.h) return null;
  return toScreen(px, py);
}
// set the starting point: the user taps where they are standing, we take a GPS fix there
async function setAnchorAt(cx, cy) {
  const sh = curSheet, [px, py] = toPage(cx, cy);
  if (px < 0 || py < 0 || px > sh.w || py > sh.h) { toast('Tap on the drawing itself'); return; }
  setMode('select');
  if (!gpsStart()) return;
  const t0 = Date.now(); gps.recent = gps.recent.filter(f => t0 - f.t < 3000);
  toast('Hold still, getting a GPS fix…', 20000);
  // wait up to 12 s for a few readings, stop early once accuracy is good
  while (Date.now() - t0 < 12000) {
    await new Promise(r => setTimeout(r, 1000));
    if (!gps.on) return;
    const f = avgFix();
    if (f && Date.now() - t0 > 4000 && f.acc < 10) break;
  }
  const f = avgFix();
  if (!f) { toast('No GPS fix yet. Try again outside or near a window.', 8000); return; }
  sh.anchor = { x: px / sh.w, y: py / sh.h, lat: f.lat, lon: f.lon, acc: f.acc, t: Date.now() };
  touch(); gps.centered = false; drawPins(); updateGpsBadge();
  if (!selId) renderPanel();
  toast(`Starting point set (GPS ±${fmtFt(f.acc * FT_PER_M)}). Walk around and the blue dot follows you.`, 6000);
}
let measurePts = [];
async function measureTap(cx, cy) {
  const [px, py] = toPage(cx, cy);
  measurePts.push([px, py]); drawPins();
  if (measurePts.length < 2) { $('#modeHint').textContent = 'Now tap the other end'; return; }
  const [[x1, y1], [x2, y2]] = measurePts, d = Math.hypot(x2 - x1, y2 - y1);
  setMode('select');
  const ans = prompt('Real length between the two points?\nExamples: 24\'-6"   30 ft   12.5', '');
  measurePts = []; drawPins();
  const ft = parseFeet(ans);
  if (!ans) return;
  if (!(ft > 0) || d < 1) { toast('Could not read that length. Try e.g. 24\'-6" or 30', 6000); return; }
  curSheet.ftPerUnit = ft / d;
  const src = srcById(curSheet.sourceId);
  curSheet.scaleLabel = src.type === 'pdf' ? `Measured: 1" = ${(curSheet.ftPerUnit * 72).toFixed(2)}'` : `Measured: ${ft.toFixed(1)} ft over ${Math.round(d)} px`;
  touch(); renderPanel(); toast('Scale set from your measurement');
}
function measureSvg() {
  if (!measurePts.length) return '';
  const pts = measurePts.map(([x, y]) => toScreen(x, y));
  let h = pts.map(([x, y]) => `<circle class="mpt" cx="${x}" cy="${y}" r="6"/>`).join('');
  if (pts.length === 2) h += `<line class="mline" x1="${pts[0][0]}" y1="${pts[0][1]}" x2="${pts[1][0]}" y2="${pts[1][1]}"/>`;
  return h;
}
function gpsPanelHtml(sh) {
  const src = srcById(sh.sourceId), isPdf = src.type === 'pdf';
  const cur = sh.ftPerUnit ? sh.ftPerUnit * 72 : null;
  const opt = (v, l) => `<option value="${v}" ${cur && Math.abs(cur - v) < 1e-6 ? 'selected' : ''}>${esc(l)}</option>`;
  const known = [...ARCH_SCALES, ...ENG_SCALES].some(([v]) => cur && Math.abs(cur - v) < 1e-6);
  return `<details class="gpsbox" ${gps.on || sh.anchor ? 'open' : ''}><summary>🛰 GPS location setup ${gpsReady(sh) ? '<span class="ok">✓ ready</span>' : ''}</summary>
    <div class="hint">Set it up once per sheet. Needs an iPad with cellular (Wi-Fi-only iPads have no GPS). Expect ±15 to 30 ft outdoors; it gets poor inside buildings.</div>
    <label>1. Drawing scale ${sh.ftPerUnit ? '✓' : ''}</label>
    ${isPdf ? `<select id="gScale" class="sel">
      <option value="">Not set</option>
      ${cur && !known ? `<option value="${cur}" selected>${esc(sh.scaleLabel || 'Custom')}</option>` : ''}
      ${sh.scaleGuess ? opt(sh.scaleGuess.ftPerIn, sh.scaleGuess.label + '  (read from drawing)') : ''}
      <optgroup label="Architectural">${ARCH_SCALES.map(([v, l]) => opt(v, l)).join('')}</optgroup>
      <optgroup label="Engineering">${ENG_SCALES.map(([v, l]) => opt(v, l)).join('')}</optgroup>
    </select>` : `<div class="hint">${esc(sh.scaleLabel || 'Not set yet. This sheet is an image, so measure a known length.')}</div>`}
    <div class="row" style="margin-top:6px"><button class="btn" id="gMeasure">📏 Measure a known length</button></div>
    <div class="hint" style="margin-top:4px">Only use the scale if the PDF is full size. If it's a half-size set, or you're unsure, measure a long dimension instead.</div>
    <label>2. Plan north ${sh.north != null ? '✓' : ''}</label>
    <div class="row"><input type="number" id="gNorth" min="0" max="359" style="width:80px" placeholder="—" value="${sh.north ?? ''}"> °
      <button class="btn" data-n="0">↑</button><button class="btn" data-n="90">→</button><button class="btn" data-n="180">↓</button><button class="btn" data-n="270">←</button></div>
    <div class="hint" style="margin-top:4px">Match the drawing's north arrow (true north if it shows both). The arrow in the corner of the drawing previews it.</div>
    <label>3. Starting point ${sh.anchor ? '✓' : ''}</label>
    <button class="btn primary" id="gAnchor">📍 ${sh.anchor ? 'Reset: I\'m standing here' : 'Set: I\'m standing here'}</button>
    <div class="hint" style="margin-top:4px">${sh.anchor ? `Set ${esc(fmtDate(sh.anchor.t))} (GPS ±${fmtFt(sh.anchor.acc * FT_PER_M)}). If the dot drifts, stand somewhere you can find on the drawing and reset it.` : 'Stand at a spot you can find on the drawing (a corner, door, column), tap this, then tap that spot.'}</div>
    <div class="row" style="margin-top:12px">${gps.on ? `<button class="btn" id="gStop">Turn GPS off</button><button class="btn ${gps.follow ? 'on' : ''}" id="gFollow">Follow me</button>` : `<button class="btn" id="gStart" ${gpsReady(sh) ? '' : 'disabled'}>Turn GPS on</button>`}</div></details>`;
}
function wireGpsPanel(sh) {
  if ($('#gScale')) $('#gScale').onchange = e => {
    const v = parseFloat(e.target.value);
    sh.ftPerUnit = v ? v / 72 : null; sh.scaleLabel = v ? e.target.selectedOptions[0].textContent : null;
    touch(); drawPins(); renderPanel();
  };
  $('#gMeasure').onclick = () => { measurePts = []; setMode('measure'); };
  $('#gNorth').oninput = e => { const v = e.target.value.trim(); sh.north = v === '' ? null : ((+v % 360) + 360) % 360; touch(); drawPins(); updateGpsBadge(); };
  $('#gNorth').onchange = () => renderPanel();
  panel.querySelectorAll('[data-n]').forEach(b => b.onclick = () => { sh.north = +b.dataset.n; touch(); drawPins(); renderPanel(); updateGpsBadge(); });
  $('#gAnchor').onclick = () => { gpsStart(); setMode('anchor'); };
  if ($('#gStart')) $('#gStart').onclick = () => { gpsStart(); renderPanel(); };
  if ($('#gStop')) $('#gStop').onclick = () => { gpsStop(); renderPanel(); };
  if ($('#gFollow')) $('#gFollow').onclick = () => { gps.follow = !gps.follow; if (gps.follow) { gps.centered = false; if (gps.fix) onFix({ coords: { latitude: gps.fix.lat, longitude: gps.fix.lon, accuracy: gps.fix.acc, heading: gps.fix.heading, speed: gps.fix.speed } }); } renderPanel(); updateGpsBadge(); };
}
$('#btnGps').onclick = () => {
  if (!curSheet) return;
  if (gps.on) { gpsStop(); if (!selId) renderPanel(); return; }
  if (!gpsReady(curSheet)) { select(null); ensureScaleGuess(curSheet).then(() => renderPanel()); gpsStart(); toast('Finish the 3 GPS steps in the side panel', 5000); }
  else gpsStart();
  if (!selId) renderPanel();
};
$('#gpsBadge').onclick = () => { if (!gpsReady(curSheet)) { select(null); document.body.classList.remove('drawer'); } else { gps.follow = !gps.follow; gps.centered = false; updateGpsBadge(); if (!selId) renderPanel(); } };


// ======================================================================
// side panel
// ======================================================================
const panel = $('#panel');
function renderPanel() {
  const p = selPin();
  if (!P) return;
  if (!p) { renderSheetPanel(); return; }
  const sh = sheetById(p.sheetId);
  panel.innerHTML = `
    <div class="ph"><span class="badge">#${p.no}</span><input type="text" id="pTitle" placeholder="Title (e.g. NE corner, Level 2)" value="${esc(p.title)}"><button class="icon danger" id="pDel" title="Delete pin">🗑</button></div>
    <div class="photos" id="pPhotos">${p.photos.length ? p.photos.map((ph, i) => `
      <div class="th" data-i="${i}"><img data-thumb="${ph.thumbId}" alt=""><button class="x" data-rm="${i}" title="Remove photo">×</button><span class="cap">${esc(fmtDate(ph.taken))}</span></div>`).join('')
      : `<div class="nophotos">No photos yet.<br>Take one with the camera, or pick from your photo library.</div>`}</div>
    <div class="row"><button class="btn primary" id="pCam">📷 Take photo</button><button class="btn" id="pAdd">+ From library / files</button>${p.photos.length ? `<button class="btn" id="pView">View full size</button>` : ''}</div>
    <label>Notes</label>
    <textarea id="pNotes" placeholder="What you were looking at, issues, conditions…">${esc(p.notes)}</textarea>
    <label>View direction</label>
    <div class="row" id="pDirRow"></div>
    <label>Width of view <span id="pFovV">${p.fov || 60}°</span></label>
    <input type="range" id="pFov" min="20" max="160" step="5" value="${p.fov || 60}">
    <div class="meta" id="pMeta"></div>
    <div style="margin-top:18px"><button class="btn" id="pPdf">📄 Save PDF of all pins</button></div>`;
  updateDirUI(); renderPanelMetaOnly();
  panel.querySelectorAll('img[data-thumb]').forEach(async img => { img.src = await blobURL(img.dataset.thumb); });
  $('#pTitle').oninput = e => { p.title = e.target.value; touch(); drawPins(); debouncedPinList(); };
  $('#pNotes').oninput = e => { p.notes = e.target.value; touch(); debouncedPinList(); };
  $('#pFov').oninput = e => { p.fov = +e.target.value; $('#pFovV').textContent = p.fov + '°'; drawPins(); touch(); };
  $('#pDel').onclick = () => deletePin(p);
  $('#pPdf').onclick = askPdf;
  $('#pCam').onclick = async () => { const fs = await pickFiles($('#fCamera')); if (fs.length) addPhotos(p, fs); };
  $('#pAdd').onclick = async () => { const fs = await pickFiles($('#fPhotos')); if (fs.length) addPhotos(p, fs); };
  if ($('#pView')) $('#pView').onclick = () => openLightbox(p, 0);
  $('#pPhotos').onclick = async e => {
    const rm = e.target.closest('[data-rm]');
    if (rm) {
      e.stopPropagation();
      const ph = p.photos[+rm.dataset.rm];
      if (!confirm('Remove this photo from the pin?')) return;
      p.photos.splice(+rm.dataset.rm, 1); DB.deleteBlob(ph.blobId); DB.deleteBlob(ph.thumbId);
      touch(); renderPanel(); drawPins(); renderPinList(); return;
    }
    const th = e.target.closest('.th'); if (th) openLightbox(p, +th.dataset.i);
  };
  dropZone($('#panel'), files => addPhotos(p, files));
}
function updateDirUI() {
  const p = selPin(), row = $('#pDirRow'); if (!p || !row) return;
  row.innerHTML = p.dir == null
    ? `<span class="hint">Not set. Drag the white handle on the pin to point it the way you were facing.</span>`
    : `<b>${Math.round(p.dir)}°</b> <span class="hint">on sheet (0° = up)</span> <button class="link" id="pDirClr">Clear</button>`;
  const clr = $('#pDirClr'); if (clr) clr.onclick = () => { p.dir = null; touch(); drawPins(); updateDirUI(); };
}
function renderPanelMetaOnly() {
  const p = selPin(), m = $('#pMeta'); if (!p || !m) return;
  const heads = p.photos.filter(ph => ph.heading != null);
  m.innerHTML = `Sheet: ${esc(sheetById(p.sheetId)?.name)}<br>Pinned ${esc(fmtDate(p.created))}` +
    (heads.length ? `<br>iPad compass heading on photo: ${Math.round(heads[0].heading)}° from north` : '');
}
function renderSheetPanel() {
  const sh = curSheet;
  panel.innerHTML = `
    ${sh ? `<h3>Sheet</h3>
    <input type="text" id="shName" value="${esc(sh.name)}">
    ${gpsPanelHtml(sh)}
    <div style="margin-top:22px"><button class="btn danger" id="shDel">Remove this sheet</button></div>` : ''}
    <div class="helpbox"><b>Pinning photos</b><ol>
      <li>Tap <b>📍 Add pin</b>, then tap where you're standing. The camera opens.</li>
      <li>Tap a pin to select it, then drag its white handle to show which way you were looking.</li>
      <li>Tap any photo to see it full screen with a mini map of the spot.</li>
      <li>On a computer you can drag photos straight onto the drawing.</li></ol></div>`;
  if (!sh) return;
  $('#shName').oninput = e => { sh.name = e.target.value; touch(); renderSheetList(); };
  wireGpsPanel(sh);
  if (sh.scaleGuess === undefined) ensureScaleGuess(sh).then(() => { if (curSheet === sh && !selId) renderPanel(); });
  $('#shDel').onclick = () => deleteSheet(sh);
}
async function deleteSheet(sh) {
  const pins = P.pins.filter(p => p.sheetId === sh.id);
  if (!confirm(`Remove sheet "${sh.name}"${pins.length ? ` and its ${pins.length} pin${pins.length > 1 ? 's' : ''} with their photos` : ''}?`)) return;
  for (const p of pins) for (const ph of p.photos) { DB.deleteBlob(ph.blobId); DB.deleteBlob(ph.thumbId); }
  P.pins = P.pins.filter(p => p.sheetId !== sh.id);
  P.sheets = P.sheets.filter(s => s !== sh);
  if (!P.sheets.some(s => s.sourceId === sh.sourceId)) {
    const src = srcById(sh.sourceId); P.sources = P.sources.filter(s => s !== src); DB.deleteBlob(src.blobId);
  }
  touch(); renderPinList();
  if (P.sheets.length) openSheet(P.sheets[0].id); else showEmptySheet();
}

// ======================================================================
// left lists
// ======================================================================
function renderSheetList() {
  const ul = $('#sheetList');
  if (!P.sheets.length) { ul.innerHTML = `<div class="empty-list">No sheets yet.</div>`; return; }
  ul.innerHTML = P.sheets.map(s => {
    const n = P.pins.filter(p => p.sheetId === s.id).length;
    return `<li data-id="${s.id}" class="${curSheet && curSheet.id === s.id ? 'on' : ''}" title="Double-click to rename"><span class="nm">${esc(s.name)}</span>${n ? `<span class="ct">${n} 📍</span>` : ''}</li>`;
  }).join('');
}
$('#sheetList').onclick = e => { const li = e.target.closest('li'); if (li && (!curSheet || li.dataset.id !== curSheet.id)) openSheet(li.dataset.id); };
$('#sheetList').ondblclick = e => {
  const li = e.target.closest('li'); if (!li) return;
  const sh = sheetById(li.dataset.id), n = prompt('Sheet name', sh.name);
  if (n && n.trim()) { sh.name = n.trim(); touch(); renderSheetList(); if (!selId) renderPanel(); }
};
async function renderPinList() {
  if (!P) return;
  const q = $('#pinSearch').value.trim().toLowerCase();
  const pins = P.pins.filter(p => !q || `#${p.no} ${p.title} ${p.notes} ${sheetById(p.sheetId)?.name}`.toLowerCase().includes(q)).sort((a, b) => a.no - b.no);
  const ul = $('#pinList');
  if (!pins.length) { ul.innerHTML = `<div class="empty-list">${P.pins.length ? 'No matches.' : 'No pins yet. Press P and click the drawing.'}</div>`; return; }
  ul.innerHTML = pins.map(p => `<li data-id="${p.id}" class="${p.id === selId ? 'on' : ''}">
    ${p.photos.length ? `<img data-thumb="${p.photos[0].thumbId}" alt="">` : `<span class="noimg"></span>`}
    <div class="two"><div><span class="pnum${p.photos.length ? '' : ' empty'}">${p.no}</span>${esc(p.title || 'Untitled')}</div>
    <div class="hint">${esc(sheetById(p.sheetId)?.name)} · ${p.photos.length} photo${p.photos.length !== 1 ? 's' : ''}</div></div></li>`).join('');
  ul.querySelectorAll('img[data-thumb]').forEach(async img => { img.src = await blobURL(img.dataset.thumb); });
}
let plTimer; const debouncedPinList = () => { clearTimeout(plTimer); plTimer = setTimeout(renderPinList, 400); };
$('#pinList').onclick = e => { const li = e.target.closest('li'); if (li) { closeDrawerIfNarrow(); goToPin(li.dataset.id); } };
$('#pinSearch').oninput = renderPinList;
function showTab(which) {
  $('#tabSheets').classList.toggle('on', which === 'sheets'); $('#tabPins').classList.toggle('on', which === 'pins');
  $('#sheetsWrap').hidden = which !== 'sheets'; $('#pinsWrap').hidden = which !== 'pins';
  if (which === 'pins') renderPinList();
}
$('#tabSheets').onclick = () => showTab('sheets');
$('#tabPins').onclick = () => showTab('pins');

// ======================================================================
// lightbox
// ======================================================================
let lb = null;
async function openLightbox(pin, i) {
  lb = { pin, i, mapFor: null };
  $('#lbMap').hidden = true; $('#lbMapLbl').hidden = true;
  $('#lightbox').hidden = false;
  await showLb();
}
async function showLb() {
  const { pin } = lb; if (!pin.photos.length) return closeLb();
  lb.i = (lb.i + pin.photos.length) % pin.photos.length;
  const ph = pin.photos[lb.i];
  $('#lbImg').src = await blobURL(ph.blobId);
  const sh = sheetById(pin.sheetId);
  $('#lbCap').innerHTML = `<b>#${pin.no}</b> ${esc(pin.title || 'Untitled')} · ${esc(sh?.name)} · photo ${lb.i + 1} of ${pin.photos.length} · ${esc(fmtDate(ph.taken))} · <span class="hint">${esc(ph.name)}</span>`;
  $('#lbPrev').hidden = $('#lbNext').hidden = pin.photos.length < 2;
  const map = $('#lbMap');
  if (sh && lb.mapFor !== pin.id) {
    lb.mapFor = pin.id;
    const W = 300, H = 210, dpr = Math.min(2, window.devicePixelRatio || 1), mine = lb;
    try {
      const c = await locatorCanvas(sh, pin, W * dpr, H * dpr, 0.3);
      if (lb !== mine) return;
      map.width = c.width; map.height = c.height; map.style.width = W + 'px'; map.style.height = H + 'px';
      map.getContext('2d').drawImage(c, 0, 0); freeCanvas(c);
      map.hidden = false; $('#lbMapLbl').hidden = false; $('#lightbox').style.setProperty('--mh', H + 'px');
    } catch (e) { console.warn(e); map.hidden = true; $('#lbMapLbl').hidden = true; }
  }
}
// swipe left/right between photos on the iPad
let lbSwipe = null;
$('#lightbox').addEventListener('pointerdown', e => { if (e.target.id === 'lbImg' || e.target.id === 'lightbox') lbSwipe = { x: e.clientX, y: e.clientY }; });
$('#lightbox').addEventListener('pointerup', e => {
  if (!lbSwipe || !lb) return;
  const dx = e.clientX - lbSwipe.x, dy = e.clientY - lbSwipe.y; lbSwipe = null;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) { lb.i += dx < 0 ? 1 : -1; showLb(); }
});
function closeLb() { lb = null; $('#lightbox').hidden = true; $('#lbImg').removeAttribute('src'); }
$('#lbClose').onclick = closeLb;
$('#lbPrev').onclick = () => { lb.i--; showLb(); };
$('#lbNext').onclick = () => { lb.i++; showLb(); };
$('#lbMap').onclick = () => { const id = lb.pin.id; closeLb(); goToPin(id); };


// ======================================================================
// drag & drop, paste, keys
// ======================================================================
function dropZone(el, onFiles) {
  el.ondragover = e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.stopPropagation(); el.classList.add('over'); } };
  el.ondragleave = e => { if (!el.contains(e.relatedTarget)) el.classList.remove('over'); };
  el.ondrop = e => { e.preventDefault(); e.stopPropagation(); el.classList.remove('over'); onFiles([...e.dataTransfer.files], e); };
}
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => e.preventDefault());

dropZone(viewer, async (files, e) => {
  const pdfs = files.filter(f => isPdfFile(f) || (!curSheet && isImageFile(f)));
  if (pdfs.length) { const id = await addDrawingFiles(pdfs); renderSheetList(); if (id && !curSheet) openSheet(id); return; }
  const imgs = files.filter(isImageFile);
  if (!imgs.length || !curSheet) return;
  const [cx, cy] = local(e);
  const hit = e.target.closest && e.target.closest('[data-pin]');
  if (hit) addPhotos(pinById(hit.dataset.pin), imgs);
  else addPinAt(cx, cy, imgs);
});

document.addEventListener('paste', e => {
  const p = selPin(); if (!p || isTyping(e)) return;
  const files = [...(e.clipboardData?.files || [])].filter(isImageFile);
  if (files.length) { e.preventDefault(); addPhotos(p, files); }
});

document.addEventListener('keydown', e => {
  if (!lb && !$('#lightbox').hidden) return;
  if (lb) {
    if (e.key === 'Escape') closeLb();
    else if (e.key === 'ArrowLeft') { lb.i--; showLb(); }
    else if (e.key === 'ArrowRight') { lb.i++; showLb(); }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { if (P) { e.preventDefault(); exportPdf(); } return; }
  if (!P || $('#workspace').hidden || isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'p' && curSheet) setMode(mode === 'add' ? 'select' : 'add');
  else if (k === 'f') fit();
  else if (e.key === 'Escape') { if (mode !== 'select') setMode('select'); else select(null); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && selPin()) deletePin(selPin());
  else if (k === '+' || k === '=') $('#zIn').click();
  else if (k === '-') $('#zOut').click();
});

// ======================================================================
// project file (.dpins): 'DPN1' + uint32 header length + JSON + blobs
// ======================================================================
function allBlobIds(p) {
  const ids = p.sources.map(s => s.blobId);
  for (const pin of p.pins) for (const ph of pin.photos) ids.push(ph.blobId, ph.thumbId);
  return ids;
}
async function buildProjectFile() {
  await flushSave();
  const entries = [], parts = []; let off = 0;
  for (const id of allBlobIds(P)) {
    const b = await DB.getBlob(id); if (!b) continue;
    entries.push({ id, type: b.type, offset: off, length: b.size }); parts.push(b); off += b.size;
  }
  const header = new TextEncoder().encode(JSON.stringify({ format: 'drawing-photo-pins', version: 1, project: P, blobs: entries }));
  const pre = new Uint8Array(8); pre.set([68, 80, 78, 49]); new DataView(pre.buffer).setUint32(4, header.length, true);
  return new Blob([pre, header, ...parts], { type: 'application/octet-stream' });
}
const safeName = s => (s || 'project').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'project';
async function importProjectFile(file) {
  try {
    const pre = new DataView(await file.slice(0, 8).arrayBuffer());
    if (pre.getUint32(0) !== 0x44504E31) throw new Error('not a .dpins project file');
    const hlen = pre.getUint32(4, true);
    const hdr = JSON.parse(new TextDecoder().decode(await file.slice(8, 8 + hlen).arrayBuffer()));
    const proj = hdr.project, base = 8 + hlen;
    const existing = await DB.getProject(proj.id);
    let map = null;
    if (existing) {
      if (confirm(`"${existing.name}" is already on this computer.\n\nOK = replace it with the file\nCancel = keep both (import as a copy)`)) await DB.deleteProject(existing.id);
      else {
        map = new Map(hdr.blobs.map(b => [b.id, uid()]));
        proj.id = uid(); proj.name += ' (copy)';
        for (const s of proj.sources) s.blobId = map.get(s.blobId) || s.blobId;
        for (const p of proj.pins) for (const ph of p.photos) { ph.blobId = map.get(ph.blobId) || ph.blobId; ph.thumbId = map.get(ph.thumbId) || ph.thumbId; }
      }
    }
    toast('Importing…', 120000);
    for (const b of hdr.blobs) {
      const data = file.slice(base + b.offset, base + b.offset + b.length, b.type);
      await DB.putBlob(proj.id, map ? map.get(b.id) : b.id, new Blob([await data.arrayBuffer()], { type: b.type }));
    }
    await DB.putProject(proj);
    toast(`Opened ${proj.name}`);
    await openProject(proj.id);
  } catch (e) { console.error(e); toast('Could not open project file: ' + e.message, 8000); }
}

// ======================================================================
// handing a finished file to the user
// iPad: the share sheet (Save to Files, Mail, AirDrop). Computer: a normal download.
// Building a file takes a while and Safari only opens the share sheet straight after a tap,
// so we show a "ready" box with a button for the user to tap.
// ======================================================================
function deliverFile(blob, fname, what, warn = '') {
  const file = new File([blob], fname, { type: blob.type });
  const canShare = !window.showSaveFilePicker && navigator.canShare && navigator.canShare({ files: [file] });
  const dlg = $('#readyDlg');
  $('#readyMsg').textContent = `${what} is ready: ${fname} (${(blob.size / 1048576).toFixed(1)} MB)`;
  $('#readyWarn').textContent = warn; $('#readyWarn').hidden = !warn;
  $('#readyGo').textContent = canShare ? 'Save / Share…' : 'Download';
  $('#readyHint').textContent = canShare ? 'Choose "Save to Files" to keep it on the iPad or iCloud Drive, or Mail / AirDrop to send it to your computer.' : '';
  $('#readyGo').onclick = async () => {
    if (canShare) {
      try { await navigator.share({ files: [file], title: fname }); dlg.close(); toast('Saved'); }
      catch (e) { if (e.name !== 'AbortError') toast('Could not share: ' + e.message, 6000); }
    } else {
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fname;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 120000);
      dlg.close(); toast('Downloaded ' + fname);
    }
  };
  toast('', 1);
  dlg.showModal();
}
async function saveProjectFile() {
  if (!P) return;
  toast('Packing backup file…', 300000);
  try { deliverFile(await buildProjectFile(), safeName(P.name) + '.dpins', 'Your backup'); }
  catch (e) { console.error(e); toast('Could not make the backup: ' + e.message, 8000); }
}

// ======================================================================
// PDF photo log: the drawings with numbered pins (tap a pin to jump to its photos),
// then a page per pin with a locator map, notes and the photos. Opens in any PDF reader.
// ======================================================================
async function getPdfLib() {
  if (!window.PDFLib) await new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = b64url('pdflib-lib');
    s.onload = res; s.onerror = () => rej(new Error('could not load the PDF writer')); document.head.appendChild(s);
  });
  return window.PDFLib;
}
const winAnsi = s => String(s ?? '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, '-')
  .replace(/\u2026/g, '...').replace(/\u00B0/g, ' deg').replace(/\r/g, '').replace(/[^\n\x20-\x7E\xA0-\xFF]/g, '');
function wrapText(text, font, size, maxW) {
  const out = [];
  for (const para of winAnsi(text).split('\n')) {
    let line = '';
    for (const w of para.split(/\s+/)) {
      const t = line ? line + ' ' + w : w;
      if (font.widthOfTextAtSize(t, size) > maxW && line) { out.push(line); line = w; } else line = t;
    }
    out.push(line);
  }
  return out;
}
const canvasJpeg = (c, q = 0.85) => new Promise(r => c.toBlob(b => r(b.arrayBuffer()), 'image/jpeg', q));

// ask which size: email (photos shrunk, small file) or full quality (photos as taken)
function askPdf() {
  if (!P || !P.pins.length) { toast('Add a pin with photos first'); return; }
  const n = P.pins.reduce((a, p) => a + p.photos.length, 0);
  $('#pdfEst').textContent = n ? `${n} photo${n !== 1 ? 's' : ''}: about ${Math.max(1, Math.round(n * 0.3))} MB at email size, ${Math.max(1, Math.round(n * 1.3))} MB at full quality.` : '';
  $('#pdfEmail').onclick = () => { $('#pdfDlg').close(); exportPdf('email'); };
  $('#pdfFull').onclick = () => { $('#pdfDlg').close(); exportPdf('full'); };
  $('#pdfDlg').showModal();
}
const EMAIL_LIMIT = 20 * 1048576;   // most company mail tops out at 20-25 MB
async function exportPdf(quality = 'email') {
  const small = quality === 'email';
  if (!P || !P.pins.length) { toast('Add a pin with photos first'); return; }
  await flushSave();
  toast('Building PDF…', 600000);
  try {
    const { PDFDocument, StandardFonts, rgb, PDFName, degrees } = await getPdfLib();
    const out = await PDFDocument.create();
    out.setTitle(P.name + ' - site photo log'); out.setAuthor('North American Dismantling Corp.'); out.setCreator('NADC Site Photo Pins'); out.setCreationDate(new Date());
    const font = await out.embedFont(StandardFonts.Helvetica), bold = await out.embedFont(StandardFonts.HelveticaBold);
    const orange = rgb(0.85, 0.47, 0.02), blue = rgb(0.15, 0.39, 0.92), grey = rgb(0.4, 0.4, 0.4), white = rgb(1, 1, 1), dark = rgb(0.1, 0.1, 0.1);
    const LW = 792, LH = 612, M = 36;
    const links = [], pinFirstPage = new Map(), pinSheetPage = new Map();
    const pins = [...P.pins].sort((a, b) => a.no - b.no);
    const nPh = pins.reduce((a, p) => a + p.photos.length, 0);

    // ---- cover / index ----
    const brandRed = rgb(0.757, 0.008, 0.188), sheetPages = new Set();
    let logo = null;
    try { logo = await out.embedPng(await (await fetch($('.logo').src)).arrayBuffer()); } catch (e) { console.warn('logo', e); }
    let cover = out.addPage([LW, LH]);
    let cy0 = LH - M;
    if (logo) { const lh = 34, lw = logo.width * lh / logo.height; cover.drawImage(logo, { x: M, y: cy0 - lh, width: lw, height: lh }); cy0 -= lh + 14; }
    cover.drawRectangle({ x: M, y: cy0, width: LW - 2 * M, height: 2, color: brandRed });
    cover.drawText('SITE PHOTO LOG', { x: M, y: cy0 - 20, size: 10, font: bold, color: brandRed });
    cover.drawText(winAnsi(P.name), { x: M, y: cy0 - 44, size: 22, font: bold });
    cover.drawText(winAnsi(`${pins.length} location${pins.length !== 1 ? 's' : ''}, ${nPh} photo${nPh !== 1 ? 's' : ''} - created ${fmtDate(Date.now())}`), { x: M, y: cy0 - 62, size: 11, font, color: grey });
    cover.drawText('Click a pin on a drawing, or a line below, to jump to its photos. Each photo page links back to the drawing.', { x: M, y: cy0 - 78, size: 10, font, color: grey });
    let y = cy0 - 108;
    cover.drawText('PIN', { x: M, y: y + 18, size: 8, font: bold, color: grey }); cover.drawText('SHEET', { x: M + 380, y: y + 18, size: 8, font: bold, color: grey });
    for (const p of pins) {
      if (y < M + 20) { cover = out.addPage([LW, LH]); y = LH - M - 10; }
      cover.drawText(winAnsi(`#${p.no}   ${p.title || 'Untitled'}`), { x: M, y, size: 11, font: bold, color: blue });
      cover.drawText(winAnsi(`${sheetById(p.sheetId)?.name || ''}     ${p.photos.length} photo${p.photos.length !== 1 ? 's' : ''}`), { x: M + 380, y, size: 11, font });
      links.push({ page: cover, rect: [M, y - 4, LW - M, y + 12], to: () => pinFirstPage.get(p.id) });
      y -= 19;
    }

    // ---- drawings with pins ----
    const srcDocs = new Map();
    for (const sh of P.sheets) {
      const shPins = pins.filter(p => p.sheetId === sh.id);
      if (!shPins.length) continue;
      const src = srcById(sh.sourceId);
      let pg = null, toPdf = null;
      if (src.type === 'pdf') {
        try {   // copy the real drawing page so it stays sharp at any zoom
          if (!srcDocs.has(src.id)) srcDocs.set(src.id, await PDFDocument.load(await (await DB.getBlob(src.blobId)).arrayBuffer(), { ignoreEncryption: true }));
          [pg] = await out.copyPages(srcDocs.get(src.id), [sh.page - 1]);
          out.addPage(pg);
          const vp = (await (await loadPdf(src)).getPage(sh.page)).getViewport({ scale: 1 });
          toPdf = (x, y) => vp.convertToPdfPoint(x, y);
        } catch (e) { console.warn('drawing copy failed, using a picture of it instead', e); if (pg) out.removePage(out.getPageCount() - 1); pg = null; }
      }
      if (!pg) {
        const c = await rasterRegion(sh, 0, 0, sh.w, sh.h, Math.min((small ? 2200 : 3000) / Math.max(sh.w, sh.h), capRS(sh.w, sh.h)));
        const img = await out.embedJpg(await canvasJpeg(c, small ? 0.8 : 0.9)); freeCanvas(c);
        pg = out.addPage([sh.w, sh.h]); pg.drawImage(img, { x: 0, y: 0, width: sh.w, height: sh.h });
        toPdf = (x, y) => [x, sh.h - y];
      }
      sheetPages.add(pg);
      const R = Math.max(sh.w, sh.h) / 130;
      for (const p of shPins) {
        const px = p.x * sh.w, py = p.y * sh.h, [cx, cy] = toPdf(px, py);
        if (p.dir != null) {
          const fov = p.fov || 60, pts = [[cx, cy]];
          for (let i = 0; i <= 16; i++) { const a = rad(p.dir - fov / 2 + fov * i / 16); pts.push(toPdf(px + R * 4.5 * Math.sin(a), py - R * 4.5 * Math.cos(a))); }
          pg.drawSvgPath('M' + pts.map(([x, y]) => `${x.toFixed(2)} ${(-y).toFixed(2)}`).join(' L') + ' Z', { x: 0, y: 0, color: blue, opacity: 0.25, borderColor: blue, borderWidth: R / 7, borderOpacity: 0.9 });
        }
        pg.drawCircle({ x: cx, y: cy, size: R, color: orange, borderColor: white, borderWidth: R / 4 });
        // number, kept upright even on rotated sheets
        const t = String(p.no), ts = R * (t.length > 2 ? 0.9 : 1.15), tw = bold.widthOfTextAtSize(t, ts);
        const [ax, ay] = toPdf(px + 1, py), ang = Math.atan2(ay - cy, ax - cx) * 180 / Math.PI;
        const [tx, ty] = toPdf(px - tw / 2, py + ts * 0.36);
        pg.drawText(t, { x: tx, y: ty, size: ts, font: bold, color: white, rotate: degrees(ang) });
        links.push({ page: pg, rect: [cx - R * 1.6, cy - R * 1.6, cx + R * 1.6, cy + R * 1.6], to: () => pinFirstPage.get(p.id) });
        pinSheetPage.set(p.id, pg);
      }
    }

    // ---- a page (or more) per pin ----
    const fitBox = (img, bw, bh) => { const k = Math.min(bw / img.width, bh / img.height); return { width: img.width * k, height: img.height * k }; };
    for (const p of pins) {
      const sh = sheetById(p.sheetId);
      const head = (page, cont) => {
        page.drawText(winAnsi(`#${p.no}  ${p.title || 'Untitled'}${cont ? '  (continued)' : ''}`), { x: M, y: LH - M - 16, size: 17, font: bold });
        page.drawRectangle({ x: M, y: LH - M - 41, width: LW - 2 * M, height: 1.5, color: brandRed });
        page.drawText(winAnsi(`${sh.name}${p.dir != null ? ` - facing ${Math.round(p.dir)} deg on the sheet` : ''} - pinned ${fmtDate(p.created)}`), { x: M, y: LH - M - 33, size: 9.5, font, color: grey });
        const back = '< Back to drawing', bw = font.widthOfTextAtSize(back, 11);
        page.drawText(back, { x: LW - M - bw, y: LH - M - 14, size: 11, font, color: blue });
        links.push({ page, rect: [LW - M - bw - 4, LH - M - 18, LW - M + 2, LH - M], to: () => pinSheetPage.get(p.id) });
      };
      const page = out.addPage([LW, LH]); pinFirstPage.set(p.id, page); head(page, false);
      // left column: locator map + notes
      const colW = 250, top = LH - M - 52;
      const loc = await locatorCanvas(sh, p, 750, 600, 0.3);
      const locImg = await out.embedJpg(await canvasJpeg(loc, 0.88)); freeCanvas(loc);
      const locH = colW * 600 / 750;
      page.drawImage(locImg, { x: M, y: top - locH, width: colW, height: locH });
      page.drawRectangle({ x: M, y: top - locH, width: colW, height: locH, borderColor: grey, borderWidth: 0.75 });
      links.push({ page, rect: [M, top - locH, M + colW, top], to: () => pinSheetPage.get(p.id) });
      let ny = top - locH - 20;
      page.drawText('NOTES', { x: M, y: ny, size: 8.5, font: bold, color: grey }); ny -= 14;
      for (const line of (p.notes ? wrapText(p.notes, font, 10, colW) : ['(none)'])) { if (ny < M) break; page.drawText(line, { x: M, y: ny, size: 10, font, color: dark }); ny -= 13; }
      // photos: first one big on the right of page 1, then two per page
      const photoBox = async (pg, ph, x, yTop, bw, bh) => {
        const blob = await DB.getBlob(ph.blobId);
        let bytes;
        if (small) {   // 1600 px is plenty to see detail on a screen or a printed page
          const bmp = await createImageBitmap(blob);
          bytes = await (await toJpeg(bmp, 1600, 0.72)).arrayBuffer(); bmp.close && bmp.close();
        } else bytes = await blob.arrayBuffer();
        const img = await out.embedJpg(bytes);
        const s = fitBox(img, bw, bh - 14);
        pg.drawImage(img, { x: x + (bw - s.width) / 2, y: yTop - s.height, ...s });
        pg.drawText(winAnsi(`${fmtDate(ph.taken)}  ${ph.name}`), { x: x + (bw - s.width) / 2, y: yTop - s.height - 11, size: 8, font, color: grey });
      };
      const rx = M + colW + 18, rw = LW - M - rx;
      if (!p.photos.length) page.drawText('No photos on this pin.', { x: rx, y: top - 20, size: 11, font, color: grey });
      else await photoBox(page, p.photos[0], rx, top, rw, top - M - 10);
      for (let i = 1; i < p.photos.length; i += 2) {
        const pg = out.addPage([LW, LH]); head(pg, true);
        const bw = (LW - 2 * M - 18) / 2;
        await photoBox(pg, p.photos[i], M, top, bw, top - M - 10);
        if (p.photos[i + 1]) await photoBox(pg, p.photos[i + 1], M + bw + 18, top, bw, top - M - 10);
      }
    }

    // ---- clickable links ----
    for (const l of links) {
      const target = l.to(); if (!target) continue;
      const annot = out.context.register(out.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: l.rect, Border: [0, 0, 0], Dest: [target.ref, 'Fit'] }));
      let annots = l.page.node.lookup(PDFName.of('Annots'));
      if (!annots) { annots = out.context.obj([]); l.page.node.set(PDFName.of('Annots'), annots); }
      annots.push(annot);
    }
    // footer on every page except the drawings themselves: logo, project, page x of y
    const all = out.getPages(), total = all.length;
    all.forEach((pg, i) => {
      if (sheetPages.has(pg)) return;
      const { width } = pg.getSize();
      pg.drawRectangle({ x: M, y: 26, width: width - 2 * M, height: 0.75, color: rgb(0.85, 0.86, 0.88) });
      if (logo) { const lh = 11, lw = logo.width * lh / logo.height; pg.drawImage(logo, { x: M, y: 11, width: lw, height: lh }); }
      const right = winAnsi(`${P.name}  |  Page ${i + 1} of ${total}`), rw = font.widthOfTextAtSize(right, 8);
      pg.drawText(right, { x: width - M - rw, y: 13, size: 8, font, color: grey });
    });
    const bytes = await out.save();
    deliverFile(new Blob([bytes], { type: 'application/pdf' }), `${safeName(P.name)} - photo log${small ? '' : ' (full quality)'}.pdf`, 'Your PDF',
      bytes.length > EMAIL_LIMIT ? `Heads up: at ${(bytes.length / 1048576).toFixed(0)} MB this is likely too big to email. Save it to Files or OneDrive and share a link instead${small ? '' : ', or save it again at email size'}.` : '');
  } catch (e) { console.error(e); toast('Could not build the PDF: ' + e.message, 10000); }
}

// ======================================================================
// projects / home
// ======================================================================
function closeProject() {
  if (saveTimer) flushSave();
  for (const u of urlCache.values()) URL.revokeObjectURL(u);
  urlCache.clear();
  for (const d of pdfCache.values()) d.then(x => x.destroy()).catch(() => { });
  pdfCache.clear(); bmpCache.clear();
  if (gps.on) gpsStop();
  P = null; curSheet = null; selId = null; setMode('select');
}
async function showHome() {
  closeProject();
  $('#workspace').hidden = true; $('#home').hidden = false; closeLb();
  const list = (await DB.listProjects()).sort((a, b) => b.updated - a.updated);
  $('#plist').innerHTML = list.length ? list.map(p => {
    const ph = p.pins.reduce((a, x) => a + x.photos.length, 0);
    return `<div class="pcard" data-id="${p.id}"><div class="ic">📐</div><div class="info"><span class="nm">${esc(p.name)}</span>
      <span class="hint">${p.sheets.length} sheet${p.sheets.length !== 1 ? 's' : ''} · ${p.pins.length} pin${p.pins.length !== 1 ? 's' : ''} · ${ph} photo${ph !== 1 ? 's' : ''} · edited ${esc(fmtDate(p.updated))}</span></div>
      <button class="btn" data-open>Open</button><button class="btn danger" data-del title="Delete from this computer">Delete</button></div>`;
  }).join('') : `<div class="hint">No projects yet. Start one with your drawing PDFs.</div>`;
}
$('#plist').onclick = async e => {
  const card = e.target.closest('.pcard'); if (!card) return;
  if (e.target.closest('[data-del]')) {
    const p = await DB.getProject(card.dataset.id);
    if (confirm(`Delete "${p.name}" and all its photos from this computer?\n\nThis can't be undone. Save a project file first if you want a backup.`)) { await DB.deleteProject(p.id); showHome(); }
    return;
  }
  openProject(card.dataset.id);
};
async function newProject(files) {
  const draw = files.filter(f => isPdfFile(f) || isImageFile(f));
  if (!draw.length) { toast('Pick PDF drawings (or images of drawings)'); return; }
  P = { id: uid(), name: draw[0].name.replace(/\.[^.]+$/, ''), created: Date.now(), updated: Date.now(), nextPinNo: 1, sources: [], sheets: [], pins: [] };
  await DB.putProject(P);
  enterWorkspace();
  const first = await addDrawingFiles(draw);
  renderSheetList();
  if (first) openSheet(first); else showEmptySheet();
}
async function openProject(id) {
  closeProject();
  P = await DB.getProject(id);
  if (!P) { toast('Project not found'); return showHome(); }
  enterWorkspace();
  const sh = (P.lastSheet && sheetById(P.lastSheet)) || P.sheets[0];
  if (sh) openSheet(sh.id); else showEmptySheet();
}
function enterWorkspace() {
  $('#home').hidden = true; $('#workspace').hidden = false;
  $('#projName').value = P.name; setSaveState('All changes saved');
  showTab('sheets'); renderSheetList(); renderPinList(); renderPanel();
}
$('#projName').oninput = e => { P.name = e.target.value; touch(); };
$('#btnHome').onclick = showHome;
$('#btnNew').onclick = async () => { const fs = await pickFiles($('#fDraw')); if (fs.length) newProject(fs); };
$('#btnOpenFile').onclick = async () => { const fs = await pickFiles($('#fProj')); if (fs.length) importProjectFile(fs[0]); };
const addDraw = async () => { const fs = await pickFiles($('#fDraw')); if (!fs.length) return; const id = await addDrawingFiles(fs); renderSheetList(); if (id) openSheet(id); };
$('#btnAddDraw').onclick = addDraw; $('#btnAddDraw2').onclick = addDraw;
$('#btnPin').onclick = () => {
  if (!curSheet) return;
  if (mode === 'add') { setMode('select'); return; }
  const me = myScreenPos();   // GPS running and set up: drop the pin right where you are
  if (me) { const pin = addPinAt(me[0], me[1]); if (pin) toast('Pin dropped at your GPS spot. Drag it if it is a little off.', 5000); return; }
  setMode('add');
};
$('#btnFit').onclick = () => fit();
$('#btnSave').onclick = () => saveProjectFile();
$('#btnPdf').onclick = askPdf;
$('#btnHelp').onclick = $('#btnHelpHome').onclick = () => { $('#moreMenu').hidden = true; $('#help').showModal(); };
$('#btnMore').onclick = e => { e.stopPropagation(); $('#moreMenu').hidden = !$('#moreMenu').hidden; };
document.addEventListener('pointerdown', e => { if (!e.target.closest('.menuwrap')) $('#moreMenu').hidden = true; });
$('#moreMenu').addEventListener('click', () => { $('#moreMenu').hidden = true; });
dropZone($('#drop-home'), files => {
  const proj = files.find(f => /\.dpins$/i.test(f.name));
  if (proj) importProjectFile(proj); else newProject(files);
});

// ======================================================================
// start
// ======================================================================
try { await DB.open(); }
catch (e) { document.body.innerHTML = `<p style="padding:30px">This browser blocked local storage (${esc(e.message)}). Open the file in Chrome or Edge.</p>`; return; }
try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) { }
window.__app = { get P() { return P; }, view, openProject, goToPin, select };
showHome();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(e => console.warn('offline cache unavailable', e));
})();
