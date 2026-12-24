// Per-side facts behind the rarity score, cached in data/sides.json.
//
// A side inscription is immutable, so each id is resolved once and the
// answer is kept, unless the blocks it was seen in are replaced:
//
//   {
//     "contentType": "image/png",   // as served for /content/<id>; null when missing
//     "exists": true,               // /content/<id> answers 200
//     "renderable": true,           // decodes as an image in Chrome (probe.mjs)
//     "width": 600, "height": 600,  // decoded size, 0 when not renderable
//     "texture": true,              // the browser takes it as a WebGL texture
//     "collection": "omb",          // Magic Eden symbol, null when unknown
//     "seenAtHeight": 981444        // chain height the answer belongs to
//   }
//
// `texture: false` is the side that decodes but is refused as a texture source
// (an SVG without an intrinsic size). Those faces went black in every viewer
// after Chrome tightened this, although the cubes rendered when they were
// minted; cubes.haushoppe.art rasterises them back into view. `null` means the
// fact was not established.
//
// `renderable` is the fact the score needs: a cube face is black exactly
// when its side is not renderable. Content type and bytes come from our
// own backend (`CONTENT_BASE`, api.ordpool.space), which serves every
// inscription straight from the transaction witness with the envelope's
// content type and encoding, and resolves delegates like ord does.
//
// Only settled answers are recorded. A transient failure (network, 5xx)
// aborts the run instead of writing a wrong fact, and a negative probe is
// repeated once and only recorded when both passes agree. Ids that do not
// even have the inscription-id shape are recorded without a round trip.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { lookupCollections } from './collections.mjs';
import { INSCRIPTION_ID, probeImages } from './probe.mjs';
import { DATA_DIR } from './data-dir.mjs';
import { writeJson } from './json-io.mjs';

export const SIDES_PATH = path.join(DATA_DIR, 'sides.json');

export const CONTENT_BASE = process.env.CONTENT_BASE || 'https://api.ordpool.space';
const HEAD_TIMEOUT_MS = Number(process.env.HEAD_TIMEOUT_MS ?? 20_000);
const HEAD_CONCURRENCY = Number(process.env.HEAD_CONCURRENCY ?? 4);
/** How many unresolved `texture` facts one run tries to fill. */
const TEXTURE_TOPUP_MAX = Number(process.env.TEXTURE_TOPUP_MAX ?? 400);
const UA = 'ordinal-cubes-index/1.0 (https://github.com/ordpool-space/ordinal-cubes-index)';

const SIDE_TRAITS = ['Side 1', 'Side 2', 'Side 3', 'Side 4', 'Side 5', 'Side 6'];

/**
 * One spelling per inscription. The hosts read the index as a number, so
 * `…i7` and `…i07` are the same inscription.
 */
const canonicalId = (id) => (INSCRIPTION_ID.test(id) ? id.replace(/i0+(?=\d)/, 'i') : id);

/**
 * The six side ids of a cube in face order (fewer when a trait is absent),
 * each in its canonical spelling: facts, duplicates, claims and collections
 * all go by the inscription. cubes.json keeps what the cube itself says.
 */
export function sidesOf(cube) {
  const values = [];
  for (const trait of SIDE_TRAITS) {
    const attr = cube.attributes?.find((a) => a.trait_type === trait);
    if (attr && typeof attr.value === 'string') values.push(canonicalId(attr.value));
  }
  return values;
}

/** Every distinct side id across all cubes. */
export function collectSideIds(cubes) {
  const ids = new Set();
  for (const cube of cubes) for (const id of sidesOf(cube)) ids.add(id);
  return ids;
}

