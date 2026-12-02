// Run with: node --test scripts/ord.test.mjs
//
// Tests for ord.mjs: the 404 classifier and the 429 wait. The retry wrapper is
// exercised transitively by the esplora tests (same shape) and by
// the live grind runs. Here we only pin the classifier used by
// grind's cursor-404 graceful-exit branch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNotFoundError, retryAfterMs } from './ord.mjs';

test('isNotFoundError returns true for an ord 404 error message', () => {
  const err = new Error('ord /inscription/deadbeefi0 → HTTP 404');
  assert.equal(isNotFoundError(err), true);
});

test('isNotFoundError returns false for non-404 HTTP errors', () => {
  assert.equal(isNotFoundError(new Error('ord /status → HTTP 500')), false);
  assert.equal(isNotFoundError(new Error('ord /status → HTTP 429')), false);
  assert.equal(isNotFoundError(new Error('ord /status → HTTP 403')), false);
});

test('isNotFoundError returns false for network errors', () => {
  assert.equal(isNotFoundError(new Error('fetch failed')), false);
  assert.equal(isNotFoundError(new Error('ECONNRESET')), false);
});

test('isNotFoundError returns false for non-Error inputs', () => {
  assert.equal(isNotFoundError(null), false);
  assert.equal(isNotFoundError(undefined), false);
  assert.equal(isNotFoundError('HTTP 404'), false);
  assert.equal(isNotFoundError({ message: 'HTTP 404' }), false);
});

// Regression: cursor genuinely 404s but the last retry lands a network
// glitch, so the exhausted-attempts message no longer contains 'HTTP 404'.
// The classifier must still recognise the reorg via the metadata.
test('isNotFoundError returns true when any attempt in the run saw a 404', async () => {
  const { ORD_BASE } = await import('./ord.mjs');
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls <= 2) return { ok: false, status: 404 };
    throw new Error('fetch failed');
  };
  process.env.ORD_RETRY_BASE_MS = '1';
  try {
    const { getInscription, isNotFoundError: isNotFound } = await import(`./ord.mjs?t=${Date.now()}`);
    try {
      await getInscription('deadbeef'.repeat(8) + 'i0');
      assert.fail('expected throw');
    } catch (err) {
      // Message shouldn't contain HTTP 404 (last attempt was a network error)
      // but saw404 metadata must be true so isNotFoundError recognises it.
      assert.equal(/HTTP 404/.test(err.message), false, 'sanity: last-attempt reason is not 404');
      assert.equal(isNotFound(err), true, 'saw404 metadata should mark this as a 404');
    }
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.ORD_RETRY_BASE_MS;
  }
});

test('retryAfterMs reads delta-seconds and an HTTP date', () => {
  assert.equal(retryAfterMs('3'), 3000);
  assert.equal(retryAfterMs('0'), 0);
  const now = Date.parse('2026-12-02T10:00:00Z');
  assert.equal(retryAfterMs('Wed, 02 Dec 2026 10:00:05 GMT', now), 5000);
  assert.equal(retryAfterMs(null), 1000);
  assert.equal(retryAfterMs('soon'), 1000);
});

// A 429 waits exactly the Retry-After it names, repeats the same request, and
// does not count as an attempt: more 429s than ORD_RETRY_ATTEMPTS still end
// in the answer, not in an abort.
test('a 429 waits for Retry-After and repeats the same request until it passes', async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  const times = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    times.push(Date.now());
    if (urls.length <= 4) return { ok: false, status: 429, headers: new Headers({ 'retry-after': '1' }) };
    return { ok: true, status: 200, json: async () => ({ id: 'x' }) };
  };
  process.env.ORD_RETRY_ATTEMPTS = '2';
  try {
    const mod = await import(`./ord.mjs?t429=${Date.now()}`);
    const meta = await mod.getInscription(42);
    assert.deepEqual(meta, { id: 'x' });
    assert.equal(urls.length, 5, 'four 429s, then the answer');
    assert.ok(urls.every((u) => u === urls[0]), 'the same request every time');
    for (let i = 1; i < times.length; i++) {
      assert.ok(times[i] - times[i - 1] >= 990, `waited the Retry-After of 1 s before request ${i + 1} (${times[i] - times[i - 1]} ms)`);
    }
    assert.equal(mod.rateLimitStats.waits, 4);
    assert.equal(mod.rateLimitStats.waitedMs, 4000);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.ORD_RETRY_ATTEMPTS;
  }
});

test('without a 429 a request goes out once and waits for nothing', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ id: 'y' }) }; };
  try {
    const mod = await import(`./ord.mjs?t200=${Date.now()}`);
    const started = Date.now();
    assert.deepEqual(await mod.getInscription(7), { id: 'y' });
    assert.equal(calls, 1);
    assert.ok(Date.now() - started < 200);
    assert.equal(mod.rateLimitStats.waits, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
