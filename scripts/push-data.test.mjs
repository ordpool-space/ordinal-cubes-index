// Run with: node --test scripts/push-data.test.mjs
//
// The push script of the grind workflow, against a bare repository on disk.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PUSH_RETRY_SECONDS: '0' };
const NAMES = ['cubes', 'cursor', 'unread', 'sides', 'rarity'];

const sh = (cwd, cmd, ...args) => execFileSync(cmd, args, { cwd, env: ENV, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
const setCursor = (dir, n) => writeFile(path.join(dir, 'data/cursor.json'), JSON.stringify({ lastScannedNumber: n }));

/** A remote with the index at cursor 100, and a function that clones it. */
async function remote() {
  const root = await mkdtemp(path.join(tmpdir(), 'push-data-'));
  sh(root, 'git', 'init', '-q', '--bare', '-b', 'main', 'remote.git');
  const clone = (name) => {
    sh(root, 'git', 'clone', '-q', 'remote.git', name);
    const dir = path.join(root, name);
    sh(dir, 'git', 'config', 'user.name', 'Test');
    sh(dir, 'git', 'config', 'user.email', 'test@example.invalid');
    return dir;
  };
  const seed = clone('seed');
  sh(seed, 'git', 'checkout', '-q', '-B', 'main');
  await mkdir(path.join(seed, 'data'));
  for (const name of NAMES) await writeFile(path.join(seed, `data/${name}.json`), '[]');
  await setCursor(seed, 100);
  sh(seed, 'git', 'add', '.');
  sh(seed, 'git', 'commit', '-q', '-m', 'seed');
  sh(seed, 'git', 'push', '-q', 'origin', 'main');
  const at = (file) => sh(path.join(root, 'remote.git'), 'git', 'show', `main:${file}`);
  const log = () => sh(path.join(root, 'remote.git'), 'git', 'log', '--format=%s', 'main').trim().split('\n');
  return { clone, at, log };
}

const push = (dir, step) => sh(dir, path.join(HERE, 'push-data.sh'), step);

test('pushes the grind first and the rarity after it, and nothing when nothing changed', async () => {
  const { clone, at, log } = await remote();
  const dir = clone('run');
  await setCursor(dir, 120);
  push(dir, 'grind');
  assert.equal(JSON.parse(at('data/cursor.json')).lastScannedNumber, 120);
  assert.match(push(dir, 'grind'), /No changes/);
  await writeFile(path.join(dir, 'data/rarity.json'), '{"cubes":[]}');
  push(dir, 'rarity');
  assert.equal(at('data/rarity.json'), '{"cubes":[]}');
  assert.deepEqual(log(), ['chore: rarity run, 0 cubes, cursor at #120', 'chore: grind run, 0 cubes, cursor at #120', 'seed']);
});

test('a remote cursor ahead of ours stays as it is', async () => {
  const { clone, at, log } = await remote();
  const [ours, theirs] = [clone('ours'), clone('theirs')];
  await setCursor(theirs, 200);
  push(theirs, 'grind');
  await setCursor(ours, 150);
  assert.match(push(ours, 'grind'), /behind the remote/);
  assert.equal(JSON.parse(at('data/cursor.json')).lastScannedNumber, 200);
  assert.equal(log().length, 2);
});

test('code that lands on main in between is kept, and our result goes on top', async () => {
  const { clone, at } = await remote();
  const [ours, theirs] = [clone('ours'), clone('theirs')];
  await writeFile(path.join(theirs, 'code.txt'), 'code');
  sh(theirs, 'git', 'add', '.');
  sh(theirs, 'git', 'commit', '-q', '-m', 'code');
  sh(theirs, 'git', 'push', '-q', 'origin', 'main');
  await setCursor(ours, 130);
  assert.match(push(ours, 'grind'), /attempt 1: push rejected[\s\S]*succeeded on attempt 2/);
  assert.deepEqual([at('code.txt'), JSON.parse(at('data/cursor.json')).lastScannedNumber], ['code', 130]);
  assert.equal(await readFile(path.join(ours, 'code.txt'), 'utf-8'), 'code');
});

test('a run that went back behind replaced blocks pushes its lower cursor', async () => {
  const { clone, at } = await remote();
  const dir = clone('run');
  await setCursor(dir, 90);
  push(dir, 'grind');
  assert.equal(JSON.parse(at('data/cursor.json')).lastScannedNumber, 90);
});

test('it does so after code landed on main in between, but not over a cursor that moved', async () => {
  const { clone, at } = await remote();
  const [ours, code, late, moved] = ['ours', 'code', 'late', 'moved'].map(clone);
  await writeFile(path.join(code, 'code.txt'), 'code');
  sh(code, 'git', 'add', '.');
  sh(code, 'git', 'commit', '-q', '-m', 'code');
  sh(code, 'git', 'push', '-q', 'origin', 'main');
  await setCursor(ours, 90);
  assert.match(push(ours, 'grind'), /attempt 1: push rejected[\s\S]*succeeded on attempt 2/);
  assert.deepEqual([at('code.txt'), JSON.parse(at('data/cursor.json')).lastScannedNumber], ['code', 90]);

  sh(moved, 'git', 'pull', '-q', 'origin', 'main');
  await setCursor(moved, 95);
  push(moved, 'grind');
  await setCursor(late, 80);
  assert.match(push(late, 'grind'), /behind the remote/);
  assert.equal(JSON.parse(at('data/cursor.json')).lastScannedNumber, 95);
});