export async function loadSides() {
  try {
    return JSON.parse(await readFile(SIDES_PATH, 'utf-8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

/**
 * The entries that still hold when every block above `height` was replaced:
 * an inscription may have gone, or appeared, with those blocks. The block at
 * `height` itself counts as replaced, because an answer can come from a block
 * that arrived just after the height was noted. An entry without
 * `seenAtHeight` is older than any block that can still be replaced.
 */
export function sidesSeenBelow(sides, height) {
  return Object.fromEntries(Object.entries(sides).filter(([, side]) => !(side.seenAtHeight >= height)));
}

/** Writes sides.json with sorted keys so reruns produce byte-identical files. */
export async function saveSides(sides) {
  const sorted = {};
  for (const id of Object.keys(sides).sort()) sorted[id] = sides[id];
  await writeJson(SIDES_PATH, sorted);
}

const UNREACHABLE = Object.freeze({
  contentType: null,
  exists: false,
  renderable: false,
  width: 0,
  height: 0,
  texture: null,
  collection: null,
});

/**
 * `HEAD /content/<id>` → `{ exists, contentType }`. 200 is an inscription
 * with content; 404 means unknown to the index; 400 (no content type in
 * the envelope), 406 (an encoding no browser reads) and 451 exist but cannot
 * render. Anything else throws.
 */
export async function headContent(id, base = CONTENT_BASE) {
  const res = await fetch(`${base}/content/${id}`, { method: 'HEAD', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(HEAD_TIMEOUT_MS) });
  if (res.status === 200) return { exists: true, contentType: res.headers.get('content-type') };
  if (res.status === 404) return { exists: false, contentType: null };
  if (res.status === 400 || res.status === 406 || res.status === 451) return { exists: true, contentType: null };
  throw new Error(`content ${base}/content/${id} → HTTP ${res.status}`);
}

/** `headContent` for every id. One without a settled answer is named and left out, the others count. */
async function headAll(ids, log) {
  const meta = new Map();
  const queue = [...ids];
  await Promise.all(
    Array.from({ length: HEAD_CONCURRENCY }, async () => {
      while (queue.length > 0) {
        const id = queue.shift();
        try {
          meta.set(id, await headContent(id));
        } catch (err) {
          log(`sides: no settled answer for ${id}: ${err.message}`);
        }
      }
    }),
  );
  return meta;
}

/**
 * Probes `ids`; a negative answer is confirmed by a second pass. Returns
 * only settled ids: positives, and negatives both passes agree on.
 */
async function probeTwice(ids, opts) {
  const { log } = opts;
  const first = await probeImages(ids, opts);
  // A side that did not finish has been loaded on its own twice already.
  const negatives = ids.filter((id) => first[id] && !first[id].renderable && !first[id].unfinished);
  if (negatives.length === 0) return first;
  log(`sides: re-probing ${negatives.length} negative(s) to confirm`);
  const second = await probeImages(negatives, opts);
  const settled = { ...first };
  for (const id of negatives) {
    if (!second[id] || second[id].renderable) delete settled[id];
  }
  return settled;
}

/**
 * Fills the `texture` fact on entries that do not carry it yet, and retries
 * the ones where it could not be established (a browser without WebGL, a
 * failed CORS load). Only the image probe runs; the entry's other facts are
 * kept. Capped per run so a fact that can never be established does not make
 * every run pay for all of them.
 */
async function topUpTexture(ids, sides, opts) {
  const { log } = opts;
  // A side that does not render has nothing to texture; its `null` is the
  // final answer, not an open question, and must not be retried every run.
  const open = (id) =>
    sides[id] && sides[id].renderable && (sides[id].texture === undefined || sides[id].texture === null);
  const todo = ids.filter((id) => open(id) && INSCRIPTION_ID.test(id)).slice(0, TEXTURE_TOPUP_MAX);
  const malformed = ids.filter((id) => open(id) && !INSCRIPTION_ID.test(id));
  for (const id of malformed) sides[id].texture = null;
  if (todo.length === 0) return malformed.length;
  log(`sides: filling the texture fact on ${todo.length} entr${todo.length === 1 ? 'y' : 'ies'}`);
  const probed = await probeImages(todo, opts);
  let filled = malformed.length;
  for (const id of todo) {
    if (probed[id]) { sides[id].texture = probed[id].texture; filled++; }
  }
  return filled;
}

/**
 * Resolves every side id that has no entry yet and adds it to `sides`
 * (mutated in place). Returns `{ resolved, unsettled }`: ids whose image
 * probe did not settle are left out, so the caller can keep the progress
 * and retry them on a later run. No probe page starts after `deadline`.
 * `chainHeight` is noted on every new entry (`seenAtHeight`).
 */
export async function ensureSides(cubes, sides, { log = console.log, deadline = Infinity, chainHeight } = {}) {
  const all = [...collectSideIds(cubes)];
  // A side known to render, to tell a side that never finishes from a host that does not answer.
  const control = Object.keys(sides).find((id) => sides[id].renderable && INSCRIPTION_ID.test(id));
  const opts = { base: CONTENT_BASE, log, deadline, control };
  const toppedUp = await topUpTexture(all, sides, opts);
  const missing = all.filter((id) => !sides[id]);
  if (missing.length === 0) return { resolved: toppedUp, unsettled: 0 };

  const malformed = missing.filter((id) => !INSCRIPTION_ID.test(id));
  for (const id of malformed) sides[id] = { ...UNREACHABLE };

  const toResolve = missing.filter((id) => INSCRIPTION_ID.test(id));
  log(`sides: ${missing.length} unresolved (${malformed.length} malformed ids recorded directly)`);
  if (toResolve.length === 0) return { resolved: toppedUp + malformed.length, unsettled: 0 };

  const meta = await headAll(toResolve, log);
  const answered = toResolve.filter((id) => meta.has(id));
  const probed = await probeTwice(answered, opts);
  const collections = await lookupCollections(answered);

  let resolved = 0;
  for (const id of toResolve) {
    const image = probed[id];
    if (!image) continue;
    sides[id] = {
      ...meta.get(id),
      renderable: image.renderable,
      width: image.width,
      height: image.height,
      texture: image.texture,
      collection: collections.get(id) ?? null,
      ...(chainHeight === undefined ? {} : { seenAtHeight: chainHeight }),
    };
    resolved++;
  }
  const unsettled = toResolve.length - resolved;
  log(`sides: ${resolved} resolved, ${unsettled} left for a later run`);
  return { resolved: toppedUp + malformed.length + resolved, unsettled };
}
