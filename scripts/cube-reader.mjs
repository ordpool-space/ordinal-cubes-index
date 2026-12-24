// From an inscription's metadata to its row in cubes.json, for the walker
// (grind) and the parallel scan (backfill).

import { getContent, isHiddenError } from './ord.mjs';
import { BodyTooLargeError } from './read-body.mjs';
import { getFirstOwnerAddress, revealTxidFromInscriptionId } from './esplora.mjs';
import { parseCube } from './parse-cube.mjs';
import { looksLikeCubeShape } from './cube-shape.mjs';

/**
 * The cube an inscription is, or null when it is none. A body far larger than
 * any cube and a hidden inscription are settled answers: no cube. Throws when
 * the body could not be read, which says nothing about it.
 */
export async function readCube(meta) {
  if (!looksLikeCubeShape(meta)) return null;
  let body;
  try {
    body = await getContent(meta.id);
  } catch (err) {
    if (err instanceof BodyTooLargeError || isHiddenError(err)) return null;
    throw err;
  }
  const attributes = parseCube(body);
  if (!attributes) return null;
  // First-owner address = the mint recipient's ordinals address, read from
  // vout[0] of the reveal tx (immutable, so it is written once). Consumers
  // filter cubes by this to derive "cubes minted by the currently-connected
  // wallet" without any per-user storage. On failure (esplora hiccup,
  // unrecognised script type) it is null; backfill-first-owner.mjs picks
  // stragglers up.
  let firstOwner = null;
  try {
    firstOwner = await getFirstOwnerAddress(revealTxidFromInscriptionId(meta.id));
  } catch (err) {
    console.warn(`  firstOwner fetch failed for ${meta.id}: ${err.message}`);
  }
  return {
    inscriptionId: meta.id,
    inscriptionNumber: meta.number,
    blockHeight: meta.height,
    timestamp: meta.timestamp,
    contentLength: meta.content_length,
    firstOwner,
    attributes,
  };
}
