'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const FlexRadioClient = require('../flexradio_client');
const Spot = require('../spot');
const defaultConfig = require('../defaultConfig');

function quietLogger() {
  const lines = [];
  const log = (level) => (msg) => lines.push({ level, msg });
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}

function makeConfig(overrides = {}) {
  const config = JSON.parse(JSON.stringify(defaultConfig));
  Object.assign(config.flexRadio, overrides);
  return config;
}

// Minimal stand-in for the radio's TCP API: answers every command with
// success and gives each 'spot add' an increasing spot index.
async function startFakeRadio() {
  const received = [];
  let nextSpotIndex = 100;
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (data) => {
      buffer += data.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const match = line.match(/^C(\d+)\|(.*)$/);
        if (!match) continue;
        const [, seq, command] = match;
        received.push(command);
        const payload = command.startsWith('spot add') ? `0|${nextSpotIndex++}` : '0|';
        socket.write(`R${seq}|${payload}\n`);
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, received, port: server.address().port };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function sampleSpot() {
  return {
    id: 'K1ABC-20m-CW',
    spotted: 'K1ABC',
    spotter: 'SM0XYZ',
    frequency: 14025.0,
    mode: 'CW',
    timestamp: Math.floor(Date.now() / 1000),
    message: '',
    wavelog_augmented_data: {},
  };
}

test('spots wait for spot clear after connect, and stale lookup entries are dropped', async () => {
  const radio = await startFakeRadio();
  const client = new FlexRadioClient(
    makeConfig({ host: '127.0.0.1', port: radio.port }),
    quietLogger(),
    'SM0ABC'
  );

  // Entries left over from an earlier session that the radio no longer knows
  const stale = new Spot(7);
  stale.spotID = 'OLD1-40m-CW';
  stale.callsign = 'OLD1';
  client.flexSpotsByID.set(7, stale);
  client.flexSpotsBySpotID.set(stale.spotID, stale);

  try {
    client.connect();
    await waitFor(() => client.connected);

    // Inside the 2 s window before 'spot clear': must not reach the radio
    client.sendSpot(sampleSpot());
    assert.strictEqual(client.spotsReady, false);

    await waitFor(() => client.spotsReady);
    assert.ok(!radio.received.some((c) => c.startsWith('spot add')), radio.received.join(', '));
    assert.deepStrictEqual(
      radio.received.filter((c) => c === 'spot clear' || c === 'sub spot all'),
      ['spot clear', 'sub spot all']
    );
    assert.strictEqual(client.flexSpotsByID.size, 0);
    assert.strictEqual(client.flexSpotsBySpotID.size, 0);

    // After the gate opens, spots go through and are tracked
    client.sendSpot(sampleSpot());
    await waitFor(() => client.flexSpotsBySpotID.has('K1ABC-20m-CW'));
    assert.strictEqual(radio.received.filter((c) => c.startsWith('spot add')).length, 1);
    assert.strictEqual(client.flexSpotsBySpotID.get('K1ABC-20m-CW').index, 100);
  } finally {
    await client.disconnect();
    radio.server.close();
  }
});

test('a command whose write fails calls back once, even after its timeout would have fired', async () => {
  const client = new FlexRadioClient(makeConfig({ commandTimeout: 50 }), quietLogger(), 'SM0ABC');
  clearInterval(client.cleanupTimer);
  client.connected = true;
  client.flexClient = {
    write: (_data, cb) => setImmediate(() => cb(new Error('EPIPE'))),
  };

  const responses = [];
  client.sendCommand('info', (r) => responses.push(r));
  await new Promise((r) => setTimeout(r, 150));

  assert.deepStrictEqual(responses, ['Error sending command: EPIPE']);
  assert.deepStrictEqual(Object.keys(client.flexPendingCommands), []);
});

test('a reply whose callback throws is not called again by the timeout', async () => {
  const client = new FlexRadioClient(makeConfig({ commandTimeout: 50 }), quietLogger(), 'SM0ABC');
  clearInterval(client.cleanupTimer);
  client.connected = true;
  client.flexClient = { write: () => {} };

  let calls = 0;
  client.sendCommand('info', () => {
    calls++;
    throw new Error('boom');
  });
  const seqNum = client.flexSequenceNumber - 1;
  assert.throws(() => client.handleReply({ seqNum, response: '0|' }), /boom/);
  await new Promise((r) => setTimeout(r, 150));

  assert.strictEqual(calls, 1);
});
