// object-collision.js — the collision baked into the zone, object by object.
//
// The zone's baked collision isn't one lump: it is cut into the placed objects (a wall, a piece
// of ground, a fountain), and each object's into patches of about 4 yalms. So the red overlay
// can say whose it is, follow edits before they are published, and lose an object's, or one
// patch's, collision while the object itself stays.
//
// Change-set:
//   placements: { op: 'clear-collision', name, index, pos }                 the object's own collision goes
//   placements: { op: 'clear-collision', name, index, pos, patches: [mid] } only those patches; `mid` is the
//               middle of the patch in the mesh's own space (xi_collision.py patch_middle)
//   clearCollision: true                                                    all of the zone's own collision goes

import * as THREE from 'three';
import { pushCommand } from '../editor/undo-redo.js';
import { getCollisionGroup } from '../objects/collision-ui.js';

let D = null;
let overlay = null;          // { geo, base, live } of the overlay on show
let owners = new Map();      // object index -> { patches, inv (inverse of its matrix in the DAT), state, name, pos }
let patchList = [];          // every patch in vertex order, for triangle -> patch
let nodes = new Map();       // object index -> scene node (kept for deleted objects too)
const removed = new Map();   // object index -> { name, pos, ts, patches: null (all of it) | [[x,y,z], ...] }
let zoneCleared = false;     // Reset Baked Collision
const awaited = new Set();   // restored, but not in the DAT on show (it was published without): back with the next Publish
let picked = null;           // { index, start } of the patch last clicked (start: its first vertex)
let highlight = null;

const NOBODY = -1;           // owners key for collision that belongs to no object
const names = (mid, patch) => mid.every((v, k) => Math.abs(v - patch.middle[k]) < 0.02);   // as xi-tools matches them
const el = (id) => document.getElementById(id);
const plural = (n, word, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;

// ── binding ──────────────────────────────────────────────────────────────────

/** Zone load: forget the last zone's removals. */
export function resetObjectCollision() {
  removed.clear(); awaited.clear(); zoneCleared = false; picked = null; highlight = null;
  overlay = null; owners = new Map(); patchList = []; nodes = new Map();
}

/** The overlay was (re)built from a DAT: `collision` and `records` are that DAT's own collision and
 *  placements, `geo` the overlay's geometry. Removals and undo survive (a Publish rebuilds it). */
export function bindObjectCollision(collision, records, geo) {
  owners = new Map(); patchList = collision?.patches || []; picked = null; highlight = null;
  awaited.clear();
  overlay = collision ? { geo, base: collision.positions.slice(), live: collision.positions } : null;
  const byIndex = new Map((records || []).map((p) => [p.index, p]));
  for (const patch of patchList) {
    const rec = byIndex.get(patch.owner);
    // Triangles authored in the editor carry a transform of their own that belongs to no object.
    if (!rec || patch.at.some((v, k) => Math.abs(v - rec.pos[k]) > 0.5)) {
      if (!owners.has(NOBODY)) owners.set(NOBODY, { patches: [], inv: null, state: '' });
      owners.get(NOBODY).patches.push(patch);
      continue;
    }
    let o = owners.get(patch.owner);
    if (!o) {
      const mat = D.trsMatrix(rec.pos, rec.rot, rec.scale);
      o = { name: rec.meshId, pos: [...rec.pos], patches: [], mat, state: '',
        inv: Math.abs(mat.determinant()) > 1e-12 ? mat.clone().invert() : null };
      owners.set(patch.owner, o);
    }
    o.patches.push(patch);
  }
  for (const p of D.getPlacements()) {
    const pl = p.node?.userData?.placement;
    if (pl?.index != null && pl.subAreaId == null && !D.isAdded(p)) nodes.set(pl.index, p.node);
  }
  refreshCollisionOverlay();
}

// ── the overlay ──────────────────────────────────────────────────────────────

const _delta = new THREE.Matrix4(), _v = new THREE.Vector3();

// What an object's edits do to its collision: where it goes, and what of it is gone.
function ownerState(index, o) {
  const node = nodes.get(index), rec = removed.get(index);
  if (zoneCleared || (node && !node.parent) || (rec && !rec.patches)) return { sig: 'gone', gone: () => true, move: null };
  let move = null;
  if (node && o.inv) {
    node.updateMatrix();
    if (node.matrix.elements.some((v, k) => Math.abs(v - o.mat.elements[k]) > 1e-3)) move = node.matrix;
  }
  return { sig: `${move ? move.elements.map((v) => v.toFixed(4)).join() : ''}|${rec ? rec.patches.join(';') : ''}`,
    gone: (patch) => !!rec?.patches.some((m) => names(m, patch)), move };
}

/** Bring the red overlay in step with the edits: moved objects take theirs along, deleted and
 *  removed ones lose it. Only what changed since the last call is touched. */
export function refreshCollisionOverlay() {
  if (overlay) {
    const { base, live, geo } = overlay;
    let dirty = false;
    for (const [index, o] of owners) {
      const { sig, gone, move } = ownerState(index, o);
      if (sig === o.state) continue;
      o.state = sig; dirty = true;
      if (move) _delta.multiplyMatrices(move, o.inv);
      for (const patch of o.patches) {
        const a = patch.start * 3, b = a + patch.count * 3;
        if (gone(patch)) for (let i = a; i < b; i++) live[i] = base[a + (i - a) % 3];   // no area: neither drawn nor hit
        else if (!move) for (let i = a; i < b; i++) live[i] = base[i];
        else for (let i = a; i < b; i += 3) _v.fromArray(base, i).applyMatrix4(_delta).toArray(live, i);
      }
    }
    if (dirty) {
      geo.attributes.position.needsUpdate = true;
      geo.boundingBox = null; geo.boundingSphere = null;
    }
  }
  updateHighlight();
  updateObjectCollisionPanel();
}

function updateHighlight() {
  highlight?.parent?.remove(highlight);
  highlight?.geometry.dispose(); highlight?.material.dispose();
  highlight = null;
  const group = getCollisionGroup(), patch = pickedPatch();
  if (!group || !patch || patchGone(picked.index, patch)) return;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(overlay.live.slice(patch.start * 3, (patch.start + patch.count) * 3), 3));
  highlight = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xffe14d, transparent: true, opacity: 0.5,
    side: THREE.DoubleSide, depthWrite: false, depthTest: false }));   // seen even where it sits just inside the wall
  highlight.raycast = () => {};
  highlight.layers.mask = group.children[0]?.layers.mask ?? 1;   // still seen while the baked collision is isolated
  group.add(highlight);
}

