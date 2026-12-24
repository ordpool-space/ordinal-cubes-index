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
import { brotliCompressSync } from 'node:zlib';

const GRIND = path.join(path.dirname(fileURLToPath(import.meta.url)), 'grind.mjs');
const RENDERER = 'fed0eb2d943b1b6ce83c1d7bfb4639d3d44c7fdb161b1037c2fadaf630e55a55i0';
const SIDES = Array.from({ length: 6 }, (_, i) => `${String(i + 1).repeat(64)}i0`);
const CUBE_BODY = `<html><!--cubes.haushoppe.art--><body><script>t='${SIDES.join('|')}'</script><script src=/content/${RENDERER}></script>`;

const FIRST = 1000;
const LAST = 1029;
const CUBES = [1010, 1020];
const idOf = (n) => `${n.toString(16).padStart(64, '0')}i0`;

function metaOf(n, cubes = CUBES) {
  const cube = cubes.includes(n);
  return {
    id: idOf(n),
    number: n,
    height: 900_000 + Math.floor(n / 10),
    timestamp: 1_790_000_000 + n,
    content_type: cube ? 'text/html;charset=utf-8' : 'image/png',
    content_length: cube ? CUBE_BODY.length : 100,
    next: n < LAST ? idOf(n + 1) : null,
    previous: n > FIRST ? idOf(n - 1) : null,
  };
}

/**
 * The stub: `/status`, `/inscription/<number|id>`, `/content/<id>` and
 * esplora's `/tx/<txid>`. `faults.content` answers 500 for one id's content;
 * `faults.hang` never answers the metadata of one number. `faults.cubes` are
 * the numbers that are cubes, `faults.meta` and `faults.body` answer the
 * metadata or the content of a number themselves.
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
      if (faults.meta?.[n]) return faults.meta[n](res);
      if (faults.slowMs) return void setTimeout(() => json(metaOf(n)), faults.slowMs);
      return json(metaOf(n, faults.cubes));
    }
    m = url.match(/^\/content\/(.+)$/);
    if (m) {
      if (faults.body?.[byId.get(m[1])]) return faults.body[byId.get(m[1])](res);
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

// --- an inscription that cannot be read --------------------------------------

const status = (code) => (res) => { res.writeHead(code); res.end(); };
const unreadOf = async (dir) => JSON.parse(await readFile(path.join(dir, 'unread.json'), 'utf-8'));
const numbersOf = (s) => s.cubes.map((c) => c.inscriptionNumber);

/** One run against a stub of its own; it has to end cleanly. */
async function runWith(dir, faults, env) {
  const stub = await startStub(faults);
  try {
    const run = await grind(dir, stub.base, { env });
    assert.equal(run.code, 0, run.out);
    return run;
  } finally { await stub.close(); }
}

const WITH_1012 = [1010, 1012, 1020];

for (const [name, body] of [
  ['a body that decodes to far more than a cube', (res) => {
    res.writeHead(200, { 'content-type': 'text/html;charset=utf-8', 'content-encoding': 'br' });
    res.end(brotliCompressSync(Buffer.alloc(32 * 1024 * 1024, 32)));
  }],
  ['a body ord does not serve (451)', status(451)],
]) {
  test(`${name} is no cube, and the walk reaches the tip in the same run`, async () => {
    const reference = await uninterrupted();
    const dir = await freshDataDir();
    await runWith(dir, { cubes: WITH_1012, body: { 1012: body } });
    assert.deepEqual(await stateOf(dir), reference);
    assert.deepEqual(await unreadOf(dir), { stoppedAt: null, retry: [] });
  });
}

