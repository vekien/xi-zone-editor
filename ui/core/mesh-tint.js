// mesh-tint.js — per-model colour tint (selection panel → Colour).
//
// A tint is an RGB multiplier on a zone MESH's baked vertex colours. xi-tools applies it at
// Publish (xi_tint.py), so it's per mesh, not per placement: every copy of the model shares the
// one 0x2E section and changes with it. Textures stay untouched (they're shared across meshes).
//
// Change-set:  meshTints: { "<mesh>": { rgb: [r,g,b], fp0: "<hash>", pub?: [r,g,b] } }
//   rgb — the tint relative to the PRISTINE mesh (what a reset publish applies)
//   pub — the tint the last Publish baked into the game DAT (written by the bridge too)
//   fp0 — fingerprint of the pristine mesh's vertex colours
// Edit mode shows the published DAT, so after a Publish the loaded colours may already carry
// `pub`. If the loaded mesh's fingerprint no longer matches fp0, the preview divides it out;
// otherwise the tint would show twice. Base mode always loads pristine bytes.
//
// Preview: the editor multiplies vertex colour in LINEAR space, the game multiplies the bytes
// (gamma space). Raising the factor to 2.2 makes the on-screen change track the in-game one.

import * as THREE from 'three';
import { pushCommand } from '../editor/undo-redo.js';

const ONE = [1, 1, 1];
const MIN_T = 0.25, MAX_T = 2.0;            // a vertex colour byte tops out near 2× neutral
const MIN_PIXELS = 30;                       // fewer visible pixels than this can't be matched

const records = new Map();   // mesh name -> { rgb, fp0, pub }
const baked = new Map();     // mesh name -> tint already baked into the LOADED DAT's colours
let zoneGeos = new Map();    // mesh name -> [BufferGeometry] of this zone's own DAT meshes
let zoneMeshes = null;       // parsed.meshes (raw prims) for fingerprints
let loadedFromBase = false;
let D = null;

const isOne = (v) => !v || v.every((c) => Math.abs(c - 1) < 1e-4);
const rgbOf = (v) => (Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((c) => Number.isFinite(+c) && +c >= 0))
  ? v.slice(0, 3).map(Number) : null;
const round = (v) => Math.round(v * 1000) / 1000;
const clampT = (v) => Math.min(MAX_T, Math.max(MIN_T, v));