// ── picking ──────────────────────────────────────────────────────────────────

const pickedPatch = () => (picked ? owners.get(picked.index)?.patches.find((p) => p.start === picked.start) || null : null);

/** Red collision under the pointer: { entry, distance, pick }, or null. */
export function pickBakedCollision(raycaster) {
  const group = getCollisionGroup(), mesh = group?.children[0];
  if (!group?.visible || !mesh || !overlay) return null;
  const hits = [];
  THREE.Mesh.prototype.raycast.call(mesh, raycaster, hits);
  let best = null;
  for (const h of hits) if (!best || h.distance < best.distance) best = h;
  if (!best) return null;
  let lo = 0, hi = patchList.length - 1;
  const vertex = best.faceIndex * 3;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (patchList[mid].start <= vertex) lo = mid; else hi = mid - 1; }
  const patch = patchList[lo], node = patch && owners.get(patch.owner)?.patches.includes(patch) ? nodes.get(patch.owner) : null;
  const entry = node ? D.getPlacements().find((p) => p.node === node) : null;
  return entry && !D.isLocked(entry) ? { entry, distance: best.distance, pick: { index: patch.owner, start: patch.start } } : null;
}

/** Remember the patch a click on red collision landed on (null forgets it). */
export function setPickedPatch(pick) {
  if (!pick && !picked) return;
  picked = pick;
  updateHighlight();
  updateObjectCollisionPanel();
}

// ── removing and restoring ───────────────────────────────────────────────────

const patchGone = (index, patch) => {
  const rec = removed.get(index);
  return zoneCleared || !!rec && (!rec.patches || rec.patches.some((m) => names(m, patch)));
};

