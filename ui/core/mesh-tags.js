// mesh-tags.js — renderer tags per model (selection panel → Tags).
//
// A tag tells a custom renderer (VanaCore) what a zone MESH is: "mirror", "glass", with optional
// key=value properties. xi-tools stores them at Publish in one extra section past the end of the
// DAT's root directory (xi_tags.py), where the game's client never reads. Per mesh, not per
// placement: every copy of the model shares them.
//
// Change-set:  meshTags: { "<mesh>": { tags: ["mirror"], props: { reflect: 0.9 } } }
//   present (even empty) — the DAT ends up with exactly these tags
//   absent               — the tags the DAT already carries stay
// The rules below mirror xi_tags.py's clean_record / parse_tag_text; keep them in step.

import { pushCommand } from '../editor/undo-redo.js';
import { parseSections } from '../ffxi/sections.js';

const TAG_TYPE = 0x0D;
const TAG_MAGIC = 'XIZTAGS1';
const SCHEMA = 'xi.zone-tags.v1';
const WORD = /^[a-z0-9][a-z0-9_.:-]{0,31}$/;

const records = new Map();   // mesh name -> { tags: [...], props: {...} }
let datTags = new Map();     // what the loaded DAT itself carries
let touched = false;         // edited here, or the change-set has a meshTags of its own
let inChangeSet = false;     // the loaded change-set had the key: an emptied one must still be saved
let zoneGeos = new Map();    // mesh name -> [BufferGeometry] of this zone's own DAT meshes
let D = null;

// ── the tags themselves ──────────────────────────────────────────────────────

function word(v, what) {
  const w = String(v).trim().toLowerCase();
  if (!WORD.test(w)) throw new Error(`${what} "${String(v).trim()}": use letters, digits and _ . : - only, 32 at most`);
  return w;
}

/** A record as it is stored, or null when nothing is left. Throws on a bad tag or property. */
export function cleanRecord(rec) {
  if (Array.isArray(rec)) rec = { tags: rec };
  if (!rec || typeof rec !== 'object') return null;
  const tags = [...new Set((Array.isArray(rec.tags) ? rec.tags : []).map((t) => word(t, 'tag')))];
  const props = {};
  for (const [k, v] of Object.entries((rec.props && typeof rec.props === 'object') ? rec.props : {})) {
    const key = word(k, 'property');
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) props[key] = v;
    else if (typeof v === 'string' && v.trim() && v.length <= 128 && !/[,\x00-\x1f\x7f]/.test(v)) props[key] = v.trim();
    else throw new Error(`property "${key}" needs a number, true/false or short text`);
  }
  const out = {};
  if (tags.length) out.tags = tags;
  if (Object.keys(props).length) out.props = props;
  return Object.keys(out).length ? out : null;
}

/** "mirror, reflect=0.9" → a record (null when empty): words are tags, key=value are properties. */
export function parseTagText(text) {
  const tags = [], props = {};
  for (const part of String(text || '').split(',').map((s) => s.trim())) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq < 0) { tags.push(part); continue; }
    const k = part.slice(0, eq).trim(), v = part.slice(eq + 1).trim();
    if (/^(true|false)$/i.test(v)) props[k] = v.toLowerCase() === 'true';
    else if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(v)) props[k] = Number(v);
    else props[k] = v;
  }
  return cleanRecord({ tags, props });
}

export function formatRecord(rec) {
  if (!rec) return '';
  return [...(rec.tags || []), ...Object.entries(rec.props || {}).map(([k, v]) => `${k}=${v}`)].join(', ');
}

