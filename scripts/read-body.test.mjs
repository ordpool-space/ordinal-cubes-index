// Run with: node --test scripts/read-body.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BodyTooLargeError, readCappedText } from './read-body.mjs';

test('a body up to the limit comes back whole, with characters split across chunks', async () => {
  const bytes = new TextEncoder().encode('aé🧊');
  const res = new Response(new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close(); } }));
  assert.equal(await readCappedText(res, bytes.length), 'aé🧊');
  assert.equal(await readCappedText(new Response(null), 10), '');
});

test('a body past the limit is cancelled at once, not read to its end', async () => {
  let pulled = 0;
  let cancelled = false;
  const res = new Response(new ReadableStream({
    pull(c) { pulled++; c.enqueue(new Uint8Array(1000)); },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(readCappedText(res, 2500), BodyTooLargeError);
  assert.equal(cancelled, true);
  assert.ok(pulled <= 5, `${pulled} chunks`);
});