// Is what was removed from this object already missing from the DAT on show?
function lacks(index) {
  const rec = removed.get(index), patches = owners.get(index)?.patches || [];
  return !!rec && (rec.patches ? rec.patches.some((m) => !patches.some((p) => names(m, p))) : !patches.length);
}
const whenBack = () => (D.publishResets() ? 'It is back in the zone after the next Publish.'
  : 'To get it back in the zone, turn "Reset DAT before Publish" on and Publish.');

function put(edits) {   // edits: Map index -> record | null
  for (const [index, rec] of edits) {
    if (!rec && lacks(index)) awaited.add(index); else awaited.delete(index);
    if (rec) removed.set(index, rec); else removed.delete(index);
  }
  D.updateChangesUI();   // refreshes the overlay and the panel too
}

function change(edits) {
  const before = new Map([...edits.keys()].map((i) => [i, removed.get(i) || null]));
  put(edits);
  pushCommand({ undo: () => put(before), redo: () => put(edits) });
}

const recordFor = (index, patches) => {
  const o = owners.get(index), was = removed.get(index);
  return { name: was?.name ?? o.name, pos: was?.pos ?? o.pos, patches, ts: Date.now() };
};

function removeFrom(indices) {
  const todo = indices.filter((i) => owners.has(i) && (!removed.has(i) || removed.get(i).patches));
  if (!todo.length) return;
  change(new Map(todo.map((i) => [i, recordFor(i, null)])));
  D.setStatus(`Collision removed from ${todo.length === 1 ? owners.get(todo[0]).name : plural(todo.length, 'object')}. Publish keeps it.`);
}

function restoreTo(indices) {
  const todo = indices.filter((i) => removed.has(i));
  if (!todo.length) return;
  const name = removed.get(todo[0]).name;
  change(new Map(todo.map((i) => [i, null])));
  D.setStatus(`Collision restored to ${todo.length === 1 ? name : plural(todo.length, 'object')}.`
    + (todo.some((i) => awaited.has(i)) ? ` ${whenBack()}` : ''));
}

function removePickedPatch() {
  const patch = pickedPatch();
  if (!patch || patchGone(picked.index, patch)) return;
  const index = picked.index;
  const mids = [...(removed.get(index)?.patches || []), patch.middle.map((v) => +v.toFixed(4))];
  change(new Map([[index, recordFor(index, mids)]]));
  D.setStatus(`One patch of ${owners.get(index).name}'s collision removed. Publish keeps it.`);
}

function putZoneCleared(on) { zoneCleared = on; D.updateChangesUI(); }

/** Reset Baked Collision (on) or put the zone's own collision back (off), as one undoable step. */
export function setZoneCollisionCleared(on) {
  if (on === zoneCleared) return;
  putZoneCleared(on);
  D.setStatus(on ? 'Zone\'s own collision removed. Publish keeps it; restore it from Changes.'
    : `Zone's own collision restored.${overlay ? '' : ` ${whenBack()}`}`);
  pushCommand({ undo: () => putZoneCleared(!on), redo: () => putZoneCleared(on) });
}

export const zoneCollisionCleared = () => zoneCleared;

// ── change-set ───────────────────────────────────────────────────────────────

export function objectCollisionOps() {
  return [...removed].map(([index, r]) => ({ op: 'clear-collision', name: r.name, index, pos: r.pos,
    ...(r.patches ? { patches: r.patches } : {}), ts: r.ts || 0 }));
}

export function loadObjectCollision(data) {
  removed.clear(); awaited.clear();
  zoneCleared = !!data?.clearCollision;
  for (const c of Array.isArray(data?.placements) ? data.placements : []) {
    if (c?.op !== 'clear-collision' || c.index == null) continue;
    removed.set(c.index, { name: c.name, pos: c.pos, ts: c.ts || 0,
      patches: Array.isArray(c.patches) && c.patches.length ? c.patches : null });
  }
  refreshCollisionOverlay();
}

export const objectCollisionCount = () => removed.size + (zoneCleared ? 1 : 0);

// ── selection panel ──────────────────────────────────────────────────────────