// FNV-1a over the mesh's raw RGB bytes, in parse order.
function fingerprint(name) {
  const prims = zoneMeshes?.get(name);
  if (!prims) return '';
  let h = 0x811c9dc5;
  for (const p of prims) {
    const c = p.colors;
    for (let i = 0; i < c.length; i += 4) {
      for (let k = 0; k < 3; k++) { h ^= Math.round(c[i + k] * 255); h = Math.imul(h, 0x01000193); }
    }
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function applyPreview(name) {
  const geos = zoneGeos.get(name);
  if (!geos) return;
  const rgb = records.get(name)?.rgb || ONE;
  const b = baked.get(name) || ONE;
  const k = rgb.map((c, i) => Math.pow(c / (b[i] || 1), 2.2));
  const ident = isOne(k);
  for (const geo of geos) {
    const attr = geo.getAttribute('color');
    if (!attr) continue;
    let base = geo.userData.tintBase;
    if (!base) {
      if (ident) continue;
      base = geo.userData.tintBase = attr.array.slice();
    }
    const a = attr.array;
    for (let i = 0; i < a.length; i += 4) {
      a[i] = base[i] * k[0]; a[i + 1] = base[i + 1] * k[1]; a[i + 2] = base[i + 2] * k[2];
    }
    attr.needsUpdate = true;
  }
}

// ── state ────────────────────────────────────────────────────────────────────

/** Zone load: forget the previous zone's tints and bind this zone's DAT meshes. */
export function bindMeshTints(templates, meshes, { base = false } = {}) {
  cancelPick();
  records.clear(); baked.clear();
  zoneGeos = new Map();
  for (const [name, entries] of templates || []) zoneGeos.set(name, entries.map((e) => e.geometry));
  zoneMeshes = meshes || null;
  loadedFromBase = !!base;
  updateTintPanel();
}

/** Change-set replay: restore the records and preview them on the loaded meshes. */
export function loadMeshTints(data) {
  const names = new Set([...records.keys()]);
  records.clear(); baked.clear();
  for (const [name, r] of Object.entries((data && typeof data === 'object') ? data : {})) {
    const rec = { rgb: rgbOf(r?.rgb) || [...ONE], fp0: typeof r?.fp0 === 'string' ? r.fp0 : '', pub: rgbOf(r?.pub) };
    records.set(name, rec);   // kept even when the mesh isn't in this DAT (e.g. Base mode, before an add is baked)
    names.add(name);
    if (!loadedFromBase && rec.pub && !isOne(rec.pub) && zoneGeos.has(name)
        && (!rec.fp0 || fingerprint(name) !== rec.fp0)) baked.set(name, rec.pub);
  }
  for (const name of names) applyPreview(name);
  updateTintPanel();
}

export function snapshotMeshTints() {
  const out = {};
  for (const [name, r] of records) {
    if (isOne(r.rgb) && isOne(r.pub)) continue;   // nothing pending, nothing baked
    out[name] = { rgb: [...r.rgb], fp0: r.fp0, ...(r.pub ? { pub: [...r.pub] } : {}) };
  }
  return Object.keys(out).length ? out : null;
}

/** Tints that differ from the original model (what the Changes badge counts). */
export function meshTintCount() {
  let n = 0;
  for (const r of records.values()) if (!isOne(r.rgb)) n++;
  return n;
}

/** A Publish just baked every tint into the game DAT (the bridge records the same `pub`). */
export function markMeshTintsPublished() {
  for (const r of records.values()) r.pub = [...r.rgb];
}

export function getMeshTint(name) { return [...(records.get(name)?.rgb || ONE)]; }

function setTint(name, rgb) {
  let rec = records.get(name);
  if (!rec) { rec = { rgb: [...ONE], fp0: fingerprint(name), pub: null }; records.set(name, rec); }
  rec.rgb = rgb.map((c) => round(clampT(c)));
  applyPreview(name);
  D?.updateChangesUI();
  syncPanelValues();
}

/** Set a tint as one undoable step. */
export function setMeshTint(name, rgb, before = getMeshTint(name)) {
  const after = rgb.map((c) => round(clampT(c)));
  if (after.every((c, i) => Math.abs(c - before[i]) < 1e-4)) { setTint(name, after); return; }
  setTint(name, after);
  pushCommand({ undo: () => setTint(name, before), redo: () => setTint(name, after) });
}

// ── selection panel ──────────────────────────────────────────────────────────

const el = (id) => document.getElementById(id);

function meshOfNode(node) {
  if (!node) return null;
  for (const c of node.children) {
    if (!c.isMesh || !c.userData?.mesh) continue;
    // Must be THIS zone's DAT mesh. A cross-zone paste carries the source zone's geometry under
    // its source name; it only becomes a DAT mesh (xi_…) once published.
    const geos = zoneGeos.get(c.userData.mesh);
    return geos && geos.includes(c.geometry) ? c.userData.mesh : null;
  }
  return null;
}

function currentTarget() {
  const sel = D?.getSelected();
  if (!sel || sel.isEffect || sel.isSound || sel.isMarker || sel.isCollisionPrimitive || sel.isSky
      || sel.isMob || sel.isTextPlane || sel.isTextBaked) return null;
  const node = sel.node;
  const pl = node?.userData?.placement;
  if (!pl || pl.subAreaDat || D.isInitAnchor(sel)) return null;   // interiors live in another DAT
  const name = meshOfNode(node);
  return name ? { entry: sel, node, name } : null;
}

function copiesOf(name) {
  const geos = new Set(zoneGeos.get(name) || []);
  let n = 0;
  for (const p of D.getPlacements()) {
    if (p.node?.children?.some((c) => c.isMesh && geos.has(c.geometry))) n++;
  }
  return n;
}

let panelName = null;

export function updateTintPanel() {
  const panel = el('tint-details');
  if (!panel || !D) return;
  const t = currentTarget();
  if (!t) {
    panel.classList.remove('open');
    if (panelName) cancelPick();
    panelName = null;
    return;
  }
  panel.classList.add('open');
  if (t.name !== panelName) {
    cancelPick();
    panelName = t.name;
    const msg = el('tint-msg');
    if (msg) msg.textContent = '';
    const n = copiesOf(t.name);
    const note = el('tint-note');
    if (note) {
      note.textContent = n > 1
        ? `Recolours the model ${t.name}, so all ${n} copies change. Baked in on Publish.`
        : `Recolours the model ${t.name}. Baked in on Publish.`;
    }
  }
  syncPanelValues();
}

function syncPanelValues() {
  if (!panelName) return;
  const rgb = getMeshTint(panelName);
  const setRow = (input, v) => {
    if (!input) return;
    if (document.activeElement !== input) input.value = String(v);
    const out = input.parentElement?.querySelector('.tint-val');
    if (out) out.textContent = v.toFixed(2);
  };
  setRow(el('tint-bright'), (rgb[0] + rgb[1] + rgb[2]) / 3);
  setRow(el('tint-r'), rgb[0]);
  setRow(el('tint-g'), rgb[1]);
  setRow(el('tint-b'), rgb[2]);
  const reset = el('tint-reset');
  if (reset) reset.disabled = isOne(rgb);
}

function wirePanel() {
  // Drag = live preview; release = one undo step from the value the drag started at.
  let dragStart = null;
  const begin = () => { if (panelName && !dragStart) dragStart = getMeshTint(panelName); };
  const end = () => {
    if (!panelName || !dragStart) return;
    setMeshTint(panelName, getMeshTint(panelName), dragStart);
    dragStart = null;
  };
  const bright = el('tint-bright');
  if (bright) {
    bright.addEventListener('pointerdown', begin);
    bright.addEventListener('input', () => {
      if (!panelName) return;
      begin();
      const m0 = (dragStart[0] + dragStart[1] + dragStart[2]) / 3 || 1;
      const f = parseFloat(bright.value) / m0;
      setTint(panelName, dragStart.map((c) => c * f));
    });
    bright.addEventListener('change', end);
  }
  ['tint-r', 'tint-g', 'tint-b'].forEach((id, ch) => {
    const inp = el(id);
    if (!inp) return;
    inp.addEventListener('pointerdown', begin);
    inp.addEventListener('input', () => {
      if (!panelName) return;
      begin();
      const rgb = getMeshTint(panelName);
      rgb[ch] = parseFloat(inp.value);
      setTint(panelName, rgb);
    });
    inp.addEventListener('change', end);
  });
  el('tint-reset')?.addEventListener('click', () => {
    if (!panelName) return;
    setMeshTint(panelName, [...ONE]);
    const msg = el('tint-msg');
    if (msg) msg.textContent = '';
  });
  el('tint-match')?.addEventListener('click', () => { if (picking) cancelPick(); else startPick(); });
}

// ── Changes list rows ────────────────────────────────────────────────────────

/** One row per tinted model for the Changes panel (same look as the zone-level rows). */
export function meshTintChangeRows(needle = '') {
  const rows = [];
  for (const [name, r] of records) {
    if (isOne(r.rgb)) continue;
    if (needle && !name.toLowerCase().includes(needle) && !'colour color tint'.includes(needle)) continue;
    const row = document.createElement('div');
    row.className = 'change-strip-row';
    const tag = document.createElement('span');
    tag.className = 'tag tag-type';
    tag.textContent = 'COLOUR';
    const sw = document.createElement('span');
    sw.className = 'tint-swatch';
    sw.style.background = `rgb(${r.rgb.map((c) => Math.round(Math.min(1, c / 2) * 255)).join(',')})`;
    const btn = document.createElement('button');
    btn.className = 'change-strip-undo';
    btn.title = 'Back to the original colours';
    btn.textContent = 'reset';
    btn.addEventListener('click', (e) => { e.stopPropagation(); setMeshTint(name, [...ONE]); });
    row.append(tag, ` ${name} `, sw, ` ${r.rgb.map((c) => c.toFixed(2)).join(' / ')} `, btn);
    row.title = 'Select a copy of this model';
    row.addEventListener('click', () => {
      const geos = new Set(zoneGeos.get(name) || []);
      const p = D.getPlacements().find((q) => q.node?.children?.some((c) => c.isMesh && geos.has(c.geometry)));
      if (p) { D.select(p); D.focusSelected(); }
    });
    rows.push(row);
  }
  return rows;
}

// ── Match colour ─────────────────────────────────────────────────────────────
// Click Match colour, then click the surface to match. Both are measured as rendered in the
// current view: the clicked texture group of the reference near the click, and the selected
// model's matching group (same texture if it has one, else its biggest on screen). The
// per-channel ratio of their mean colours scales the tint.

let picking = false;
let pickDown = null;

function setMsg(text, isError = false) {
  const msg = el('tint-msg');
  if (msg) { msg.textContent = text; msg.classList.toggle('err', !!isError); }
  D?.setStatus(text, isError);
}

function startPick() {
  if (!currentTarget()) return;
  picking = true;
  el('tint-match')?.classList.add('active');
  D.canvas.classList.add('tint-picking');
  setMsg('Click the surface to match (Esc cancels).');
}

function cancelPick() {
  if (!picking) return;
  picking = false;
  pickDown = null;
  el('tint-match')?.classList.remove('active');
  D?.canvas.classList.remove('tint-picking');
}

function wirePick() {
  const canvas = D.canvas;
  canvas.addEventListener('pointerdown', (e) => {
    pickDown = (picking && e.button === 0) ? { x: e.clientX, y: e.clientY } : null;
  }, true);
  canvas.addEventListener('pointerup', (e) => {
    if (!picking || e.button !== 0 || !pickDown) return;
    const moved = Math.abs(e.clientX - pickDown.x) > 4 || Math.abs(e.clientY - pickDown.y) > 4;
    pickDown = null;
    if (moved) return;   // a look-drag, not a pick
    e.stopImmediatePropagation();   // don't also select what was clicked
    e.preventDefault();
    try { runMatch(e); } catch (err) { console.error('[tint] match', err); setMsg(`Match failed: ${err.message}`, true); cancelPick(); }
  }, true);
  window.addEventListener('keydown', (e) => {
    if (picking && e.key === 'Escape') { e.stopPropagation(); cancelPick(); setMsg(''); }
  }, true);
}

function visibleChain(o, root) {
  for (let n = o; n && n !== root.parent; n = n.parent) if (!n.visible) return false;
  return true;
}

function runMatch(e) {
  const t = currentTarget();
  if (!t) { cancelPick(); return; }
  const root = D.getZoneRoot();
  const cam = D.getActiveCamera();
  const ndc = D.clientToNdc(e.clientX, e.clientY);
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, cam);
  let ref = null;
  for (const h of ray.intersectObject(root, true)) {
    const o = h.object;
    if (!o.isMesh || !o.userData?.mesh || o.userData.alphaBlend || !visibleChain(o, root)) continue;
    ref = o;
    break;
  }
  if (!ref) { setMsg('Nothing to match there — click a solid surface.', true); return; }
  if ((zoneGeos.get(t.name) || []).includes(ref.geometry)) {
    setMsg('That is this model — click a different one to match.', true);
    return;
  }
  const m = measure(t, ref, ndc, cam);
  if (!m) return;
  const cur = getMeshTint(t.name);
  const next = cur.map((c, i) => c * (m.ref[i] / Math.max(m.src[i], 1 / 255)));
  setMeshTint(t.name, next, cur);
  cancelPick();
  const got = getMeshTint(t.name);
  const clipped = next.some((c) => c > MAX_T || c < MIN_T);
  setMsg(`Matched to ${ref.userData.mesh}: ${got.map((c) => c.toFixed(2)).join(' / ')}`
    + (clipped ? ' (limited to the range the game can show)' : ''));
}

const linToSrgb = (v) => {
  v = v <= 0 ? 0 : v >= 1 ? 1 : v;
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
};

// Render the zone twice off-screen (colour, then an id mask) and average the two regions.
function measure(t, refMesh, ndc, cam) {
  const renderer = D.renderer;
  const root = D.getZoneRoot();
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const s = Math.min(1, 1024 / Math.max(size.x, size.y, 1));
  const W = Math.max(1, Math.round(size.x * s)), H = Math.max(1, Math.round(size.y * s));
  const floatOk = renderer.extensions.has('EXT_color_buffer_float');
  const rtOpts = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true };
  const colRT = new THREE.WebGLRenderTarget(W, H, { ...rtOpts, type: floatOk ? THREE.FloatType : THREE.UnsignedByteType });
  const maskRT = new THREE.WebGLRenderTarget(W, H, rtOpts);

  const srcGeos = new Set(zoneGeos.get(t.name) || []);
  const srcMeshes = t.node.children.filter((c) => c.isMesh && srcGeos.has(c.geometry));
  const maskMat = (r, g, b) => new THREE.MeshBasicMaterial({ color: new THREE.Color(r, g, b), side: THREE.DoubleSide, toneMapped: false });
  const black = maskMat(0, 0, 0), refMat = maskMat(0, 1, 0);
  const srcMats = srcMeshes.map((_, i) => maskMat((i + 1) / 255, 0, 0));
  const made = [black, refMat, ...srcMats];
  const cutCache = new Map();
  // Cutout (alpha-tested) meshes keep their texture's coverage so foliage masks match the colour pass.
  const forMesh = (base, orig) => {
    if (!(orig?.alphaTest > 0) || !orig.map) return base;
    const key = `${base.uuid}|${orig.map.uuid}`;
    let m = cutCache.get(key);
    if (!m) {
      m = base.clone();
      m.map = orig.map;
      m.alphaTest = orig.alphaTest;
      m.onBeforeCompile = (sh) => {
        sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>',
          '#ifdef USE_MAP\n  diffuseColor.a *= clamp(texture2D(map, vMapUv).a * 4.0, 0.0, 1.0);\n#endif');
      };
      m.customProgramCacheKey = () => 'tint-cutout-mask';
      cutCache.set(key, m);
      made.push(m);
    }
    return m;
  };

  const hidden = [], swapped = [];
  const prevTarget = renderer.getRenderTarget();
  const prevClear = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha();
  const prevAuto = renderer.autoClear, prevScissor = renderer.getScissorTest();
  const n = W * H * 4;
  const col = floatOk ? new Float32Array(n) : new Uint8Array(n);
  const mask = new Uint8Array(n);
  try {
    // Only zone geometry: no gizmo, outlines, icons, particles or see-through surfaces.
    root.traverse((o) => {
      if (!(o.isMesh || o.isLine || o.isPoints || o.isSprite)) return;
      const tpl = o.isMesh && o.userData?.mesh;
      const keep = tpl && (!o.userData.alphaBlend || o === refMesh || srcMeshes.includes(o));
      if (!keep && o.visible) { o.visible = false; hidden.push(o); }
    });
    renderer.autoClear = true;
    renderer.setScissorTest(false);
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(colRT);
    renderer.render(root, cam);
    root.traverse((o) => {
      if (!o.isMesh || !o.visible) return;
      swapped.push([o, o.material]);
      const si = srcMeshes.indexOf(o);
      o.material = forMesh(si >= 0 ? srcMats[si] : o === refMesh ? refMat : black, o.material);
    });
    renderer.setRenderTarget(maskRT);
    renderer.render(root, cam);
    renderer.readRenderTargetPixels(colRT, 0, 0, W, H, col);
    renderer.readRenderTargetPixels(maskRT, 0, 0, W, H, mask);
  } finally {
    for (const [o, m] of swapped) o.material = m;
    for (const o of hidden) o.visible = true;
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(prevClear, prevAlpha);
    renderer.autoClear = prevAuto;
    renderer.setScissorTest(prevScissor);
    colRT.dispose(); maskRT.dispose();
    for (const m of made) m.dispose();
  }

  // Render-target rows run bottom-up, the same way as NDC y.
  const cx = (ndc.x * 0.5 + 0.5) * W, cy = (ndc.y * 0.5 + 0.5) * H;
  const r2 = Math.pow(Math.max(24, 0.12 * Math.min(W, H)), 2);
  const acc = () => ({ n: 0, c: [0, 0, 0] });
  const groups = srcMeshes.map(acc);
  const refNear = acc(), refAll = acc();
  const add = (a, i) => {
    a.n++;
    for (let k = 0; k < 3; k++) a.c[k] += linToSrgb(floatOk ? col[i + k] : col[i + k] / 255);
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const mr = mask[i], mg = mask[i + 1];
      if (mg === 255 && mr === 0) {
        add(refAll, i);
        if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= r2) add(refNear, i);
      } else if (mg === 0 && mr > 0 && mr <= groups.length) {
        add(groups[mr - 1], i);
      }
    }
  }
  // Prefer the selected model's group with the reference's texture (brick ↔ brick), else its
  // biggest group on screen.
  let gi = srcMeshes.findIndex((m, i) => m.userData.texture === refMesh.userData.texture && groups[i].n >= MIN_PIXELS);
  if (gi < 0) gi = groups.reduce((best, g, i) => (g.n > (groups[best]?.n ?? -1) ? i : best), 0);
  const src = groups[gi];
  if (!src || src.n < MIN_PIXELS) { setMsg('Not enough of the selected model is on screen — frame it and try again.', true); return null; }
  const ref = refNear.n >= MIN_PIXELS ? refNear : refAll;
  if (ref.n < MIN_PIXELS) { setMsg('Not enough of that surface is on screen — try again closer.', true); return null; }
  return { src: src.c.map((v) => v / src.n), ref: ref.c.map((v) => v / ref.n) };
}

// ── init ─────────────────────────────────────────────────────────────────────

/** deps: canvas, renderer, getZoneRoot, getActiveCamera, clientToNdc, getSelected,
 *  getPlacements, isInitAnchor, select, focusSelected, updateChangesUI, setStatus */
export function initMeshTint(deps) {
  D = deps;
  wirePanel();
  wirePick();
}
