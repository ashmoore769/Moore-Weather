'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createBackupScheduler } = require('../lib/database-backups');
const { mountBackupRoutes } = require('../lib/backup-auth');

const payload = Buffer.from('MWB1synthetic-test-fixture');
const sha256 = createHash('sha256').update(payload).digest('hex');
const createdAt = '2026-11-05T12:00:00.000Z';
const logger = { info() {}, warn() {}, error() {} };

function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-poll-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function fixture(t) {
  const directory = scratch(t);
  const workers = [];
  const scheduler = createBackupScheduler({ WEATHER_DB_PATH: 'unused', WEATHER_BACKUP_DIR: directory },
    { status: () => ({ ready: true }) }, logger, { spawnWorker() {
      const worker = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      worker.kill = () => { worker.emit('close', 1); };
      workers.push(worker);
      return worker;
    } });
  const app = require('express')();
  mountBackupRoutes(app, { getScheduler: () => scheduler, logger, verifier: async token => {
    if (!/^test[12]$/.test(token || '')) throw new Error('denied');
    return { run_id: '42', run_attempt: token.slice(-1) };
  } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { scheduler.close(); server.close(); });
  const request = (attempt = 1, poll = true) => fetch('http://127.0.0.1:' + server.address().port + '/internal/backups/export', {
    headers: { Authorization: 'Bearer test' + attempt, ...(poll ? { Prefer: 'respond-async' } : {}) },
    signal: AbortSignal.timeout(3000)
  });
  function finish() {
    const file = 'recovery-checkpoint-2026-11-05T120000Z-aabbccdd.mwb';
    fs.writeFileSync(path.join(directory, file), payload);
    workers.at(-1).stdout.write(JSON.stringify({ verified: true, file, checkpoint: true, createdAt, sha256,
      bytes: payload.length, databases: ['weather.sqlite'] }));
    workers.at(-1).emit('close', 0);
  }
  return { request, scheduler, workers, finish };
}

test('authenticated polls share an existing worker, then download only the verified copy', async t => {
  const f = await fixture(t);
  assert.equal((await f.request(0)).status, 403);
  assert.equal(f.workers.length, 0);
  const job = f.scheduler.run();
  for (let i = 0; i < 3; i++) {
    const response = await f.request();
    assert.equal(response.status, 202);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('retry-after'), '30');
    assert.equal(response.headers.get('x-backup-sha256'), null);
    assert.equal(await response.text(), '');
    assert.equal(f.workers.length, 1);
  }
  f.finish();
  await job;
  assert.equal((await f.request(0)).status, 403);
  for (const poll of [true, false]) {
    const response = await f.request(1, poll);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-backup-sha256'), sha256);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
  }
  assert.equal(f.workers.length, 1);
  assert.equal(f.scheduler.status().retentionCheckpointVerified, false);
});

test('failed preparation stops the same signed attempt without exposing internals and permits a rerun', async t => {
  const f = await fixture(t);
  assert.equal((await f.request()).status, 202);
  const job = f.scheduler.run();
  f.workers[0].stderr.write('private worker details');
  f.workers[0].emit('close', 1);
  assert.equal(await job, null);
  for (let i = 0; i < 2; i++) {
    const response = await f.request();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('x-backup-preparation'), 'failed');
    assert.doesNotMatch(await response.text(), /private worker details/);
    assert.equal(f.workers.length, 1);
  }
  assert.equal((await f.request(2)).status, 202);
  assert.equal(f.workers.length, 2);
  const retry = f.scheduler.run();
  f.finish();
  await retry;
  assert.equal((await f.request(2)).status, 200);
});

test('workflow polls with fresh credentials, stops on worker failure and retains its overall deadline', t => {
  const client = require.resolve('../tools/offsite-backup-client');
  for (const scenario of ['ready', 'failed', 'timeout']) {
    const directory = scratch(t);
    const script = `
      const assert = require('node:assert/strict');
      let clock = 0, checks = 0, identities = 0, polls = 0;
      global.fetch = async (url, options) => {
        if (String(url).endsWith('/healthz')) {
          checks++;
          return Response.json({ status: 'ok', commit: process.env.GITHUB_SHA });
        }
        if (String(url).startsWith(process.env.ACTIONS_ID_TOKEN_REQUEST_URL)) {
          return Response.json({ value: 'test-' + ++identities });
        }
        assert.ok(String(url).endsWith('/internal/backups/export'));
        assert.equal(options.headers.Prefer, 'respond-async');
        assert.equal(options.headers.Authorization, 'Bearer test-' + ++polls);
        if (polls <= 2 || process.env.SCENARIO === 'timeout') return new Response(null, { status: 202 });
        if (process.env.SCENARIO === 'failed') return new Response('internal detail', {
          status: 503, headers: { 'x-backup-preparation': 'failed' }
        });
        return new Response('${payload.toString()}', { headers: {
          'x-backup-sha256': '${sha256}', 'x-backup-checkpoint': 'true', 'x-backup-created-at': '${createdAt}'
        } });
      };
      (async () => {
        const promise = require(${JSON.stringify(client)}).download({ now: () => clock,
          wait: async ms => { assert.equal(ms, 30000); clock += ms; } });
        if (process.env.SCENARIO === 'ready') await promise;
        else await assert.rejects(promise, process.env.SCENARIO === 'failed' ? /preparation failed/ : /in progress/);
        assert.equal(checks, polls);
        assert.equal(identities, polls);
        assert.equal(polls, process.env.SCENARIO === 'timeout' ? 68 : 3);
      })().catch(error => { console.error(error.message); process.exitCode = 1; });`;
    const child = spawnSync(process.execPath, ['-e', script], { cwd: directory, encoding: 'utf8', timeout: 10000,
      env: { GITHUB_SHA: 'a'.repeat(40), SCENARIO: scenario,
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://fixture.actions.githubusercontent.com/identity' } });
    assert.equal(child.status, 0, child.stderr);
    assert.doesNotMatch(child.stdout + child.stderr, /internal detail/);
    assert.equal(fs.existsSync(path.join(directory, 'recovery-receipt.json')), scenario === 'ready');
    assert.equal(fs.existsSync(path.join(directory, 'recovery-artifact/backup.mwb')), scenario === 'ready');
  }
});
