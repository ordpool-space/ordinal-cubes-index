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
import { MAX_LEN } from './cube-shape.mjs';

const GRIND = path.join(path.dirname(fileURLToPath(import.meta.url)), 'grind.mjs');
const RENDERER = 'fed0eb2d943b1b6ce83c1d7bfb4639d3d44c7fdb161b1037c2fadaf630e55a55i0';
const SIDES = Array.from({ length: 6 }, (_, i) => `${String(i + 1).repeat(64)}i0`);
const CUBE_BODY = `<html><!--cubes.haushoppe.art--><body><script>t='${SIDES.join('|')}'</script><script src=/content/${RENDERER}></script>`;

const FIRST = 1000;
const LAST = 1029;
const CUBES = [1010, 1020];
const idOf = (n) => `${n.toString(16).padStart(64, '0')}i0`;

/** Ten inscriptions per block. */
const heightOf = (n) => 900_000 + Math.floor(n / 10);
const TIP_HEIGHT = heightOf(LAST);
/** The hash of a block; `branch` tells two blocks at the same height apart. */
const hashOf = (height, branch = 0) => `${branch}${String(height).padStart(63, '0')}`;

function metaOf(n, cubes = CUBES, idAt = idOf) {
  const cube = cubes.includes(n);
  return {
    id: idAt(n),
    number: n,
    height: heightOf(n),
    timestamp: 1_790_000_000 + n,
    content_type: cube ? 'text/html;charset=utf-8' : 'image/png',
    content_length: cube ? CUBE_BODY.length : 100,
    next: n < LAST ? idAt(n + 1) : null,
    previous: n > FIRST ? idAt(n - 1) : null,
  };
}

/**
 * The stub: `/status`, `/inscription/<number|id>`, `/content/<id>` and
 * esplora's `/tx/<txid>`. `faults.content` answers 500 for one id's content;
 * `faults.hang` never answers the metadata of one number. `faults.cubes` are
 * the numbers that are cubes, `faults.meta` and `faults.body` answer the
 * metadata or the content of a number themselves. `faults.ids` gives a number
 * another inscription than `idOf`. `faults.height` is the newest indexed block,
 * `faults.hash` answers `/blockhash/<height>` (null: 500).
 */
