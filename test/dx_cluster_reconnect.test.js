'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const DXClusterClient = require('../dx_cluster_client');

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await sleep(10);
  }
}

// Minimal cluster node: prompts for a callsign and welcomes the user
async function startFakeCluster({ banner = 'login: ' } = {}) {
  const sessions = [];
  const server = net.createServer((socket) => {
    const session = { socket, lines: [], open: true };
    sessions.push(session);
    socket.on('error', () => {});
    socket.on('close', () => (session.open = false));
    let buffer = '';
    socket.on('data', (data) => {
      buffer += data;
      const lines = buffer.split('\r\n');
      buffer = lines.pop();
      for (const line of lines) {
        session.lines.push(line);
        if (session.lines.length === 1) socket.write('Welcome to the test node\r\n');
      }
    });
    socket.write(banner);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    sessions,
    port: server.address().port,
    openSessions: () => sessions.filter((s) => s.open).length,
    stop: () => {
      sessions.forEach((s) => s.socket.destroy());
      server.close();
    },
  };
}

function makeClient(primary, backup, overrides = {}) {
  const client = new DXClusterClient(
    {
      dxCluster: {
        callsign: 'N0CALL',
        host: '127.0.0.1',
        port: primary.port,
        backupHost: backup && '127.0.0.1',
        backupPort: backup && backup.port,
        reconnect: { maxDelay: 50 },
        commandsAfterLogin: ['SET/A', 'SET/B', 'SET/C'],
        ...overrides,
      },
    },
    quietLogger
  );
  return client;
}

test('keepalive is enabled on the cluster connection', async (t) => {
  const node = await startFakeCluster();
  const client = makeClient(node);
  const spy = t.mock.method(net.Socket.prototype, 'setKeepAlive');
  try {
    await client.connect();
    assert.deepStrictEqual(spy.mock.calls[0].arguments, [true, 60000]);
  } finally {
    client.close();
    node.stop();
  }
});

test('reconnect() leaves exactly one session, on the primary, and spots still arrive', async () => {
  const primary = await startFakeCluster();
  const backup = await startFakeCluster();
  const client = makeClient(primary, backup);
  const spots = [];
  let closes = 0;
  client.on('spot', (s) => spots.push(s.spotted));
  client.on('close', () => closes++);
  try {
    await client.connect();
    client.reconnect(20);
    client.reconnect(20); // A second resume within the delay
    await waitFor(() => primary.sessions.length === 2 && client.status.logged_in);
    await sleep(1200); // Longer than the 1 s failover delay

    assert.strictEqual(primary.sessions.length, 2);
    assert.strictEqual(primary.openSessions(), 1);
    assert.strictEqual(backup.sessions.length, 0);
    assert.strictEqual(client.status.logged_in, true);
    assert.strictEqual(closes, 1);

    primary.sessions[1].socket.write('DX de SM0XYZ:    14025.0  K1ABC        CQ            1200Z\r\n');
    await waitFor(() => spots.length === 1);
    assert.deepStrictEqual(spots, ['K1ABC']);
  } finally {
    client.close();
    primary.stop();
    backup.stop();
  }
});

test('reconnect() during a connection attempt gives one session', async () => {
  const primary = await startFakeCluster();
  const client = makeClient(primary);
  try {
    client.connect().catch(() => {});
    client.reconnect(20);
    await waitFor(() => client.status.logged_in);
    await sleep(200);
    assert.strictEqual(primary.openSessions(), 1);
  } finally {
    client.close();
    primary.stop();
  }
});

test('a dropped primary fails over to the backup', async () => {
  const primary = await startFakeCluster();
  const backup = await startFakeCluster();
  const client = makeClient(primary, backup);
  try {
    await client.connect();
    primary.sessions[0].socket.destroy();
    await waitFor(() => client.usingBackup && client.status.logged_in);
    assert.strictEqual(backup.openSessions(), 1);
  } finally {
    client.close();
    primary.stop();
    backup.stop();
  }
});

test('after reconnect() the primary gets a second try before the backup', async () => {
  const primary = await startFakeCluster();
  const backup = await startFakeCluster();
  const client = makeClient(primary, backup);
  try {
    await client.connect();
    client.primaryPort = 1; // Nothing listens here: the network is not up yet
    client.reconnect(0);
    await waitFor(() => client.reconnectTimer && !client.retryPrimary);
    assert.strictEqual(client.usingBackup, false);
    client.currentPort = primary.port;
    await waitFor(() => client.status.logged_in, 7000);
    assert.strictEqual(client.usingBackup, false);
    assert.strictEqual(backup.sessions.length, 0);

    // The extra try is spent, so an ordinary drop goes to the backup
    primary.sessions[1].socket.destroy();
    await waitFor(() => client.usingBackup && client.status.logged_in);
  } finally {
    client.close();
    primary.stop();
    backup.stop();
  }
});

test('data arriving after close() is ignored', async () => {
  const node = await startFakeCluster();
  const client = makeClient(node);
  let events = 0;
  try {
    await client.connect();
    client.on('loggedin', () => events++);
    client.on('spot', () => events++);
    client.close();
    node.sessions[0].socket.write('DX de SM0XYZ:    14025.0  K1ABC        CQ            1200Z\r\n');
    await sleep(100);
    assert.strictEqual(events, 0);
  } finally {
    node.stop();
  }
});

test('close() during the failover delay stops all further attempts', async () => {
  const primary = await startFakeCluster();
  const backup = await startFakeCluster();
  const client = makeClient(primary, backup);
  try {
    await client.connect();
    primary.sessions[0].socket.destroy();
    await waitFor(() => client.reconnectTimer);
    client.close();
    client.reconnect(0);
    await client.connect();
    await sleep(1200);
    assert.strictEqual(backup.sessions.length, 0);
    assert.strictEqual(primary.sessions.length, 1);
  } finally {
    client.close();
    primary.stop();
    backup.stop();
  }
});

test('a connection attempt that hangs is given up', async (t) => {
  const node = await startFakeCluster();
  const client = makeClient(node, null, { connectTimeout: 50 });
  // A socket that never connects, like one towards an unreachable host
  t.mock.method(net, 'createConnection', () => new net.Socket(), { times: 1 });
  try {
    await assert.rejects(client.connect(), /closed before login/);
    await waitFor(() => client.status.logged_in); // The retry succeeds
  } finally {
    client.close();
    node.stop();
  }
});

test('neither a stale buffer nor the banner counts as a successful login', async () => {
  const node = await startFakeCluster({ banner: 'Welcome, this is de N0NODE\r\n' });
  const client = makeClient(node);
  let logins = 0;
  client.on('loggedin', () => logins++);
  client.buffer = 'DX de SM0';
  try {
    const connecting = client.connect();
    await sleep(150);
    assert.strictEqual(logins, 0);
    node.sessions[0].socket.write('login: ');
    await connecting;
    assert.strictEqual(logins, 1);
    assert.deepStrictEqual(node.sessions[0].lines, ['N0CALL']);
  } finally {
    client.close();
    node.stop();
  }
});

test('commands after login stop when the session is replaced', async () => {
  const node = await startFakeCluster();
  const client = makeClient(node);
  try {
    await client.connect();
    const sending = client.sendCommandsAfterLogin();
    client.reconnect(20);
    assert.strictEqual(await sending, false);
    await waitFor(() => client.status.logged_in);
    assert.deepStrictEqual(node.sessions[1].lines, ['N0CALL']);

    assert.strictEqual(await client.sendCommandsAfterLogin(), true);
    await waitFor(() => node.sessions[1].lines.length === 4);
    assert.deepStrictEqual(node.sessions[1].lines.slice(1), ['SET/A', 'SET/B', 'SET/C']);
  } finally {
    client.close();
    node.stop();
  }
});
