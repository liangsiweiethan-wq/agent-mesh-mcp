import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createManagedJobStore } from '../src/adapters/cli-job-runner.mjs';
import {
  appendScrubbedTail,
  createLfLineDecoder,
  openReadOnlySqlite,
  readBoundedTail,
  resolveCommandAndArgs,
  resolveSafeRealpath,
  scrubThenTruncate,
  splitLfLines,
} from '../src/adapters/cli-utils.mjs';

function makeFakeChild({ pid = 42001 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    return true;
  };
  return child;
}

test('LF-only splitting preserves U+2028/U+2029 inside JSON strings and handles chunked CRLF', () => {
  const rec1 = JSON.stringify({ type: 'message', text: 'before\u2028mid\u2029after' });
  const rec2 = JSON.stringify({ type: 'done', ok: true });
  const combined = `${rec1}\r\n${rec2}\n`;

  const lines = splitLfLines(combined);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).text, 'before\u2028mid\u2029after');
  assert.equal(JSON.parse(lines[1]).ok, true);

  const streamed = [];
  const decoder = createLfLineDecoder((line) => streamed.push(line));
  decoder.push(Buffer.from(combined.slice(0, 22), 'utf8'));
  decoder.push(Buffer.from(combined.slice(22), 'utf8'));
  decoder.flush();
  assert.equal(streamed.length, 2);
  assert.equal(JSON.parse(streamed[0]).text, 'before\u2028mid\u2029after');

  // Byte-level split right inside a 3-byte UTF-8 CJK character must never yield U+FFFD
  const cjkBytes = Buffer.from(`${JSON.stringify({ text: '中文测试' })}\n`, 'utf8');
  const cjkOut = [];
  const cjkDecoder = createLfLineDecoder((line) => cjkOut.push(line));
  cjkDecoder.push(cjkBytes.subarray(0, 11));
  cjkDecoder.push(cjkBytes.subarray(11));
  cjkDecoder.flush();
  assert.equal(cjkOut.length, 1);
  assert.equal(JSON.parse(cjkOut[0]).text, '中文测试');
  assert.equal(cjkOut[0].includes('\uFFFD'), false);

  // Redact-before-slice prevents secret suffix leakage when prefix falls before the tail cut
  const synthTok = 'sk' + '-ant-oat01-SECRET_TAIL_9876543210';
  const tailed = appendScrubbedTail('', `${'z'.repeat(80)} ${synthTok} end`, { maxChars: 30 });
  assert.doesNotMatch(tailed, /SECRET_TAIL_9876543210/);
  assert.match(tailed, /\[REDACTED\] end$/);
});

