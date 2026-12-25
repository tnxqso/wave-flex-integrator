'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const AugmentedSpotCache = require('../augmented_spot_cache');
const FlexRadioClient = require('../flexradio_client');
const WavelogClient = require('../wavelog_client');
const DXClusterClient = require('../dx_cluster_client');
const QRZClient = require('../qrz_client');
const utils = require('../utils');
const defaultConfig = require('../defaultConfig');

const API_KEY = 'test-key-that-must-not-be-logged';

function quietLogger() {
  const lines = [];
  const log = (level) => (...args) => lines.push({ level, msg: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') });
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}

const workedReply = {
  callsign: 'SM0ABC',
  dxcc: 'SWEDEN',
  dxcc_id: '284',
  dxcc_confirmed: true,
  dxcc_confirmed_on_band: false,
  dxcc_confirmed_on_band_mode: false,
  call_worked: true,
  lotw_member: false,
};

// Stand-in for Wavelog. 'reply' is a { status, body } object or a function of the request body.
async function setup(t, reply, stationIds = [1]) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ url: req.url, body });
      const { status = 200, body: replyBody } = typeof reply === 'function' ? reply(req, body) : reply;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(replyBody));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const config = JSON.parse(JSON.stringify(defaultConfig));
  config.wavelogAPI.URL = `http://127.0.0.1:${server.address().port}/index.php`;
  config.wavelogAPI.apiKey = API_KEY;
  config.wavelogAPI.station_location_ids = stationIds;
  const logger = quietLogger();
  return { requests, config, logger, cache: new AugmentedSpotCache(500, logger, config, null) };
}

const makeSpot = (overrides = {}) => ({ spotted: 'SM0ABC', spotter: 'SM0XYZ-#', frequency: 14025, message: 'CW', ...overrides });

test('omits station_ids when none are configured', async (t) => {
  const { cache, requests } = await setup(t, { body: workedReply }, []);
  await cache.processSpot(makeSpot());
  assert.ok(!('station_ids' in requests[0].body));
});

test('sends station_ids when configured', async (t) => {
  const { cache, requests } = await setup(t, { body: workedReply }, [1, 3]);
  await cache.processSpot(makeSpot());
  assert.deepStrictEqual(requests[0].body.station_ids, [1, 3]);
});

test('a failure reported with HTTP 200 gives no data and is retried after a minute', async (t) => {
  const { cache, requests } = await setup(t, { body: { status: 'failed', reason: 'no station_profiles' } });
  const spot = await cache.processSpot(makeSpot());
  assert.strictEqual(spot.wavelog_augmented_data, null);
  assert.deepStrictEqual(cache.getAllEnrichedData(), []);

  await cache.processSpot(makeSpot());
  assert.strictEqual(requests.length, 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 1000 });
  await cache.processSpot(makeSpot());
  assert.strictEqual(requests.length, 2);
});

test('keeps an explicit DXCC status from Wavelog', async (t) => {
  const { cache } = await setup(t, { body: workedReply });
  const { wavelog_augmented_data: data } = await cache.processSpot(makeSpot());
  assert.strictEqual(data.dxcc_confirmed, true);
  assert.strictEqual(data.dxcc_confirmed_on_band, false);
  assert.strictEqual(data.dxcc_confirmed_on_band_mode, false);
});

test('an unresolved DXCC is not shown as needed on the panadapter', async (t) => {
  const { cache, config, logger } = await setup(t, {
    body: { ...workedReply, dxcc_id: 0, dxcc_confirmed: false },
  });
  const spot = await cache.processSpot(makeSpot());
  assert.strictEqual(spot.wavelog_augmented_data.dxcc_confirmed, null);

  const client = new FlexRadioClient(config, logger, 'SM0XYZ');
  t.after(() => clearInterval(client.cleanupTimer)); // Would keep the test process alive
  const commands = [];
  client.connected = true;
  client.spotsReady = true;
  client.queueCommand = (command) => commands.push(command);
  client.sendSpot(spot);
  assert.strictEqual(commands.length, 1);
  assert.ok(!commands[0].includes('DXCC'));
});

