// Phase C — incremental walker.
//
// Reads data/cursor.json, walks forward via the ord inscription `next` linked
// list, identifies cubes (HTML inscriptions matching the cube marker), and
// appends any finds to data/cubes.json. Re-sorts and re-numbers afterwards.
//
// A run walks until it reaches the tip or its time budget is used up, then
// writes the cursor. In CI it also reports whether it is still behind
// (`behind=true` in $GITHUB_OUTPUT), and the workflow starts the next run.
//
//   npm run grind                          # to the tip, or 8 minutes
//   GRIND_BUDGET_MS=60000 npm run grind    # a shorter time budget
//   MAX_ITERATIONS=50000 npm run grind     # an inscription cap as well
//   STOP_AT_TIP=1 npm run grind            # stop at the tip seen at start
//
// An inscription that cannot be read stops the walk in front of it, and the
// next run asks again. After a few such runs it goes onto a list
// (data/unread.json) and the walk continues behind it; every run asks for the
// listed ones again, so nothing is lost.
//
// A run reads up to the block that was the newest when it started. It keeps
// the hashes of the last blocks it read (chain.mjs), and the next run compares
// them with ord's chain: when blocks were replaced, everything read from them
// is dropped and the walk goes back to the newest block that still stands.
//
// Designed to be idempotent: re-running with no new inscriptions is a no-op.

import path from 'node:path';
import { appendFile } from 'node:fs/promises';
import { getBlockHash, getBlockHeight, getInscription, getStatus, isNotFoundError, isUnreadableEncodingError, rateLimitStats } from './ord.mjs';
import { readCube } from './cube-reader.mjs';
import { applyPositionalNames } from './sort.mjs';
import { DATA_DIR } from './data-dir.mjs';
import { readJson, writeJson } from './json-io.mjs';
import { countFailedRun, forgetAbove, listForRetry, loadUnread, MAX_FAILED_RUNS, retryListed, saveUnread } from './unread.mjs';
import { compareBlocks, rememberBlocks } from './chain.mjs';
import { computeRarity, RARITY_PATH } from './score.mjs';
import { loadSides, saveSides, sidesOf, sidesSeenBelow } from './sides.mjs';
import { runMain } from './cli.mjs';

const CUBES_PATH = path.join(DATA_DIR, 'cubes.json');
const CURSOR_PATH = path.join(DATA_DIR, 'cursor.json');

const MAX_ITERATIONS = Number(process.env.MAX_ITERATIONS ?? Infinity);
const STOP_AT_TIP = process.env.STOP_AT_TIP === '1';

// Time budget of one run: 8 minutes, so a run plus checkout and push stays
// well inside the workflow timeout and near the 10-minute schedule. A run
// still behind the tip at the end hands over to the next one.
const TIME_BUDGET_MS = Number(process.env.GRIND_BUDGET_MS ?? 8 * 60_000);

// How long one run asks again for the inscriptions on the retry list.
const RETRY_BUDGET_MS = Number(process.env.GRIND_RETRY_BUDGET_MS ?? 60_000);

// How many inscriptions ahead one prefetch fetches. Small enough that a
// window started just before the budget runs out ends shortly after it.
const PREFETCH_WINDOW = 1000;
const HEARTBEAT_EVERY = 500;

// Metadata prefetch width. The walk follows `next` one id at a time, so on its
// own every step pays a full round-trip before the next id is even known.
// Inscription numbers are contiguous and `next` runs in number order, so the
// range ahead of the cursor can be fetched in parallel and the walk then reads
// from memory. The request COUNT upstream is unchanged; only wall-clock moves.
const CONCURRENCY = Number(process.env.ORD_CONCURRENCY ?? 8);

// ---------------------------------------------------------------------------

/**
 * Fetch metadata for the contiguous number range [from, to] with bounded
 * concurrency, keyed by inscription id.
 *
 * The `next` chain remains the source of truth for the walk; this map is only a
 * cache in front of it. A number that 404s, errors, or turns out not to sit on
 * the chain is simply absent, and the walk fetches that id directly. So a gap, a
 * reorg or a cursed inscription costs one request, never correctness. Past
 * `deadline` no further request starts.
 */