async function startStub(faults = {}) {
  const idAt = (n) => faults.ids?.(n) ?? idOf(n);
  const tipHeight = faults.height ?? TIP_HEIGHT;
  const byId = new Map();
  for (let n = FIRST; n <= LAST; n++) byId.set(idAt(n), n);
  const server = http.createServer((req, res) => {
    const json = (v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const url = req.url ?? '';
    if (url === '/status') return json({ blessed_inscriptions: LAST + 1 });
    if (url === '/blockheight') return res.end(String(tipHeight));
    let m = url.match(/^\/blockhash\/(\d+)$/);
    if (m) {
      const hash = Number(m[1]) > tipHeight ? undefined : (faults.hash ?? hashOf)(Number(m[1]));
      if (!hash) res.writeHead(hash === undefined ? 404 : 500);
      return res.end(hash ?? undefined);
    }
    m = url.match(/^\/inscription\/(.+)$/);
    if (m) {
      const n = /^\d+$/.test(m[1]) ? Number(m[1]) : byId.get(m[1]);
      if (n === undefined || n < FIRST || n > LAST) { res.writeHead(404); return res.end(); }
      if (n === faults.hang) return undefined;
      if (faults.meta?.[n]) return faults.meta[n](res);
      if (faults.slowMs) return void setTimeout(() => json(metaOf(n, faults.cubes, idAt)), faults.slowMs);
      return json(metaOf(n, faults.cubes, idAt));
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

test('the largest cube is indexed; one byte more is no cube, whether the metadata or only the body says so', async () => {
  const cubeOf = (size) => {
    const titled = (title) => CUBE_BODY.replace('<body>', `<head><title>${title}</title></head><body>`);
    return titled('x'.repeat(size - titled('').length));
  };
  const asked = [];
  const largest = cubeOf(MAX_LEN);
  const tooLarge = cubeOf(MAX_LEN + 1);
  const meta = (n, size) => (res) => res.end(JSON.stringify({ ...metaOf(n, [n]), content_length: size }));
  const body = (n, html) => (res) => { asked.push(n); res.end(html); };
  const dir = await freshDataDir();
  await runWith(dir, {
    meta: { 1011: meta(1011, MAX_LEN), 1012: meta(1012, MAX_LEN + 1), 1013: meta(1013, MAX_LEN) },
    body: { 1011: body(1011, largest), 1012: body(1012, tooLarge), 1013: body(1013, tooLarge) },
  });
  const state = await stateOf(dir);
  assert.deepEqual(numbersOf(state), [1010, 1011, 1020]);
  assert.equal(state.cubes[1].contentLength, MAX_LEN);
  assert.deepEqual(asked, [1011, 1013]);
  assert.equal(state.cursor.lastScannedNumber, LAST);
  assert.deepEqual(await unreadOf(dir), { stoppedAt: null, retry: [] });
});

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

// --- replaced blocks ---------------------------------------------------------

/** Every number from `first` on holds another inscription, and their blocks other hashes. */
const replacedFrom = (first, extra = {}) => ({
  ids: (n) => extra.remined?.[n] ?? (n >= first ? idOf(n + 5000) : idOf(n)),
  hash: (height) => hashOf(height, height >= heightOf(first) ? 1 : 0),
  ...extra,
});
const jsonOf = async (dir, name) => JSON.parse(await readFile(path.join(dir, name), 'utf-8'));
const side = (extra = {}) => ({ contentType: 'image/png', exists: true, renderable: true, width: 1, height: 1, texture: true, collection: null, ...extra });
const FILES = ['cubes.json', 'cursor.json', 'unread.json', 'sides.json', 'rarity.json'];

/** The files of an index that has walked the first chain to its tip and scored it. */
async function walked(faults = {}, sides = Object.fromEntries(SIDES.map((id) => [id, side()]))) {
  const dir = await freshDataDir();
  await runWith(dir, faults);
  await writeFile(path.join(dir, 'sides.json'), JSON.stringify(sides));
  await writeFile(path.join(dir, 'rarity.json'), JSON.stringify({ cubes: (await stateOf(dir)).cubes.map((c) => ({ inscriptionId: c.inscriptionId })) }));
  return dir;
}

test('the cursor remembers the last blocks with their hashes, and nothing is dropped while they stand', async () => {
  const dir = await walked();
  const before = await stateOf(dir);
  assert.equal(before.cursor.chainHeight, TIP_HEIGHT);
  assert.deepEqual(before.cursor.recentBlocks, [100, 101, 102].map((h) => ({
    height: 900_000 + h, hash: hashOf(900_000 + h), lastId: idOf(h * 10 + 9), lastNumber: h * 10 + 9,
  })));
  const { out } = await runWith(dir, {});
  assert.deepEqual(await stateOf(dir), before);
  assert.doesNotMatch(out, /Blocks replaced/);
});

test('an index that remembers no blocks yet starts remembering and drops nothing', async () => {
  const dir = await walked();
  const { recentBlocks: _none, ...cursor } = await jsonOf(dir, 'cursor.json');
  await writeFile(path.join(dir, 'cursor.json'), JSON.stringify(cursor));
  await runWith(dir, {});
  const after = await stateOf(dir);
  assert.deepEqual(numbersOf(after), CUBES);
  assert.deepEqual(after.cursor.recentBlocks.map((b) => b.height), [TIP_HEIGHT]);
});

test('blocks replaced: cubes, listed inscriptions, rarity and side facts from them go, and the new blocks are read', async () => {
  const early = `${'a'.repeat(64)}i0`;
  const dir = await walked({ cubes: [1005, 1010, 1020], body: { 1025: status(406) } }, {
    ...Object.fromEntries(SIDES.map((id) => [id, side({ seenAtHeight: heightOf(1005) - 5 })])),
    [early]: side(),
    ['b'.repeat(64) + 'i0']: side({ exists: false, renderable: false, seenAtHeight: TIP_HEIGHT }),
    ['c'.repeat(64) + 'i0']: side({ seenAtHeight: heightOf(1009) }),
  });
  await writeFile(path.join(dir, 'unread.json'), JSON.stringify({
    stoppedAt: { inscriptionId: idOf(1028), inscriptionNumber: 1028, failedRuns: 2 },
    retry: [1003, 1025].map((n) => ({ inscriptionId: idOf(n), inscriptionNumber: n, since: '2026-01-01', lastTriedAt: '2026-01-01' })),
  }));
  // 1003 stays unreadable, so its entry shows that what lies below is kept.
  // The cube 1020 is mined again as 1014, and 1027 is a new one.
  const { out } = await runWith(dir, replacedFrom(1010, { cubes: [1005, 1014, 1027], remined: { 1014: idOf(1020) }, meta: { 1003: status(502) } }));
  assert.match(out, /::warning title=Blocks replaced::everything above block #900100 .* 2 cube\(s\) dropped/);
  const after = await stateOf(dir);
  assert.deepEqual(after.cubes.map((c) => [c.inscriptionNumber, c.inscriptionId, c.blockHeight]), [
    [1005, idOf(1005), 900_100], [1014, idOf(1020), 900_101], [1027, idOf(6027), 900_102],
  ]);
  assert.equal(after.cursor.lastScannedId, idOf(LAST + 5000));
  assert.deepEqual(after.cursor.recentBlocks.map((b) => b.hash), [hashOf(900_100), hashOf(900_101, 1), hashOf(900_102, 1)]);
  const unread = await unreadOf(dir);
  assert.deepEqual([unread.stoppedAt, unread.retry.map((e) => e.inscriptionNumber)], [null, [1003]]);
  assert.deepEqual(Object.keys(await jsonOf(dir, 'sides.json')).sort(), [...SIDES, early].sort());
  assert.deepEqual((await jsonOf(dir, 'rarity.json')).cubes.map((c) => c.inscriptionId), after.cubes.map((c) => c.inscriptionId));
});

test('blocks replaced and nothing in their place yet: the cubes from them are gone and the cursor stands lower', async () => {
  const dir = await walked();
  await runWith(dir, { ...replacedFrom(1010), height: heightOf(1010), cubes: [] });
  const after = await stateOf(dir);
  assert.deepEqual([after.cubes, after.cursor.lastScannedNumber], [[], 1019]);
  assert.deepEqual((await jsonOf(dir, 'rarity.json')).cubes, []);
});

test('ord behind the index on the same chain: the run waits and changes nothing', async () => {
  const dir = await walked();
  const before = await Promise.all(FILES.map((f) => readFile(path.join(dir, f), 'utf-8')));
  const { out } = await runWith(dir, { height: TIP_HEIGHT - 1 });
  assert.match(out, /::warning title=ord is behind::/);
  assert.deepEqual(await Promise.all(FILES.map((f) => readFile(path.join(dir, f), 'utf-8'))), before);
});

for (const [name, faults, message] of [
  ['no answer for a block hash', { hash: () => null }, /blockhash\/900102 — HTTP 500/],
  ['an answer that is no block hash', { hash: () => '<html>' }, /blockhash\/900102: unexpected answer/],
  ['no remembered block on the chain any more', { hash: (h) => hashOf(h, 1) }, /none of the 3 remembered blocks \(#900100 to #900102\)/],
  ['the cursor missing although its block stands', { ids: (n) => (n === LAST ? idOf(7) : idOf(n)) }, /HTTP 404/],
]) {
  test(`${name}: the run fails and changes nothing`, async () => {
    const dir = await walked();
    const before = await Promise.all(FILES.map((f) => readFile(path.join(dir, f), 'utf-8')));
    const stub = await startStub(faults);
    try {
      const { code, out } = await grind(dir, stub.base);
      assert.equal(code, 1, out);
      assert.match(out, message);
    } finally { await stub.close(); }
    assert.deepEqual(await Promise.all(FILES.map((f) => readFile(path.join(dir, f), 'utf-8'))), before);
  });
}

test('a block replaced while the run reads: nothing is written, and the next run reads the new one', async () => {
  const dir = await freshDataDir();
  const before = await stateOf(dir);
  let tipAsked = 0;
  // The tip has one hash at the start and another from then on.
  const { out } = await runWith(dir, { hash: (h) => hashOf(h, h === TIP_HEIGHT && tipAsked++ > 0 ? 1 : 0) });
  assert.match(out, /was replaced while this run was reading/);
  assert.deepEqual(await stateOf(dir), before);
  await runWith(dir, replacedFrom(1020, { cubes: [1010, 1022] }));
  assert.deepEqual(numbersOf(await stateOf(dir)), [1010, 1022]);
});

test('a run reads up to the block that was the newest at its start', async () => {
  const dir = await freshDataDir();
  await runWith(dir, { height: TIP_HEIGHT - 1 });
  const after = await stateOf(dir);
  assert.deepEqual([numbersOf(after), after.cursor.lastScannedNumber], [[1010], 1019]);
  assert.equal(await reported(dir), 'behind=false');
});