/** mesh name → record from a zone DAT's bytes; empty when it carries none (or they're unreadable). */
export function readDatTags(buffer) {
  const out = new Map();
  try {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ascii = (at, n) => String.fromCharCode(...bytes.subarray(at, at + n));
    const s = parseSections(dv).filter((x) => x.typeCode === TAG_TYPE && x.size >= 0x20
      && ascii(x.dataStart, 8) === TAG_MAGIC).pop();
    if (!s) return out;
    const len = dv.getUint32(s.dataStart + 8, true);
    if (len > s.size - 0x20) throw new Error('tag section is cut short');
    const doc = JSON.parse(new TextDecoder().decode(bytes.subarray(s.dataStart + 0x10, s.dataStart + 0x10 + len)));
    if (doc?.schema !== SCHEMA) throw new Error(`not ${SCHEMA}`);
    for (const [name, rec] of Object.entries(doc.meshes || {})) {
      const r = cleanRecord(rec);
      if (r) out.set(name, r);
    }
  } catch (e) { console.warn('[tags] could not read the DAT tags:', e.message); }
  return out;
}

// ── state ────────────────────────────────────────────────────────────────────

const clone = (rec) => JSON.parse(JSON.stringify(rec));
const same = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);

/** Zone load: forget the previous zone's tags and take the ones this DAT carries. */
export function bindMeshTags(datBuffer, templates) {
  datTags = readDatTags(datBuffer);
  records.clear();
  for (const [name, rec] of datTags) records.set(name, clone(rec));
  touched = inChangeSet = false;
  panelName = null;   // text left in the box was for the previous zone's model
  zoneGeos = new Map();
  for (const [name, entries] of templates || []) zoneGeos.set(name, entries.map((e) => e.geometry));
  updateTagsPanel();
}

/** Change-set replay: its tags replace the DAT's. A change-set without any leaves the DAT's alone. */
export function loadMeshTags(data) {
  if (!data || typeof data !== 'object') return;
  records.clear();
  for (const [name, rec] of Object.entries(data)) {
    try { const r = cleanRecord(rec); if (r) records.set(name, r); }
    catch (e) { console.warn(`[tags] ${name}: ${e.message}`); }
  }
  touched = inChangeSet = true;
  updateTagsPanel();
}

/** The change-set's meshTags, or null when this zone's tags aren't being changed. */
export function snapshotMeshTags() {
  if (!touched || (!records.size && !datTags.size && !inChangeSet)) return null;
  const out = {};
  for (const name of [...records.keys()].sort()) out[name] = clone(records.get(name));
  return out;
}

const removedNames = () => (touched ? [...datTags.keys()].filter((n) => !records.has(n)) : []);

/** Tagged models in the change-set, plus ones whose tags it removes (the Changes badge). */
export function meshTagCount() {
  return touched ? records.size + removedNames().length : 0;
}

/** A Publish just wrote the tags: the game DAT now carries exactly these. */
export function markMeshTagsPublished() {
  if (!touched) return;
  datTags = new Map([...records].map(([n, r]) => [n, clone(r)]));
  if (!records.size) inChangeSet = false;
}

export function getMeshTags(name) { const r = records.get(name); return r ? clone(r) : null; }

function putTags(name, rec) {
  if (rec) records.set(name, clone(rec)); else records.delete(name);
  touched = true;
  D?.updateChangesUI();
  syncPanel();
}

/** Set (null removes) a model's tags as one undoable step. */
export function setMeshTags(name, rec) {
  const before = getMeshTags(name), after = rec ? clone(rec) : null;
  if (same(before, after)) return;
  putTags(name, after);
  pushCommand({ undo: () => putTags(name, before), redo: () => putTags(name, after) });
}

// ── selection panel ──────────────────────────────────────────────────────────

const el = (id) => document.getElementById(id);
let panelName = null;

function ownMeshName(node) {
  for (const c of node.children || []) {
    if (!c.isMesh || !c.userData?.mesh) continue;
    // A cross-zone paste still carries its source zone's geometry: no name of its own until published.
    const geos = zoneGeos.get(c.userData.mesh);
    return geos && geos.includes(c.geometry) ? c.userData.mesh : null;
  }
  return null;
}