async function prefetchByNumber(from, to, deadline) {
  if (to < from) return new Map();

  const numbers = [];
  for (let n = from; n <= to; n++) numbers.push(n);

  const byId = new Map();
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < numbers.length && Date.now() < deadline) {
      const n = numbers[nextIndex++];
      try {
        const meta = await getInscription(n);
        if (meta?.id) byId.set(meta.id, meta);
      } catch {
        // Absent from the map on purpose: the walk falls back to a live fetch.
      }
    }
  }

  const workers = Math.min(CONCURRENCY, numbers.length);
  await Promise.all(Array.from({ length: workers }, worker));
  console.log(`  prefetched ${byId.size}/${numbers.length} ahead (concurrency ${workers})`);
  return byId;
}

/**
 * The first inscription behind `unreadId` that can be read, where `unreadId`
 * is the one after number `before`. Null when none is known, or when the next
 * one does not follow `unreadId`, so the chain has changed.
 */
async function firstReadableBehind(unreadId, before, prefetched) {
  let found = null;
  for (const meta of prefetched.values()) {
    if (meta.number > before && (found === null || meta.number < found.number)) found = meta;
  }
  if (found === null) {
    try {
      found = await getInscription(before + 2);
    } catch {
      return null;
    }
  }
  if (found.number === before + 1) return null;
  if (found.number === before + 2 && found.previous !== unreadId) return null;
  return found;
}

/**
 * Writes the side facts and the rarity without what was read above `anchor`.
 * The rarity step resolves the dropped facts again and scores anew; until then
 * rarity.json covers the cubes that remain.
 */
async function dropRarityAbove(anchor, cubes) {
  const sides = await loadSides();
  const known = cubes.filter((cube) => sidesOf(cube).every((id) => sides[id]));
  await writeJson(RARITY_PATH, computeRarity(known, sides));
  await saveSides(sidesSeenBelow(sides, anchor.height));
}