test('DXCC on band is unknown outside the known bands', async (t) => {
  const { cache } = await setup(t, { body: workedReply });
  const spot = await cache.processSpot(makeSpot({ frequency: 144050 }));
  assert.strictEqual(spot.band, 'Unknown');
  assert.strictEqual(spot.wavelog_augmented_data.dxcc_confirmed, true);
  assert.strictEqual(spot.wavelog_augmented_data.dxcc_confirmed_on_band, null);
});

test('60m spots are looked up as 60m and default to USB', async (t) => {
  const { cache, requests } = await setup(t, { body: workedReply });
  const spot = await cache.processSpot(makeSpot({ frequency: 5371.5, message: '' }));
  assert.strictEqual(spot.band, '60m');
  assert.strictEqual(spot.mode, 'USB');
  assert.strictEqual(requests[0].body.band, '60m');
});

test('60m covers the channels from 5250 kHz', async (t) => {
  const { cache } = await setup(t, { body: workedReply });
  for (const [khz, band] of [[5249, 'Unknown'], [5258.5, '60m'], [5320, '60m'], [5406.5, '60m']]) {
    assert.strictEqual(cache.qrgToBand(khz * 1000), band, `${khz} kHz`);
  }
});

test('uses the right mode for the Wavelog lookup and for the radio', async (t) => {
  const { cache, requests } = await setup(t, { body: workedReply });
  // frequency, comment, mode sent to Wavelog, mode sent to the radio
  const cases = [
    [14025, '', 'CW', 'CW'],
    [14250, '', 'SSB', 'USB'],
    [7150, 'tnx qso', 'SSB', 'LSB'],
    [7150, 'FT8 -10 dB', 'FT8', 'DIGU'],
    [7074, '', 'FT8', 'DIGU'],
    [7074, 'SSB', 'SSB', 'LSB'],
    [7074, 'CW', 'CW', 'CW'],
    [5357, '', 'FT8', 'DIGU'],
    [24915.5, '', 'FT8', 'DIGU'],
    [24911.5, 'FT8', 'FT8', 'DIGU'],
    [14033, 'FT8 QSO before, tnx', 'FT8', 'CW'],
    [7150, 'FT8', 'FT8', 'DIGU'],
    [7150, 'nice sig, not FT8!', 'FT8', 'LSB'],
    [7185, 'real radio no digi', undefined, 'LSB'],
    [14195, 'TNX FT8 QSO', 'FT8', 'USB'],
    [14195, 'FT8 is dead, phone lives', 'FT8', 'USB'],
    [50314.2, '', 'FT8', 'DIGU'],
    [14085, 'RTTY', 'RTTY', 'DIGU'],
    [14080, 'FT4', undefined, 'DIGU'],
    [14095, '', undefined, 'DIGU'],
    [14027, 'tnx FT8 now CW', 'CW', 'CW'],
    [14033, 'Good AM, 73 FM F5ABC', 'CW', 'CW'],
    [14205, 'Good AM from NA', 'SSB', 'USB'],
    [14205, 'FT8 or SSB', undefined, 'USB'],
    [7056.5, '', undefined, 'LSB'],
    [3567.5, '', undefined, 'CW'],
    [7040, 'BPSK31', undefined, 'CW'],
    [21141, '', undefined, 'USB'],
    [14230, 'SSTV', undefined, 'USB'],
    [14020, 'CW 23 dB 25 WPM CQ', 'CW', 'CW'],
    [3573.8, 'FT8 -12 dB', 'FT8', 'DIGU'],
  ];
  for (const [i, [frequency, message, wavelogMode, radioMode]] of cases.entries()) {
    const spot = await cache.processSpot(makeSpot({ spotted: `SM${i}ABC`, frequency, message }));
    assert.strictEqual(requests[i].body.mode, wavelogMode, `${frequency} ${message}`);
    assert.strictEqual(spot.mode, radioMode, `${frequency} ${message}`);
    assert.strictEqual(spot.wavelog_augmented_data.dxcc_confirmed_on_band_mode, wavelogMode ? false : null);
  }
});