test('cli-utils enforces symlink rejection, realpath containment, read-only SQLite, and pre-truncation redaction', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-cli-utils-'));
  try {
    const rootDir = path.join(tmp, 'root');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const secretFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'outside-secret\n', 'utf8');
    const escapeLink = path.join(rootDir, 'escape.jsonl');
    fs.symlinkSync(secretFile, escapeLink);
    assert.equal(resolveSafeRealpath(rootDir, escapeLink), null);

    // SQLite symlink rejection and query_only read-only open
    const realDbPath = path.join(rootDir, 'data.sqlite');
    const rw = new DatabaseSync(realDbPath);
    rw.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items VALUES (1, 'ok');");
    rw.close();

    const linkDb = path.join(rootDir, 'link.sqlite');
    fs.symlinkSync(realDbPath, linkDb);
    assert.throws(() => openReadOnlySqlite(linkDb, { rootDir }), /Refused symlink/);

    const ro = openReadOnlySqlite(realDbPath, { rootDir });
    assert.ok(ro);
    assert.equal(ro.prepare('SELECT val FROM items WHERE id = 1').get().val, 'ok');
    assert.throws(() => ro.exec("INSERT INTO items VALUES (2, 'no')"), /readonly|attempt to write/i);
    ro.close();

    // Bounded tail read truncates cleanly from the start
    const bigFile = path.join(rootDir, 'tail.jsonl');
    fs.writeFileSync(bigFile, 'line-one\nline-two\nline-three\n', 'utf8');
    const tail = readBoundedTail(bigFile, { rootDir, maxBytes: 18 });
    assert.equal(tail.truncated, true);
    assert.match(tail.text, /line-three/);
    assert.doesNotMatch(tail.text, /line-one/);

    // Pre-truncation secret redaction prevents leaking partial token prefixes
    const synthKey = 'sk' + '-ant-oat01-ABCDEFGHIJKLMNOPQRSTUV';
    const raw = `${'a'.repeat(50)} ${synthKey}`;
    const scrubbed = scrubThenTruncate(raw, { maxChars: 60 });
    assert.doesNotMatch(scrubbed, /oat01/);

    // .cjs entry resolves via process.execPath
    const resolved = resolveCommandAndArgs('/opt/app/tool.cjs', ['--json']);
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.args, ['/opt/app/tool.cjs', '--json']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('managed job store handles stdin delivery, dynamic session registration, interrupt fence, and SIGTERM->SIGKILL', async () => {
  const store = createManagedJobStore({ label: 'mock', cancelTimeoutMs: 120 });

  // ENOENT pre-spawn error rejects cleanly without leaving an alive job
  await assert.rejects(
    () =>
      store.spawnJob({
        command: '/nonexistent/bin-does-not-exist',
        args: [],
        spawnImpl: () => {
          const c = new EventEmitter();
          c.pid = undefined;
          c.stdout = new PassThrough();
          c.stderr = new PassThrough();
          setImmediate(() => c.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
          return c;
        },
      }),
    /ENOENT/,
  );

  // Stdin delivery + dynamic session ID registration + interrupt + SIGKILL escalation
  let capturedStdin = '';
  const child = makeFakeChild({ pid: 42009 });
  child.stdin.on('data', (d) => {
    capturedStdin += d.toString('utf8');
  });

  const job = await store.spawnJob({
    command: 'mock-bin',
    args: ['-'],
    stdinText: '--leading-dash-prompt',
    spawnImpl: () => {
      setImmediate(() => child.emit('spawn'));
      return child;
    },
    onEvent: (ev, j) => {
      if (ev.session_id) j.registerSessionId(ev.session_id);
    },
  });

  assert.equal(capturedStdin, '--leading-dash-prompt');
  assert.equal(job.pending_session_id, true);
  const tempHandle = job.session_id;
  child.stdout.write(`${JSON.stringify({ type: 'init', session_id: 'sess-real-1' })}\n`);
  const resolved = await store.waitForSessionId(job, 1000);
  assert.equal(resolved, 'sess-real-1');
  assert.equal(store.get('sess-real-1'), job);
  // Pending handle alias remains resolvable for wait/read/interrupt after real ID arrives
  assert.equal(store.resolveId(tempHandle), 'sess-real-1');
  assert.equal(store.get(tempHandle), job);

  // Split UTF-8 bytes and secret across stderr chunks must decode cleanly and scrub before slicing
  const errBuf = Buffer.from(`错误 ${'sk' + '-ant-oat01-STDERR_SECRET_123456'} 结束`, 'utf8');
  child.stderr.write(errBuf.subarray(0, 2));
  child.stderr.write(errBuf.subarray(2));
  await new Promise((r) => setImmediate(r));
  assert.equal(job.stderr.includes('\uFFFD'), false);
  assert.match(job.stderr, /错误/);
  assert.doesNotMatch(job.stderr, /STDERR_SECRET_123456/);

  // Interrupt signals SIGTERM and bumps generation
  const genBefore = store.getInterruptGen('sess-real-1');
  const intRes = store.interrupt('sess-real-1');
  assert.equal(intRes.signaled, true);
  assert.deepEqual(child.signals, ['SIGTERM']);
  assert.equal(store.getInterruptGen('sess-real-1'), genBefore + 1);

  // Stale expectedGen refuses spawn
  await assert.rejects(
    () =>
      store.spawnJob({
        command: 'mock-bin',
        args: [],
        initialSessionId: 'sess-real-1',
        expectedGen: genBefore,
        spawnImpl: () => makeFakeChild(),
      }),
    /Aborted launch/,
  );

  // cancelForReplace escalates SIGTERM -> SIGKILL if child ignores SIGTERM
  child.kill = (sig) => {
    child.signals.push(sig);
    if (sig === 'SIGKILL') {
      child.signalCode = 'SIGKILL';
      setImmediate(() => child.emit('exit', null, 'SIGKILL'));
    }
    return true;
  };
  const replaced = await store.cancelForReplace('sess-real-1');
  assert.equal(replaced.replaced, true);
  assert.ok(child.signals.includes('SIGKILL'));
  assert.equal(job.status, 'cancelled');

  await store.dispose();
});
