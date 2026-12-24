// The blocks the walk has read, kept in data/cursor.json as `recentBlocks`:
//
//   [{ "height": 981444, "hash": "0000…", "lastId": "…i0", "lastNumber": 128308352 }]
//
// oldest first, the last twelve in which something was read. A block hash
// covers everything below it, so the newest remembered block that ord still
// names with the same hash is the point up to which the index holds. What
// lies above it was read from blocks that have been replaced.

import { getBlockHash } from './ord.mjs';

export const REMEMBERED_BLOCKS = 12;

/**
 * Compares the remembered blocks with the chain ord has indexed up to
 * `chainHeight`, newest first:
 *
 *   { state: 'same' }              every remembered block still stands, or none is remembered
 *   { state: 'waiting' }           ord has not indexed the newest ones, and those it has still stand
 *   { state: 'replaced', anchor }  blocks above `anchor` were replaced
 *
 * Throws when no remembered block stands. An answer that is missing or not a
 * hash throws in `getBlockHash`: it says nothing about the blocks.
 */
export async function compareBlocks(recentBlocks, chainHeight) {
  const indexed = recentBlocks.filter((b) => b.height <= chainHeight);
  if (indexed.length === 0) return { state: recentBlocks.length === 0 ? 'same' : 'waiting' };
  for (let i = indexed.length - 1; i >= 0; i--) {
    if (await getBlockHash(indexed[i].height) !== indexed[i].hash) continue;
    if (i < indexed.length - 1) return { state: 'replaced', anchor: indexed[i] };
    return { state: indexed.length === recentBlocks.length ? 'same' : 'waiting' };
  }
  throw new Error(
    `none of the ${indexed.length} remembered blocks (#${indexed[0].height} to #${indexed.at(-1).height}) is on ord's chain; nothing was changed. See "Replaced blocks" in the README.`,
  );
}

/** Collects the blocks a run reads, on top of the remembered ones that still stand. */
export function rememberBlocks(standing) {
  const byHeight = new Map(standing.map((b) => [b.height, b]));
  return {
    read(meta) {
      byHeight.set(meta.height, { height: meta.height, hash: byHeight.get(meta.height)?.hash ?? null, lastId: meta.id, lastNumber: meta.number });
    },
    /** The newest ones, each with its hash. */
    async newest() {
      const blocks = [...byHeight.values()].sort((a, b) => a.height - b.height).slice(-REMEMBERED_BLOCKS);
      return Promise.all(blocks.map(async (b) => ({ ...b, hash: b.hash ?? await getBlockHash(b.height) })));
    },
  };
}