// The selected objects placed by this zone's own DAT, by index.
function targets() {
  const out = [];
  for (const p of D.getSelectedSet()) {
    const index = p.node?.userData?.placement?.index;
    if (index != null && nodes.get(index) === p.node && !D.isLocked(p)) out.push(index);
  }
  return out;
}

export function updateObjectCollisionPanel() {
  const panel = el('objcol-details');
  if (!panel || !D) return;
  const sel = targets();
  if (picked && !sel.includes(picked.index)) { picked = null; updateHighlight(); }
  const own = sel.filter((i) => owners.has(i) || removed.has(i));
  const back = sel.some((i) => awaited.has(i));
  panel.classList.toggle('open', !!sel.length && !!(overlay || own.length || back));
  if (!sel.length) return;
  const note = el('objcol-note'), remove = el('objcol-remove'), restore = el('objcol-restore'), patchBtn = el('objcol-patch');
  const live = own.flatMap((i) => (owners.get(i)?.patches || []).filter((p) => !patchGone(i, p)));
  const taken = own.filter((i) => removed.has(i));
  const tris = live.reduce((n, p) => n + p.count / 3, 0);
  const it = sel.length === 1 ? 'This object' : 'These objects';
  let text;
  if (zoneCleared) text = 'All of the zone\'s own collision is removed (see Changes).';
  else if (back) text = `Collision restored. ${whenBack()}`;
  else if (!own.length) text = `${it} ${sel.length === 1 ? 'has' : 'have'} no collision of ${sel.length === 1 ? 'its' : 'their'} own.`;
  else if (!live.length) text = `Collision removed. ${it} ${sel.length === 1 ? 'stays' : 'stay'}.`;
  else {
    text = `${plural(tris, 'triangle')} in ${plural(live.length, 'patch', 'patches')}${taken.length ? ', some removed' : ''}.`;
    if (!pickedPatch()) text += ' To remove only part of it, show collision and click that part.';
  }
  note.textContent = text;
  remove.style.display = live.length && !zoneCleared ? '' : 'none';
  restore.style.display = taken.length && !zoneCleared ? '' : 'none';
  const patch = pickedPatch();
  patchBtn.style.display = patch && !patchGone(picked.index, patch) ? '' : 'none';
}

// ── Changes list rows ────────────────────────────────────────────────────────

export function objectCollisionChangeRows(needle = '') {
  const rows = [];
  const add = (text, title, onBtn, onRow) => {
    if (needle && !`${text} collision`.toLowerCase().includes(needle)) return;
    const row = document.createElement('div');
    row.className = 'change-strip-row';
    const tag = document.createElement('span');
    tag.className = 'tag tag-type'; tag.textContent = 'COLLISION';
    const btn = document.createElement('button');
    btn.className = 'change-strip-undo'; btn.textContent = 'restore'; btn.title = title;
    btn.addEventListener('click', (e) => { e.stopPropagation(); onBtn(); });
    row.append(tag, ` ${text} `, btn);
    if (onRow) { row.title = 'Select this object'; row.addEventListener('click', onRow); }
    rows.push(row);
  };
  if (zoneCleared) {
    add('Zone\'s own collision removed', 'Put the zone\'s own collision back. If it has been published, that needs '
      + '"Reset DAT before Publish" on, or Reset Zone.', () => setZoneCollisionCleared(false));
  }
  for (const [index, r] of removed) {
    const at = nodes.get(index);
    add(`${at?.name || r.name}: ${r.patches ? plural(r.patches.length, 'patch', 'patches') : 'collision'} removed`,
      'Put this collision back', () => restoreTo([index]), () => {
        const p = D.getPlacements().find((q) => q.node === at);
        if (p) { D.select(p); D.focusSelected(); }
      });
  }
  return rows;
}

export function initObjectCollision(deps) {
  D = deps;
  el('objcol-remove')?.addEventListener('click', () => removeFrom(targets()));
  el('objcol-restore')?.addEventListener('click', () => restoreTo(targets()));
  el('objcol-patch')?.addEventListener('click', removePickedPatch);
  updateObjectCollisionPanel();
}