function currentTarget() {
  const sel = D?.getSelected();
  if (!sel || sel.isEffect || sel.isSound || sel.isMarker || sel.isCollisionPrimitive || sel.isSky
      || sel.isMob || sel.isTextPlane || sel.isTextBaked) return null;
  const ud = sel.node?.userData;
  if (!ud?.placement || ud.placement.subAreaDat || D.isInitAnchor(sel)) return null;   // interiors live in another DAT
  // A GLB import publishes under its own xi_ name, so it can be tagged before its first Publish.
  return ownMeshName(sel.node) || (ud.glbImport ? (ud.addName || ud.placement.meshId || null) : null);
}

function placementsOf(name) {
  const geos = new Set(zoneGeos.get(name) || []);
  return D.getPlacements().filter((p) => p.node?.children?.some((c) => c.isMesh && geos.has(c.geometry))
    || (p.node?.userData?.glbImport && (p.node.userData.addName || p.node.userData.placement?.meshId) === name));
}

function setMsg(text) {
  const msg = el('tags-msg');
  if (msg) msg.textContent = text;
}

export function updateTagsPanel() {
  const panel = el('tags-details');
  if (!panel || !D) return;
  const name = currentTarget();
  if (name !== panelName) commitInput();   // an edit still in the box belongs to the model it was typed for
  panelName = name;
  panel.classList.toggle('open', !!name);
  if (!name) return;
  setMsg('');
  const n = placementsOf(name).length;
  const note = el('tags-note');
  if (note) note.textContent = `For VanaCore; the game ignores them. ${n > 1 ? `All ${n} copies of ${name} share them.` : `Stored with ${name} on Publish.`}`;
  const input = el('tags-input');
  if (input) input.value = formatRecord(records.get(name));
}

function syncPanel() {
  const input = el('tags-input');
  if (!input || !panelName) return;
  input.value = formatRecord(records.get(panelName));
  setMsg('');
}

function commitInput() {
  const input = el('tags-input');
  if (!input || !panelName || input.value.trim() === formatRecord(records.get(panelName))) return;
  let rec;
  try { rec = parseTagText(input.value); }
  catch (e) { setMsg(e.message); D?.setStatus(e.message, true); return; }
  setMeshTags(panelName, rec);
  syncPanel();
}

function wirePanel() {
  const input = el('tags-input');
  if (!input) return;
  input.addEventListener('change', commitInput);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();   // typing must not trigger viewport hotkeys
    if (e.key === 'Enter') { commitInput(); if (!el('tags-msg')?.textContent) input.blur(); }
    else if (e.key === 'Escape') { syncPanel(); input.blur(); }
  });
}

// ── Changes list rows ────────────────────────────────────────────────────────

/** One row per tagged (or untagged-again) model for the Changes panel. */
export function meshTagChangeRows(needle = '') {
  if (!touched) return [];
  const rows = [];
  const add = (name, text, btnText, btnTitle, onBtn) => {
    if (needle && !name.toLowerCase().includes(needle) && !text.toLowerCase().includes(needle) && !'tags'.includes(needle)) return;
    const row = document.createElement('div');
    row.className = 'change-strip-row';
    const tag = document.createElement('span');
    tag.className = 'tag tag-type';
    tag.textContent = 'TAGS';
    const btn = document.createElement('button');
    btn.className = 'change-strip-undo';
    btn.title = btnTitle;
    btn.textContent = btnText;
    btn.addEventListener('click', (e) => { e.stopPropagation(); onBtn(); });
    row.append(tag, ` ${name}: ${text} `, btn);
    row.title = 'Select a copy of this model';
    row.addEventListener('click', () => {
      const p = placementsOf(name)[0];
      if (p) { D.select(p); D.focusSelected(); }
    });
    rows.push(row);
  };
  for (const [name, rec] of records) add(name, formatRecord(rec), 'remove', 'Remove these tags', () => setMeshTags(name, null));
  for (const name of removedNames()) add(name, 'tags removed', 'restore', 'Put the DAT\'s tags back', () => setMeshTags(name, datTags.get(name)));
  return rows;
}

export function initMeshTags(deps) {
  D = deps;
  wirePanel();
  updateTagsPanel();
}
