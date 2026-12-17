import crypto from 'node:crypto';
import http from 'node:http';
import { isLoopbackWsUrl } from './config.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const DIRECT_AGENT = new http.Agent({ keepAlive: false });
const VALID_OPCODES = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xa]);
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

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

function isValidCloseCode(code) {
  if (code < 1000 || code >= 5000) return false;
  if (code === 1004 || code === 1005 || code === 1006 || code === 1015) return false;
  if (code >= 1016 && code < 3000) return false;
  return true;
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
      let closeError = null;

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
        closeError = err || null;
        for (const fn of closeListeners) fn(closeError);
        closeListeners.clear();
        messageListeners.clear();
      };

      const failProtocol = (message) => {
        const err = new Error(message);
        try {
          socket.end(encodeWsFrame(0x8, Buffer.from([0x03, 0xea])));
        } catch {
          // ignore
        }
        socket.destroy(err);
        emitClose(err);
      };

      const pumpFrames = () => {
        while (buf.length >= 2 && !isClosed) {
          const b0 = buf[0];
          const b1 = buf[1];
          const fin = (b0 & 0x80) !== 0;
          const rsv = b0 & 0x70;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;

          if (rsv !== 0) {
            failProtocol('Received WebSocket frame with non-zero RSV bits');
            return;
          }
          if (!VALID_OPCODES.has(opcode)) {
            failProtocol(`Received reserved WebSocket opcode 0x${opcode.toString(16)}`);
            return;
          }
          if (masked) {
            failProtocol('Received masked WebSocket frame from server (RFC 6455 violation)');
            return;
          }

          const isControl = (opcode & 0x8) !== 0;
          if (isControl && !fin) {
            failProtocol('Received fragmented WebSocket control frame');
            return;
          }
          if (isControl && payloadLen > 125) {
            failProtocol('Received WebSocket control frame exceeding 125 bytes');
            return;
          }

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
          if (buf.length < offset + payloadLen) return;

          const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
          buf = buf.subarray(offset + payloadLen);

          if (opcode === 0x8) {
            if (payload.length === 1) {
              failProtocol('Received WebSocket close frame with invalid 1-byte payload');
              return;
            }
            if (payload.length >= 2) {
              const code = payload.readUInt16BE(0);
              if (!isValidCloseCode(code)) {
                failProtocol(`Received WebSocket close frame with invalid status code ${code}`);
                return;
              }
              if (payload.length > 2) {
                try {
                  UTF8_FATAL.decode(payload.subarray(2));
                } catch {
                  failProtocol('Received WebSocket close frame with invalid UTF-8 reason');
                  return;
                }
              }
            }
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
              try {
                emitMessage(opcode === 0x1 ? UTF8_FATAL.decode(payload) : payload.toString('utf8'));
              } catch {
                failProtocol('Received WebSocket text frame with invalid UTF-8');
                return;
              }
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
              const combined = Buffer.concat(fragChunks);
              const origOpcode = fragOpcode;
              fragOpcode = 0;
              fragChunks = [];
              fragBytes = 0;
              try {
                emitMessage(origOpcode === 0x1 ? UTF8_FATAL.decode(combined) : combined.toString('utf8'));
              } catch {
                failProtocol('Received fragmented WebSocket text message with invalid UTF-8');
                return;
              }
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
          if (isClosed) throw new Error('Cannot send on closed WebSocket connection.');
          socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
        },
        onMessage(fn) {
          if (!isClosed) messageListeners.add(fn);
          if (queuedMessages.length > 0) {
            const drained = queuedMessages.splice(0, queuedMessages.length);
            for (const text of drained) fn(text);
          }
        },
        onClose(fn) {
          if (isClosed) {
            queueMicrotask(() => fn(closeError));
            return;
          }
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