test('the slot of a slice follows its frequency and mode', async (t) => {
  const { cache } = await setup(t, { body: workedReply });
  const cases = [
    [7.15, 'LSB', '40m', 'SSB'],
    [24.912, 'CW', '12m', 'CW'],
    [14.074, 'DIGU', '20m', 'FT8'],
    [7.0745, 'LSB', '40m', 'SSB'],
    [14.08, 'DIGU', '20m', null],
    [14.085, 'RTTY', '20m', 'RTTY'],
    [29.6, 'FM', '10m', 'FM'],
    [144.3, 'USB', null, 'SSB'],
  ];
  for (const [frequency, mode, band, wavelogMode] of cases) {
    assert.deepStrictEqual(cache.slotFromSlice({ frequency, mode }), { band, mode: wavelogMode }, `${frequency} ${mode}`);
  }
  assert.deepStrictEqual(cache.slotFromSlice(null), { band: null, mode: null });
  assert.deepStrictEqual(cache.slotFromSlice({ frequency: 0, mode: 'USB' }), { band: null, mode: null });
});

test('a callsign lookup gives slot status only when band and mode are known', async (t) => {
  const { config, logger, requests } = await setup(t, { body: workedReply });
  const client = new WavelogClient(config, logger, null);
  const known = await client.lookupCallsign('SM0ABC', '40m', 'CW');
  assert.strictEqual(requests[0].body.band, '40m');
  assert.strictEqual(requests[0].body.mode, 'CW');
  assert.strictEqual(known.dxcc_confirmed_on_band_mode, false);

  const unknown = await client.lookupCallsign('SM0ABC', '40m', null);
  assert.ok(!('mode' in requests[1].body));
  assert.strictEqual(unknown.dxcc_confirmed_on_band_mode, undefined);
  assert.strictEqual(unknown.dxcc_confirmed, true);
});

test('a clicked spot carries its own band and mode', async (t) => {
  const { cache, config, logger } = await setup(t, { body: workedReply });
  const opened = t.mock.method(utils, 'openLogQSO', () => {}); // Would open a browser
  const client = new FlexRadioClient(config, logger, 'SM0XYZ');
  t.after(() => clearInterval(client.cleanupTimer));
  client.connected = true;
  client.spotsReady = true;
  client.queueCommand = (command, callback) => callback('0|100');
  client.sendSpot(await cache.processSpot(makeSpot({ frequency: 7074, message: '' })));
  client.handleSpotStatus({ index: 100, statusMessage: 'spot 100 callsign=SM0ABC mode=DIGU' });

  const events = [];
  client.on('externalSpotTriggered', (...args) => events.push(args));
  client.handleSpotTriggered({ index: 100 });
  assert.deepStrictEqual(events, [['SM0ABC', { band: '40m', mode: 'FT8' }]]);
  assert.strictEqual(opened.mock.callCount(), 1);

  client.handleSpotStatus({ index: 200, statusMessage: 'spot 200 callsign=SM0DEF mode=CW' }); // From another program
  client.handleSpotTriggered({ index: 200 });
  assert.deepStrictEqual(events[1], ['SM0DEF', { band: null, mode: null }]);
});

test('the slot status given by Wavelog survives the background image lookup', async () => {
  // qso_assistant.js needs Electron, so only the function is run
  const source = fs.readFileSync(path.join(__dirname, '../qso_assistant.js'), 'utf8').replace(/\r\n/g, '\n');
  const fn = source.match(/^async function performLookup\([\s\S]*?^}/m)[0];
  const shown = [];
  const context = {
    console,
    updateUI: (data) => shown.push(data.dxcc_confirmed_on_band_mode),
    ipcRenderer: { invoke: async (channel) => (channel === 'lookup-callsign' ? { dxcc_confirmed_on_band_mode: false } : true) },
  };
  await vm.runInNewContext(`${fn}\nperformLookup('SM0ABC', undefined, true);`, context);
  await vm.runInNewContext(`${fn}\nperformLookup('SM0ABC');`, context);
  assert.deepStrictEqual(shown, [true, false]);
});

