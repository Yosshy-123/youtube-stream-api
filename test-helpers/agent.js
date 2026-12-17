'use strict';
// Shared harness for the agent tests: a raw stub proxy that
// answers CONNECT however the test scripts it.

const net = require('net');

function rawProxy(t, respond) {
  const state = { connections: 0, requests: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    state.connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      while (buffer.includes('\r\n\r\n')) {
        buffer = buffer.slice(buffer.indexOf('\r\n\r\n') + 4);
        state.requests++;
        respond(socket, state.requests);
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        for (const s of sockets) s.destroy();
        server.close();
      });
      resolve({ state, url: `http://127.0.0.1:${server.address().port}` });
    })
  );
}

const connectOnce = (agent) =>
  new Promise((resolve) => agent.createConnection({ host: 'www.youtube.com' }, (e, s) => resolve({ e, s })));

module.exports = { rawProxy, connectOnce };
