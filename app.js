(() => {
  'use strict';

  const MAX_PIXELS = 64e6;
  const MAX_BRUSH = 1200;
  const UNDO_LIMIT = 5;
  const MIN_SCALE = 0.02;
  const MAX_SCALE = 8;
  const DPR_CAP = 2;
  const PDF_RENDER_DPI = 500;
  const PDF_MAX_SIDE = 16384;
  const PROJECT_MAGIC = 'CBRUSH01';
  const PROJECT_TYPE = 'application/x-cbrush';

  const pdfLib = window.pdfjsLib || null;
  if (pdfLib) {
    pdfLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';
  }

  const stage = document.getElementById('stage');
  const view = document.getElementById('view');
  const ctx = view.getContext('2d');

  const $ = (id) => document.getElementById(id);

  const els = {
    openBtn: $('openBtn'),
    emptyOpenBtn: $('emptyOpenBtn'),
    fileInput: $('fileInput'),
    brushBtn: $('brushBtn'),
    bwBrushBtn: $('bwBrushBtn'),
    handBtn: $('handBtn'),
    sizeRange: $('sizeRange'),
    sizeInput: $('sizeInput'),
    zoomLabel: $('zoomLabel'),
    zoomInBtn: $('zoomInBtn'),
    zoomOutBtn: $('zoomOutBtn'),
    fitHeightBtn: $('fitHeightBtn'),
    actualBtn: $('actualBtn'),
    pdfNav: $('pdfNav'),
    pdfLabel: $('pdfLabel'),
    pdfPrevBtn: $('pdfPrevBtn'),
    pdfNextBtn: $('pdfNextBtn'),
    saveModal: $('saveModal'),
    saveInfo: $('saveInfo'),
    saveNote: $('saveNote'),
    saveConfirm: $('saveConfirm'),
    saveCancel: $('saveCancel'),
    qualityRow: $('qualityRow'),
    qualityRange: $('qualityRange'),
    qualityOut: $('qualityOut'),
    undoBtn: $('undoBtn'),
    redoBtn: $('redoBtn'),
    resetBtn: $('resetBtn'),
    exportBtn: $('exportBtn'),
    themeBtn: $('themeBtn'),
    cursor: $('brushCursor'),
    empty: $('empty'),
    busy: $('busy'),
    hint: $('hint'),
    toast: $('toast'),
  };

  const supportsCanvasFilter = (() => {
    try {
      const c = document.createElement('canvas').getContext('2d');
      c.filter = 'blur(2px)';
      return c.filter === 'blur(2px)';
    } catch (err) {
      return false;
    }
  })();

  const state = {
    source: null,
    W: 0,
    H: 0,
    name: 'image',
    gray: null,
    mask: null,
    maskCtx: null,
    strokes: [],
    redo: [],
    stroke: null,
    paintId: null,
    pan: null,
    brush: 60,
    brushTouched: false,
    brushMode: 'color',
    tool: 'brush',
    space: false,
    scale: 1,
    tx: 0,
    ty: 0,
    pointer: { x: 0, y: 0, over: false },
    exporting: false,
    loading: false,
    saving: false,
    pdf: null,
    originalFile: null,
    baseMask: null,
  };

  let rafPending = false;
  let toastTimer = 0;

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function viewW() { return view.clientWidth || stage.clientWidth || 1; }
  function viewH() { return view.clientHeight || stage.clientHeight || 1; }

  /* ---------------- toast / busy ---------------- */

  function toast(message, ms = 2600) {
    els.toast.textContent = message;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), ms);
  }

  function setBusy(on) {
    els.busy.hidden = !on;
  }

  /* ---------------- theme ---------------- */

  const THEME_KEY = 'cb-theme';

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  function applyTheme(theme, persist) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);

    if (persist) {
      try { localStorage.setItem(THEME_KEY, next); } catch (err) { /* noop */ }
    }

    const label = next === 'light' ? 'Тёмная тема' : 'Светлая тема';
    els.themeBtn.title = label;
    els.themeBtn.setAttribute('aria-label', label);
    els.themeBtn.setAttribute('aria-pressed', next === 'light' ? 'true' : 'false');

    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', next === 'light' ? '#ffffff' : '#141821');
  }

  function toggleTheme() {
    applyTheme(currentTheme() === 'light' ? 'dark' : 'light', true);
  }

  /* ---------------- render ---------------- */

  function scheduleRender() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      render();
      updateCursor();
    });
  }

  function render() {
    const dpr = Math.min(window.devicePixelRatio || 1, DPR_CAP);
    const cw = viewW();
    const ch = viewH();
    const pw = Math.max(1, Math.round(cw * dpr));
    const ph = Math.max(1, Math.round(ch * dpr));

    if (view.width !== pw || view.height !== ph) {
      view.width = pw;
      view.height = ph;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);

    if (!state.source) return;

    clampPan();

    const w = state.W * state.scale;
    const h = state.H * state.scale;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(state.source, state.tx, state.ty, w, h);

    if (state.mask && state.gray) {
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(state.mask, state.tx, state.ty, w, h);

      ctx.globalCompositeOperation = 'destination-over';
      ctx.drawImage(state.gray, state.tx, state.ty, w, h);

      ctx.globalCompositeOperation = 'source-over';
    }
  }

  /* ---------------- view transform ---------------- */

  function clampPan() {
    if (!state.source) return;
    const cw = viewW();
    const ch = viewH();
    const w = state.W * state.scale;
    const h = state.H * state.scale;

    state.tx = w <= cw ? (cw - w) / 2 : clamp(state.tx, cw - w, 0);
    state.ty = h <= ch ? (ch - h) / 2 : clamp(state.ty, ch - h, 0);
  }

  function updateZoomLabel() {
    els.zoomLabel.textContent = Math.round(state.scale * 100) + '%';
  }

  function setScale(newScale, anchorX, anchorY) {
    if (!state.source) return;
    const s0 = state.scale || 1;
    const s1 = clamp(newScale, MIN_SCALE, MAX_SCALE);
    if (Math.abs(s1 - s0) < 1e-6) return;

    const ix = (anchorX - state.tx) / s0;
    const iy = (anchorY - state.ty) / s0;

    state.scale = s1;
    state.tx = anchorX - ix * s1;
    state.ty = anchorY - iy * s1;

    clampPan();
    updateZoomLabel();
    scheduleRender();
  }

  function zoomBy(factor) {
    setScale(state.scale * factor, viewW() / 2, viewH() / 2);
  }

  function fitHeight() {
    if (!state.source) return;
    const cw = viewW();
    const ch = viewH();
    state.scale = clamp(ch / state.H, MIN_SCALE, MAX_SCALE);
    state.tx = (cw - state.W * state.scale) / 2;
    state.ty = (ch - state.H * state.scale) / 2;
    clampPan();
    updateZoomLabel();
    scheduleRender();
  }

  function actualSize() {
    if (!state.source) return;
    const cw = viewW();
    const ch = viewH();
    state.scale = clamp(1, MIN_SCALE, MAX_SCALE);
    state.tx = (cw - state.W) / 2;
    state.ty = (ch - state.H) / 2;
    clampPan();
    updateZoomLabel();
    scheduleRender();
  }

  function toImagePoint(e) {
    const r = view.getBoundingClientRect();
    return {
      x: (e.clientX - r.left - state.tx) / state.scale,
      y: (e.clientY - r.top - state.ty) / state.scale,
    };
  }

  /* ---------------- brush ---------------- */

  function brushBlur(size) {
    return Math.min(64, Math.max(0, size * 0.1));
  }

  function applyBrushStyle(m, size, mode) {
    if (supportsCanvasFilter) {
      const b = brushBlur(size);
      m.filter = b >= 0.25 ? `blur(${b}px)` : 'none';
    } else {
      m.filter = 'none';
    }
    m.globalCompositeOperation = mode === 'bw' ? 'destination-out' : 'source-over';
    m.strokeStyle = '#ffffff';
    m.fillStyle = '#ffffff';
    m.lineCap = 'round';
    m.lineJoin = 'round';
    m.lineWidth = Math.max(0.6, size);
  }

  function drawDot(p, size, mode) {
    const m = state.maskCtx;
    if (!m) return;
    m.save();
    applyBrushStyle(m, size, mode);
    m.beginPath();
    m.arc(p.x, p.y, Math.max(0.3, size / 2), 0, Math.PI * 2);
    m.fill();
    m.restore();
  }

  function drawSegment(a, b, size, mode) {
    const m = state.maskCtx;
    if (!m) return;
    m.save();
    applyBrushStyle(m, size, mode);
    m.beginPath();
    m.moveTo(a.x, a.y);
    m.lineTo(b.x, b.y);
    m.stroke();
    m.restore();
  }

  function paintStroke(m, stroke) {
    if (!m) return;
    const pts = stroke.points;
    if (!pts.length) return;
    const mode = stroke.mode === 'bw' ? 'bw' : 'color';

    m.save();
    applyBrushStyle(m, stroke.size, mode);
    m.beginPath();
    if (pts.length === 1) {
      m.arc(pts[0].x, pts[0].y, Math.max(0.3, stroke.size / 2), 0, Math.PI * 2);
      m.fill();
    } else {
      m.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) m.lineTo(pts[i].x, pts[i].y);
      m.stroke();
    }
    m.restore();
  }

  function ensureBaseMask() {
    if (!state.baseMask) {
      const canvas = document.createElement('canvas');
      canvas.width = state.W;
      canvas.height = state.H;
      state.baseMask = canvas;
    }
    return state.baseMask.getContext('2d');
  }

  function bakeStroke(stroke) {
    if (!stroke || !state.maskCtx) return;
    paintStroke(ensureBaseMask(), stroke);
  }

  function trimHistory() {
    while (state.strokes.length > UNDO_LIMIT) {
      bakeStroke(state.strokes.shift());
    }
  }

  function rebuildMask() {
    if (!state.maskCtx) return;
    state.maskCtx.clearRect(0, 0, state.W, state.H);
    if (state.baseMask) state.maskCtx.drawImage(state.baseMask, 0, 0);
    for (const stroke of state.strokes) paintStroke(state.maskCtx, stroke);
    updateUndoRedo();
    scheduleRender();
  }

  function setBrushSize(value, syncInput = true) {
    const v = clamp(Math.round(value), 1, MAX_BRUSH);
    state.brush = v;
    els.sizeRange.value = String(v);
    if (syncInput) els.sizeInput.value = String(v);
    updateCursor();
  }

  function commitBrushSizeInput() {
    if (!state.source) return;
    const raw = els.sizeInput.value.trim();
    let value = Number(raw);
    if (!raw || !Number.isFinite(value)) value = state.brush;
    state.brushTouched = true;
    setBrushSize(value);
  }

  function adjustBrush(direction) {
    const factor = direction > 0 ? 1.18 : 1 / 1.18;
    setBrushSize(state.brush * factor);
  }

  /* ---------------- cursor / tool ---------------- */

  function updateCursor() {
    const show = !!state.source &&
      state.tool === 'brush' &&
      !state.space &&
      state.pointer.over &&
      !state.pan;

    if (!show) {
      els.cursor.classList.remove('on');
      return;
    }

    const d = Math.max(4, state.brush * state.scale);
    els.cursor.classList.add('on');
    els.cursor.classList.toggle('erase', state.brushMode === 'bw');
    els.cursor.style.width = d + 'px';
    els.cursor.style.height = d + 'px';
    els.cursor.style.transform =
      `translate(${state.pointer.x}px, ${state.pointer.y}px) translate(-50%, -50%)`;
  }

  function updateToolUI() {
    const brush = state.tool === 'brush';
    els.brushBtn.classList.toggle('active', brush && state.brushMode === 'color');
    els.bwBrushBtn.classList.toggle('active', brush && state.brushMode === 'bw');
    els.handBtn.classList.toggle('active', state.tool === 'hand');
    stage.classList.toggle('can-paint', !!state.source && brush && !state.space);
    stage.classList.toggle('pan-ready', !!state.source && (state.tool === 'hand' || state.space));
    updateCursor();
  }

  function setTool(tool) {
    state.tool = tool === 'hand' ? 'hand' : 'brush';
    updateToolUI();
  }

  function setBrushMode(mode) {
    state.brushMode = mode === 'bw' ? 'bw' : 'color';
    state.tool = 'brush';
    updateToolUI();
  }

  /* ---------------- undo / redo ---------------- */

  function updateUndoRedo() {
    const hasImage = !!state.source;
    const hasPaint = state.strokes.length > 0 || !!state.baseMask;
    els.undoBtn.disabled = !hasImage || state.strokes.length === 0;
    els.redoBtn.disabled = !hasImage || state.redo.length === 0;
    els.resetBtn.disabled = !hasImage || !hasPaint;
  }

  function undo() {
    if (state.paintId !== null || !state.strokes.length) return;
    state.redo.push(state.strokes.pop());
    rebuildMask();
  }

  function redo() {
    if (state.paintId !== null || !state.redo.length) return;
    state.strokes.push(state.redo.pop());
    rebuildMask();
  }

  function resetAll() {
    if (state.paintId !== null) return;
    if (!state.source || (!state.strokes.length && !state.redo.length && !state.baseMask)) return;
    if ((state.strokes.length || state.baseMask) && !window.confirm('Сбросить всю раскраску?')) return;
    state.strokes = [];
    state.redo = [];
    state.baseMask = null;
    state.maskCtx.clearRect(0, 0, state.W, state.H);
    updateUndoRedo();
    scheduleRender();
    toast('Раскраска сброшена');
  }

  /* ---------------- pointer interaction ---------------- */

  function updatePointerFromEvent(e) {
    const r = view.getBoundingClientRect();
    state.pointer.x = e.clientX - r.left;
    state.pointer.y = e.clientY - r.top;
    state.pointer.over =
      e.clientX >= r.left && e.clientX <= r.right &&
      e.clientY >= r.top && e.clientY <= r.bottom;
  }

  function onPointerDown(e) {
    if (!state.source) return;
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;

    updatePointerFromEvent(e);

    const panMode = state.tool === 'hand' || state.space || (e.pointerType === 'mouse' && e.button === 1);

    if (panMode) {
      if (e.pointerType !== 'mouse' && !e.isPrimary) return;
      state.pan = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: state.tx, ty: state.ty };
      try { stage.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
      stage.classList.add('panning');
      updateCursor();
      e.preventDefault();
      return;
    }

    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!e.isPrimary) return;

    const p = toImagePoint(e);
    const stroke = { size: state.brush, mode: state.brushMode, points: [p] };
    state.strokes.push(stroke);
    state.stroke = stroke;
    state.paintId = e.pointerId;
    state.redo.length = 0;
    trimHistory();

    try { stage.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }

    drawDot(p, stroke.size, stroke.mode);
    updateUndoRedo();
    scheduleRender();
    e.preventDefault();
  }

  function onPointerMove(e) {
    updatePointerFromEvent(e);

    if (state.paintId !== null && e.pointerId === state.paintId && state.stroke) {
      const p = toImagePoint(e);
      const pts = state.stroke.points;
      const last = pts[pts.length - 1];
      const dx = p.x - last.x;
      const dy = p.y - last.y;
      const minDist = Math.max(0.5, 1 / state.scale);

      if (dx * dx + dy * dy >= minDist * minDist) {
        drawSegment(last, p, state.stroke.size, state.stroke.mode);
        pts.push(p);
        scheduleRender();
      }
      e.preventDefault();
      return;
    }

    if (state.pan && e.pointerId === state.pan.id) {
      state.tx = state.pan.tx + (e.clientX - state.pan.x);
      state.ty = state.pan.ty + (e.clientY - state.pan.y);
      clampPan();
      scheduleRender();
      e.preventDefault();
      return;
    }

    updateCursor();
  }

  function onPointerUp(e) {
    if (state.paintId !== null && e.pointerId === state.paintId) {
      state.paintId = null;
      state.stroke = null;
    }

    if (state.pan && e.pointerId === state.pan.id) {
      state.pan = null;
      stage.classList.remove('panning');
    }

    try {
      if (stage.hasPointerCapture && stage.hasPointerCapture(e.pointerId)) {
        stage.releasePointerCapture(e.pointerId);
      }
    } catch (err) { /* noop */ }

    updateCursor();
  }

  /* ---------------- loading ---------------- */

  function loadImg(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('decode failed'));
      };
      img.src = url;
    });
  }

  async function decodeImage(file) {
    const name = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';

    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        return { source: bitmap, name };
      } catch (err) {
        try {
          const bitmap = await createImageBitmap(file);
          return { source: bitmap, name };
        } catch (err2) { /* fall through */ }
      }
    }

    return { source: await loadImg(file), name };
  }

  /* ---------------- PDF ---------------- */

  function updatePdfUi() {
    const pdf = state.pdf;
    if (!pdf) {
      els.pdfNav.hidden = true;
      return;
    }
    els.pdfNav.hidden = false;
    els.pdfLabel.textContent = `${pdf.pageNumber} / ${pdf.pageCount}`;
    els.pdfPrevBtn.disabled = pdf.pageNumber <= 1;
    els.pdfNextBtn.disabled = pdf.pageNumber >= pdf.pageCount;
  }

  function openPdfDocument(data) {
    return new Promise((resolve, reject) => {
      let task;
      try {
        task = pdfLib.getDocument({ data, isEvalSupported: false });
      } catch (err) {
        reject(err);
        return;
      }

      task.onPassword = (updatePassword, reason) => {
        const wrong = reason === pdfLib.PasswordResponses.INCORRECT_PASSWORD;
        const password = window.prompt(
          wrong ? 'Неверный пароль. Введите пароль PDF:' : 'PDF защищён паролем. Введите пароль:'
        );
        if (password === null || password === '') {
          const err = new Error('password cancelled');
          err.name = 'PasswordException';
          try { task.destroy(); } catch (e) { /* noop */ }
          reject(err);
          return;
        }
        updatePassword(password);
      };

      task.promise.then(resolve, reject);
    });
  }

  async function renderPdfPage(doc, pageNumber) {
    const page = await doc.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const longSide = Math.max(base.width, base.height, 1);
    const dpiScale = PDF_RENDER_DPI / 72;
    const areaScale = Math.sqrt(MAX_PIXELS / Math.max(1, base.width * base.height));
    const sideScale = PDF_MAX_SIDE / longSide;
    const scale = clamp(Math.min(dpiScale, areaScale, sideScale), 0.05, 12);

    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));

    const c = canvas.getContext('2d');
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, canvas.width, canvas.height);

    try {
      await page.render({ canvasContext: c, viewport, background: '#ffffff' }).promise;
    } catch (err) {
      try { page.cleanup(); } catch (e) { /* noop */ }
      throw err;
    }

    try { page.cleanup(); } catch (err) { /* noop */ }
    return canvas;
  }

  async function closePdfState() {
    const current = state.pdf;
    if (!current) return;
    state.pdf = null;
    updatePdfUi();
    try {
      await current.doc.destroy();
    } catch (err) {
      /* noop */
    }
  }

  async function loadPdfFile(file) {
    if (!pdfLib) throw new Error('pdf.js is not available');

    const name = (file.name || 'document').replace(/\.pdf$/i, '') || 'document';
    const data = new Uint8Array(await file.arrayBuffer());
    const doc = await openPdfDocument(data);

    let canvas;
    try {
      canvas = await renderPdfPage(doc, 1);
    } catch (err) {
      try { await doc.destroy(); } catch (e) { /* noop */ }
      throw err;
    }

    const oldDoc = state.pdf && state.pdf.doc;
    state.pdf = { doc, pageNumber: 1, pageCount: doc.numPages, name };
    state.originalFile = file;

    try {
      await prepareImage(canvas, name);
    } catch (err) {
      state.pdf = null;
      updatePdfUi();
      try { await doc.destroy(); } catch (e) { /* noop */ }
      throw err;
    }

    if (oldDoc && oldDoc !== doc) {
      try { await oldDoc.destroy(); } catch (err) { /* noop */ }
    }

    updatePdfUi();
  }

  async function showPdfPage(pageNumber) {
    if (!state.pdf || state.loading) return;
    const pdf = state.pdf;
    const target = clamp(pageNumber, 1, pdf.pageCount);
    if (target === pdf.pageNumber) return;

    if ((state.strokes.length || state.baseMask) && !window.confirm('Переключение страницы сбросит раскраску. Продолжить?')) {
      return;
    }

    state.loading = true;
    setBusy(true);
    try {
      const canvas = await renderPdfPage(pdf.doc, target);
      pdf.pageNumber = target;
      await prepareImage(canvas, pdf.name);
      updatePdfUi();
    } catch (err) {
      console.error(err);
      toast('Не удалось открыть страницу PDF');
    } finally {
      state.loading = false;
      setBusy(false);
    }
  }

  /* ---------------- project files ---------------- */

  function parseProjectBytes(bytes) {
    if (!bytes || bytes.length < 24) return null;

    let magic = '';
    for (let i = 0; i < PROJECT_MAGIC.length; i++) magic += String.fromCharCode(bytes[i]);
    if (magic !== PROJECT_MAGIC) return null;

    try {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const headerLength = view.getUint32(8, true);
      const headerStart = 12;
      if (headerStart + headerLength > bytes.length) return null;

      const header = JSON.parse(new TextDecoder().decode(bytes.subarray(headerStart, headerStart + headerLength)));
      const sourceStart = headerStart + headerLength;
      const sourceLength = Number(header.sourceLength) || 0;
      const maskLength = Number(header.maskLength) || 0;
      const sourceEnd = sourceStart + sourceLength;
      const maskEnd = sourceEnd + maskLength;
      if (sourceLength < 0 || maskLength < 0 || maskEnd > bytes.length) return null;

      return {
        header,
        sourceBytes: bytes.subarray(sourceStart, sourceEnd),
        maskBytes: bytes.subarray(sourceEnd, maskEnd),
      };
    } catch (err) {
      return null;
    }
  }

  async function applyMaskBytes(maskBytes, W, H) {
    const blob = new Blob([maskBytes], { type: 'image/png' });
    let bitmap;
    try {
      bitmap = await createImageBitmap(blob);
    } catch (err) {
      bitmap = await loadImg(blob);
    }

    const base = document.createElement('canvas');
    base.width = W;
    base.height = H;
    base.getContext('2d').drawImage(bitmap, 0, 0, W, H);

    if (bitmap.close) {
      try { bitmap.close(); } catch (err) { /* noop */ }
    }

    state.baseMask = base;
    state.maskCtx.clearRect(0, 0, W, H);
    state.maskCtx.drawImage(base, 0, 0);

    updateUndoRedo();
    scheduleRender();
  }

  function applyProjectView(header) {
    const brush = Number(header.brush);
    if (Number.isFinite(brush) && brush > 0) {
      setBrushSize(brush);
      state.brushTouched = true;
    }

    state.brushMode = header.brushMode === 'bw' ? 'bw' : 'color';
    setTool(header.tool === 'hand' ? 'hand' : 'brush');

    const scale = Number(header.scale);
    if (Number.isFinite(scale) && scale > 0) {
      state.scale = clamp(scale, MIN_SCALE, MAX_SCALE);
    }
    const tx = Number(header.tx);
    const ty = Number(header.ty);
    if (Number.isFinite(tx)) state.tx = tx;
    if (Number.isFinite(ty)) state.ty = ty;

    clampPan();
    updateZoomLabel();
    scheduleRender();
  }

  async function loadProjectFile(file) {
    const buffer = await file.arrayBuffer();
    const parsed = parseProjectBytes(new Uint8Array(buffer));
    if (!parsed) throw new Error('invalid project file');

    const header = parsed.header || {};
    const kind = header.kind === 'pdf' ? 'pdf' : 'image';
    const name = typeof header.name === 'string' && header.name ? header.name : 'project';
    const fileType = typeof header.fileType === 'string' && header.fileType
      ? header.fileType
      : (kind === 'pdf' ? 'application/pdf' : 'application/octet-stream');
    const defaultFileName = kind === 'pdf' ? `${name}.pdf` : name;

    const sourceBlob = new Blob([parsed.sourceBytes], { type: fileType });
    const sourceFile = new File(
      [sourceBlob],
      typeof header.fileName === 'string' && header.fileName ? header.fileName : defaultFileName,
      { type: fileType }
    );

    let sourceImage = null;
    let newPdf = null;

    if (kind === 'pdf') {
      if (!pdfLib) throw new Error('pdf.js is not available');
      const data = new Uint8Array(await sourceBlob.arrayBuffer());
      const doc = await openPdfDocument(data);

      const pageNumber = clamp(Math.round(Number(header.pageNumber) || 1), 1, doc.numPages);
      let canvas;
      try {
        canvas = await renderPdfPage(doc, pageNumber);
      } catch (err) {
        try { await doc.destroy(); } catch (e) { /* noop */ }
        throw err;
      }

      newPdf = { doc, pageNumber, pageCount: doc.numPages, name };
      sourceImage = canvas;
    } else {
      const decoded = await decodeImage(sourceFile);
      sourceImage = decoded.source;
    }

    const oldDoc = state.pdf && state.pdf.doc;
    state.pdf = newPdf;
    state.originalFile = sourceFile;

    try {
      await prepareImage(sourceImage, name);
      if (parsed.maskBytes && parsed.maskBytes.length) {
        await applyMaskBytes(parsed.maskBytes, state.W, state.H);
      }
    } catch (err) {
      if (newPdf) {
        try { await newPdf.doc.destroy(); } catch (e) { /* noop */ }
      }
      state.pdf = null;
      updatePdfUi();
      throw err;
    }

    if (oldDoc && (!newPdf || oldDoc !== newPdf.doc)) {
      try { await oldDoc.destroy(); } catch (err) { /* noop */ }
    }

    updatePdfUi();
    applyProjectView(header);
    updateUndoRedo();
  }

  function toGrayscale(source, W, H) {    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const c = canvas.getContext('2d');
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.drawImage(source, 0, 0, W, H);

    const frame = c.getImageData(0, 0, W, H);
    const data = frame.data;
    for (let i = 0; i < data.length; i += 4) {
      const g = (data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722 + 0.5) | 0;
      data[i] = g;
      data[i + 1] = g;
      data[i + 2] = g;
    }
    c.putImageData(frame, 0, 0);
    return canvas;
  }

  async function prepareImage(source, name) {
    let W = source.width;
    let H = source.height;
    if (!W || !H) throw new Error('empty image');

    let bitmapSource = source;

    if (W * H > MAX_PIXELS) {
      const factor = Math.sqrt(MAX_PIXELS / (W * H));
      const nw = Math.max(1, Math.round(W * factor));
      const nh = Math.max(1, Math.round(H * factor));

      const scaled = document.createElement('canvas');
      scaled.width = nw;
      scaled.height = nh;
      const sctx = scaled.getContext('2d');
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(source, 0, 0, nw, nh);

      if (source.close) {
        try { source.close(); } catch (err) { /* noop */ }
      }

      bitmapSource = scaled;
      W = nw;
      H = nh;
      toast(`Фото уменьшено до ${nw}×${nh} px для стабильной работы`, 4200);
    }

    const oldSource = state.source;

    state.source = bitmapSource;
    state.W = W;
    state.H = H;
    state.name = name;
    state.gray = toGrayscale(bitmapSource, W, H);

    const mask = document.createElement('canvas');
    mask.width = W;
    mask.height = H;
    state.mask = mask;
    state.maskCtx = mask.getContext('2d');

    state.strokes = [];
    state.redo = [];
    state.stroke = null;
    state.paintId = null;
    state.pan = null;
    state.baseMask = null;

    if (oldSource && oldSource !== bitmapSource && oldSource.close) {
      try { oldSource.close(); } catch (err) { /* noop */ }
    }

    if (!state.brushTouched) {
      const initial = clamp(Math.round(Math.min(W, H) * 0.045), 12, MAX_BRUSH);
      state.brush = initial;
      els.sizeRange.value = String(initial);
      els.sizeInput.value = String(initial);
    }

    els.empty.classList.add('hidden');
    els.hint.hidden = false;

    setControlsEnabled(true);

    await new Promise((resolve) => requestAnimationFrame(resolve));

    fitHeight();
    updateZoomLabel();
    updateToolUI();
    scheduleRender();
  }

  async function handleFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;

    const file = list.find((f) => {
      const name = f.name || '';
      return /^image\/(jpeg|png|webp)$/i.test(f.type) ||
        /\.(jpe?g|png|webp)$/i.test(name) ||
        /^application\/pdf$/i.test(f.type) ||
        /\.pdf$/i.test(name) ||
        /^application\/x-cbrush$/i.test(f.type) ||
        /\.cbrush$/i.test(name);
    });

    if (!file) {
      toast('Поддерживаются JPEG, PNG, WebP, PDF и проекты .cbrush');
      return;
    }

    if (state.loading) return;

    let isProject = /^application\/x-cbrush$/i.test(file.type) || /\.cbrush$/i.test(file.name || '');
    if (!isProject && (!file.type || file.type === 'application/octet-stream')) {
      try {
        const head = new Uint8Array(await file.slice(0, PROJECT_MAGIC.length).arrayBuffer());
        let signature = '';
        for (let i = 0; i < head.length; i++) signature += String.fromCharCode(head[i]);
        isProject = signature === PROJECT_MAGIC;
      } catch (err) { /* noop */ }
    }

    const isPdf = !isProject && (/^application\/pdf$/i.test(file.type) || /\.pdf$/i.test(file.name || ''));

    state.loading = true;
    setBusy(true);

    try {
      await new Promise((resolve) => setTimeout(resolve, 50));

      if (isProject) {
        await loadProjectFile(file);
      } else if (isPdf) {
        if (!pdfLib) {
          toast('Модуль для PDF не загружен');
          return;
        }
        await loadPdfFile(file);
      } else {
        const decoded = await decodeImage(file);
        await closePdfState();
        state.originalFile = file;
        await prepareImage(decoded.source, decoded.name);
      }
    } catch (err) {
      console.error(err);
      if (err && err.name === 'PasswordException') {
        toast('PDF защищён паролем');
      } else if (isProject) {
        toast('Не удалось открыть проект');
      } else {
        toast(isPdf ? 'Не удалось открыть PDF' : 'Не удалось открыть этот файл');
      }
    } finally {
      state.loading = false;
      setBusy(false);
    }
  }

  function setControlsEnabled(on) {
    const controls = [
      els.brushBtn,
      els.bwBrushBtn,
      els.handBtn,
      els.sizeRange,
      els.sizeInput,
      els.zoomInBtn,
      els.zoomOutBtn,
      els.fitHeightBtn,
      els.actualBtn,
      els.exportBtn,
    ];
    for (const el of controls) el.disabled = !on;
    if (on) {
      updateUndoRedo();
    } else {
      els.undoBtn.disabled = true;
      els.redoBtn.disabled = true;
      els.resetBtn.disabled = true;
    }
  }

  /* ---------------- saving ---------------- */

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve) => {
      if (!canvas.toBlob) {
        resolve(null);
        return;
      }
      if (quality === undefined) canvas.toBlob(resolve, type);
      else canvas.toBlob(resolve, type, quality);
    });
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 20000);
  }

  function outputName(extension) {
    const suffix = state.pdf ? `-p${state.pdf.pageNumber}` : '';
    return `${state.name || 'image'}${suffix}.${extension}`;
  }

  function buildComposite(flattenWhite) {
    const canvas = document.createElement('canvas');
    canvas.width = state.W;
    canvas.height = state.H;
    const c = canvas.getContext('2d');
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';

    c.drawImage(state.source, 0, 0, state.W, state.H);
    c.globalCompositeOperation = 'destination-in';
    c.drawImage(state.mask, 0, 0);
    c.globalCompositeOperation = 'destination-over';
    c.drawImage(state.gray, 0, 0);

    if (flattenWhite) {
      c.globalCompositeOperation = 'destination-over';
      c.fillStyle = '#ffffff';
      c.fillRect(0, 0, state.W, state.H);
    }

    c.globalCompositeOperation = 'source-over';
    return canvas;
  }

  async function savePng() {
    const canvas = buildComposite(false);
    const blob = await canvasToBlob(canvas, 'image/png');
    canvas.width = 0;
    canvas.height = 0;
    if (!blob) throw new Error('PNG encoding failed');
    downloadBlob(blob, outputName('png'));
  }

  async function saveJpeg() {
    const quality = clamp(Number(els.qualityRange.value) || 100, 60, 100) / 100;
    const canvas = buildComposite(true);
    const blob = await canvasToBlob(canvas, 'image/jpeg', quality);
    canvas.width = 0;
    canvas.height = 0;
    if (!blob) throw new Error('JPEG encoding failed');
    downloadBlob(blob, outputName('jpg'));
  }

  async function deflateBytes(data) {
    if (typeof CompressionStream !== 'function') return null;
    const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'));
    const buffer = await new Response(stream).arrayBuffer();
    return new Uint8Array(buffer);
  }

  function concatBytes(chunks) {
    let total = 0;
    for (const chunk of chunks) total += chunk.length;
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }

  function buildPdfBytes(W, H, rgb, compressed) {
    const factor = 842 / Math.max(W, H, 1);
    const pageW = Math.max(1, W * factor).toFixed(2);
    const pageH = Math.max(1, H * factor).toFixed(2);
    const content = `q ${pageW} 0 0 ${pageH} 0 0 cm /Im0 Do Q\n`;
    const contentBytes = new TextEncoder().encode(content);
    const imageData = compressed || rgb;
    const filter = compressed ? ' /Filter /FlateDecode' : '';

    const chunks = [];
    let length = 0;
    const push = (data) => {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
      chunks.push(bytes);
      length += bytes.length;
    };

    const offsets = [];

    push(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    offsets.push(length);
    push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    offsets.push(length);
    push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
    offsets.push(length);
    push(`3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`);
    offsets.push(length);
    push(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8${filter} /Length ${imageData.length} >>\nstream\n`);
    push(imageData);
    push('\nendstream\nendobj\n');
    offsets.push(length);
    push(`5 0 obj\n<< /Length ${contentBytes.length} >>\nstream\n`);
    push(contentBytes);
    push('\nendstream\nendobj\n');

    const xrefOffset = length;
    let xref = 'xref\n0 6\n0000000000 65535 f \n';
    for (const offset of offsets) {
      xref += String(offset).padStart(10, '0') + ' 00000 n \n';
    }
    xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    push(xref);

    return concatBytes(chunks);
  }

  async function savePdf() {
    const W = state.W;
    const H = state.H;
    const canvas = buildComposite(true);
    const rgba = canvas.getContext('2d').getImageData(0, 0, W, H).data;
    const rgb = new Uint8Array(W * H * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4) {
      rgb[j++] = rgba[i];
      rgb[j++] = rgba[i + 1];
      rgb[j++] = rgba[i + 2];
    }
    canvas.width = 0;
    canvas.height = 0;

    let compressed = null;
    try {
      compressed = await deflateBytes(rgb);
    } catch (err) {
      compressed = null;
    }

    const bytes = buildPdfBytes(W, H, rgb, compressed);
    downloadBlob(new Blob([bytes], { type: 'application/pdf' }), outputName('pdf'));
  }

  async function saveProject() {
    if (!state.originalFile) throw new Error('original file is missing');

    const sourceBuffer = await state.originalFile.arrayBuffer();
    const maskBlob = await canvasToBlob(state.mask, 'image/png');
    if (!maskBlob) throw new Error('mask encoding failed');
    const maskBuffer = await maskBlob.arrayBuffer();

    const header = {
      version: 1,
      kind: state.pdf ? 'pdf' : 'image',
      name: state.name || 'project',
      fileName: state.originalFile.name || '',
      fileType: state.originalFile.type || '',
      width: state.W,
      height: state.H,
      pageNumber: state.pdf ? state.pdf.pageNumber : 1,
      scale: state.scale,
      tx: state.tx,
      ty: state.ty,
      brush: state.brush,
      brushMode: state.brushMode,
      tool: state.tool,
      sourceLength: sourceBuffer.byteLength,
      maskLength: maskBuffer.byteLength,
    };

    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const magicBytes = new TextEncoder().encode(PROJECT_MAGIC);
    const lengthBytes = new Uint8Array(4);
    new DataView(lengthBytes.buffer).setUint32(0, headerBytes.length, true);

    const blob = new Blob([magicBytes, lengthBytes, headerBytes, sourceBuffer, maskBuffer], { type: PROJECT_TYPE });
    downloadBlob(blob, outputName('cbrush'));
  }

  /* ---------------- save modal ---------------- */

  const SAVE_FORMATS = ['png', 'jpeg', 'pdf', 'project'];
  const SAVE_DONE = {
    png: 'PNG сохранён',
    jpeg: 'JPEG сохранён',
    pdf: 'PDF сохранён',
    project: 'Проект сохранён',
  };
  let saveFormat = 'png';

  function setSaveFormat(format) {
    saveFormat = SAVE_FORMATS.includes(format) ? format : 'png';

    for (const btn of els.saveModal.querySelectorAll('.format')) {
      const active = btn.dataset.format === saveFormat;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    els.qualityRow.hidden = saveFormat !== 'jpeg';

    const dims = `${state.W} × ${state.H} px`;
    if (saveFormat === 'png') {
      els.saveNote.textContent = `PNG без потерь, полное разрешение ${dims}. Прозрачность сохраняется.`;
    } else if (saveFormat === 'jpeg') {
      els.saveNote.textContent = `JPEG в полном разрешении ${dims}. JPEG всегда сжимает с потерями — 100 даёт минимальные потери.`;
    } else if (saveFormat === 'pdf') {
      els.saveNote.textContent = `PDF без пережатия: пиксели ${dims} встраиваются в страницу изображением.`;
    } else {
      els.saveNote.textContent = 'Проект .cbrush хранит исходный файл, раскраску и текущее положение. Откройте его снова через «Открыть файл».';
    }
  }

  function openSaveModal() {
    if (!state.source || !state.originalFile || state.saving) return;
    const dims = `${state.W} × ${state.H} px`;
    els.saveInfo.textContent = dims + (state.pdf ? ` · страница ${state.pdf.pageNumber} из ${state.pdf.pageCount}` : '');
    setSaveFormat(saveFormat);
    els.saveModal.hidden = false;
    els.saveConfirm.focus();
  }

  function closeSaveModal() {
    els.saveModal.hidden = true;
    els.exportBtn.focus();
  }

  async function saveCurrent() {
    if (!state.source || state.saving) return;

    state.saving = true;
    els.saveConfirm.disabled = true;
    els.exportBtn.disabled = true;
    const label = els.saveConfirm.textContent;
    els.saveConfirm.textContent = 'Сохраняю…';

    let ok = false;
    try {
      if (saveFormat === 'jpeg') await saveJpeg();
      else if (saveFormat === 'pdf') await savePdf();
      else if (saveFormat === 'project') await saveProject();
      else await savePng();
      ok = true;
    } catch (err) {
      console.error(err);
      toast('Не удалось сохранить файл');
    } finally {
      state.saving = false;
      els.saveConfirm.disabled = false;
      els.saveConfirm.textContent = label;
      els.exportBtn.disabled = !state.source;
    }

    if (ok) {
      closeSaveModal();
      toast(SAVE_DONE[saveFormat] || 'Файл сохранён');
    }
  }

  /* ---------------- wiring ---------------- */

  els.openBtn.addEventListener('click', () => els.fileInput.click());
  els.emptyOpenBtn.addEventListener('click', () => els.fileInput.click());

  els.fileInput.addEventListener('change', () => {
    const files = Array.from(els.fileInput.files || []);
    els.fileInput.value = '';
    if (files.length) handleFiles(files);
  });

  els.brushBtn.addEventListener('click', () => setBrushMode('color'));
  els.bwBrushBtn.addEventListener('click', () => setBrushMode('bw'));
  els.handBtn.addEventListener('click', () => setTool('hand'));

  els.sizeRange.addEventListener('input', () => {
    state.brushTouched = true;
    setBrushSize(Number(els.sizeRange.value));
  });

  els.sizeInput.addEventListener('focus', () => {
    els.sizeInput.select();
  });

  els.sizeInput.addEventListener('input', () => {
    const raw = els.sizeInput.value.trim();
    const value = Number(raw);
    if (raw !== '' && Number.isFinite(value) && value >= 1 && value <= MAX_BRUSH) {
      state.brushTouched = true;
      setBrushSize(Math.round(value), false);
    }
  });

  els.sizeInput.addEventListener('change', commitBrushSizeInput);
  els.sizeInput.addEventListener('blur', commitBrushSizeInput);

  els.sizeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitBrushSizeInput();
      els.sizeInput.select();
    }
  });

  els.zoomInBtn.addEventListener('click', () => zoomBy(1.25));
  els.zoomOutBtn.addEventListener('click', () => zoomBy(0.8));
  els.fitHeightBtn.addEventListener('click', fitHeight);
  els.actualBtn.addEventListener('click', actualSize);

  els.pdfPrevBtn.addEventListener('click', () => {
    if (state.pdf) showPdfPage(state.pdf.pageNumber - 1);
  });
  els.pdfNextBtn.addEventListener('click', () => {
    if (state.pdf) showPdfPage(state.pdf.pageNumber + 1);
  });

  els.undoBtn.addEventListener('click', undo);
  els.redoBtn.addEventListener('click', redo);
  els.resetBtn.addEventListener('click', resetAll);
  els.exportBtn.addEventListener('click', openSaveModal);
  els.themeBtn.addEventListener('click', toggleTheme);

  els.saveCancel.addEventListener('click', closeSaveModal);
  els.saveConfirm.addEventListener('click', saveCurrent);
  els.saveModal.addEventListener('click', (e) => {
    if (e.target && e.target.dataset && e.target.dataset.close === '1') closeSaveModal();
  });
  els.saveModal.querySelectorAll('.format').forEach((btn) => {
    btn.addEventListener('click', () => setSaveFormat(btn.dataset.format));
  });
  els.qualityRange.addEventListener('input', () => {
    els.qualityOut.textContent = els.qualityRange.value;
  });

  stage.addEventListener('pointerdown', onPointerDown);
  stage.addEventListener('pointermove', onPointerMove);
  stage.addEventListener('pointerup', onPointerUp);
  stage.addEventListener('pointercancel', onPointerUp);
  stage.addEventListener('pointerenter', () => {
    state.pointer.over = true;
    updateCursor();
  });
  stage.addEventListener('pointerleave', () => {
    state.pointer.over = false;
    updateCursor();
  });

  stage.addEventListener('wheel', (e) => {
    if (!state.source) return;
    e.preventDefault();

    const r = view.getBoundingClientRect();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 300 : 1;
    const delta = e.deltaY * unit;
    const factor = clamp(Math.exp(-delta * 0.0015), 0.5, 2);

    setScale(state.scale * factor, e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
      e.preventDefault();
      stage.classList.add('drag-over');
    }
  });

  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
      e.preventDefault();
      stage.classList.add('drag-over');
    }
  });

  window.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null) stage.classList.remove('drag-over');
  });

  window.addEventListener('drop', (e) => {
    e.preventDefault();
    stage.classList.remove('drag-over');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      handleFiles(e.dataTransfer.files);
    }
  });

  window.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const item of items) {
      if (item.type && item.type.indexOf('image/') === 0) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          handleFiles([file]);
        }
        return;
      }
    }
  });

  window.addEventListener('keydown', (e) => {
    const target = e.target;
    const typing = target && (
      (target.tagName === 'TEXTAREA') ||
      target.isContentEditable ||
      (target.tagName === 'INPUT' && !['range', 'file', 'checkbox', 'radio', 'button', 'submit'].includes((target.type || 'text').toLowerCase()))
    );

    if (!els.saveModal.hidden) {
      if (e.code === 'Escape') {
        e.preventDefault();
        closeSaveModal();
      }
      return;
    }

    if (e.code === 'Space' && !typing) {
      if (state.source) {
        e.preventDefault();
        if (!state.space) {
          state.space = true;
          updateToolUI();
        }
      }
      return;
    }

    if (typing) return;

    const mod = e.ctrlKey || e.metaKey;

    if (mod && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (mod && e.code === 'KeyY') {
      e.preventDefault();
      redo();
      return;
    }
    if (mod && e.code === 'KeyS') {
      e.preventDefault();
      openSaveModal();
      return;
    }
    if (mod) return;

    switch (e.code) {
      case 'KeyB': setBrushMode('color'); break;
      case 'KeyE': setBrushMode('bw'); break;
      case 'KeyH': setTool('hand'); break;
      case 'BracketLeft': e.preventDefault(); adjustBrush(-1); break;
      case 'BracketRight': e.preventDefault(); adjustBrush(1); break;
      case 'Digit0': fitHeight(); break;
      case 'Digit1': actualSize(); break;
      case 'Equal': zoomBy(1.25); break;
      case 'Minus': zoomBy(0.8); break;
      case 'PageUp': if (state.pdf) { e.preventDefault(); showPdfPage(state.pdf.pageNumber - 1); } break;
      case 'PageDown': if (state.pdf) { e.preventDefault(); showPdfPage(state.pdf.pageNumber + 1); } break;
      case 'Escape': setTool('brush'); break;
      default: break;
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      state.space = false;
      updateToolUI();
    }
  });

  window.addEventListener('blur', () => {
    state.space = false;
    updateToolUI();
  });

  const resizeObserver = new ResizeObserver(() => {
    scheduleRender();
  });
  resizeObserver.observe(stage);

  setControlsEnabled(false);
  updatePdfUi();
  updateToolUI();
  updateZoomLabel();
  applyTheme(currentTheme(), false);
  render();
})();