test('QSY with SSB selects USB on 60m and LSB on the other low bands', async (t) => {
  const { config, logger } = await setup(t, { body: workedReply });
  const client = new FlexRadioClient(config, logger, 'SM0XYZ');
  t.after(() => { clearInterval(client.cleanupTimer); clearTimeout(client.qsyTimer); });
  client.isConnected = () => true;
  client.queueCommand = () => {};
  client.activeTXSlices = [{ index: 0, frequency: 14.2, mode: 'CW' }];
  for (const [hz, mode] of [[5357000, 'USB'], [7150000, 'LSB'], [14250000, 'USB']]) {
    client.setSliceFrequency(hz, 'SSB');
    assert.strictEqual(client.pendingQsy.mode, mode, `${hz} Hz`);
  }
});

test('FT8 and SSB spots of the same call and band are looked up separately', async (t) => {
  const { cache, requests } = await setup(t, { body: workedReply });
  await cache.processSpot(makeSpot({ frequency: 7074, message: '' }));
  await cache.processSpot(makeSpot({ frequency: 7150, message: '' }));
  assert.deepStrictEqual(requests.map((r) => r.body.mode), ['FT8', 'SSB']);
});

test('a logged QSO invalidates that callsign only', async (t) => {
  const { cache, requests } = await setup(t, { body: workedReply });
  await cache.processSpot(makeSpot());
  await cache.processSpot(makeSpot({ frequency: 7025 }));
  await cache.processSpot(makeSpot({ spotted: 'SM0ABCD' }));
  await cache.processSpot(makeSpot());
  assert.strictEqual(requests.length, 3);

  cache.invalidateCallsign('sm0abc');
  assert.deepStrictEqual([...cache.cache.keys()], ['SM0ABCD-20m-CW']);
  cache.invalidateCallsign(null); // ADIF without a call field
  await cache.processSpot(makeSpot());
  assert.strictEqual(requests.length, 4);
});

test('a lookup in flight when a QSO is logged is not cached', async (t) => {
  let cache;
  const env = await setup(t, () => {
    if (env.requests.length === 1) cache.invalidateCallsign('SM0ABC');
    return { body: workedReply };
  });
  cache = env.cache;
  await cache.processSpot(makeSpot());
  assert.strictEqual(cache.cache.size, 0);
  await cache.processSpot(makeSpot());
  assert.strictEqual(cache.cache.size, 1);
});

test('cached lookups expire after 30 minutes', async (t) => {
  const { cache, requests } = await setup(t, { body: workedReply });
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  await cache.processSpot(makeSpot());
  t.mock.timers.tick(29 * 60 * 1000);
  await cache.processSpot(makeSpot());
  assert.strictEqual(requests.length, 1);
  t.mock.timers.tick(2 * 60 * 1000);
  await cache.processSpot(makeSpot());
  assert.strictEqual(requests.length, 2);
});

test('the API key is not logged when a spot lookup gets an HTTP error', async (t) => {
  const { cache, logger, requests } = await setup(t, { status: 500, body: {} });
  await cache.processSpot(makeSpot());
  assert.strictEqual(requests[0].body.key, API_KEY); // Still sent to Wavelog
  assert.ok(logger.lines.some((l) => l.msg.includes('[REDACTED]')));
  assert.ok(!logger.lines.some((l) => l.msg.includes(API_KEY)));
});

test('the API key is not logged when a QSO is uploaded', async (t) => {
  const { config, logger, requests } = await setup(t, (req) => (req.url.includes('station_info')
    ? { body: [{ station_active: '1', station_id: '1', station_callsign: 'SM0XYZ', station_gridsquare: 'JO89', station_profile_name: 'Home' }] }
    : { body: { status: 'created', adif_errors: 0 } }));
  const client = new WavelogClient(config, logger, null);
  await client.sendAdifToWavelog('<call:6>SM0ABC <band:3>20m <mode:3>FT8 <qso_date:8>20260101 <time_on:6>120000 <eor>');
  const upload = requests.find((r) => r.url.endsWith('/api/qso'));
  assert.ok(upload, `no upload was made: ${JSON.stringify(logger.lines)}`);
  assert.strictEqual(upload.body.key, API_KEY);
  assert.ok(logger.lines.some((l) => l.msg.includes('[REDACTED]')));
  assert.ok(!logger.lines.some((l) => l.msg.includes(API_KEY)));
});

