import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { computeAcceptKey, connectLoopbackWebSocket } from '../src/ws-client.mjs';

function makeServerFrame(opcode, payload, fin = true) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const first = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (buf.length < 126) {
    return Buffer.concat([Buffer.from([first, buf.length]), buf]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = first;
  hdr[1] = 126;
  hdr.writeUInt16BE(buf.length, 2);
  return Buffer.concat([hdr, buf]);
}

function startMockWsServer(onUpgrade) {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.on('upgrade', onUpgrade);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `ws://127.0.0.1:${addr.port}` });
    });
  });
}

test('ws-client refuses non-loopback URLs and invalid Sec-WebSocket-Accept digests', async () => {
  await assert.rejects(
    () => connectLoopbackWebSocket({ wsUrl: 'ws://192.0.2.5:4591' }, 1000),
    /Refused non-loopback/,
  );

  const { server, url } = await startMockWsServer((_req, socket) => {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: invalid-accept-digest\r\n\r\n',
    );
  });

  try {
    await assert.rejects(() => connectLoopbackWebSocket({ wsUrl: url }, 2000), /invalid Sec-WebSocket-Accept/);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('ws-client handles RFC 6455 handshake, fragmented text messages, and ping/pong', async () => {
  let sawPong = false;
  let serverSocket = null;
  const { server, url } = await startMockWsServer((req, socket) => {
    serverSocket = socket;
    const accept = computeAcceptKey(req.headers['sec-websocket-key']);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    socket.on('data', (chunk) => {
      if ((chunk[0] & 0x0f) === 0xa) sawPong = true;
    });

    // Send a ping followed by a 2-fragment JSON text message
    socket.write(makeServerFrame(0x9, 'hb', true));
    socket.write(makeServerFrame(0x1, '{"hello":', false));
    socket.write(makeServerFrame(0x0, '"mesh"}', true));
  });

  try {
    const ws = await connectLoopbackWebSocket({ wsUrl: url }, 2000);
    const received = await new Promise((resolve) => {
      ws.onMessage((text) => resolve(text));
    });
    assert.deepEqual(JSON.parse(received), { hello: 'mesh' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sawPong, true);
    ws.close();
  } finally {
    serverSocket?.destroy();
    server.closeAllConnections?.();
    server.close();
  }
});
