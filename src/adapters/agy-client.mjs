import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const CONTROL_CHARS_RE = /[\r\n\x00-\x1f\x7f]/;
const DIRECT_AGENT = new http.Agent({ keepAlive: false });
const SERVICE_METHOD_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const MAX_DAEMON_FILE_BYTES = 256 * 1024;
const OPEN_NOFOLLOW_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isNotFoundRpcError(err) {
  if (!err) return false;
  if (err.rpcCode !== undefined && err.rpcCode !== null && String(err.rpcCode).trim() !== '') {
    return String(err.rpcCode).trim().toLowerCase() === 'not_found';
  }
  if (Number.isInteger(err.httpStatus)) {
    return err.httpStatus === 404;
  }
  const msg = String(err.message || err).trim();
  return /\bHTTP 404\b/i.test(msg) || /^not[_ ]?found$/i.test(msg);
}

export function isTimeoutRpcError(err) {
  if (!err) return false;
  if (err.isTimeout) return true;
  return /\btimed out\b/i.test(String(err.message || err));
}

function readRegularJsonNoFollow(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, OPEN_NOFOLLOW_FLAGS);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_DAEMON_FILE_BYTES) return null;
    const raw = fs.readFileSync(fd, 'utf8');
    return { parsed: JSON.parse(raw), mtimeMs: st.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function resolveSafeDaemonDir(appDataDir) {
  if (!appDataDir || typeof appDataDir !== 'string') return null;
  const daemonDir = path.join(appDataDir, 'daemon');
  try {
    const appReal = fs.realpathSync(appDataDir);
    const st = fs.lstatSync(daemonDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const daemonReal = fs.realpathSync(daemonDir);
    const expected = path.join(appReal, 'daemon');
    if (daemonReal !== expected) return null;
    return daemonReal;
  } catch {
    return null;
  }
}

export function discoverAntigravityDaemons({
  appDataDir,
  filePrefix = 'hub_',
  pidAlive = isPidAlive,
  env = process.env,
  allowEnvFallback = true,
} = {}) {
  const candidates = [];
  const prefixLower = String(filePrefix || 'hub_').toLowerCase();
  const daemonDir = resolveSafeDaemonDir(appDataDir);
  if (daemonDir) {
    let entries = [];
    try {
      entries = fs.readdirSync(daemonDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (!entry.isFile() || entry.isSymbolicLink() || !lower.startsWith(prefixLower) || !lower.endsWith('.json')) {
        continue;
      }
      const rec = readRegularJsonNoFollow(path.join(daemonDir, entry.name));
      if (!rec) continue;
      const { parsed, mtimeMs } = rec;
      const pid = Number(parsed?.pid);
      const port = Number(parsed?.httpPort);
      const csrfToken = typeof parsed?.csrfToken === 'string' ? parsed.csrfToken.trim() : '';
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (!csrfToken || CONTROL_CHARS_RE.test(csrfToken) || !pidAlive(pid)) continue;
      candidates.push({
        hostname: '127.0.0.1',
        port,
        pid,
        csrfToken,
        mtimeMs,
        source: 'daemon-file',
        subclientType: typeof parsed?.subclientType === 'string' ? parsed.subclientType : null,
      });
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.port - a.port);
    if (candidates.length > 0) return candidates;
  }

  if (allowEnvFallback) {
    const rawAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const rawToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    if (rawAddr && rawToken && !CONTROL_CHARS_RE.test(rawToken)) {
      try {
        const u = new URL(rawAddr.includes('://') ? rawAddr : `http://${rawAddr}`);
        const port = Number(u.port);
        if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number.isInteger(port) && port >= 1 && port <= 65535) {
          return [{ hostname: '127.0.0.1', port, pid: null, csrfToken: rawToken, source: 'env', subclientType: null }];
        }
      } catch {
        // ignore invalid env
      }
    }
  }
  return [];
}

export function discoverAntigravityDesktop({ appDataDir, pidAlive = isPidAlive, env = process.env } = {}) {
  return discoverAntigravityDaemons({ appDataDir, filePrefix: 'hub_', pidAlive, env, allowEnvFallback: true })[0] || null;
}

export function discoverAntigravityCliDaemons({ cliDataDir, pidAlive = isPidAlive } = {}) {
  if (!cliDataDir) return [];
  return discoverAntigravityDaemons({
    appDataDir: cliDataDir,
    filePrefix: 'cli_',
    pidAlive,
    env: {},
    allowEnvFallback: false,
  });
}

export function callConversationService(server, method, body = {}, { timeoutMs = 10000 } = {}) {
  if (!server || !server.port || !server.csrfToken) {
    return Promise.reject(new Error('Antigravity Desktop is not running (no live daemon/hub_*.json found). Open Antigravity.app first.'));
  }
  if (!SERVICE_METHOD_RE.test(String(method || ''))) {
    return Promise.reject(new Error(`Invalid ConversationService method: ${method}`));
  }
  const effectiveTimeout = Math.max(50, Number.isFinite(Number(timeoutMs)) ? Math.trunc(Number(timeoutMs)) : 10000);
  const bodyText = JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        const msg = String(err?.message || err).split(server.csrfToken).join('[REDACTED]');
        const outErr = new Error(msg);
        if (err?.httpStatus !== undefined) outErr.httpStatus = err.httpStatus;
        if (err?.rpcCode !== undefined) outErr.rpcCode = err.rpcCode;
        if (err?.isTimeout) outErr.isTimeout = true;
        reject(outErr);
      } else {
        resolve(data);
      }
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.port,
        path: `/product.v1.ConversationService/${method}`,
        method: 'POST',
        agent: DIRECT_AGENT,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': server.csrfToken,
          'Content-Length': Buffer.byteLength(bodyText, 'utf8'),
        },
      },
      (res) => {
        if ((res.statusCode || 0) >= 300 && (res.statusCode || 0) < 400) {
          res.resume();
          finish(new Error(`ConversationService.${method} rejected unexpected redirect (HTTP ${res.statusCode})`));
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', (c) => {
          bytes += c.length;
          if (bytes > 8 * 1024 * 1024) {
            req.destroy(new Error('ConversationService response exceeded 8 MiB'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
            let rpcCode;
            try {
              const parsedErr = JSON.parse(text);
              if (typeof parsedErr?.code === 'string') rpcCode = parsedErr.code;
            } catch {
              // ignore non-JSON error body
            }
            const safeBody = text.split(server.csrfToken).join('[REDACTED]').slice(0, 200);
            const httpErr = new Error(`ConversationService.${method} HTTP ${res.statusCode}: ${safeBody}`);
            httpErr.httpStatus = res.statusCode;
            if (rpcCode) httpErr.rpcCode = rpcCode;
            finish(httpErr);
            return;
          }
          try {
            finish(null, text.trim() ? JSON.parse(text) : {});
          } catch {
            finish(new Error(`ConversationService.${method} returned invalid JSON`));
          }
        });
        res.on('error', (e) => finish(e));
      },
    );
    const timer = setTimeout(() => {
      const timeoutErr = Object.assign(new Error(`ConversationService.${method} timed out (${effectiveTimeout}ms)`), {
        isTimeout: true,
      });
      req.destroy(timeoutErr);
    }, effectiveTimeout);
    timer.unref?.();
    req.on('error', (e) => finish(e));
    req.end(bodyText);
  });
}