test('a callsign lookup that fails with HTTP 200 returns null', async (t) => {
  const { config, logger } = await setup(t, { body: { status: 'failed', reason: 'no station_profiles' } });
  assert.strictEqual(await new WavelogClient(config, logger, null).lookupCallsign('SM0ABC'), null);
});

test('a callsign lookup keeps DXCC status only for a resolved entity', async (t) => {
  let dxccId = 0;
  const { config, logger } = await setup(t, () => ({ body: { ...workedReply, dxcc_id: dxccId, dxcc_confirmed: false } }));
  const client = new WavelogClient(config, logger, null);
  const unresolved = await client.lookupCallsign('SM0ABC/MM');
  assert.strictEqual(unresolved.dxcc_confirmed, undefined);
  assert.strictEqual(unresolved.dxcc_confirmed_on_band_mode, undefined);
  assert.strictEqual(unresolved.callsign, 'SM0ABC');
  dxccId = '284';
  assert.strictEqual((await client.lookupCallsign('SM0ABC')).dxcc_confirmed, false);
});

test('cluster commands are sent but not logged', async () => {
  const logger = quietLogger();
  const client = new DXClusterClient(
    { dxCluster: { ...defaultConfig.dxCluster, commandsAfterLogin: ['cluster-secret', 'fail-secret'] } },
    logger
  );
  const sent = [];
  client.socket = {};
  client.status.logged_in = true;
  client.write = (command) => {
    if (command === 'fail-secret') throw new Error('write failed');
    sent.push(command);
  };
  await client.sendCommandsAfterLogin();
  assert.deepStrictEqual(sent, ['cluster-secret']);
  assert.ok(logger.lines.some((l) => l.level === 'error'));
  assert.ok(!logger.lines.some((l) => l.msg.includes('secret')));
});

test('secrets are redacted from the logged configuration', () => {
  // main.js needs Electron, so only the function is run
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8').replace(/\r\n/g, '\n');
  const fn = source.match(/^function redactSensitiveInfo\([\s\S]*?^}/m)[0];
  const config = {
    dxCluster: { host: 'cluster.example', commandsAfterLogin: ['cluster-secret'] },
    wavelogAPI: { apiKey: 'api-secret' },
    qrz: { password: 'qrz-secret' },
  };
  const safe = vm.runInNewContext(`${fn}\nJSON.stringify(redactSensitiveInfo());`, { config });
  assert.ok(!safe.includes('secret'));
  assert.ok(safe.includes('cluster.example'));
  assert.deepStrictEqual(config.dxCluster.commandsAfterLogin, ['cluster-secret']); // The live config is untouched
});

test('QRZ credentials are not logged on network errors', async (t) => {
  const failLookup = (host, options, callback) => callback(Object.assign(new Error('no DNS'), { code: 'ENOTFOUND' }));
  t.mock.method(require('dns'), 'lookup', failLookup);
  const logger = quietLogger();
  const client = new QRZClient({ qrz: { enabled: true, username: 'user', password: 'qrz-secret' } }, logger);
  await client.lookup('SM0ABC');
  client.sessionKey = 'session-secret';
  await client.lookup('SM0ABC');
  assert.deepStrictEqual(logger.lines.map((l) => l.msg), ['QRZ Login Error: ENOTFOUND', 'QRZ Lookup Error: ENOTFOUND']);
});

test('the UI shows a spot whose Wavelog lookup failed', () => {
  // renderer.js needs Electron and a full DOM, so only the two functions are run
  const source = fs.readFileSync(path.join(__dirname, '../renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const extract = (name) => source.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'))[0];
  const element = () => ({
    children: [],
    classList: { add() {} },
    setAttribute() {},
    appendChild(child) { this.children.push(child); },
  });
  const list = element();
  const document = { getElementById: () => list, createElement: element, createTextNode: (text) => ({ text }) };
  vm.runInNewContext(
    `${extract('getCountryCodeFromEmoji')}\n${extract('displayNewSpot')}\ndisplayNewSpot(spot);`,
    { document, spot: { spotted: 'SM0ABC', frequency: 14025, band: '20m', wavelog_augmented_data: null } }
  );
  assert.strictEqual(list.children.length, 1);
});
