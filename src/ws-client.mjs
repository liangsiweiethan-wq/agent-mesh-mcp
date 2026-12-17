import crypto from 'node:crypto';
import http from 'node:http';
import { isLoopbackWsUrl } from './config.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const DIRECT_AGENT = new http.Agent({ keepAlive: false });

export function computeAcceptKey(secWebSocketKey) {
  return crypto.createHash('sha1').update(`${secWebSocketKey}${WS_GUID}`).digest('base64');
}

export function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf), 'utf8');
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

export function connectLoopbackWebSocket({ wsUrl, sockPath }, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeAcceptKey(key);
    let reqOpts;
    let endpointLabel;

    if (wsUrl) {
      if (!isLoopbackWsUrl(wsUrl)) {
        reject(new Error(`Refused non-loopback WebSocket URL: ${wsUrl}`));
        return;
      }
      const u = new URL(wsUrl);
      const rawHost = u.hostname.replace(/^\[|\]$/g, '');
      const host = rawHost === 'localhost' ? '127.0.0.1' : rawHost;
      const port = Number(u.port || 80);
      endpointLabel = wsUrl;
      reqOpts = {
        host,
        port,
        path: `${u.pathname || '/'}${u.search || ''}`,
        method: 'GET',
        agent: DIRECT_AGENT,
        headers: {
          Host: u.host,
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
        },
      };
    } else if (sockPath) {
      endpointLabel = sockPath;
      reqOpts = {
        socketPath: sockPath,
        path: '/',
        method: 'GET',
        agent: false,
        headers: {
          Host: 'localhost',
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
        },
      };
    } else {
      reject(new Error('WebSocket connect requires wsUrl or sockPath.'));
      return;
    }

    const req = http.request(reqOpts);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error(`WebSocket connect to ${endpointLabel} timed out (${timeoutMs}ms)`));
      }
    }, timeoutMs);
    timer.unref?.();

    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      const accept = String(res.headers['sec-websocket-accept'] || '').trim();
      if (accept !== expectedAccept) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`WebSocket handshake failed: invalid Sec-WebSocket-Accept from ${endpointLabel}`));
        return;
      }

      settled = true;
      clearTimeout(timer);

      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      let fragOpcode = 0;
      let fragChunks = [];
      let fragBytes = 0;
      const messageListeners = new Set();
      const closeListeners = new Set();
      const queuedMessages = [];
      let isClosed = false;

      const emitMessage = (text) => {
        if (messageListeners.size === 0) {
          queuedMessages.push(text);
          return;
        }
        for (const fn of messageListeners) fn(text);
      };

      const emitClose = (err) => {
        if (isClosed) return;
        isClosed = true;
        for (const fn of closeListeners) fn(err);
        closeListeners.clear();
        messageListeners.clear();
      };

      const failProtocol = (message) => {
        const err = new Error(message);
        socket.destroy(err);
        emitClose(err);
      };

      const pumpFrames = () => {
        while (buf.length >= 2 && !isClosed) {
          const b0 = buf[0];
          const b1 = buf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (buf.length < 4) return;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buf.length < 10) return;
            const bigLen = buf.readBigUInt64BE(2);
            if (bigLen > BigInt(MAX_FRAME_BYTES)) {
              failProtocol(`WebSocket frame exceeded ${MAX_FRAME_BYTES} byte cap`);
              return;
            }
            payloadLen = Number(bigLen);
            offset = 10;
          }

          if (payloadLen > MAX_FRAME_BYTES) {
            failProtocol(`WebSocket frame exceeded ${MAX_FRAME_BYTES} byte cap`);
            return;
          }

          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + payloadLen) return;

          let payload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
          if (masked) {
            const maskKey = buf.subarray(offset, offset + 4);
            const unmasked = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i += 1) unmasked[i] = payload[i] ^ maskKey[i & 3];
            payload = unmasked;
          } else {
            payload = Buffer.from(payload);
          }
          buf = buf.subarray(offset + maskLen + payloadLen);

          if (opcode === 0x8) {
            try {
              socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
            } catch {
              // ignore
            }
            emitClose(null);
            return;
          }
          if (opcode === 0x9) {
            socket.write(encodeWsFrame(0xa, payload));
            continue;
          }
          if (opcode === 0xa) continue;

          if (opcode === 0x1 || opcode === 0x2) {
            if (fragOpcode !== 0) {
              failProtocol('Received new data frame before previous fragmented message finished');
              return;
            }
            if (fin) {
              emitMessage(payload.toString('utf8'));
            } else {
              fragOpcode = opcode;
              fragChunks = [payload];
              fragBytes = payload.length;
            }
          } else if (opcode === 0x0) {
            if (fragOpcode === 0) {
              failProtocol('Received unexpected WebSocket continuation frame');
              return;
            }
            fragBytes += payload.length;
            if (fragBytes > MAX_FRAME_BYTES) {
              failProtocol(`Fragmented WebSocket message exceeded ${MAX_FRAME_BYTES} byte cap`);
              return;
            }
            fragChunks.push(payload);
            if (fin) {
              const text = Buffer.concat(fragChunks).toString('utf8');
              fragOpcode = 0;
              fragChunks = [];
              fragBytes = 0;
              emitMessage(text);
            }
          }
        }
      };

      socket.on('data', (chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
        pumpFrames();
      });
      socket.on('error', (err) => emitClose(err));
      socket.on('close', () => emitClose(null));
      if (buf.length) pumpFrames();

      resolve({
        sendText(text) {
          if (!isClosed) socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
        },
        onMessage(fn) {
          messageListeners.add(fn);
          if (queuedMessages.length > 0) {
            const drained = queuedMessages.splice(0, queuedMessages.length);
            for (const text of drained) fn(text);
          }
        },
        onClose(fn) {
          closeListeners.add(fn);
        },
        close() {
          if (!isClosed) {
            try {
              socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
            } catch {
              // ignore
            }
            socket.destroy();
            emitClose(null);
          }
        },
      });
    });

    req.on('response', (res) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        res.resume();
        reject(new Error(`WebSocket upgrade rejected by ${endpointLabel} (HTTP ${res.statusCode})`));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    req.end();
  });
}
