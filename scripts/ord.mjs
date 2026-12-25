// Minimal client for our own ord instance (https://ord.ordpool.space).
// JSON API is enabled, no auth. The instance limits requests per client
// and answers 429 with Retry-After when the indexer outpaces that limit.
//
// Rate limit: a 429 waits exactly the Retry-After it names and repeats the
// same request. It does not count as an attempt and has no cap, so a run
// slows down to the limit instead of aborting.
//
// Retry policy: network errors, 5xx, AND 404. The 404 is deliberate: a
// transient upstream hiccup can surface as a short-lived 404 that
// resolves within seconds, so one 404 is not proof the inscription is
// gone. All other non-2xx statuses (403, …) throw immediately with no
// retry, and so does a body that breaks off, runs into the deadline or is
// larger than its limit.
//
// Limits: every attempt has one deadline covering headers and body, and every
// body a maximum size counted in decoded bytes (read-body.mjs).

import { MAX_LEN } from './cube-shape.mjs';
import { readCappedText } from './read-body.mjs';

export const ORD_BASE = process.env.ORD_BASE || 'https://ord.ordpool.space';

const UA = 'ordinal-cubes-index/1.0 (https://github.com/ordpool-space/ordinal-cubes-index)';

const RETRY_ATTEMPTS = Number(process.env.ORD_RETRY_ATTEMPTS ?? 3);
const RETRY_BASE_MS = Number(process.env.ORD_RETRY_BASE_MS ?? 750);

/** Deadline of one attempt, from the request to the last byte of the body. */
const TIMEOUT_MS = Number(process.env.ORD_TIMEOUT_MS ?? 20_000);

/** The largest cube, counted in decoded bytes. */
export const MAX_CONTENT_BYTES = MAX_LEN;
/** Twice the largest page our ord instance passes on. */
export const MAX_JSON_BYTES = 8 * 1024 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait used when a 429 carries no readable Retry-After. */
const RATE_LIMIT_FALLBACK_MS = 1000;

/**
 * Milliseconds a 429 asks us to wait: Retry-After as delta-seconds or as an
 * HTTP date (RFC 9110 §10.2.3), else `RATE_LIMIT_FALLBACK_MS`.
 */
export function retryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return RATE_LIMIT_FALLBACK_MS;
  const trimmed = String(value).trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return RATE_LIMIT_FALLBACK_MS;
  return Math.max(0, date - now);
}

/** How many 429s this process has waited out, for the run summary. */
export const rateLimitStats = { waits: 0, waitedMs: 0 };

function isRetryableStatus(status) {
  return status === 404 || (status >= 500 && status <= 599);
}

class OrdRequestError extends Error {
  constructor(message, { lastStatus, saw404 } = {}) {
    super(message);
    this.lastStatus = lastStatus;
    // saw404: any attempt in this run got a 404 back from ord — a
    // reorg signal even if the final attempt hit a network glitch.
    this.saw404 = !!saw404;
  }
}

async function fetchWithRetry(path, headers, maxBytes) {
  let lastReason = 'unknown';
  let lastStatus;
  let saw404 = false;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    let status;
    try {
      const res = await fetch(`${ORD_BASE}${path}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      status = res.status;
      lastStatus = status;
      if (res.ok) return await readCappedText(res, maxBytes);
      if (status === 429) {
        const wait = retryAfterMs(res.headers?.get?.('retry-after'));
        rateLimitStats.waits++;
        rateLimitStats.waitedMs += wait;
        await sleep(wait);
        attempt--;
        continue;
      }
      if (status === 404) saw404 = true;
      if (!isRetryableStatus(status)) {
        throw new OrdRequestError(`ord ${path} → HTTP ${status}`, { lastStatus: status, saw404 });
      }
      lastReason = `HTTP ${status}`;
    } catch (err) {
      if (err instanceof OrdRequestError) throw err;
      if (status !== undefined && !isRetryableStatus(status)) throw err;
      lastReason = err.message ?? String(err);
    }
    if (attempt === RETRY_ATTEMPTS) {
      throw new OrdRequestError(
        `ord ${path} — ${lastReason} (exhausted ${RETRY_ATTEMPTS} attempts)`,
        { lastStatus, saw404 },
      );
    }
    const delay = RETRY_BASE_MS * Math.pow(2, attempt - 1);
    console.warn(`  ord ${path} — attempt ${attempt}/${RETRY_ATTEMPTS} failed (${lastReason}); retrying in ${delay}ms`);
    await sleep(delay);
  }
  throw new OrdRequestError(`ord ${path} — unreachable`, { lastStatus, saw404 });
}

async function getJson(path) {
  const text = await fetchWithRetry(path, { 'Accept': 'application/json', 'User-Agent': UA }, MAX_JSON_BYTES);
  // Malformed body → SyntaxError propagates to the caller unretried.
  // Ord's JSON is well-formed in practice; this hasn't happened.
  return JSON.parse(text);
}

async function getText(path) {
  return fetchWithRetry(path, { 'User-Agent': UA }, MAX_CONTENT_BYTES);
}

/**
 * /inscription/{id_or_number} → metadata. The JSON shape includes:
 *   { id, number, height, timestamp, content_type, content_length,
 *     next, previous, address, sat, ... }
 *
 * Note: `next`/`previous` are inscription IDs (the linked-list cursor we walk).
 */
export const getInscription = (idOrNumber) =>
  getJson(`/inscription/${idOrNumber}`);

/** /content/{id} → raw inscription body, returned as text. */
export const getContent = (id) =>
  getText(`/content/${id}`);

/**
 * /status → node status.
 *
 * `blessed_inscriptions` is a COUNT, not the highest inscription number: the
 * newest inscription is `blessed_inscriptions - 1`. That number answers 200 and
 * carries `next: null`; the count itself 404s.
 */
export const getStatus = () =>
  getJson('/status');

async function getPlain(path, shape) {
  const text = (await getText(path)).trim();
  if (!shape.test(text)) throw new Error(`ord ${path}: unexpected answer`);
  return text;
}

/** /blockheight → height of the newest block ord has indexed. */
export const getBlockHeight = async () => Number(await getPlain('/blockheight', /^\d+$/));

/** /blockhash/{height} → hash of the block at that height; throws on anything that is not one. */
export const getBlockHash = (height) => getPlain(`/blockhash/${height}`, /^[0-9a-f]{64}$/);

/**
 * True when the failure was a 404 — either the last attempt hit 404
 * OR any attempt in the retry chain did. Callers use this to exit
 * clean on stale-cursor / rewind conditions.
 */
export function isNotFoundError(err) {
  if (!(err instanceof Error)) return false;
  if (err instanceof OrdRequestError) return err.lastStatus === 404 || err.saw404 === true;
  return /HTTP 404/.test(err.message);
}

/** ord does not serve this inscription (451). An inscription is immutable, so nothing changes about it. */
export const isHiddenError = (err) => err instanceof OrdRequestError && err.lastStatus === 451;

/** The stored encoding is one this client does not read (406): asking again gives the same answer. */
export const isUnreadableEncodingError = (err) => err instanceof OrdRequestError && err.lastStatus === 406;
