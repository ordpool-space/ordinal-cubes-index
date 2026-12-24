// The inscriptions the walk could not read, kept in data/unread.json:
//
//   {
//     "stoppedAt": { "inscriptionId": "…i0", "inscriptionNumber": 1015, "failedRuns": 1 },
//     "retry": [
//       { "inscriptionId": "…i0", "inscriptionNumber": 1010, "since": "…", "lastTriedAt": "…" }
//     ]
//   }
//
// `stoppedAt` is the inscription the walk stands in front of. After
// `MAX_FAILED_RUNS` runs it moves to `retry` and the walk goes on behind it.
// Every later run asks for the listed ones again, so a cube among them enters
// the index as soon as it can be read. `inscriptionId` is null where only the
// number is known.

import path from 'node:path';
import { DATA_DIR } from './data-dir.mjs';
import { readJson, writeJson } from './json-io.mjs';

const UNREAD_PATH = path.join(DATA_DIR, 'unread.json');

/** How many runs stop in front of the same inscription before the walk goes on behind it. */
export const MAX_FAILED_RUNS = 3;

export async function loadUnread() {
  try {
    return await readJson(UNREAD_PATH);
  } catch (err) {
    // A data folder that has not met an unreadable inscription yet.
    if (err.code === 'ENOENT') return { stoppedAt: null, retry: [] };
    throw err;
  }
}

export const saveUnread = (unread) => writeJson(UNREAD_PATH, unread);

/** Counts one more run that ends in front of this inscription; returns how many there are now. */
export function countFailedRun(unread, inscriptionId, inscriptionNumber) {
  const same = unread.stoppedAt?.inscriptionId === inscriptionId;
  const failedRuns = (same ? unread.stoppedAt.failedRuns : 0) + 1;
  unread.stoppedAt = { inscriptionId, inscriptionNumber, failedRuns };
  return failedRuns;
}

/** Puts an inscription on the list to ask for again; false when it stands there already. */
export function listForRetry(unread, inscriptionId, inscriptionNumber, now = new Date().toISOString()) {
  if (unread.retry.some((e) => e.inscriptionNumber === inscriptionNumber)) return false;
  unread.retry.push({ inscriptionId, inscriptionNumber, since: now, lastTriedAt: now });
  return true;
}

/** Forgets everything numbered above `lastNumber`: the walk meets those numbers again. */
export function forgetAbove(unread, lastNumber) {
  unread.retry = unread.retry.filter((e) => e.inscriptionNumber <= lastNumber);
  if (unread.stoppedAt?.inscriptionNumber > lastNumber) unread.stoppedAt = null;
}

/**
 * Asks for the listed inscriptions again, the longest untried first, until
 * `deadline`. `read` returns once an inscription is read, which takes it off
 * the list, and throws while it is not.
 */
export async function retryListed(unread, read, deadline) {
  const due = [...unread.retry].sort((a, b) => a.lastTriedAt.localeCompare(b.lastTriedAt));
  for (const entry of due) {
    if (Date.now() >= deadline) return;
    try {
      await read(entry);
      unread.retry.splice(unread.retry.indexOf(entry), 1);
      console.log(`  read #${entry.inscriptionNumber}, off the retry list`);
    } catch (err) {
      entry.lastTriedAt = new Date().toISOString();
      console.warn(`  #${entry.inscriptionNumber} still cannot be read: ${err.message}`);
    }
  }
}