async function main() {
  const startedAt = Date.now();

  let cubes = await readJson(CUBES_PATH);
  const cursor = await readJson(CURSOR_PATH);
  // Nothing above this block is read, and its hash is asked for once more
  // before anything is written: as long as it stands, so does all below it.
  const chainHeight = await getBlockHeight();
  const chainHash = await getBlockHash(chainHeight);
  const recentBlocks = cursor.recentBlocks ?? [];
  const { state, anchor } = await compareBlocks(recentBlocks, chainHeight);
  if (state === 'waiting') {
    console.log(`::warning title=ord is behind::it has indexed up to block #${chainHeight}, this index up to #${recentBlocks.at(-1).height}; nothing to do until it catches up`);
    return;
  }
  // blessed_inscriptions is a count, so the newest inscription's number is one
  // less. Using the count directly overstates the gap and makes the STOP_AT_TIP
  // comparison below unreachable.
  const tip = (await getStatus()).blessed_inscriptions - 1;

  console.log(`Cursor: ${cursor.lastScannedId} (#${cursor.lastScannedNumber})`);
  console.log(`Chain:  block #${chainHeight} ${chainHash}`);
  console.log(`Tip:    ${tip}  (gap ${(tip - cursor.lastScannedNumber).toLocaleString()})`);
  console.log(`Budget: ${TIME_BUDGET_MS / 1000}s${Number.isFinite(MAX_ITERATIONS) ? `, at most ${MAX_ITERATIONS} inscriptions` : ''}`);

  const unread = await loadUnread();
  if (anchor) {
    const kept = cubes.filter((c) => c.blockHeight <= anchor.height);
    console.log(`::warning title=Blocks replaced::everything above block #${anchor.height} is read again from #${anchor.lastNumber} on; ${cubes.length - kept.length} cube(s) dropped until then`);
    cubes = kept;
    forgetAbove(unread, anchor.lastNumber);
  }
  const blocks = rememberBlocks(anchor ? recentBlocks.filter((b) => b.height <= anchor.height) : recentBlocks);

  const knownIds = new Set(cubes.map((c) => c.inscriptionId));
  const foundThisRun = [];
  const newlyUnread = [];

  /** Adds the inscription to the index when it is a cube; throws when it cannot be read. */
  async function indexIfCube(meta) {
    if (knownIds.has(meta.id)) return;
    const cube = await readCube(meta);
    if (!cube) return;
    foundThisRun.push(cube);
    knownIds.add(meta.id);
    console.log(`  ✓ cube #?: ${meta.id} (number ${meta.number})`);
  }

  let currentMeta;
  try {
    currentMeta = await getInscription(anchor?.lastId ?? cursor.lastScannedId);
  } catch (err) {
    // Without remembered blocks a 404 cannot be told from an ord that is
    // behind: exit cleanly, the next scheduled run tries again. With them the
    // block stands, so the inscription has to be there, and the run fails.
    if (recentBlocks.length === 0 && isNotFoundError(err)) {
      console.warn(`Cursor 404 after retries — ord probably in a rewind window (tip=${tip}, cursor #${cursor.lastScannedNumber}). Exiting clean; the next run will retry.`);
      return;
    }
    throw err;
  }

  await retryListed(
    unread,
    async (entry) => indexIfCube(await getInscription(entry.inscriptionId ?? entry.inscriptionNumber)),
    startedAt + Math.min(RETRY_BUDGET_MS, TIME_BUDGET_MS),
  );

  // The last inscription the walk has read. The cursor names it, because the
  // next run starts by reading it once more.
  let lastRead = currentMeta;
  blocks.read(lastRead);

  // Pull the range ahead of the cursor in parallel, one window at a time, so the
  // walk below reads metadata from memory instead of paying a round-trip before
  // it can even learn the next id. Anchored on currentMeta.number (what ord
  // says) rather than the persisted cursor number.
  let prefetched = new Map();
  let prefetchedTo = currentMeta.number;
  let knownTip = tip;

  let iter = 0;
  let reachedTip = false;
  let outOfTime = false;

  while (iter < MAX_ITERATIONS) {
    const nextId = currentMeta.next;
    if (!nextId) {
      reachedTip = true;
      console.log('  reached tip — no more inscriptions');
      break;
    }
    if (Date.now() - startedAt >= TIME_BUDGET_MS) {
      outOfTime = true;
      console.log(`  time budget of ${TIME_BUDGET_MS / 1000}s used up — handing over to the next run`);
      break;
    }
    if (currentMeta.number >= prefetchedTo) {
      if (currentMeta.number >= knownTip) knownTip = (await getStatus()).blessed_inscriptions - 1;
      prefetchedTo = Math.min(knownTip, currentMeta.number + PREFETCH_WINDOW, currentMeta.number + (MAX_ITERATIONS - iter));
      prefetched = await prefetchByNumber(currentMeta.number + 1, prefetchedTo, startedAt + TIME_BUDGET_MS);
    }

    let nextMeta = null;
    let failure = null;
    try {
      nextMeta = prefetched.get(nextId) ?? await getInscription(nextId);
      if (nextMeta.height <= chainHeight) await indexIfCube(nextMeta);
    } catch (err) {
      failure = err;
    }

    if (nextMeta?.height > chainHeight) {
      reachedTip = true;
      console.log(`  read everything up to block #${chainHeight}`);
      break;
    }

    if (failure) {
      // An answer we could not read says nothing about the inscription: stop in
      // front of it, so the next run asks again. One that stands on the retry
      // list has had its runs, and an encoding this client does not read stays
      // that way.
      const number = nextMeta?.number ?? currentMeta.number + 1;
      console.warn(`  cannot read ${nextId} (#${number}): ${failure.message}`);
      const listed = unread.retry.some((e) => e.inscriptionId === nextId);
      if (!listed) {
        const failedRuns = countFailedRun(unread, nextId, number);
        if (failedRuns < MAX_FAILED_RUNS && !isUnreadableEncodingError(failure)) {
          console.warn(`  stopping before it (run ${failedRuns} of ${MAX_FAILED_RUNS}); the next run asks again`);
          break;
        }
      }
      // Without its metadata the way on is the next inscription that can be
      // read. The cursor needs one: it starts the next run.
      const behind = nextMeta ? null : await firstReadableBehind(nextId, currentMeta.number, prefetched);
      if (!nextMeta && !(behind?.height <= chainHeight)) {
        console.warn('  no readable inscription behind it yet; stopping before it');
        break;
      }
      const end = behind ? behind.number : number + 1;
      for (let n = number; n < end; n++) {
        if (listForRetry(unread, n === number ? nextId : null, n)) newlyUnread.push(n);
      }
      console.warn(`  on the retry list: ${end - number}, going on at #${end}`);
      // Behind a listed one the walk may stand in front of another, whose runs count on.
      if (!listed) unread.stoppedAt = null;
      if (behind) {
        // The walk reads `behind` itself next, as any other inscription.
        currentMeta = { ...currentMeta, number: end - 1, next: behind.id };
        prefetched.set(behind.id, behind);
        continue;
      }
    }

    if (!failure) unread.stoppedAt = null;
    currentMeta = nextMeta;
    lastRead = nextMeta;
    blocks.read(lastRead);
    iter++;

    if (iter % HEARTBEAT_EVERY === 0) {
      console.log(`  …${iter} walked (at number ${currentMeta.number}, ${((Date.now() - startedAt) / 1000).toFixed(0)}s)`);
    }

    if (STOP_AT_TIP && currentMeta.number >= tip) {
      reachedTip = true;
      break;
    }
  }

  const newestBlocks = await blocks.newest();
  if (await getBlockHash(chainHeight) !== chainHash) {
    console.log(`::warning title=Blocks replaced::block #${chainHeight} was replaced while this run was reading; nothing written, the next run reads again`);
    return;
  }

  // Merge & re-rank — applyPositionalNames sorts by (blockHeight, number)
  // and reassigns "Ordinal Cube #N" labels from the sorted position.
  if (foundThisRun.length > 0 || anchor) {
    cubes.push(...foundThisRun);
    const renamed = applyPositionalNames(cubes);
    await writeJson(CUBES_PATH, renamed);
    if (anchor) await dropRarityAbove(anchor, renamed);
  }

  await saveUnread(unread);
  // Lines GitHub shows on the page of the run.
  if (unread.stoppedAt) {
    console.log(`::warning title=Walk stopped::in front of #${unread.stoppedAt.inscriptionNumber}, for ${unread.stoppedAt.failedRuns} run(s)`);
  }
  if (unread.retry.length > 0) {
    console.log(`::warning title=Inscriptions not read::${unread.retry.length} on the retry list: ${unread.retry.map((e) => `#${e.inscriptionNumber}`).join(', ')}`);
  }

  // Still behind and moving: the workflow starts the next run. A run that made
  // no progress does not, so a link that keeps failing cannot start a chain.
  const behind = !reachedTip && iter > 0;
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `behind=${behind}\n${newlyUnread.length > 0 ? `newly_unread=${newlyUnread.length}\n` : ''}`);
  }

  const newCursor = {
    lastScannedId: lastRead.id,
    lastScannedNumber: lastRead.number,
    lastScannedBlockHeight: lastRead.height,
    lastScannedBlockTimestamp: lastRead.timestamp,
    blessedTipAtLastRun: tip,
    chainHeight,
    recentBlocks: newestBlocks,
    lastScanAt: new Date().toISOString(),
    source: 'grind',
  };
  await writeJson(CURSOR_PATH, newCursor);

  console.log('');
  console.log('='.repeat(60));
  console.log('GRIND DONE');
  console.log('='.repeat(60));
  console.log(`  Iterations:     ${iter}`);
  console.log(`  New cubes:      ${foundThisRun.length}`);
  console.log(`  Total cubes:    ${cubes.length}`);
  console.log(`  New cursor:     ${newCursor.lastScannedId} (#${newCursor.lastScannedNumber})`);
  console.log(`  Reached tip:    ${reachedTip}`);
  console.log(`  Out of time:    ${outOfTime}`);
  console.log(`  Behind:         ${behind}`);
  console.log(`  Remaining gap:  ${Math.max(0, knownTip - newCursor.lastScannedNumber).toLocaleString()}`);
  console.log(`  Not readable:   ${newlyUnread.length} new, ${unread.retry.length} on the retry list`);
  console.log(`  Took:           ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  console.log(`  Rate limited:   ${rateLimitStats.waits}× 429, waited ${(rateLimitStats.waitedMs / 1000).toFixed(1)}s`);
}

runMain(main);
