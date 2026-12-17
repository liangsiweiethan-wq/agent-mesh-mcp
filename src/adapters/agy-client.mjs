import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const CONTROL_CHARS_RE = /[\r\n\x00-\x1f\x7f]/;
const DIRECT_AGENT = new http.Agent({ keepAlive: false });
const SERVICE_METHOD_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function discoverAntigravityDesktop({ appDataDir, pidAlive = isPidAlive, env = process.env } = {}) {
  const daemonDir = path.join(appDataDir, 'daemon');
  if (fs.existsSync(daemonDir)) {
    const candidates = [];
    for (const entry of fs.readdirSync(daemonDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/^hub_.*\.json$/i.test(entry.name)) continue;
      const file = path.join(daemonDir, entry.name);
      try {
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const pid = Number(parsed?.pid);
        const port = Number(parsed?.httpPort);
        const csrfToken = typeof parsed?.csrfToken === 'string' ? parsed.csrfToken.trim() : '';
        if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
        if (!csrfToken || CONTROL_CHARS_RE.test(csrfToken) || !pidAlive(pid)) continue;
        candidates.push({ hostname: '127.0.0.1', port, pid, csrfToken, mtimeMs: st.mtimeMs, source: 'daemon-file' });
      } catch {
        // skip unreadable hub file
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.port - a.port);
    if (candidates.length > 0) return candidates[0];
  }

  const rawAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const rawToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (rawAddr && rawToken && !CONTROL_CHARS_RE.test(rawToken)) {
    try {
      const u = new URL(rawAddr.includes('://') ? rawAddr : `http://${rawAddr}`);
      const port = Number(u.port);
      if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number.isInteger(port) && port >= 1 && port <= 65535) {
        return { hostname: '127.0.0.1', port, pid: null, csrfToken: rawToken, source: 'env' };
      }
    } catch {
      // ignore invalid env
    }
  }
  return null;
}

export function callConversationService(server, method, body = {}, { timeoutMs = 10000 } = {}) {
  if (!server || !server.port || !server.csrfToken) {
    return Promise.reject(new Error('Antigravity Desktop is not running (no live daemon/hub_*.json found). Open Antigravity.app first.'));
  }
  if (!SERVICE_METHOD_RE.test(String(method || ''))) {
    return Promise.reject(new Error(`Invalid ConversationService method: ${method}`));
  }
  const bodyText = JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        const msg = String(err?.message || err).split(server.csrfToken).join('[REDACTED]');
        reject(new Error(msg));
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
            const safeBody = text.split(server.csrfToken).join('[REDACTED]').slice(0, 200);
            finish(new Error(`ConversationService.${method} HTTP ${res.statusCode}: ${safeBody}`));
            return;
          }
          try {
            finish(null, text.trim() ? JSON.parse(text) : {});
          } catch (e) {
            finish(new Error(`ConversationService.${method} invalid JSON: ${e.message}`));
          }
        });
        res.on('error', (e) => finish(e));
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`ConversationService.${method} timed out (${timeoutMs}ms)`));
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (e) => finish(e));
    req.end(bodyText);
  });
}
