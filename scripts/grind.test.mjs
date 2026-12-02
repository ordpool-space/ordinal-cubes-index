// Run with: node --test scripts/grind.test.mjs
//
// A grind run that stops early must not skip anything: the next run has to
// end in the same cubes.json and cursor as one run that was never
// interrupted. grind runs here as its own process, as in CI, against a local
// stub of the ord JSON API and esplora; DATA_DIR points it at a temp folder.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GRIND = path.join(path.dirname(fileURLToPath(import.meta.url)), 'grind.mjs');
const RENDERER = 'fed0eb2d943b1b6ce83c1d7bfb4639d3d44c7fdb161b1037c2fadaf630e55a55i0';
const SIDES = Array.from({ length: 6 }, (_, i) => `${String(i + 1).repeat(64)}i0`);
const CUBE_BODY = `<html><!--cubes.haushoppe.art--><body><script>t='${SIDES.join('|')}'</script><script src=/content/${RENDERER}></script>`;

const FIRST = 1000;
const LAST = 1029;
const CUBES = [1010, 1020];
const idOf = (n) => `${n.toString(16).padStart(64, '0')}i0`;

function metaOf(n) {
  const cube = CUBES.includes(n);
  return {
    id: idOf(n),
    number: n,
    height: 900_000 + Math.floor(n / 10),
    timestamp: 1_790_000_000 + n,
    content_type: cube ? 'text/html;charset=utf-8' : 'image/png',
    content_length: cube ? CUBE_BODY.length : 100,
    next: n < LAST ? idOf(n + 1) : null,
  };
}

/**
 * The stub: `/status`, `/inscription/<number|id>`, `/content/<id>` and
 * esplora's `/tx/<txid>`. `faults.content` answers 500 for one id's content;
 * `faults.hang` never answers the metadata of one number.
 */