for (const { name, faults, runs, listed } of [
  { name: 'content answers 404', faults: { body: { 1012: status(404) } }, runs: 3, listed: [[idOf(1012), 1012]] },
  { name: 'content answers 500', faults: { body: { 1012: status(500) } }, runs: 3, listed: [[idOf(1012), 1012]] },
  { name: 'content answers 406', faults: { body: { 1012: status(406) } }, runs: 1, listed: [[idOf(1012), 1012]] },
  { name: 'content never ends', faults: { body: { 1012: (res) => { res.writeHead(200); res.write('<html>'); } } }, runs: 3, listed: [[idOf(1012), 1012]] },
  { name: 'metadata answers 502', faults: { meta: { 1012: status(502) } }, runs: 3, listed: [[idOf(1012), 1012]] },
  { name: 'metadata answers 404', faults: { meta: { 1012: status(404) } }, runs: 3, listed: [[idOf(1012), 1012]] },
  { name: 'metadata of two in a row answers 502', faults: { meta: { 1012: status(502), 1013: status(502) } }, runs: 3, listed: [[idOf(1012), 1012], [null, 1013]] },
]) {
  test(`${name} in every run: the walk goes on behind it after ${runs} run(s), and it is indexed once it can be read`, async () => {
    const env = { ORD_TIMEOUT_MS: '300' };
    const dir = await freshDataDir();
    for (let run = 1; run < runs; run++) {
      const { out } = await runWith(dir, { cubes: WITH_1012, ...faults }, env);
      assert.match(out, new RegExp(`::warning title=Walk stopped::in front of #1012, for ${run} run`));
      assert.equal((await stateOf(dir)).cursor.lastScannedNumber, 1011);
      assert.deepEqual(await unreadOf(dir), { stoppedAt: { inscriptionId: idOf(1012), inscriptionNumber: 1012, failedRuns: run }, retry: [] });
    }
    assert.doesNotMatch(await reported(dir), /newly_unread/);

    const { out } = await runWith(dir, { cubes: WITH_1012, ...faults }, env);
    const passed = await stateOf(dir);
    assert.deepEqual([numbersOf(passed), passed.cursor.lastScannedNumber, passed.cursor.lastScannedId], [CUBES, LAST, idOf(LAST)]);
    const unread = await unreadOf(dir);
    assert.equal(unread.stoppedAt, null);
    assert.deepEqual(unread.retry.map((e) => [e.inscriptionId, e.inscriptionNumber]), listed);
    assert.match(await reported(dir), new RegExp(`newly_unread=${listed.length}$`));
    assert.match(out, new RegExp(`::warning title=Inscriptions not read::${listed.length} on the retry list: #1012`));

    // Still unreadable: it stays listed and named, and is not reported as new again.
    const again = await runWith(dir, { cubes: WITH_1012, ...faults }, env);
    assert.match(again.out, /::warning title=Inscriptions not read::/);
    assert.equal((await reported(dir)).match(/newly_unread/g).length, 1);
    assert.equal((await unreadOf(dir)).retry.length, listed.length);

    await runWith(dir, { cubes: WITH_1012 });
    assert.deepEqual(numbersOf(await stateOf(dir)), WITH_1012);
    assert.deepEqual((await unreadOf(dir)).retry, []);
  });
}

test('two different ones in a row: the cursor names an inscription that was read, and a listed one does not stop the walk twice', async () => {
  const faults = { cubes: [1010, 1013, 1020], meta: { 1012: status(502) }, body: { 1013: status(500) } };
  const dir = await freshDataDir();
  for (let run = 1; run <= 3; run++) await runWith(dir, faults);
  // Behind 1012 the walk met 1013 and stopped there; the cursor stands on the last one it read.
  let { cursor } = await stateOf(dir);
  assert.deepEqual([cursor.lastScannedId, cursor.lastScannedNumber], [idOf(1011), 1011]);
  assert.deepEqual((await unreadOf(dir)).stoppedAt, { inscriptionId: idOf(1013), inscriptionNumber: 1013, failedRuns: 1 });
  for (let run = 2; run <= 3; run++) await runWith(dir, faults);
  const passed = await stateOf(dir);
  assert.deepEqual([numbersOf(passed), passed.cursor.lastScannedNumber], [CUBES, LAST]);
  assert.deepEqual((await unreadOf(dir)).retry.map((e) => e.inscriptionNumber), [1012, 1013]);
});

test('unreadable metadata at the tip: the walk waits in front of it until something follows', async () => {
  const dir = await freshDataDir();
  for (let run = 1; run <= 4; run++) await runWith(dir, { meta: { [LAST]: status(502) } });
  assert.equal((await stateOf(dir)).cursor.lastScannedNumber, LAST - 1);
  assert.deepEqual(await unreadOf(dir), { stoppedAt: { inscriptionId: idOf(LAST), inscriptionNumber: LAST, failedRuns: 4 }, retry: [] });
});

test('the inscription behind does not follow the one that cannot be read: the walk does not jump', async () => {
  const dir = await freshDataDir();
  const elsewhere = (res) => { res.writeHead(200); res.end(JSON.stringify({ ...metaOf(1013), previous: idOf(7) })); };
  for (let run = 1; run <= 4; run++) await runWith(dir, { meta: { 1012: status(404), 1013: elsewhere } });
  assert.equal((await stateOf(dir)).cursor.lastScannedNumber, 1011);
  assert.deepEqual((await unreadOf(dir)).retry, []);
});
