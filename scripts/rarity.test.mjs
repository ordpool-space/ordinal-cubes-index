// Run with: node --test scripts/rarity.test.mjs
//
// One side must not hold up the others. rarity runs here as its own process,
// as in CI, against a local content host. The browser is a stand-in that loads
// the page's images from that host and prints the DOM only when all of them
// have settled, as Chrome does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RARITY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rarity.mjs');
const side = (n) => `${n.toString(16).padStart(64, '0')}i0`;
/** The cube at `position` shows six sides of its own, numbered from `position * 10`. */
const cube = (position) => ({
  inscriptionId: side(9000 + position), inscriptionNumber: position, blockHeight: position,
  attributes: Array.from({ length: 6 }, (_, i) => ({ trait_type: `Side ${i + 1}`, value: side(position * 10 + i) })),
});
const CUBES = [cube(1), cube(2), cube(3)];
/** The third side of the second cube. */
const ODD = side(22);

const BROWSER = `#!${process.execPath}
const { ids, base } = JSON.parse(require('fs').readFileSync(new URL(process.argv.at(-1)), 'utf-8').match(/const \\{ ids, base \\} = (.*);/)[1]);
Promise.all(ids.map(async (id) => {
  const res = await fetch(base + '/content/' + id);
  await res.arrayBuffer();
  const ok = res.ok;
  return { id, ev: ok ? 'load' : 'error', w: ok ? 10 : 0, h: ok ? 10 : 0, tex: ok ? true : null };
})).then((out) => console.log('<html><body><pre id="r">' + JSON.stringify(out) + '</pre></body></html>'));
`;

/** Runs rarity over the three cubes; `answer` replies for the odd side, and for every side with `everywhere`. */
async function rarity(answer, { everywhere = false, sides, env = {} } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'rarity-'));
  await writeFile(path.join(dir, 'cubes.json'), JSON.stringify(CUBES));
  await writeFile(path.join(dir, 'cursor.json'), JSON.stringify({ chainHeight: 900_102 }));
  if (sides) await writeFile(path.join(dir, 'sides.json'), JSON.stringify(sides));
  const browser = path.join(dir, 'browser.cjs');
  await writeFile(browser, BROWSER);
  await chmod(browser, 0o755);
  const server = http.createServer((req, res) => {
    if (everywhere || req.url.endsWith(ODD)) return answer(req, res);
    res.writeHead(200, { 'content-type': 'image/png' });
    return res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { code, out } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [RARITY], {
        env: {
          ...process.env, DATA_DIR: dir, CONTENT_BASE: `http://127.0.0.1:${server.address().port}`, CHROME_BIN: browser,
          ARCHIVE_BASE: `file://${dir}/no-archive`, PROBE_PAGE_LIMIT_MS: '1500', PROBE_SIDE_LIMIT_MS: '1500', ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let text = '';
      child.stdout.on('data', (d) => { text += d; });
      child.stderr.on('data', (d) => { text += d; });
      child.on('exit', (exit) => resolve({ code: exit, out: text }));
    });
    const read = async (name) => { try { return JSON.parse(await readFile(path.join(dir, name), 'utf-8')); } catch { return null; } };
    return { code, out, sides: await read('sides.json'), rows: (await read('rarity.json'))?.cubes.map((c) => [c.status, c.cursed, c.blackSides]) };
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

const SCORED = ['scored', [], []];
const ONLY_ITS_OWN_CUBE = [SCORED, ['cursed', ['black-side'], [3]], SCORED];

test('a side in an encoding no browser reads (406) is black on its own cube, the others are scored', async () => {
  const { code, out, rows, sides } = await rarity((_, res) => { res.writeHead(406); res.end(); });
  assert.equal(code, 0, out);
  assert.deepEqual(rows, ONLY_ITS_OWN_CUBE);
  assert.deepEqual([sides[ODD].exists, sides[ODD].contentType, sides[ODD].renderable, sides[ODD].seenAtHeight], [true, null, false, 900_102]);
});

test('a side that never finishes loading is named and black on its own cube, the others are scored', async () => {
  const { code, out, rows, sides } = await rarity((req, res) => { res.writeHead(200, { 'content-type': 'image/svg+xml' }); if (req.method === 'HEAD') res.end(); else res.write('<svg'); });
  assert.equal(code, 0, out);
  assert.deepEqual(rows, ONLY_ITS_OWN_CUBE);
  assert.match(out, new RegExp(`side ${ODD} does not finish within 1500ms\\n`));
  assert.equal('unfinished' in sides[ODD], false);
});

test('a side without a settled answer (500) is named and left open, the others are kept, and no rarity is published', async () => {
  const { code, out, rows, sides } = await rarity((_, res) => { res.writeHead(500); res.end(); });
  assert.equal(code, 1, out);
  assert.equal(rows, undefined);
  assert.match(out, new RegExp(`no settled answer for ${ODD}`));
  assert.equal(Object.keys(sides).length, 17);
  assert.equal(ODD in sides, false);
});

test('a host that stops answering images settles nothing', async () => {
  const known = side(5000);
  const { code, sides } = await rarity((req, res) => { if (req.method === 'HEAD') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(); } }, {
    everywhere: true, sides: { [known]: { contentType: 'image/png', exists: true, renderable: true, width: 1, height: 1, texture: true, collection: null } },
    env: { PROBE_RUN_BUDGET_MS: '4000', PROBE_PAGE_LIMIT_MS: '500', PROBE_SIDE_LIMIT_MS: '500' },
  });
  assert.equal(code, 1);
  assert.deepEqual(Object.keys(sides), [known]);
});