async function startStub(faults = {}) {
  const byId = new Map();
  for (let n = FIRST; n <= LAST; n++) byId.set(idOf(n), n);
  const server = http.createServer((req, res) => {
    const json = (v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const url = req.url ?? '';
    if (url === '/status') return json({ blessed_inscriptions: LAST + 1 });
    let m = url.match(/^\/inscription\/(.+)$/);
    if (m) {
      const n = /^\d+$/.test(m[1]) ? Number(m[1]) : byId.get(m[1]);
      if (n === undefined || n < FIRST || n > LAST) { res.writeHead(404); return res.end(); }
      if (n === faults.hang) return undefined;
      if (faults.slowMs) return void setTimeout(() => json(metaOf(n)), faults.slowMs);
      return json(metaOf(n));
    }
    m = url.match(/^\/content\/(.+)$/);
    if (m) {
      if (m[1] === faults.content) { res.writeHead(500); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
      return res.end(CUBE_BODY);
    }
    if (/^\/api\/tx\//.test(url)) return json({ vout: [{ scriptpubkey_address: 'BC1PFIRSTOWNER' }] });
    res.writeHead(404);
    return res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

async function freshDataDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'grind-'));
  await writeFile(path.join(dir, 'cubes.json'), '[]\n');
  await writeFile(path.join(dir, 'cursor.json'), JSON.stringify({ lastScannedId: idOf(FIRST), lastScannedNumber: FIRST }) + '\n');
  return dir;
}

/** One grind process; `killAfterMs` ends it with SIGKILL, as a job timeout does. */
function grind(dir, base, { killAfterMs, env: extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [GRIND], {
      env: {
        ...process.env, DATA_DIR: dir, ORD_BASE: base, ESPLORA_BASE: `${base}/api`,
        ORD_RETRY_BASE_MS: '1', ESPLORA_RETRY_BASE_MS: '1', CUBE_RENDERER_ID_V3: '', GITHUB_OUTPUT: path.join(dir, 'github-output'),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = killAfterMs ? setTimeout(() => child.kill('SIGKILL'), killAfterMs) : null;
    child.on('exit', (code, signal) => { if (timer) clearTimeout(timer); resolve({ code, signal, out }); });
  });
}

/** The state a run leaves behind, without the run's own timestamp. */
async function stateOf(dir) {
  const cubes = JSON.parse(await readFile(path.join(dir, 'cubes.json'), 'utf-8'));
  const { lastScanAt: _at, ...cursor } = JSON.parse(await readFile(path.join(dir, 'cursor.json'), 'utf-8'));
  return { cubes, cursor };
}

/** What the run reported to the workflow (`behind=...` lines in $GITHUB_OUTPUT). */
async function reported(dir) {
  try { return (await readFile(path.join(dir, 'github-output'), 'utf-8')).trim(); } catch { return ''; }
}

async function uninterrupted() {
  const stub = await startStub();
  const dir = await freshDataDir();
  try {
    const run = await grind(dir, stub.base);
    assert.equal(run.code, 0, run.out);
    assert.equal(await reported(dir), 'behind=false', 'a run that reaches the tip starts no next run');
    return stateOf(dir);
  } finally { await stub.close(); }
}

test('an uninterrupted run indexes both cubes and ends at the tip', async () => {
  const s = await uninterrupted();
  assert.deepEqual(s.cubes.map((c) => c.inscriptionNumber), CUBES);
  assert.equal(s.cursor.lastScannedNumber, LAST);
});

test('a run whose time budget runs out writes its cursor, reports behind, and the next run catches up', async () => {
  const reference = await uninterrupted();
  const dir = await freshDataDir();
  // 40 ms per metadata answer, one at a time: 30 inscriptions take about 1.2 s,
  // so a budget of 500 ms ends the walk part way.
  const slow = await startStub({ slowMs: 40 });
  try {
    const first = await grind(dir, slow.base, { env: { GRIND_BUDGET_MS: '500', ORD_CONCURRENCY: '1' } });
    assert.equal(first.code, 0, first.out);
  } finally { await slow.close(); }
  const partial = await stateOf(dir);
  assert.ok(partial.cursor.lastScannedNumber > FIRST && partial.cursor.lastScannedNumber < LAST, `stopped part way (#${partial.cursor.lastScannedNumber})`);
  assert.equal(await reported(dir), 'behind=true');
  const stub = await startStub();
  try {
    const next = await grind(dir, stub.base);
    assert.equal(next.code, 0, next.out);
  } finally { await stub.close(); }
  assert.deepEqual(await stateOf(dir), reference);
  assert.equal(await reported(dir), 'behind=true\nbehind=false');
});

test('a run that cannot move reports not behind, so no chain starts', async () => {
  // The cursor sits right in front of a cube whose content fails: the walk
  // stops at once and the cursor stays.
  const dir = await freshDataDir();
  await writeFile(path.join(dir, 'cursor.json'), JSON.stringify({ lastScannedId: idOf(1009), lastScannedNumber: 1009 }) + '\n');
  const failing = await startStub({ content: idOf(1010) });
  try {
    const run = await grind(dir, failing.base);
    assert.equal(run.code, 0, run.out);
  } finally { await failing.close(); }
  assert.equal((await stateOf(dir)).cursor.lastScannedNumber, 1009);
  assert.equal(await reported(dir), 'behind=false');
});

test('a run killed mid-walk leaves the cursor untouched; the next run reaches the same state', async () => {
  const reference = await uninterrupted();
  const dir = await freshDataDir();
  const hanging = await startStub({ hang: 1015 });
  try {
    // ORD_CONCURRENCY 1: the prefetch reaches 1015 and waits there until the kill.
    const killed = await grind(dir, hanging.base, { killAfterMs: 1500, env: { ORD_CONCURRENCY: '1' } });
    assert.equal(killed.signal, 'SIGKILL', killed.out);
  } finally { await hanging.close(); }
  assert.equal((await stateOf(dir)).cursor.lastScannedNumber, FIRST, 'nothing persisted by the killed run');
  const stub = await startStub();
  try {
    const next = await grind(dir, stub.base);
    assert.equal(next.code, 0, next.out);
  } finally { await stub.close(); }
  assert.deepEqual(await stateOf(dir), reference);
});

test('a cube whose content cannot be fetched stops the walk before it; the next run indexes it', async () => {
  const reference = await uninterrupted();
  const dir = await freshDataDir();
  const failing = await startStub({ content: idOf(1020) });
  try {
    const first = await grind(dir, failing.base);
    assert.equal(first.code, 0, first.out);
  } finally { await failing.close(); }
  const partial = await stateOf(dir);
  assert.equal(partial.cursor.lastScannedNumber, 1019, 'the cursor stays in front of the cube it could not read');
  assert.deepEqual(partial.cubes.map((c) => c.inscriptionNumber), [1010]);
  const stub = await startStub();
  try {
    const next = await grind(dir, stub.base);
    assert.equal(next.code, 0, next.out);
  } finally { await stub.close(); }
  assert.deepEqual(await stateOf(dir), reference);
});
