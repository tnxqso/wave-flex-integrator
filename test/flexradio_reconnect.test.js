'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const FlexRadioClient = require('../flexradio_client');
const defaultConfig = require('../defaultConfig');

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 8000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await sleep(10);
  }
}

// Stand-in for the radio's TCP API. Stops answering while `silent` is set.
async function startFakeRadio() {
  const radio = { sessions: [], silent: false };
  const server = net.createServer((socket) => {
    const session = { socket, commands: [], open: true };
    radio.sessions.push(session);
    socket.on('error', () => {});
    socket.on('close', () => (session.open = false));
    let buffer = '';
    socket.on('data', (data) => {
      buffer += data;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const [, seq, command] = line.match(/^C(\d+)\|(.*)$/);
        session.commands.push(command);
        if (!radio.silent) socket.write(`R${seq}|0|\n`);
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  radio.port = server.address().port;
  radio.stop = () => {
    radio.sessions.forEach((s) => s.socket.destroy());
    server.close();
  };
  return radio;
}

function makeClient(port, overrides = {}) {
  const config = JSON.parse(JSON.stringify(defaultConfig));
  Object.assign(config.flexRadio, { enabled: true, host: '127.0.0.1', port }, overrides);
  const client = new FlexRadioClient(config, quietLogger, 'N0CALL');
  client.on('error', () => {});
  return client;
}

const SETUP = ['sub slice all', 'sub client all', 'spot clear', 'sub spot all'];

test('reconnect() replaces the session once and repeats the setup', async () => {
  const radio = await startFakeRadio();
  const client = makeClient(radio.port);
  let disconnects = 0;
  client.on('disconnected', () => disconnects++);
  try {
    client.connect();
    await waitFor(() => client.spotsReady);
    client.reconnect(20);
    client.reconnect(20); // A second resume within the delay
    assert.strictEqual(client.spotsReady, false);
    await waitFor(() => client.spotsReady);

    assert.strictEqual(disconnects, 1);
    assert.strictEqual(radio.sessions.length, 2);
    assert.strictEqual(radio.sessions.filter((s) => s.open).length, 1);
    assert.deepStrictEqual(radio.sessions[1].commands, SETUP);
  } finally {
    await client.disconnect();
    radio.stop();
  }
});

test('three unanswered commands drop the connection and clear the queue', async () => {
  const radio = await startFakeRadio();
  const client = makeClient(radio.port, { commandTimeout: 100 });
  try {
    client.connect();
    await waitFor(() => client.spotsReady);
    radio.silent = true;
    for (let i = 0; i < 6; i++) client.queueCommand(`old ${i}`);
    await waitFor(() => !client.connected);

    assert.deepStrictEqual(radio.sessions[0].commands.slice(4), ['old 0', 'old 1', 'old 2']);
    assert.deepStrictEqual(client.commandQueue, []);
    assert.strictEqual(client.sendingCommands, false);

    radio.silent = false;
    client.reconnect(0); // Skips the ordinary 5 s wait
    await waitFor(() => client.spotsReady);
    assert.deepStrictEqual(radio.sessions[1].commands, SETUP);
  } finally {
    await client.disconnect();
    radio.stop();
  }
});

test('incoming data resets the count of unanswered commands', async () => {
  const radio = await startFakeRadio();
  const client = makeClient(radio.port, { commandTimeout: 100 });
  try {
    client.connect();
    await waitFor(() => client.spotsReady);
    radio.silent = true;
    const chatter = setInterval(() => radio.sessions[0].socket.write('S0|alive\n'), 50);
    for (let i = 0; i < 4; i++) client.queueCommand(`cmd ${i}`);
    await waitFor(() => radio.sessions[0].commands.length === 8);
    await sleep(150);
    clearInterval(chatter);
    assert.strictEqual(client.connected, true);
  } finally {
    await client.disconnect();
    radio.stop();
  }
});

test("a connection lost within the setup delay does not emit 'connected'", async () => {
  const radio = await startFakeRadio();
  const client = makeClient(radio.port);
  let connects = 0;
  client.on('connected', () => connects++);
  try {
    client.connect();
    await waitFor(() => client.connected && radio.sessions.length === 1);
    radio.sessions[0].socket.destroy();
    await waitFor(() => !client.connected);
    await sleep(2200);
    assert.strictEqual(connects, 0);
  } finally {
    await client.disconnect();
    radio.stop();
  }
});

test('disconnect() completes when the connection is reset with a command in flight', async () => {
  const radio = await startFakeRadio();
  const client = makeClient(radio.port, { commandTimeout: 5000 });
  try {
    client.connect();
    await waitFor(() => client.spotsReady);
    radio.silent = true;
    await sleep(250); // Let the queue go idle so the next command is sent at once
    client.queueCommand('in flight');
    await waitFor(() => radio.sessions[0].commands.includes('in flight'));
    const start = Date.now();
    const done = client.disconnect();
    radio.sessions[0].socket.resetAndDestroy();
    await done;
    assert.ok(Date.now() - start < 1000);
    assert.strictEqual(client.reconnectTimer, null);
  } finally {
    radio.stop();
  }
});

test('nothing reconnects before connect() or after disconnect()', async () => {
  const radio = await startFakeRadio();
  const client = makeClient(radio.port);
  try {
    client.reconnect(0);
    await sleep(100);
    assert.strictEqual(radio.sessions.length, 0);

    client.connect();
    await waitFor(() => radio.sessions.length === 1 && client.connected);
    client.reconnect(100);
    await client.disconnect(); // While waiting for the retry
    client.reconnect(0);
    await sleep(300);
    assert.strictEqual(radio.sessions.length, 1);
  } finally {
    await client.disconnect();
    radio.stop();
  }
});
