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

test('ws-client rejects RFC 6455 protocol violations and delivers immediate head close to late onClose', async () => {
  const badCases = [
    { name: 'masked server frame', frame: Buffer.from([0x81, 0x82, 0x01, 0x02, 0x03, 0x04, 0x69, 0x6b]), match: /masked/i },
    { name: 'non-zero RSV', frame: Buffer.from([0xc1, 0x02, 0x6f, 0x6b]), match: /RSV/i },
    { name: 'reserved opcode', frame: Buffer.from([0x83, 0x00]), match: /reserved.*opcode/i },
    { name: 'fragmented control', frame: Buffer.from([0x09, 0x00]), match: /fragmented.*control/i },
    { name: 'oversized control', frame: Buffer.from([0x89, 126, 0x00, 126, ...Buffer.alloc(126)]), match: /control frame exceeding 125/i },
    { name: 'invalid UTF-8 text', frame: Buffer.from([0x81, 0x02, 0xff, 0xfe]), match: /invalid UTF-8/i },
  ];

  for (const tc of badCases) {
    let srvSock = null;
    const { server, url } = await startMockWsServer((req, socket) => {
      srvSock = socket;
      const accept = computeAcceptKey(req.headers['sec-websocket-key']);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.write(tc.frame);
    });
    try {
      const ws = await connectLoopbackWebSocket({ wsUrl: url }, 2000);
      const err = await new Promise((resolve) => ws.onClose((e) => resolve(e)));
      assert.ok(err instanceof Error, `Expected protocol error for ${tc.name}`);
      assert.match(err.message, tc.match, `Mismatch for ${tc.name}`);
    } finally {
      srvSock?.destroy();
      server.closeAllConnections?.();
      server.close();
    }
  }

  // Immediate close frame bundled in upgrade response head
  let closeSock = null;
  const { server, url } = await startMockWsServer((req, socket) => {
    closeSock = socket;
    const accept = computeAcceptKey(req.headers['sec-websocket-key']);
    const headClose = makeServerFrame(0x8, Buffer.alloc(0), true);
    socket.write(
      Buffer.concat([
        Buffer.from(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
          'utf8',
        ),
        headClose,
      ]),
    );
  });
  try {
    const ws = await connectLoopbackWebSocket({ wsUrl: url }, 2000);
    let closeCalled = false;
    await new Promise((resolve) => {
      ws.onClose(() => {
        closeCalled = true;
        resolve();
      });
    });
    assert.equal(closeCalled, true);
    assert.throws(() => ws.sendText('hi'), /closed WebSocket/i);
  } finally {
    closeSock?.destroy();
    server.closeAllConnections?.();
    server.close();
  }
});
