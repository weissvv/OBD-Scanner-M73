'use strict';

/**
 * Автономный smoke-набор регрессионных тестов для Priora Diag M73 (v57.5).
 * Запуск: node tests/smoke.test.js
 * Не подключается в index.html и sw.js.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function loadAppContext(extraGlobals = {}) {
  const listeners = { window: new Map(), document: new Map() };
  const elements = new Map();

  function makeElement(id) {
    const classes = new Set();
    const attrs = new Map();
    const el = {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      disabled: false,
      checked: false,
      style: {},
      dataset: {},
      isConnected: true,
      parentNode: null,
      children: [],
      _classes: classes,
      get className() {
        return Array.from(classes).join(' ');
      },
      set className(val) {
        classes.clear();
        String(val || '').trim().split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
      },
      classList: {
        add(...cls) { cls.forEach(c => { if (c) classes.add(c); }); },
        remove(...cls) { cls.forEach(c => classes.delete(c)); },
        toggle(c, force) {
          if (force === undefined) {
            if (classes.has(c)) { classes.delete(c); return false; }
            classes.add(c); return true;
          }
          if (force) classes.add(c); else classes.delete(c);
          return !!force;
        },
        contains(c) { return classes.has(c); }
      },
      addEventListener() {},
      removeEventListener() {},
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      appendChild(child) {
        if (child && !this.children.includes(child)) {
          child.parentNode = this;
          child.isConnected = true;
          this.children.push(child);
        }
        return child;
      },
      remove() {
        this.isConnected = false;
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
        }
        this.parentNode = null;
      },
      getContext() {
        return {
          save() {}, restore() {}, scale() {}, clearRect() {},
          beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {},
          closePath() {}, stroke() {}, fill() {}, arc() {}, rect() {}, clip() {},
          setLineDash() {}, fillText() {},
          createLinearGradient() { return { addColorStop() {} }; }
        };
      },
      closest() { return null; }
    };
    return el;
  }
  function getOrCreateEl(id) {
    if (!elements.has(id)) {
      const el = makeElement(id);
      elements.set(id, el);
    }
    return elements.get(id);
  }

  const doc = {
    visibilityState: 'visible',
    addEventListener(ev, fn) {
      if (!listeners.document.has(ev)) listeners.document.set(ev, []);
      listeners.document.get(ev).push(fn);
    },
    removeEventListener() {},
    getElementById(id) { return getOrCreateEl(id); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement(tag) {
      const el = makeElement(tag);
      el.click = () => {};
      return el;
    },
    createDocumentFragment() { return { appendChild() {} }; },
    head: { appendChild() {}, removeChild() {} },
    body: { appendChild() {}, removeChild() {} }
  };

  const storage = new Map();
  class FakeAudio {
    constructor() { this.loop = false; this.volume = 1; this.src = ''; }
    play() { return Promise.resolve(); }
    pause() {}
    setAttribute() {}
  }
  const win = {
    document: doc,
    navigator: { bluetooth: {}, userAgent: 'NodeTest' },
    localStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); }
    },
    location: { reload() {} },
    Audio: FakeAudio,
    requestAnimationFrame(cb) { return setTimeout(() => cb(Date.now()), 16); },
    cancelAnimationFrame(id) { clearTimeout(id); },
    URL: {
      createObjectURL() { return 'blob:test'; },
      revokeObjectURL() {}
    },
    Blob: class FakeBlob {
      constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; }
      get textContent() { return this.parts.map(p => (p && typeof p === 'object' && 'textContent' in p) ? p.textContent : String(p)).join(''); }
    },
    File: class FakeFile {
      constructor(parts, name, opts) { this.parts = parts; this.name = name; this.type = opts && opts.type; }
      get textContent() { return this.parts.map(p => (p && typeof p === 'object' && 'textContent' in p) ? p.textContent : String(p)).join(''); }
    },
    addEventListener(ev, fn) {
      if (!listeners.window.has(ev)) listeners.window.set(ev, []);
      listeners.window.get(ev).push(fn);
    },
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance: { now: () => Date.now() },
    TextEncoder,
    TextDecoder,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    JSON,
    console,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (str) => Buffer.from(str, 'base64').toString('binary'),
    ...extraGlobals
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;

  const ctx = vm.createContext(win);
  for (const file of ['elm327.js', 'native-ble.js', 'm73.js', 'logger.js', 'dashboard-widgets.js', 'app.js']) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    vm.runInContext(src, ctx, { filename: file });
  }
  return { ctx, doc, win, listeners, getOrCreateEl, elements, makeElement };
}

function makeTestApp(extraGlobals = {}) {
  const env = loadAppContext(extraGlobals);
  const app = vm.runInContext('new M73Application()', env.ctx);
  // Мокаем showAlert / showConfirm, чтобы тесты не ждали DOM-модалки
  app._alerts = [];
  app.showAlert = (msg, opts) => { app._alerts.push({ msg, opts }); };
  app.showConfirm = async () => true;
  app.delay = async () => {};
  return { ...env, app };
}

function makeFakeElm(handler) {
  const sent = [];
  const logs = [];
  return {
    isConnected: true,
    isBusy: false,
    sent,
    logs,
    log(type, msg) { logs.push({ type, msg }); },
    async send(cmd, timeoutMs) {
      sent.push({ cmd, timeoutMs });
      return handler ? await handler(cmd, timeoutMs, sent.length) : 'OK';
    },
    async disconnect() { this.isConnected = false; }
  };
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// Вспомогательная генерация валидного 74-байтного ответа 61 01 (2 байта заголовка + 72 байта данных)
function buildSample6101Hex() {
  const payload = new Array(72).fill(0);
  payload[2] = Math.round((90 + 48) / 0.75);  // temp = 90.0°C (184)
  payload[3] = Math.round((24 + 48) / 0.75);  // intakeTemp = 24.0°C (96)
  payload[4] = Math.round(14.0 / 0.073765);   // voltage ≈ 14.02V (190)
  payload[5] = 48;                            // speed = 60 km/h (48 * 1.25)
  payload[6] = 51;                            // throttle = 20.0% (51 * 100 / 255)
  payload[7] = 21;                            // rpm = 840 (21 * 40)
  payload[8] = 0x00; payload[9] = 0x64;       // maf = 10.0 kg/h (100 / 10)
  payload[10] = 16;                           // spark = 12.0° (16 * 0.75)
  payload[16] = 0x00; payload[17] = 225;      // injTime = 3.00 ms (225 / 75)
  payload[19] = 45;                           // iacSteps = 45
  payload[36] = 0x00; payload[37] = 0x03;     // cyl1 = 3
  payload[38] = 0x00; payload[39] = 0x05;     // cyl3 = 5
  payload[40] = 0x00; payload[41] = 0x01;     // cyl4 = 1
  payload[42] = 0x00; payload[43] = 0x02;     // cyl2 = 2
  payload[62] = 0x01;                         // flags.idle = true
  payload[63] = 0x08;                         // flags.lambda = true
  const bytes = [0x61, 0x01, ...payload];
  return bytes.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('');
}

// 1. Декодирование эталонного 74-байтного кадра 61 01
test('M73 parseFrame2101 decodes real 74-byte payload accurately', () => {
  const { ctx } = loadAppContext();
  const elm = makeFakeElm();
  const m73 = new ctx.ItelmaM73Protocol(elm);

  const hex = buildSample6101Hex();
  const parsed = m73.parseFrame2101(hex);
  assert.ok(parsed, 'parseFrame2101 must succeed');
  assert.strictEqual(parsed.temp, 90);
  assert.strictEqual(parsed.intakeTemp, 24);
  assert.strictEqual(parsed.throttle, 20);
  assert.strictEqual(parsed.rpm, 840);
  assert.strictEqual(parsed.speed, 60);
  assert.strictEqual(parsed.iacSteps, 45);
  assert.strictEqual(parsed.spark, 12);
  assert.strictEqual(parsed.injTime, 3);
  assert.strictEqual(parsed.maf, 10);
  assert.strictEqual(parsed.flags.idle, true);
  assert.strictEqual(parsed.flags.lambda, true);
  assert.strictEqual(parsed.misfires.cyl1, 3);
  assert.strictEqual(parsed.misfires.cyl2, 2);
  assert.strictEqual(parsed.misfires.cyl3, 5);
  assert.strictEqual(parsed.misfires.cyl4, 1);
  assert.strictEqual(parsed.misfires.cylSum, 11);
});

// 2. Декодирование 22-байтного кадра 61 03 (АЦП)
test('M73 parseFrame2103 decodes 22-byte ADC payload', () => {
  const { ctx } = loadAppContext();
  const m73 = new ctx.ItelmaM73Protocol(makeFakeElm());
  const bytes = new Array(22).fill(0);
  bytes[0] = 0x61; bytes[1] = 0x03;
  // maf (bytes 5-6): raw * 1.25 / 256 -> 205 * 1.25 / 256 ≈ 1.001V
  bytes[5] = 0x00; bytes[6] = 205;
  // tps (bytes 7-8): raw * 1.25 / 16384 -> 6554 * 1.25 / 16384 ≈ 0.500V
  bytes[7] = (6554 >> 8) & 0xFF; bytes[8] = 6554 & 0xFF;
  const hex = bytes.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('');
  const data = m73.parseFrame2103(hex);
  assert.ok(data && data.adc, 'parseFrame2103 must succeed');
  assert.ok(Math.abs(data.adc.maf - 1.001) < 0.01, `expected maf ~1.001V, got ${data.adc.maf}`);
  assert.ok(Math.abs(data.adc.tps - 0.500) < 0.01, `expected tps ~0.500V, got ${data.adc.tps}`);
});

// 3. _writePayload не отправляет fallback/следующие фрагменты после settled (таймаут send)
test('Elm327BLE _writePayload aborts fallback when isSettled() becomes true', async () => {
  const { ctx } = loadAppContext();
  const elm = new ctx.Elm327BLE();
  let withoutRespCalls = 0;
  let withRespCalls = 0;
  let settled = false;
  const txChar = {
    properties: { writeWithoutResponse: true, write: true },
    async writeValueWithoutResponse() {
      withoutRespCalls++;
      settled = true; // Имитируем срабатывание таймаута send() во время зависшей записи
      throw new Error('GATT write stalled');
    },
    async writeValueWithResponse() {
      withRespCalls++;
    }
  };
  elm.isConnected = true;
  elm.txCharacteristic = txChar;
  await assert.rejects(
    () => elm._writePayload(txChar, new Uint8Array([0x32, 0x31, 0x30, 0x31, 0x0d]), elm._connGen, '2101', () => settled),
    /Команда отменена/
  );
  assert.strictEqual(withoutRespCalls, 1, 'writeValueWithoutResponse must be attempted once');
  assert.strictEqual(withRespCalls, 0, 'writeValueWithResponse must NOT be called after send() settled');
});

// 4. Фильтры BLE включают UPPERCASE дубли для регистрозависимого Web Bluetooth
test('Elm327BLE requestAndConnect filters include uppercase variants', async () => {
  const { ctx } = loadAppContext();
  let capturedOpts = null;
  ctx.navigator.bluetooth.requestDevice = async (opts) => {
    capturedOpts = opts;
    const err = new Error('User cancelled');
    err.name = 'NotFoundError';
    throw err;
  };
  const elm = new ctx.Elm327BLE();
  await assert.rejects(() => elm.requestAndConnect(), /отменен/);
  const prefixes = capturedOpts.filters.map(f => f.namePrefix).filter(Boolean);
  for (const p of ['VIECAR', 'VLINKER', 'VEEPEAK', 'VGATE', 'ICAR', 'ANDROID', 'K-LINE']) {
    assert.ok(prefixes.includes(p), `Missing uppercase BLE namePrefix: ${p}`);
  }
});

// 5. _busConfigDirty сохраняется при ошибке в finally и автовосстанавливается перед 2101/3E
test('ItelmaM73Protocol _busConfigDirty stays dirty on failed restore and auto-restores later', async () => {
  const { ctx } = loadAppContext();
  let failRestore = true;
  const elm = makeFakeElm(async (cmd) => {
    if (cmd === '1800FF00') return '58 00';
    if (failRestore && (cmd === 'AT SH 81 10 F1' || cmd === 'AT ST 10')) {
      throw new Error('BLE busy');
    }
    return 'OK';
  });
  const m73 = new ctx.ItelmaM73Protocol(elm);
  m73.isInitialized = true;

  await m73.readDtcCodes();
  assert.strictEqual(m73._busConfigDirty, true, '_busConfigDirty must remain true if restore failed');

  failRestore = false;
  elm.sent.length = 0;
  await m73.checkEcuAlive();
  const cmds = elm.sent.map(s => s.cmd);
  assert.ok(cmds.includes('AT SH 81 10 F1'), 'checkEcuAlive must restore AT SH 81 10 F1');
  assert.ok(cmds.includes('AT ST 10'), 'checkEcuAlive must restore AT ST 10');
  assert.strictEqual(m73._busConfigDirty, false, '_busConfigDirty must clear after successful restore');
});

// 6. readDtcCodes делает мягкий ретрай при пустом/мусорном 1-м ответе
test('ItelmaM73Protocol readDtcCodes retries once on NO DATA first response', async () => {
  const { ctx } = loadAppContext();
  let dtcCalls = 0;
  const elm = makeFakeElm(async (cmd) => {
    if (cmd === '1800FF00') {
      dtcCalls++;
      return dtcCalls === 1 ? 'NO DATA' : '58 01 03 01 60';
    }
    return 'OK';
  });
  const m73 = new ctx.ItelmaM73Protocol(elm);
  m73.isInitialized = true;
  const dtcs = await m73.readDtcCodes();
  assert.strictEqual(dtcCalls, 2);
  assert.strictEqual(dtcs.length, 1);
  assert.strictEqual(dtcs[0].code, 'P0301');
  assert.strictEqual(dtcs[0].isActive, true);
  assert.strictEqual(dtcs[0].statusText, 'Текущая');
  assert.strictEqual(m73._busConfigDirty, false);
});

// 7. Расширенный словарь DTC_DICTIONARY содержит новые коды М73
test('ItelmaM73Protocol DTC_DICTIONARY covers added M73 codes', () => {
  const { ctx } = loadAppContext();
  const dict = ctx.ItelmaM73Protocol.DTC_DICTIONARY;
  for (const code of ['P0031', 'P0325', 'P0363', 'P0420', 'P0650', 'P1301', 'P1600', 'P2187']) {
    assert.ok(dict[code], `Missing DTC description for ${code}`);
  }
});

// 8. releaseActuatorControl возвращает false, если ни 70, ни 2101 не подтвердили
test('ItelmaM73Protocol releaseActuatorControl returns false when unconfirmed', async () => {
  const { ctx } = loadAppContext();
  const elm = makeFakeElm(async (cmd) => {
    if (cmd.startsWith('30') || cmd === '2101') return 'NO DATA';
    return 'OK';
  });
  const m73 = new ctx.ItelmaM73Protocol(elm);
  m73.isInitialized = true;
  const ok = await m73.releaseActuatorControl('42');
  assert.strictEqual(ok, false);
});

// 9. TripStorage.saveTrip возвращает метаданные без массива records + exportToCsv безопасен для NaN + _exportLastAutoSavedTrip
test('TripLogger CSV export strips NaN/Infinity, saveTrip returns metadata only, and quick export loads from IDB', async () => {
  const { ctx, app } = makeTestApp();
  const logger = app.logger;
  let capturedCsv = '';
  ctx.navigator.canShare = () => true;
  ctx.navigator.share = async ({ files }) => { capturedCsv = files[0].textContent; };

  const fakeRow = new Array(66).fill(0);
  fakeRow[0] = 0;
  fakeRow[1] = 840;
  fakeRow[2] = NaN;
  fakeRow[3] = Infinity;
  await logger.exportToCsv([fakeRow], 'test.csv', ctx.TripLogger.COLUMNS, [ctx.TripLogger.FLAG_START, ctx.TripLogger.FLAG_END]);
  assert.ok(capturedCsv.includes('840'), 'CSV must include valid numeric fields');
  assert.ok(!capturedCsv.includes('NaN') && !capturedCsv.includes('Infinity'), 'CSV must not contain NaN or Infinity');

  // Проверяем _exportLastAutoSavedTrip с метаданными без records (подгружает полный trip из IndexedDB)
  let idbLoadedId = null;
  capturedCsv = '';
  app.lastAutoSavedTrip = { id: 777, pointCount: 1, fileName: 'saved_777.csv' };
  app.logger.currentTripId = null;
  app.logger.records = [];
  app.logger.hasUnsavedTrip = false;
  app.logger.storage.getTrip = async (id) => {
    idbLoadedId = id;
    return {
      id,
      fileName: 'saved_777.csv',
      columns: ctx.TripLogger.COLUMNS,
      flagRange: [ctx.TripLogger.FLAG_START, ctx.TripLogger.FLAG_END],
      records: [fakeRow]
    };
  };
  await app._exportLastAutoSavedTrip('csv');
  assert.strictEqual(idbLoadedId, 777, '_exportLastAutoSavedTrip must load trip from IndexedDB by id');
  assert.ok(capturedCsv.includes('840'), '_exportLastAutoSavedTrip must pass trip.records to exportToCsv');

  // Проверяем, что saveTrip не прикрепляет records к возвращаемому объекту
  const storage = vm.runInContext('new TripStorage()', ctx);
  storage._pruneOldTrips = async () => {};
  storage._withDb = async (fn) => fn({
    transaction() {
      const tx = {
        objectStore() { return { put() {} }; },
        oncomplete: null,
        onerror: null,
        onabort: null
      };
      setImmediate(() => tx.oncomplete && tx.oncomplete());
      return tx;
    }
  });
  const saved = await storage.saveTrip([fakeRow], 4200, 777);
  assert.strictEqual(saved.records, undefined, 'saveTrip must return metadata-only without records array');
  assert.strictEqual(saved.pointCount, 1);
  assert.strictEqual(saved.maxRpm, 4200);
});

// 10. Терминал: блокировка опасных KWP (2F, 30, 3D), блокировка при !isInitialized и при rpm > 0
test('M73Application sendManualCommand enforces safety for 2F/30/3D/1101, !isInitialized, and AT Z timeout', async () => {
  const { app } = makeTestApp();
  app.elm = makeFakeElm();
  app.m73 = { isInitialized: false };
  app.currentTab = 'tab-terminal';

  // 10a: !isInitialized -> блокировка
  app.terminalInput.value = '2F 42 03';
  await app.sendManualCommand();
  assert.strictEqual(app.elm.sent.length, 0, '2F must be blocked when !isInitialized');

  // 10b: isInitialized, speed=0, rpm=850 -> 11 01, 2F, 30 0E 06 FF (стартер) заблокированы при rpm > 0
  app.m73.isInitialized = true;
  app._readFresh2101ForSafety = async () => ({ speed: 0, rpm: 850 });
  for (const blockedCmd of ['11 01', '2F 42 03', '30 0E 06 FF', '30 01 06 FF']) {
    app.terminalInput.value = blockedCmd;
    await app.sendManualCommand();
    assert.strictEqual(app.elm.sent.length, 0, `${blockedCmd} must be blocked when rpm > 0`);
  }

  // 10c: безопасные на ХХ (вентилятор 0A, регулятор ХХ 42 07) разрешены при speed=0, rpm=850
  // и сохраняют пользовательский AT SH 84 10 F1 после проверки 21 01
  app.terminalInput.value = 'AT SH 84 10 F1';
  await app.sendManualCommand();
  app.elm.sent.length = 0;

  app.terminalInput.value = '30 0A 06 FF';
  await app.sendManualCommand();
  const fanCmds = app.elm.sent.map(s => s.cmd);
  assert.ok(fanCmds.includes('AT SH 81 10 F1'), 'safety check must temporarily restore AT SH 81 10 F1');
  assert.strictEqual(fanCmds[fanCmds.length - 2], 'AT SH 84 10 F1', 'must restore user AT SH 84 10 F1 before sending 30 0A 06 FF');
  assert.strictEqual(fanCmds[fanCmds.length - 1], '30 0A 06 FF');

  app.elm.sent.length = 0;
  app.terminalInput.value = '30 42 07 58';
  await app.sendManualCommand();
  assert.strictEqual(app.elm.sent[app.elm.sent.length - 1].cmd, '30 42 07 58');

  // 10d: speed=10 -> 3D заблокирована (не отправляется даже после восстановления 81 10 F1 для 21 01)
  app.elm.sent.length = 0;
  app._readFresh2101ForSafety = async () => ({ speed: 10, rpm: 0 });
  app.terminalInput.value = '3D 00 10';
  await app.sendManualCommand();
  assert.ok(!app.elm.sent.some(s => s.cmd === '3D 00 10'), '3D must be blocked when speed > 0');

  // 10e: AT Z получает расширенный таймаут 2000 мс
  app.elm.sent.length = 0;
  app.terminalInput.value = 'AT Z';
  await app.sendManualCommand();
  assert.strictEqual(app.elm.sent.length, 1);
  assert.strictEqual(app.elm.sent[0].timeoutMs, 2000, 'AT Z must use 2000ms timeout');
});

// 11. _abortActuatorTest взводится при switchTab, visibilitychange('hidden') и pagehide
test('M73Application sets _abortActuatorTest on switchTab, hidden, and pagehide', () => {
  const { app, doc, listeners } = makeTestApp();
  app.elm = makeFakeElm();
  app.isActuatorBusy = true;

  // switchTab с tab-actuators
  app.currentTab = 'tab-actuators';
  app.m73._abortActuatorTest = false;
  app.switchTab('tab-dashboard');
  assert.strictEqual(app.m73._abortActuatorTest, true, 'switchTab must abort active actuator test');

  // visibilitychange -> hidden
  app.m73._abortActuatorTest = false;
  doc.visibilityState = 'hidden';
  app.handleVisibilityChange();
  assert.strictEqual(app.m73._abortActuatorTest, true, 'visibilitychange hidden must abort active actuator test');

  // pagehide
  app.m73._abortActuatorTest = false;
  const pagehideHandlers = listeners.window.get('pagehide') || [];
  assert.ok(pagehideHandlers.length > 0, 'pagehide listener must be registered');
  pagehideHandlers.forEach(fn => fn());
  assert.strictEqual(app.m73._abortActuatorTest, true, 'pagehide must abort active actuator test');
});

// 12. releaseRegulator во время _readFresh2101ForSafety не шлёт ложный 30 <ID> 00
test('M73Application releaseRegulator does not enqueue spurious 30 <ID> 00 when regulator was not active', async () => {
  const { app } = makeTestApp();
  app.elm = makeFakeElm();
  app.isActuatorBusy = true;
  app.activeRegulator = null;
  app._pendingReleases.clear();

  await app.releaseRegulator('idleRpm');
  assert.strictEqual(app._cancelRegulatorRequested, true);
  assert.strictEqual(app._pendingReleases.size, 0, 'must not enqueue 30 42 00 when activeRegulator was null');

  // А если activeRegulator реально активен — обязан добавить в _pendingReleases
  app.activeRegulator = { key: 'idleRpm', idHex: '42', rawByte: 88 };
  await app.releaseRegulator('idleRpm');
  assert.strictEqual(app._pendingReleases.has('42'), true, 'must enqueue 30 42 00 when activeRegulator was active');
});

// 13. Выход с tab-terminal при busy-команде откладывает _reinitAfterTerminal в _finishBusy()
test('M73Application switchTab from tab-terminal defers reinit while busy and runs it in _finishBusy', async () => {
  const { app } = makeTestApp();
  app.elm = makeFakeElm();
  app.currentTab = 'tab-terminal';
  app._terminalDirtySession = true;
  app._terminalNeedsFullReinit = true;
  app.isActuatorBusy = true;

  let reinitCalls = 0;
  app._reinitAfterTerminal = () => { reinitCalls++; };

  app.switchTab('tab-dashboard');
  assert.strictEqual(app._deferredTerminalReinit, true);
  assert.strictEqual(reinitCalls, 0);

  await app._finishBusy(true);
  assert.strictEqual(reinitCalls, 1, '_finishBusy must trigger deferred _reinitAfterTerminal');
  assert.strictEqual(app._deferredTerminalReinit, false);
});

// 14. _tryFastKlineReinit отправляет AT SP 5, AT IIA 10, AT SH 81 10 F1 перед 2-м ATFI и AT SW 00 в CORE_ELM_CMDS
test('M73Application _tryFastKlineReinit restores SP/IIA/SH before second ATFI and sends AT SW 00', async () => {
  const { app } = makeTestApp();
  let atfiCount = 0;
  const frameHex = buildSample6101Hex();
  app.isPolling = true;
  app.elm = makeFakeElm(async (cmd) => {
    if (cmd === 'ATFI') {
      atfiCount++;
      return atfiCount === 1 ? 'BUS INIT: ERROR' : 'BUS INIT: OK';
    }
    if (cmd === '2101' || cmd === '21011') return frameHex;
    return 'OK';
  });
  app.m73.elm = app.elm;
  const res = await app._tryFastKlineReinit('test');
  assert.strictEqual(res.fastOk, true);
  assert.strictEqual(atfiCount, 2);
  const cmds = app.elm.sent.map(s => s.cmd);
  const firstIdx = cmds.indexOf('ATFI');
  const secondIdx = cmds.lastIndexOf('ATFI');
  const between = cmds.slice(firstIdx + 1, secondIdx);
  assert.ok(between.includes('AT SP 5'), 'AT SP 5 must be sent before 2nd ATFI');
  assert.ok(between.includes('AT IIA 10'), 'AT IIA 10 must be sent before 2nd ATFI');
  assert.ok(between.includes('AT SH 81 10 F1'), 'AT SH 81 10 F1 must be sent before 2nd ATFI');
  assert.ok(cmds.includes('AT SW 00'), 'AT SW 00 must be restored after ATFI');
  assert.ok(cmds.includes('AT AT 2'), 'restoreBusConfig must restore AT AT 2');
});

// 15. evaluateAdcHealth не пишет "Все 11 каналов в норме", если есть каналы без данных, и красит orb в neutral
test('M73Application evaluateAdcHealth reflects missing channels and neutral orb in summary', () => {
  const { app, getOrCreateEl } = makeTestApp();
  app.m73.latestData = {
    rpm: 0, speed: 0, temp: 25,
    flags: { idle: true, fuelCut: false, o2Ready: false }
  };
  app.evaluateAdcHealth({
    adc: {
      volt: undefined, maf: undefined, tps: undefined, temp: undefined,
      airTemp: undefined, o2: undefined, o2_2: undefined, roughRoad: undefined,
      o2Resist1: undefined, o2Resist2: undefined, valvePurge: undefined
    }
  });
  const summary = getOrCreateEl('adcSummaryText').textContent;
  assert.ok(summary.length > 0, 'adcSummaryText must be populated');
  assert.ok(!/Все.*в норме/i.test(summary), `Summary must not say all OK when channels are missing, got: "${summary}"`);
  assert.strictEqual(getOrCreateEl('adcSummaryOrb').className, 'adc-status-orb status-orb-neutral');
});

// 16. Синхронность версии v57.5 во всех файлах + 45k RawLogger, скрытие Евро-2 и UI без msValue
test('Version 57.5, 45k RawCommandLogger, and UI fixes are consistent across files', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const logSrc = fs.readFileSync(path.join(ROOT, 'logger.js'), 'utf8');
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const capJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8'));
  const srcJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'source.json'), 'utf8'));

  assert.ok(swSrc.includes("const APP_VERSION = '57.5'"), 'sw.js APP_VERSION must be 57.5');
  assert.ok(swSrc.includes('./native-ble.js?v=${APP_VERSION}'), 'sw.js CORE_ASSETS must include native-ble.js');
  assert.ok(swSrc.includes("const VENDOR_CACHE_PREFIX = 'm73-vendor-cache-'"), 'sw.js must define VENDOR_CACHE_PREFIX');
  assert.ok(swSrc.includes('function isValidJsResponse('), 'sw.js must validate JS Content-Type for vendor cache');
  assert.ok(swSrc.includes('async function cleanRedirectedResponse('), 'sw.js must unwrap redirected navigate responses');
  assert.ok(
    htmlSrc.includes('styles.css?v=57.5') && htmlSrc.includes('native-ble.js?v=57.5') && htmlSrc.includes('>v57.5<'),
    'index.html must reference v57.5 and load native-ble.js'
  );
  assert.ok(!htmlSrc.includes('57.4'), 'index.html must not contain stale 57.4 references');
  assert.ok(!htmlSrc.includes('msValue'), 'index.html must omit msValue from cadence pill');
  assert.ok(/\.adc-row-muted\s*\{\s*display:\s*none\s*!important;/m.test(cssSrc), 'styles.css must hide .adc-row-muted rows');
  assert.ok(appSrc.includes("const APP_VERSION = 'v57.5'"), 'app.js APP_VERSION must be v57.5');
  assert.ok(logSrc.includes("'v57.5'") && !logSrc.includes("'v57.4'"), 'logger.js fallback version must be v57.5');
  assert.strictEqual(pkgJson.version, '57.5.0', 'package.json version must be 57.5.0');
  assert.strictEqual(
    pkgJson.dependencies && pkgJson.dependencies['m73-ble-plugin'],
    'file:./native/m73-ble-plugin',
    'package.json must depend on local m73-ble-plugin'
  );
  assert.strictEqual(capJson.appId, 'io.github.weissvv.prioradiagm73', 'capacitor.config.json appId mismatch');
  assert.strictEqual(capJson.appName, 'M73 Diag', 'capacitor.config.json appName must be M73 Diag');
  assert.ok(/^[\x20-\x7E]+$/.test(capJson.appName), 'capacitor.config.json appName must be pure ASCII');
  assert.strictEqual(srcJson.sourceURL, 'https://weissvv.github.io/OBD-Scanner-M73/source.json', 'source.json URL mismatch');
  assert.strictEqual(
    srcJson.apps && srcJson.apps[0] && srcJson.apps[0].bundleIdentifier,
    'io.github.weissvv.prioradiagm73',
    'source.json bundleIdentifier mismatch'
  );
  assert.strictEqual(
    srcJson.apps && srcJson.apps[0] && srcJson.apps[0].name,
    'M73 Diag',
    'source.json apps[0].name must be M73 Diag'
  );
  assert.ok(
    /^[\x20-\x7E]+$/.test(srcJson.apps[0].name),
    'source.json apps[0].name must be pure ASCII for Apple Portal appIdName'
  );
});

// 17. testActuator и resetWithInit отменяются при смене вкладки или сворачивании во время проверки 21 01
test('M73Application aborts testActuator and resetWithInit if tab changes or app hides during safety check', async () => {
  const { app, doc } = makeTestApp();
  app.elm = makeFakeElm();
  app.m73.elm = app.elm;
  app.m73.isInitialized = true;
  app.currentTab = 'tab-actuators';

  let actuatorStarted = 0;
  app.m73.runActuatorTest = async () => { actuatorStarted++; };
  app._readFresh2101ForSafety = async () => {
    // Пользователь переключил вкладку прямо во время чтения 21 01
    app.switchTab('tab-dashboard');
    return { speed: 0, rpm: 0 };
  };
  await app.testActuator('inj1_test');
  assert.strictEqual(actuatorStarted, 0, 'runActuatorTest must NOT execute after tab switch');

  let resetStarted = 0;
  app.currentTab = 'tab-actuators';
  app.m73.resetWithInit = async () => { resetStarted++; return 'ok'; };
  app._readFresh2101ForSafety = async () => {
    doc.visibilityState = 'hidden';
    app.handleVisibilityChange();
    return { speed: 0, rpm: 0 };
  };
  await app.resetWithInit();
  assert.strictEqual(resetStarted, 0, 'm73.resetWithInit must NOT execute after app hides');
});

// 18. Гонка TripLogger.saveCheckpoint: старый чекпоинт не перезаписывает _lastSavedRecordCount новой поездки
test('TripLogger saveCheckpoint does not corrupt _lastSavedRecordCount of a newer trip', async () => {
  const { ctx } = loadAppContext();
  const logger = vm.runInContext('new TripLogger()', ctx);
  let resolveSlowSave;
  logger.storage.saveTrip = () => new Promise((res) => { resolveSlowSave = res; });

  logger.start();
  logger.records.push([0], [1], [2], [3], [4]);
  const oldCheckpointPromise = logger.saveCheckpoint(3000);

  // Пользователь начинает новую поездку, пока старый чекпоинт ещё пишется в IndexedDB
  logger.start();
  logger.records.push([0], [1]);
  assert.strictEqual(logger._lastSavedRecordCount, 0);

  resolveSlowSave({ id: 1, pointCount: 5 });
  await oldCheckpointPromise;
  assert.strictEqual(logger._lastSavedRecordCount, 0, 'stale checkpoint must NOT overwrite new trip _lastSavedRecordCount');
});

// 19. releaseActuatorControl не шлёт 2101 с чужим заголовком при visibilityState === hidden
test('ItelmaM73Protocol releaseActuatorControl skips 2101 when document is hidden', async () => {
  const { ctx, doc } = loadAppContext();
  doc.visibilityState = 'hidden';
  const elm = makeFakeElm(async (cmd) => {
    if (cmd === '304200') return '704200';
    return 'OK';
  });
  const m73 = new ctx.ItelmaM73Protocol(elm);
  m73.isInitialized = true;
  const ok = await m73.releaseActuatorControl('42');
  assert.strictEqual(ok, true);
  const cmds = elm.sent.map(s => s.cmd);
  assert.ok(!cmds.includes('2101') && !cmds.includes('21011'), 'must NOT send 2101 while hidden with un-restored AT SH 83');
  assert.strictEqual(m73._busConfigDirty, true, '_busConfigDirty must stay true until visible restore');
});

// 20. handleDisconnectedState завершает очистку UI даже при ошибке stopLogging()
test('M73Application handleDisconnectedState completes UI cleanup if stopLogging throws', async () => {
  const { app } = makeTestApp();
  app.logger.isRecording = true;
  app.stopLogging = async () => { throw new Error('IDB quota exceeded'); };
  app._saveRawLogSnapshot = async () => { throw new Error('IDB unavailable'); };
  app.btnConnect.classList.add('connected');
  app.btnConnectText.textContent = 'Отключить';

  await app.handleDisconnectedState();
  assert.strictEqual(app.btnConnect.classList.contains('connected'), false, 'connected class must be removed');
  assert.strictEqual(app.btnConnectText.textContent, 'Подключить', 'button label must reset to Подключить');
});

// 21. updateAdcUI / evaluateAdcHealth защищены от NaN и не красят прогрев ДК1 в warn
test('M73Application ADC UI prevents NaN and shows info Прогрев for cold engine O2', () => {
  const { app, getOrCreateEl } = makeTestApp();
  app.updateAdcUI({ adc: { maf: undefined, tps: NaN, temp: null, o2: undefined, volt: undefined } });
  assert.strictEqual(getOrCreateEl('adcMaf').textContent, '—');
  assert.strictEqual(getOrCreateEl('adcThrottle').textContent, '—');
  assert.strictEqual(getOrCreateEl('adcVolt').textContent, '—');
  assert.ok(!getOrCreateEl('healthAdcMaf').className.includes('danger'), 'undefined MAF must not show danger');

  // Холодный заведённый двигатель (40°C, !o2Ready), ДК1 = 0.45 В -> info «Прогрев»
  app.m73._lastFrame2101At = Date.now();
  app.m73.latestData = { rpm: 1100, temp: 40, flags: { idle: true, o2Ready: false, fuelCut: false } };
  app.evaluateAdcHealth({ adc: { maf: 1.4, tps: 0.5, temp: 2.5, o2: 0.45, o2_2: 0.45, volt: 14.2 } });
  assert.ok(getOrCreateEl('healthAdcO2').className.includes('badge-health-info'), 'cold O2 ref voltage must be info, not warn');
  assert.ok(getOrCreateEl('healthAdcO2_2').className.includes('badge-health-info'), 'cold O2_2 ref voltage must be info, not warn');
});

// 22. Elm327BLE не залипает в _forceWriteWithResponse на разовом сбое
test('Elm327BLE _writePayload switches permanently only after 3 failures or NotSupportedError', async () => {
  const { ctx } = loadAppContext();
  const elm = new ctx.Elm327BLE();
  elm.isConnected = true;
  let failOnce = true;
  const txChar = {
    properties: { writeWithoutResponse: true, write: true },
    async writeValueWithoutResponse() {
      if (failOnce) {
        failOnce = false;
        throw new Error('Transient GATT busy');
      }
    },
    async writeValueWithResponse() {}
  };
  elm.txCharacteristic = txChar;
  await elm._writePayload(txChar, new Uint8Array([0x32, 0x31, 0x0d]), elm._connGen, '2101');
  assert.strictEqual(elm._forceWriteWithResponse, false, 'single transient error must not stick _forceWriteWithResponse');
  assert.strictEqual(elm._writeNoRespFailures, 1);

  // Следующая успешная запись сбрасывает счётчик
  await elm._writePayload(txChar, new Uint8Array([0x32, 0x31, 0x0d]), elm._connGen, '2101');
  assert.strictEqual(elm._writeNoRespFailures, 0);

  // NotSupportedError переключает сразу
  txChar.writeValueWithoutResponse = async () => {
    const err = new Error('Not supported');
    err.name = 'NotSupportedError';
    throw err;
  };
  await elm._writePayload(txChar, new Uint8Array([0x32, 0x31, 0x0d]), elm._connGen, '2101');
  assert.strictEqual(elm._forceWriteWithResponse, true);
});

// 23. clearDtcCodes разделяет отсутствие ответа (throw) и явный отказ 7F (false)
test('ItelmaM73Protocol clearDtcCodes throws on NO DATA and returns false on 7F', async () => {
  const { ctx } = loadAppContext();
  let mode = 'nodata';
  const elm = makeFakeElm(async (cmd) => {
    if (cmd === '14FF00') return mode === 'nodata' ? 'NO DATA' : '7F 14 22';
    return 'OK';
  });
  const m73 = new ctx.ItelmaM73Protocol(elm);
  await assert.rejects(() => m73.clearDtcCodes(), /Нет ответа от ЭБУ/);

  mode = 'reject';
  const res = await m73.clearDtcCodes();
  assert.strictEqual(res, false);
});

// 24. handleWindowFocus при hidden не запускает реконнект раньше visibilitychange
test('M73Application handleWindowFocus defers reconnect while document is hidden', async () => {
  const { app, doc } = makeTestApp();
  app.shouldBeConnected = true;
  app.elm.isConnected = false;
  doc.visibilityState = 'hidden';
  let reconnCalls = 0;
  app.performSilentReconnect = async () => { reconnCalls++; };

  await app.handleWindowFocus();
  assert.strictEqual(reconnCalls, 0, 'must not start reconnect while still hidden');
  assert.strictEqual(app.needsReconnectOnVisible, true, 'must arm needsReconnectOnVisible');
});

// 25. RawCommandLogger.persistSnapshot не обрезает уже сохранённую более полную сессию на pagehide
test('RawCommandLogger persistSnapshot does not truncate previously saved fuller session on pagehide', async () => {
  const { ctx } = loadAppContext();
  const rawLogger = new ctx.RawCommandLogger();
  let saveCalls = 0;
  rawLogger.storage.saveSession = async (snap) => {
    saveCalls++;
    return { id: snap.id, count: snap.entries.length };
  };
  for (let i = 0; i < 10; i++) rawLogger.record('info', `msg-${i}`, 'tab-dashboard');
  // Симулируем, что ранее уже сохранился более полный снимок (5000 строк)
  rawLogger._lastSavedEntryCount = 5000;
  const skipped = await rawLogger.persistSnapshot({}, 'pagehide', { maxEntries: 3000, strictMaxEntries: true });
  assert.strictEqual(skipped, null, 'must NOT overwrite 5000-entry saved session with 3000-entry tail');
  assert.strictEqual(saveCalls, 0);

  // А если ранее ничего не сохранялось (_lastSavedEntryCount === 0) — сохраняет хвост
  rawLogger._lastSavedEntryCount = 0;
  const saved = await rawLogger.persistSnapshot({}, 'pagehide', { maxEntries: 3000, strictMaxEntries: true });
  assert.ok(saved && saveCalls === 1, 'must save pagehide snapshot when no fuller snapshot exists');
});

// 26. _finishBusy не вклинивает _pendingReleases и _pollLoop во время активного реконнекта
test('M73Application _finishBusy does not touch bus or start polling during isReconnecting', async () => {
  const { app } = makeTestApp();
  app.elm = makeFakeElm();
  app.m73.elm = app.elm;
  app.m73.isInitialized = false;
  app.isReconnecting = true;
  app.isActuatorBusy = true;
  app._pendingReleases.add('42');

  let pollingStarted = 0;
  app.startContinuousPolling = () => { pollingStarted++; };

  await app._finishBusy(true);
  assert.strictEqual(app.isActuatorBusy, false);
  assert.strictEqual(app.elm.sent.length, 0, 'must NOT send release commands during reconnect');
  assert.strictEqual(pollingStarted, 0, 'must NOT start polling during reconnect');
});

// 27. Очередь showAlert() поверх открытого showConfirm()
test('M73Application queues showAlert while showConfirm is open and shows it after close', async () => {
  const env = loadAppContext();
  const app = vm.runInContext('new M73Application()', env.ctx);
  const confirmPromise = app.showConfirm('Подтвердить действие?');
  assert.strictEqual(app._confirmMode, 'confirm');

  let alertResolved = false;
  const alertPromise = app.showAlert('Важное уведомление').then(() => { alertResolved = true; });
  assert.strictEqual(app._alertQueue.length, 1, 'alert must be queued while confirm is open');
  assert.strictEqual(alertResolved, false);

  // Закрываем confirm -> автоматически открывается отложенный alert
  app._closeConfirm(false);
  assert.strictEqual(await confirmPromise, false);
  assert.strictEqual(app._confirmMode, 'alert');
  assert.strictEqual(app.confirmDialogMessage.textContent, 'Важное уведомление');

  app._closeConfirm(true);
  await alertPromise;
  assert.strictEqual(alertResolved, true);
});

// 28. Ручные AT IIA / AT SW помечают _terminalNeedsFullReinit
test('M73Application marks _terminalNeedsFullReinit on manual AT IIA and AT SW commands', async () => {
  const { app } = makeTestApp();
  app.elm = makeFakeElm();
  for (const cmd of ['AT IIA 10', 'AT SW 92']) {
    app._terminalNeedsFullReinit = false;
    app.terminalInput.value = cmd;
    await app.sendManualCommand();
    assert.strictEqual(app._terminalNeedsFullReinit, true, `${cmd} must set _terminalNeedsFullReinit`);
  }
});

// 29. Elm327BLE._resetActiveState(null, true) всегда reject'ит висящий activeRejecter (нет deadlock)
test('Elm327BLE _resetActiveState rejects pending command even when rejectMsg is null', async () => {
  const { ctx } = loadAppContext();
  const elm = new ctx.Elm327BLE();
  let rejectedErr = null;
  const pendingPromise = new Promise((resolve, reject) => {
    elm.activeResolver = resolve;
    elm.activeRejecter = reject;
  }).catch((err) => { rejectedErr = err; });

  elm._resetActiveState(null, true);
  await pendingPromise;
  assert.ok(rejectedErr instanceof ctx.Error, 'activeRejecter must be called even if rejectMsg is null');
  assert.strictEqual(elm.activeRejecter, null);
  assert.strictEqual(elm.activeResolver, null);
});

// 30. Elm327BLE _writePayload не переключается на writeWithResponse если props.write === false
test('Elm327BLE _writePayload respects missing properties.write and does not set _forceWriteWithResponse', async () => {
  const { ctx } = loadAppContext();
  const elm = new ctx.Elm327BLE();
  elm.isConnected = true;
  let withRespCalled = 0;
  const txChar = {
    properties: { writeWithoutResponse: true, write: false },
    async writeValueWithoutResponse() {
      throw new Error('GATT busy');
    },
    async writeValueWithResponse() {
      withRespCalled++;
    }
  };
  elm.txCharacteristic = txChar;
  await assert.rejects(
    () => elm._writePayload(txChar, new Uint8Array([0x32, 0x31, 0x0d]), elm._connGen, '2101'),
    /GATT busy/
  );
  assert.strictEqual(withRespCalled, 0, 'must NOT call writeValueWithResponse when props.write === false');
  assert.strictEqual(elm._forceWriteWithResponse, false, 'must NOT stick _forceWriteWithResponse without props.write');
});

// 31. resetWithInit возвращает uncertain даже если send(1101) синхронно уронил GATT и сбросил isInitialized
test('ItelmaM73Protocol resetWithInit returns uncertain when BLE disconnects during 1101', async () => {
  const { ctx } = loadAppContext();
  const m73Holder = { m73: null };
  const elm = makeFakeElm(async (cmd) => {
    if (cmd === '1101') {
      // Имитируем синхронный разрыв BLE до reject из send()
      elm.isConnected = false;
      m73Holder.m73.isInitialized = false;
      throw new Error('Соединение Bluetooth разорвано');
    }
    return 'OK';
  });
  const m73 = new ctx.ItelmaM73Protocol(elm);
  m73Holder.m73 = m73;
  m73.isInitialized = true;

  const status = await m73.resetWithInit();
  assert.strictEqual(status, 'uncertain', 'resetWithInit must return uncertain after 1101 was sent');
});

// 32. restoreBusConfig проверяет OK, восстанавливает AT AT 2 и сбрасывает _regulatorBusActive даже при hidden
test('ItelmaM73Protocol restoreBusConfig checks OK, restores AT AT 2, and clears _regulatorBusActive when hidden', async () => {
  const { ctx, doc } = loadAppContext();
  doc.visibilityState = 'hidden';
  const elm = makeFakeElm(async () => 'OK');
  const m73 = new ctx.ItelmaM73Protocol(elm);
  m73._busConfigDirty = true;
  m73._regulatorBusActive = true;

  const hiddenRes = await m73.restoreBusConfig();
  assert.strictEqual(hiddenRes, false);
  assert.strictEqual(m73._regulatorBusActive, false, '_regulatorBusActive must clear even when hidden');
  assert.strictEqual(m73._busConfigDirty, true);

  // При visible, если AT SH вернул ?, _busConfigDirty остаётся true
  doc.visibilityState = 'visible';
  let badAtSh = true;
  elm.send = async (cmd) => {
    elm.sent.push({ cmd });
    if (badAtSh && cmd === 'AT SH 81 10 F1') return '?';
    return 'OK';
  };
  const badRes = await m73.restoreBusConfig();
  assert.strictEqual(badRes, false);
  assert.strictEqual(m73._busConfigDirty, true, '_busConfigDirty must stay true when AT SH returns ?');

  badAtSh = false;
  elm.sent.length = 0;
  const okRes = await m73.restoreBusConfig();
  assert.strictEqual(okRes, true);
  assert.strictEqual(m73._busConfigDirty, false);
  const cmds = elm.sent.map(s => s.cmd);
  assert.ok(cmds.includes('AT SH 81 10 F1') && cmds.includes('AT AT 2') && cmds.includes('AT ST 10'));
});

// 33. _stripPending78 вырезает только ведущий 7F1878, не трогая байты 7F1878 внутри полезной нагрузки
test('ItelmaM73Protocol _stripPending78 only strips leading pending frames', () => {
  const { ctx } = loadAppContext();
  const m73 = new ctx.ItelmaM73Protocol(makeFakeElm());
  const cleaned = m73._stripPending78('7F18787F187858017F1878', '18');
  assert.strictEqual(cleaned, '58017F1878', 'interior 7F1878 payload bytes must be preserved');
});

// 34. runActuatorTest возвращает false при досрочной отмене и пробует 4-байтный 30<ID>0000 при 7F на 30<ID>00
test('ItelmaM73Protocol runActuatorTest returns false on abort and retries 4-byte 30<ID>0000 on 7F', async () => {
  const { ctx } = loadAppContext();
  const m73Holder = { m73: null };
  const elm = makeFakeElm(async (cmd) => {
    if (cmd === '300A01') return '700A01';
    if (cmd === '300A06FF') {
      // Отмена приходит прямо во время активного теста (после включения механизма)
      m73Holder.m73._abortActuatorTest = true;
      return '700A06FF';
    }
    if (cmd === '300A0600') return '700A0600';
    if (cmd === '300A00') return '7F3013';
    if (cmd === '300A0000') return '700A0000';
    return 'OK';
  });
  const m73 = new ctx.ItelmaM73Protocol(elm);
  m73Holder.m73 = m73;
  m73.delay = async () => {};
  m73.isInitialized = true;

  const completed = await m73.runActuatorTest('fan1_on');
  assert.strictEqual(completed, false, 'runActuatorTest must return false when aborted');
  const cmds = elm.sent.map(s => s.cmd);
  assert.ok(cmds.includes('300A0600'), 'must still send 300A0600 shutdown on abort');
  assert.ok(cmds.includes('300A00') && cmds.includes('300A0000'), 'must fallback to 4-byte 300A0000 after 7F');
});

// 35. releaseRegulator другого ключа не выставляет _cancelRegulatorRequested при активном другом регуляторе
test('M73Application releaseRegulator for inactive key does not cancel a different active regulator', async () => {
  const { app } = makeTestApp();
  app.elm = makeFakeElm();
  app.isActuatorBusy = true;
  app.activeRegulator = { key: 'idleRpm', idHex: '42', rawByte: 88 };
  app._cancelRegulatorRequested = false;

  await app.releaseRegulator('rxx');
  assert.strictEqual(app._cancelRegulatorRequested, false, 'releasing rxx must not cancel active idleRpm');
  assert.strictEqual(app._pendingReleases.size, 0);
});

// 36. _reinitAfterTerminal при ошибке всё равно перезапускает polling (forceRestartPolling)
test('M73Application _reinitAfterTerminal restarts polling even when initEcu fails', async () => {
  const { app } = makeTestApp();
  app.elm = makeFakeElm();
  app.m73.elm = app.elm;
  app.m73.initEcu = async () => false;
  app.isPolling = false;
  app.shouldBeConnected = true;

  let pollingStarted = 0;
  app.startContinuousPolling = () => { pollingStarted++; };

  await app._reinitAfterTerminal();
  assert.strictEqual(pollingStarted, 1, 'polling must restart on failed terminal reinit so auto-recovery works');
});

// 37. _alertQueue не затирается, когда showConfirm вытесняет открытый alert
test('M73Application showConfirm displacing an open alert preserves subsequent queued alerts', async () => {
  const env = loadAppContext();
  const app = vm.runInContext('new M73Application()', env.ctx);

  const a1 = app.showAlert('Alert 1');
  const a2 = app.showAlert('Alert 2');
  assert.strictEqual(app._confirmMode, 'alert');
  assert.strictEqual(app._alertQueue.length, 1);

  const c1 = app.showConfirm('Confirm 1');
  await a1;
  assert.strictEqual(app._confirmMode, 'confirm');
  assert.strictEqual(app.confirmDialogMessage.textContent, 'Confirm 1');
  assert.strictEqual(app._alertQueue.length, 1, 'Alert 2 must stay queued instead of replacing Confirm 1');

  app._closeConfirm(true);
  assert.strictEqual(await c1, true);
  assert.strictEqual(app._confirmMode, 'alert');
  assert.strictEqual(app.confirmDialogMessage.textContent, 'Alert 2');

  app._closeConfirm(true);
  await a2;
});

// 38. Гонка TripLogger.retrySaveUnsaved не портит состояние новой поездки
test('TripLogger retrySaveUnsaved does not overwrite state if a newer trip started during save', async () => {
  const { ctx } = loadAppContext();
  const logger = vm.runInContext('new TripLogger()', ctx);
  let resolveSlowRetry;
  logger.storage.saveTrip = () => new Promise((res) => { resolveSlowRetry = res; });

  logger.start();
  logger.records.push([0], [1], [2]);
  logger.hasUnsavedTrip = true;
  const retryPromise = logger.retrySaveUnsaved(3500);

  // Пользователь начал новую поездку, пока retrySaveUnsaved ещё в IndexedDB
  logger.start();
  logger.records.push([0]);
  resolveSlowRetry({ id: 1, pointCount: 3 });
  await retryPromise;

  assert.strictEqual(logger._lastSavedRecordCount, 0, 'stale retry must NOT overwrite newer trip _lastSavedRecordCount');
});

// 39. RawCommandLogger.persistSnapshot допускает автосохранение в первые 15с и не троттлит после пропуска
test('RawCommandLogger persistSnapshot allows early autosave and does not throttle after skipped save', async () => {
  const { ctx } = loadAppContext();
  let fakeNow = 5000;
  const origDateNow = Date.now;
  Date.now = () => fakeNow;
  ctx.performance.now = () => fakeNow;

  try {
    const rawLogger = new ctx.RawCommandLogger();
    let saveCalls = 0;
    rawLogger.storage.saveSession = async (snap) => {
      saveCalls++;
      return { id: snap.id, count: snap.entries.length };
    };
    for (let i = 0; i < 5; i++) rawLogger.record('info', `e-${i}`, 'tab-dashboard');

    // 1) Сразу на t=5000ms (меньше minIntervalMs=15000) сохранение должно сработать (_lastAutoSaveAt = -Infinity)
    const first = await rawLogger.persistSnapshot({}, 'auto', { minIntervalMs: 15000 });
    assert.ok(first && saveCalls === 1, 'first autosave within 15s of load must succeed');

    // 2) Пропускаем strictMaxEntries на t=25000ms -> _lastAutoSaveAt не должен обновиться
    fakeNow = 25000;
    rawLogger.record('info', 'e-new', 'tab-dashboard');
    rawLogger._lastSavedEntryCount = 5000;
    const skipped = await rawLogger.persistSnapshot({}, 'pagehide', { maxEntries: 3000, strictMaxEntries: true, minIntervalMs: 15000 });
    assert.strictEqual(skipped, null);

    // 3) Сразу на t=25100ms нормальный auto-save должен пройти без ложного 15с троттлинга
    fakeNow = 25100;
    const second = await rawLogger.persistSnapshot({}, 'auto', { minIntervalMs: 15000 });
    assert.ok(second && saveCalls === 2, 'skipped strictMaxEntries save must NOT throttle next autosave');
  } finally {
    Date.now = origDateNow;
  }
});

// 40. DashboardWidgetManager._loadSavedLayout защищён от битого JSON ([null]) и toggleOscPause сбрасывает _lastPointTime
test('DashboardWidgetManager ignores corrupt layout array and resets _lastPointTime on unpause', () => {
  const { ctx, win, getOrCreateEl, makeElement } = loadAppContext();
  const grid = getOrCreateEl('dashboardGrid');
  const w1 = makeElement('w1');
  w1.setAttribute('data-widget-id', 'maf');
  const w2 = makeElement('w2');
  w2.setAttribute('data-widget-id', 'logger-card');
  grid.appendChild(w1);
  grid.appendChild(w2);
  grid.querySelectorAll = (sel) => sel === '.dashboard-widget' ? [w1, w2] : [];

  const mgr = new ctx.DashboardWidgetManager(null);
  mgr.container = grid;
  win.localStorage.setItem(mgr.storageKey, JSON.stringify([null, { id: 'nonexistent-widget' }]));
  mgr._loadSavedLayout();
  assert.strictEqual(w1.isConnected, true, 'corrupt layout must NOT remove standard widgets');
  assert.strictEqual(win.localStorage.getItem(mgr.storageKey), null, 'corrupt layout entry must be cleared');

  // toggleOscPause сбрасывает _lastPointTime при снятии паузы
  mgr.isOscPaused = true;
  mgr._lastPointTime = 12345;
  mgr.drawOscilloscope = () => {};
  mgr.ensureOscLoop = () => {};
  mgr.toggleOscPause();
  assert.strictEqual(mgr.isOscPaused, false);
  assert.strictEqual(mgr._lastPointTime, 0, 'unpausing oscilloscope must reset _lastPointTime');
});

// 41. Виброустойчивый тап по кнопке «Штатно (ЭБУ)»: срабатывает на pointerup (<= 18px), дедуплицирует click, игнорирует скролл
test('M73Application touch tap handler fires releaseRegulator on <=18px jitter, dedups click, ignores scroll', () => {
  const { app, listeners, makeElement } = makeTestApp();
  const relCalls = [];
  app.releaseRegulator = (key) => relCalls.push(key);

  const btn = makeElement('btnRelIdle');
  btn.setAttribute('data-reg-release', 'idleRpm');
  btn.closest = (sel) => sel.includes('data-reg-release') ? btn : null;

  const fire = (type, ev) => (listeners.document.get(type) || []).forEach(fn => fn(ev));

  // 1) Тап со сдвигом 12px (вибрация на заведённом двигателе) -> срабатывает сразу на pointerup без click
  fire('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 200, target: btn });
  fire('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 109, clientY: 208, target: btn });
  assert.deepStrictEqual(relCalls, ['idleRpm'], 'touch tap with 12px jitter must trigger releaseRegulator immediately');

  // 2) Последующий синтетический click от браузера в пределах 550 мс дедуплицируется
  fire('click', { target: btn });
  assert.deepStrictEqual(relCalls, ['idleRpm'], 'trailing synthetic click must be deduplicated');

  // 3) Свайп/скролл (>18px) НЕ должен вызывать releaseRegulator
  fire('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 100, clientY: 200, target: btn });
  fire('pointerup', { pointerType: 'touch', pointerId: 2, clientX: 100, clientY: 235, target: btn });
  assert.deepStrictEqual(relCalls, ['idleRpm'], 'scroll gesture (>18px) must NOT trigger releaseRegulator');
});

// 42. AT AT 0 отправляется перед AT ST 40 в _tryFastKlineReinit, setActuatorSetpoint и releaseActuatorControl
test('AT AT 0 is sent before AT ST 40 in _tryFastKlineReinit, setActuatorSetpoint, and releaseActuatorControl', async () => {
  const { app } = makeTestApp();
  const frameHex = buildSample6101Hex();
  app.isPolling = true;
  app.elm = makeFakeElm(async (cmd) => {
    if (cmd === 'ATFI') return 'BUS INIT: OK';
    if (cmd === '2101' || cmd === '21011') return frameHex;
    if (cmd === '30420764') return '70420764';
    if (cmd === '304200') return '70420064';
    return 'OK';
  });
  app.m73.elm = app.elm;
  app.m73.isInitialized = true;

  await app._tryFastKlineReinit('bg-resume');
  const reinitCmds = app.elm.sent.map(s => s.cmd);
  assert.ok(reinitCmds.indexOf('AT AT 0') >= 0 && reinitCmds.indexOf('AT AT 0') < reinitCmds.indexOf('ATFI'), '_tryFastKlineReinit must send AT AT 0 before ATFI');

  app.elm.sent.length = 0;
  app.m73._regulatorBusActive = false;
  await app.m73.setActuatorSetpoint('42', 0x64, { keepBusConfig: true });
  const setCmds = app.elm.sent.map(s => s.cmd);
  assert.ok(setCmds.indexOf('AT AT 0') >= 0 && setCmds.indexOf('AT AT 0') < setCmds.indexOf('AT ST 40'), 'setActuatorSetpoint must send AT AT 0 before AT ST 40');

  app.elm.sent.length = 0;
  app.m73._regulatorBusActive = false;
  await app.m73.releaseActuatorControl('42');
  const relCmds = app.elm.sent.map(s => s.cmd);
  assert.ok(relCmds.indexOf('AT AT 0') >= 0 && relCmds.indexOf('AT AT 0') < relCmds.indexOf('AT ST 40'), 'releaseActuatorControl must send AT AT 0 before AT ST 40');
});

function makeMockCapacitor(overrides = {}) {
  const calls = [];
  const listeners = new Map();
  const plugin = {
    async startScan(arg) { calls.push(['startScan', arg]); },
    async stopScan() { calls.push(['stopScan']); },
    async connect(arg) { calls.push(['connect', arg]); return { id: arg.deviceId, name: 'MockELM' }; },
    async disconnect() { calls.push(['disconnect']); },
    async send(arg) {
      calls.push(['send', arg]);
      if (overrides.onSend) return overrides.onSend(arg);
      return { response: 'OK', rttMs: 12, zeroRxTimeouts: 0 };
    },
    async isConnected() { calls.push(['isConnected']); return { connected: true, id: 'UUID-1', name: 'MockELM', zeroRxTimeouts: 0 }; },
    async setKeepScreenOn(arg) { calls.push(['setKeepScreenOn', arg]); },
    async setAudioKeepAlive(arg) { calls.push(['setAudioKeepAlive', arg]); },
    async configureBackgroundPolling(arg) { calls.push(['configureBackgroundPolling', arg]); },
    async startBackgroundPolling() { calls.push(['startBackgroundPolling']); },
    async stopBackgroundPolling() {
      calls.push(['stopBackgroundPolling']);
      return overrides.stopResult || { sessionFile: '', tripId: 0, tripStartedAt: 0, frames: [], events: [], releasedRegulatorId: '', bleConnected: true };
    },
    async getPendingBackgroundLog() {
      calls.push(['getPendingBackgroundLog']);
      return overrides.pendingLog || { hasPending: false };
    },
    async clearPendingBackgroundLog(arg) { calls.push(['clearPendingBackgroundLog', arg]); },
    async saveAndShareFile(arg) { calls.push(['saveAndShareFile', arg]); return { path: `/tmp/${arg.fileName}` }; },
    async getAppInfo() { calls.push(['getAppInfo']); return { platform: 'ios', version: '57.0', build: '1', bundleId: 'io.github.weissvv.prioradiagm73', audioKeepAlive: true }; },
    async addListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
      return { remove() {} };
    }
  };
  return {
    calls,
    listeners,
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: { M73Ble: plugin }
    }
  };
}

// 43. Нативный режим Capacitor: NativeElm327BLE, отключение BackgroundKeeper/audioSession, WakeLock, экспорт CSV и .txt через saveAndShareFile
test('Native Capacitor mode wires NativeElm327BLE, WakeLock, disables BackgroundKeeper/audioSession, routes exports to saveAndShareFile', async () => {
  const mock = makeMockCapacitor();
  const { app, ctx, win } = makeTestApp({ Capacitor: mock.Capacitor });

  assert.strictEqual(app.isNativeApp, true, 'app.isNativeApp must be true');
  assert.ok(app.elm instanceof ctx.NativeElm327BLE, 'app.elm must be NativeElm327BLE');

  // WakeLockManager маршрутизируется в setKeepScreenOn
  await app.wakeLockMgr.request();
  assert.ok(
    mock.calls.some(([fn, arg]) => fn === 'setKeepScreenOn' && arg && arg.enabled === true),
    'WakeLockManager must invoke setKeepScreenOn(true)'
  );

  // BackgroundKeeper и HTML5 audioSession не используются в нативном режиме
  win.navigator.audioSession = { type: 'auto' };
  app.bgKeeper.start();
  app.logger._enableBackgroundMode();
  assert.strictEqual(win.navigator.audioSession.type, 'auto', 'native mode must NOT mutate navigator.audioSession');

  // Экспорт CSV и RawCommandLogger.shareOrDownloadText идут в M73Ble.saveAndShareFile
  app.logger.start();
  const parsed = app.m73.parseFrame2101(buildSample6101Hex());
  app.logger.addPoint(parsed, { timestampMs: app.logger.startWallTime + 100, intervalMs: 25, skipCadence: true });
  await app.logger.exportToCsv();

  const csvCall = mock.calls.find(([fn]) => fn === 'saveAndShareFile');
  assert.ok(csvCall, 'exportToCsv must call M73Ble.saveAndShareFile in native mode');
  const decodedCsv = Buffer.from(csvCall[1].base64Data, 'base64').toString('utf8');
  assert.ok(decodedCsv.includes('Обороты') && decodedCsv.includes('840'), 'CSV base64 payload must contain headers and telemetry');

  mock.calls.length = 0;
  app.rawLogger.record('info', 'TEST_RAW_LINE');
  await app.rawLogger.shareOrDownloadText('TEST_LOG_BODY', 'test_raw.txt');
  const txtCall = mock.calls.find(([fn]) => fn === 'saveAndShareFile');
  assert.ok(txtCall && txtCall[1].fileName === 'test_raw.txt', 'RawCommandLogger must call saveAndShareFile');
  assert.strictEqual(Buffer.from(txtCall[1].base64Data, 'base64').toString('utf8'), '\uFEFFTEST_LOG_BODY');
});

// 44. NativeElm327BLE помечает BG_HANDOFF как err.isBgHandoff и _pollLoop не плодит ложные POLL_FAIL
test('NativeElm327BLE marks BG_HANDOFF errors and _pollLoop pauses cleanly without POLL_FAIL', async () => {
  let rejectWithHandoff = true;
  const mock = makeMockCapacitor({
    onSend: () => {
      if (rejectWithHandoff) throw new Error('BG_HANDOFF');
      return { response: buildSample6101Hex(), rttMs: 20, zeroRxTimeouts: 0 };
    }
  });
  const { app, doc } = makeTestApp({ Capacitor: mock.Capacitor });
  app.elm.isConnected = true;

  let caught = null;
  try {
    await app.elm.send('21011', 1200);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught && caught.isBgHandoff === true, 'BG_HANDOFF must set err.isBgHandoff = true');
  assert.strictEqual(app.elm.consecutiveZeroRxTimeouts, 0, 'BG_HANDOFF must not increment consecutiveZeroRxTimeouts');

  app.isPolling = true;
  app.m73.isInitialized = true;
  app.currentTab = 'tab-dashboard';
  app._waitWhileHidden = async () => {
    app.isPolling = false;
  };
  await app._pollLoop();
  const textDump = app.rawLogger.getTail(100).map(e => `${e.type}:${e.msg}`).join('\n');
  assert.ok(!textDump.includes('POLL_FAIL'), `BG_HANDOFF must not log POLL_FAIL, got:\n${textDump}`);
  assert.ok(textDump.includes('POLL_PAUSED_BG'), '_pollLoop must transition to POLL_PAUSED_BG on BG_HANDOFF');
  assert.strictEqual(doc.visibilityState, 'visible');
});

// 45. TripLogger.addPoint с явным timestampMs и intervalMs рассчитывает точный elapsedSec и колонку 65
test('TripLogger.addPoint computes exact elapsedSec and intervalMs column when options are provided', () => {
  const { app } = makeTestApp();
  const parsed = app.m73.parseFrame2101(buildSample6101Hex());
  app.logger.start();
  const t0 = app.logger.startWallTime;

  // Проверяем, что с skipCadence: true близкие по времени (10 мс) фоновые кадры не отбрасываются и сохраняют точный интервал
  app.logger.addPoint(parsed, { timestampMs: t0, intervalMs: 30, skipCadence: true });
  app.logger.addPoint(parsed, { timestampMs: t0 + 150, intervalMs: 42, skipCadence: true });
  app.logger.addPoint(parsed, { timestampMs: t0 + 170, intervalMs: 20, skipCadence: true });

  assert.strictEqual(app.logger.records.length, 3, 'all 3 background points must be recorded');
  assert.strictEqual(app.logger.records[1][0], 0.15, 'tuple[0] must be exact elapsedSec');
  assert.strictEqual(app.logger.records[1][65], 42, 'tuple[65] must preserve rttMs/intervalMs');
  assert.strictEqual(app.logger.records[2][0], 0.17);
  assert.strictEqual(app.logger.records[2][65], 20);
});

// 46. Возврат из фона и аварийное восстановление доклеивают кадры в TripStorage без дубликатов
test('Foreground resume and crash-recovery import frames, update peakRpm, clear regulator, and merge tail without duplicates', async () => {
  const baseHex = buildSample6101Hex();
  const highRpmHex = baseHex.slice(0, 18) + '32' + baseHex.slice(20); // 50 * 40 = 2000 об/мин
  const t0 = 1700000000000;

  let savedCalls = [];
  const mock = makeMockCapacitor({
    stopResult: {
      sessionFile: 'bg_100.jsonl',
      tripId: t0,
      tripStartedAt: t0,
      pollCmd: '21011',
      frames: [
        { timestampMs: t0 + 500, rttMs: 28, hex: baseHex },
        { timestampMs: t0 + 1000, rttMs: 31, hex: highRpmHex }
      ],
      events: [{ timestampMs: t0 + 400, level: 'sys', msg: 'NATIVE_BG_POLL_START' }],
      releasedRegulatorId: '41',
      busDirty: false,
      bleConnected: true
    },
    pendingLog: {
      hasPending: true,
      sessionFile: 'bg_recovery.jsonl',
      tripId: t0,
      tripStartedAt: t0,
      pollCmd: '21011',
      frames: [
        { timestampMs: t0 + 1000, rttMs: 25, hex: baseHex },      // дубликат lastExistingSec=1.0 -> должен быть отброшен
        { timestampMs: t0 + 2000, rttMs: 33, hex: highRpmHex }    // новый хвост -> должен добавиться
      ],
      events: []
    }
  });

  const { app } = makeTestApp({ Capacitor: mock.Capacitor });
  app.elm.isConnected = true;
  app.m73.isInitialized = true;
  app.logger.start();
  app.logger.startWallTime = t0;
  app.logger.currentTripId = t0;
  app.logger.saveCheckpoint = async () => ({ id: t0, pointCount: app.logger.records.length, maxRpm: app.peakRpm });
  app.activeRegulator = { idHex: '41', name: 'ХХ', busActive: true };

  await app._resumeFromNativeBackground();
  assert.strictEqual(app.logger.records.length, 2, 'resume must import both background frames');
  assert.strictEqual(app.peakRpm, 2000, 'resume must update peakRpm from imported frames');
  assert.strictEqual(app.activeRegulator, null, 'resume must clear activeRegulator released in background');
  assert.ok(
    app.rawLogger.getTail(100).some(e => e.msg.includes('NATIVE_BG_POLL_START')),
    'resume must append native background events to rawLogger'
  );
  assert.ok(
    mock.calls.some(([fn, arg]) => fn === 'clearPendingBackgroundLog' && arg && arg.sessionFile === 'bg_100.jsonl'),
    'resume must clear processed sessionFile'
  );

  // Аварийное восстановление после выгрузки приложения (дозапись хвоста без дублирования t0+1000)
  const existingTuple = app.logger.buildTuple(app.m73.parseFrame2101(baseHex), 1.0, 20);
  app.logger.storage.getTrip = async (id) => (id === t0 ? { id: t0, maxRpm: 900, records: [existingTuple] } : null);
  app.logger.storage.saveTrip = async (records, maxRpm, existingId, skipPrune, fromIndex) => {
    savedCalls.push({ records, maxRpm, existingId, skipPrune, fromIndex });
    return { id: existingId, pointCount: records.length, maxRpm };
  };

  await app._checkPendingNativeBackgroundLogs();
  assert.strictEqual(savedCalls.length, 1, 'crash recovery must call saveTrip once');
  assert.strictEqual(savedCalls[0].records.length, 2, 'tail merge must skip duplicate <= 1.01s and append new 2.0s point');
  assert.strictEqual(savedCalls[0].fromIndex, 1, 'fromIndex must equal existing.records.length');
  assert.strictEqual(savedCalls[0].maxRpm, 2000, 'merged maxRpm must reflect higher RPM in tail');
  assert.ok(
    mock.calls.some(([fn, arg]) => fn === 'clearPendingBackgroundLog' && arg && arg.sessionFile === 'bg_recovery.jsonl'),
    'crash recovery must delete processed pending session file'
  );
});

// 47. CLI-скрипты scripts/prepare-ios.mjs и scripts/update-source-json.mjs (ESM, Info.plist, SHA256/size)
test('scripts/prepare-ios.mjs and scripts/update-source-json.mjs work end-to-end in temp dir', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm73-ios-scripts-'));
  try {
    const outWww = path.join(tmpDir, 'www');
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-ios.mjs'), '--out-dir', outWww], { stdio: 'pipe' });
    assert.ok(fs.existsSync(path.join(outWww, 'index.html')), 'www/index.html must be copied');
    assert.ok(fs.existsSync(path.join(outWww, 'native-ble.js')), 'www/native-ble.js must be copied');
    assert.ok(!fs.existsSync(path.join(outWww, 'sw.js')), 'www/sw.js must NOT be copied to native bundle');

    const fakeIosAppDir = path.join(tmpDir, 'ios', 'App', 'App');
    fs.mkdirSync(fakeIosAppDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeIosAppDir, 'capacitor.config.json'),
      JSON.stringify({ appId: 'io.github.weissvv.prioradiagm73', packageClassList: ['M73BlePlugin'] }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(fakeIosAppDir, 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleShortVersionString</key>\n\t<string>1.0</string>\n\t<key>CFBundleVersion</key>\n\t<string>1</string>\n</dict>\n</plist>\n',
      'utf8'
    );

    execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'prepare-ios.mjs'), '--post-sync', '--ios-dir', path.join(tmpDir, 'ios'), '--version', '57.5', '--build', '7'],
      { stdio: 'pipe' }
    );
    const plistOut = fs.readFileSync(path.join(fakeIosAppDir, 'Info.plist'), 'utf8');
    assert.ok(plistOut.includes('<string>bluetooth-central</string>'), 'Info.plist must include bluetooth-central');
    assert.ok(plistOut.includes('<string>audio</string>'), 'Info.plist must include audio');
    assert.ok(plistOut.includes('<key>NSBluetoothAlwaysUsageDescription</key>'), 'Info.plist must include NSBluetoothAlwaysUsageDescription');
    assert.ok(plistOut.includes('<key>UIFileSharingEnabled</key>\n\t<true/>'), 'Info.plist must enable UIFileSharingEnabled');
    assert.ok(plistOut.includes('<key>CFBundleDisplayName</key>\n\t<string>M73 Diag</string>'), 'Info.plist must set ASCII CFBundleDisplayName');
    assert.ok(plistOut.includes('<key>CFBundleName</key>\n\t<string>M73 Diag</string>'), 'Info.plist must set ASCII CFBundleName');
    assert.ok(plistOut.includes('<string>57.5</string>') && plistOut.includes('<string>7</string>'), 'Info.plist must update version and build');

    const fakeIpa = path.join(tmpDir, 'PrioraDiagM73-v57.5-unsigned.ipa');
    const ipaBytes = Buffer.from('FAKE_IPA_BINARY_PAYLOAD_V57');
    fs.writeFileSync(fakeIpa, ipaBytes);
    const expectedSha = crypto.createHash('sha256').update(ipaBytes).digest('hex');

    const tmpSource = path.join(tmpDir, 'source.json');
    fs.copyFileSync(path.join(ROOT, 'source.json'), tmpSource);

    const runUpdate = () => execFileSync(
      process.execPath,
      [
        path.join(ROOT, 'scripts', 'update-source-json.mjs'),
        '--version', '57.5',
        '--build', '7',
        '--ipa', fakeIpa,
        '--download-url', 'https://example.com/app.ipa',
        '--source', tmpSource
      ],
      { stdio: 'pipe' }
    );
    runUpdate();
    runUpdate(); // повторный запуск должен дедуплицировать версию+билд

    const updated = JSON.parse(fs.readFileSync(tmpSource, 'utf8'));
    assert.strictEqual(
      updated.apps[0].versions.filter(v => v.version === '57.5' && v.buildVersion === '7').length,
      1,
      'duplicate version+build must be deduplicated'
    );
    assert.strictEqual(updated.apps[0].name, 'M73 Diag');
    assert.strictEqual(updated.apps[0].versions[0].version, '57.5');
    assert.strictEqual(updated.apps[0].versions[0].buildVersion, '7');
    assert.strictEqual(updated.apps[0].versions[0].size, ipaBytes.length);
    assert.strictEqual(updated.apps[0].versions[0].sha256, expectedSha);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 48. v57.2: RTT в NativeElm327BLE, гонка BG_HANDOFF при visible, монотонность доклейки, 45k RawLogger и скрытие Евро-2
test('NativeElm327BLE records RTT, _waitWhileHidden holds on _nativeBgActive race, resume skips stale timestamps, and Euro2 hides rows', async () => {
  const baseHex = buildSample6101Hex();
  const mock = makeMockCapacitor({
    onSend: (arg) => {
      if (arg.cmd === '21011') return { response: baseHex, rttMs: 247, zeroRxTimeouts: 0 };
      return { response: 'OK', rttMs: 35, zeroRxTimeouts: 0 };
    }
  });
  const { app, ctx, doc } = makeTestApp({ Capacitor: mock.Capacitor });
  assert.strictEqual(app.rawLogger.capacity, 45000, 'rawLogger default capacity must be 45000');

  app.elm.isConnected = true;
  await app.elm.send('21011', 1200);
  const tail = app.rawLogger.getTail(10);
  const rxEntry = tail.find(e => e.type === 'rx');
  assert.ok(rxEntry && rxEntry.rtt === 247, 'NativeElm327BLE must forward rttMs to RawCommandLogger');
  const formattedRx = ctx.RawCommandLogger.formatTerminalLine(rxEntry);
  assert.ok(formattedRx.includes('247ms'), `formatted raw log line must show 247ms RTT, got: ${formattedRx}`);

  // Гонка BG_HANDOFF при visibilityState === 'visible' (didEnterBackground на 2мс раньше visibilitychange)
  assert.strictEqual(doc.visibilityState, 'visible');
  app.isPolling = true;
  app._nativeBgActive = true;
  let waitResolvedEarly = false;
  const waitPromise = app._waitWhileHidden().then(() => { waitResolvedEarly = true; });
  await Promise.resolve();
  assert.strictEqual(waitResolvedEarly, false, '_waitWhileHidden must stay paused while _nativeBgActive is true even if visibilityState is visible');
  app._nativeBgActive = false;
  app._wakeBgPause();
  await waitPromise;
  assert.strictEqual(waitResolvedEarly, true, '_waitWhileHidden must wake when _nativeBgActive clears and _wakeBgPause runs');

  // Строгая монотонность при _resumeFromNativeBackground (устаревший timestamp <= последнего отбрасывается)
  const t0 = 1700000000000;
  app.logger.start();
  app.logger.startWallTime = t0;
  app.logger.currentTripId = t0;
  app.logger.addPoint(app.m73.parseFrame2101(baseHex), { timestampMs: t0 + 1000, intervalMs: 250, skipCadence: true });
  mock.Capacitor.Plugins.M73Ble.stopBackgroundPolling = async () => ({
    sessionFile: 'bg_mono.jsonl',
    tripId: t0,
    tripStartedAt: t0,
    pollCmd: '21011',
    frames: [
      { timestampMs: t0 + 800, rttMs: 240, hex: baseHex },  // старше уже записанной t0+1000 -> должен отброситься
      { timestampMs: t0 + 1300, rttMs: 260, hex: baseHex }  // новее -> должен добавиться
    ],
    events: [],
    releasedRegulatorId: '',
    busDirty: false,
    bleConnected: true
  });
  app.logger.saveCheckpoint = async () => null;
  await app._resumeFromNativeBackground();
  assert.strictEqual(app.logger.records.length, 2, 'resume must skip older frame and append only monotonic frame');
  assert.strictEqual(app.logger.records[1][0], 1.3);

  // Режим Евро-2 скрывает ДК2 и нагреватель ДК2
  app.isEuro2Mode = true;
  app._applyEuro2ModeUI();
  assert.strictEqual(app.rowAdcO2_2.hidden, true, 'Euro-2 mode must hide rowAdcO2_2');
  assert.strictEqual(app.rowAdcO2Resist2.hidden, true, 'Euro-2 mode must hide rowAdcO2Resist2');
  assert.ok(app.rowAdcO2_2.classList.contains('adc-row-muted'));
  app.isEuro2Mode = false;
  app._applyEuro2ModeUI();
  assert.strictEqual(app.rowAdcO2_2.hidden, false, 'Non-Euro-2 mode must unhide rowAdcO2_2');
});

// 49. v57.4: Монохромный док, полировка осциллографа/виджетов/терминала, тост (.visible) и режим уведомлений (confirmDialogMono)
test('v57.4 UI polish: monochrome dock, SVG resize, toast, alert monoText, and purge unit format', async () => {
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
  const widgetsSrc = fs.readFileSync(path.join(ROOT, 'dashboard-widgets.js'), 'utf8');

  assert.ok(!cssSrc.includes('.dock-glider::after'), 'Monochrome dock must remove .dock-glider::after blue indicator');
  assert.ok(cssSrc.includes('.app-toast.visible'), 'styles.css must define .app-toast.visible matching showToast()');
  assert.ok(cssSrc.includes('word-break: normal;') && cssSrc.includes('overflow-wrap: anywhere;'), 'Terminal must wrap cleanly without break-all');
  assert.ok(!widgetsSrc.includes("'⤢'"), 'Jiggle resize button must use crisp SVG instead of ⤢ glyph');
  assert.ok(htmlSrc.includes('<option value="o2Volt">ДК1</option>'), 'Mini oscilloscope widget select must use compact label ДК1');
  assert.ok(htmlSrc.includes('id="confirmDialogMono" class="confirm-modal-mono" hidden'), 'confirmDialogMono must use hidden attribute instead of inline display:none');
  assert.ok(!htmlSrc.includes('id="confirmDialogMono" class="confirm-modal-mono" style="display: none;"'), 'confirmDialogMono must not use inline display:none');

  const { app, getOrCreateEl } = makeTestApp();
  app.showToast('Тестовое уведомление', 1000);
  const toastEl = getOrCreateEl('appToast');
  assert.strictEqual(toastEl.textContent, 'Тестовое уведомление');
  assert.ok(toastEl.classList.contains('visible'), 'showToast must mark #appToast visible');
  if (app._toastTimer) {
    clearTimeout(app._toastTimer);
    app._toastTimer = null;
  }

  app.regulatorValues.purge = 20;
  app.adjustRegulator('purge', 10);
  assert.strictEqual(getOrCreateEl('regValPurge').textContent, '30%', 'Purge unit % must have no space before %');

  const modalEnv = loadAppContext();
  const modalApp = vm.runInContext('new M73Application()', modalEnv.ctx);
  const alertPromise = modalApp.showAlert('Тело', { title: 'О программе', monoText: 'Bundle ID: io.test.m73' });
  const modalEl = modalEnv.getOrCreateEl('modalConfirmDialog');
  const monoEl = modalEnv.getOrCreateEl('confirmDialogMono');
  assert.ok(modalEl.classList.contains('is-alert-mode'), 'showAlert must toggle is-alert-mode');
  assert.strictEqual(monoEl.hidden, false);
  assert.strictEqual(monoEl.textContent, 'Bundle ID: io.test.m73');
  modalApp._closeConfirm(true);
  await alertPromise;

  const confirmPromise = modalApp.showConfirm('Подтвердить?');
  assert.strictEqual(modalEl.classList.contains('is-alert-mode'), false, 'showConfirm must clear is-alert-mode');
  assert.strictEqual(monoEl.hidden, true);
  modalApp._closeConfirm(false);
  await confirmPromise;
});

// 50. v57.5: Кросс-проверка DOM ID/CSS-классов, безопасность GitHub Actions и Swift BLE контракты
test('v57.5 static integrity: DOM IDs, CSS classes, CI injection guard, and Swift handoff safety', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const widgetsSrc = fs.readFileSync(path.join(ROOT, 'dashboard-widgets.js'), 'utf8');
  const ciSrc = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ios-release.yml'), 'utf8');
  const transportSwift = fs.readFileSync(
    path.join(ROOT, 'native', 'm73-ble-plugin', 'ios', 'Sources', 'M73BlePlugin', 'BleTransportManager.swift'),
    'utf8'
  );
  const pollerSwift = fs.readFileSync(
    path.join(ROOT, 'native', 'm73-ble-plugin', 'ios', 'Sources', 'M73BlePlugin', 'BackgroundPoller.swift'),
    'utf8'
  );

  const htmlIds = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), m => m[1]));
  for (const [fname, src] of [['app.js', appSrc], ['dashboard-widgets.js', widgetsSrc]]) {
    for (const m of src.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      assert.ok(htmlIds.has(m[1]), `${fname} references missing DOM id #${m[1]}`);
    }
    for (const m of src.matchAll(/classList\.(?:add|remove|toggle|contains)\(\s*['"]([^'"]+)['"]/g)) {
      const cls = m[1];
      const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const inCss = new RegExp(`\\.${escaped}(?![\\w-])`).test(css);
      const inHtml = new RegExp(`class="[^"]*\\b${escaped}\\b`).test(html);
      assert.ok(inCss || inHtml, `${fname} toggles unknown CSS class .${cls}`);
    }
  }

  assert.ok(!/RAW_VER="\$\{\{\s*inputs\.version/.test(ciSrc), 'CI must not interpolate inputs.version directly in bash');
  assert.ok(!/--version "\$\{\{\s*steps\.meta/.test(ciSrc), 'CI must pass steps.meta outputs via env:');
  assert.ok(ciSrc.includes('publish-ios-release:'), 'CI must isolate contents:write in publish-ios-release job');
  assert.ok(ciSrc.includes('Payload/App.app/public/index.html') && ciSrc.includes('Payload/App.app/public/sw.js'), 'CI must verify .ipa web assets');

  assert.ok(transportSwift.includes('if fromBackground && !self.backgroundSessionActive'), 'Swift send() must block stale background commands');
  assert.ok(transportSwift.includes('func interruptBackgroundPendingForForeground()'), 'Swift must interrupt pending bg commands on resume');
  assert.ok(transportSwift.includes('pendingRestoredPeripheral'), 'Swift State Restoration must defer discoverServices until poweredOn');
  assert.ok(transportSwift.includes('pendingPrioritizedServiceUUIDs.isEmpty'), 'Swift must wait for prioritized profiles before fallback');
  assert.ok(pollerSwift.includes('extractCleanFrameHex') && pollerSwift.includes('stripPending78') && pollerSwift.includes('sessionToken'), 'BackgroundPoller must use clean frame extraction, 7F3078 stripping, and sessionToken');
});

// 51. v57.5: Защита _shouldArmNativeBg, безопасный crash recovery (.jsonl) без мутации latestData и TIMEOUT_N
test('v57.5 safety: _shouldArmNativeBg blocks busy/terminal, crash recovery preserves file on dismiss & keeps live latestData, native TIMEOUT_N syncs', async () => {
  const baseHex = buildSample6101Hex();
  let clearCalls = [];
  const mock = makeMockCapacitor({
    onSend: () => {
      const err = new Error('Таймаут ответа от ELM327 на команду: 2101');
      err.code = 'TIMEOUT_0';
      throw err;
    }
  });
  mock.Capacitor.Plugins.M73Ble.clearPendingBackgroundLog = async (arg) => {
    clearCalls.push(arg);
  };
  mock.Capacitor.Plugins.M73Ble.getPendingBackgroundLog = async () => ({
    hasPending: true,
    sessionFile: 'bg_crash_test.jsonl',
    tripId: 1700001000000,
    tripStartedAt: 1700001000000,
    pollCmd: '21011',
    frames: [{ timestampMs: 1700001001000, rttMs: 120, hex: baseHex }],
    events: [{ timestampMs: 1700001000500, level: 'warn', msg: 'NATIVE_BG_POLL_FAIL #1' }]
  });

  const env = loadAppContext({ Capacitor: mock.Capacitor, setTimeout: () => 0, clearTimeout: () => {} });
  const app = vm.runInContext('new M73Application()', env.ctx);
  app.delay = async () => {};
  app.elm.isConnected = true;
  app.m73.isInitialized = true;
  app.logger.isRecording = true;

  assert.strictEqual(app._shouldArmNativeBg(), true, 'Should arm when connected, initialized, recording, and idle');
  app.isActuatorBusy = true;
  assert.strictEqual(app._shouldArmNativeBg(), false, 'Must NOT arm BackgroundPoller while isActuatorBusy is true');
  app.isActuatorBusy = false;
  app._terminalDirtySession = true;
  assert.strictEqual(app._shouldArmNativeBg(), false, 'Must NOT arm BackgroundPoller while terminal session is dirty');
  app._terminalDirtySession = false;

  // Native TIMEOUT_0 (partial RX) не инкрементирует consecutiveZeroRxTimeouts, но учитывается в rawLogger.stats.timeout
  await assert.rejects(() => app.elm.send('2101', 1200), /Таймаут/);
  assert.strictEqual(app.elm.consecutiveZeroRxTimeouts, 0, 'TIMEOUT_0 must sync consecutiveZeroRxTimeouts to 0');
  assert.strictEqual(app.rawLogger.stats.timeout, 1, 'Native timeout must increment rawLogger.stats.timeout');

  // Dismiss по фону (explicitCancel: false) НЕ удаляет pending .jsonl
  const pDismiss = app._checkPendingNativeBackgroundLogs();
  for (let i = 0; i < 20 && !app._confirmResolve; i++) await Promise.resolve();
  assert.ok(app._confirmResolve, 'showConfirm must be open for crash recovery dismiss test');
  app._closeConfirm(false, { explicitCancel: false });
  await pDismiss;
  assert.strictEqual(clearCalls.length, 0, 'Backdrop/Escape dismiss must NOT delete pending .jsonl backup');

  // Восстановление не должно мутировать живой m73.latestData и должно сохранить timestampMs событий
  app.m73.latestData.rpm = 3200;
  let savedTripCall = null;
  app.logger.storage.getTrip = async () => null;
  app.logger.storage.saveTrip = async (recs, maxRpm, tripId) => {
    savedTripCall = { count: recs.length, maxRpm, tripId };
    return { id: tripId, pointCount: recs.length, maxRpm, dateStr: '04.12.2026 15:00' };
  };
  const pRestore = app._checkPendingNativeBackgroundLogs();
  for (let i = 0; i < 20 && !app._confirmResolve; i++) await Promise.resolve();
  assert.ok(app._confirmResolve, 'showConfirm must be open for crash recovery restore test');
  app._closeConfirm(true, { explicitCancel: false });
  await pRestore;
  assert.strictEqual(app.m73.latestData.rpm, 3200, 'Crash recovery must NOT overwrite live m73.latestData');
  assert.ok(savedTripCall && savedTripCall.count === 1, 'Crash recovery must save recovered frame');
  const bgEv = app.rawLogger.getTail(20).find(e => e.msg && e.msg.includes('NATIVE_BG_POLL_FAIL'));
  assert.ok(bgEv && bgEv.ts === 1700001000500, 'Recovered [BG] event must preserve original timestampMs');
  // Закрываем итоговый alert
  app._closeConfirm(true);
});

// 52. v57.5: TripStorage UnknownError retry, монотонность NTP в TripLogger и защита sw.js от captive-портала/редиректов
test('v57.5 storage & SW hardening: UnknownError retry, NTP monotonic elapsedSec, captive portal reject, and cleanRedirectedResponse headers', async () => {
  const { ctx } = loadAppContext();
  const storage = vm.runInContext('new TripStorage()', ctx);
  let openCount = 0;
  storage._openDb = async () => {
    openCount++;
    const db = { id: openCount, close() {} };
    storage.db = db;
    return db;
  };
  let calls = 0;
  const res = await storage._withDb(async () => {
    calls++;
    if (calls === 1) {
      const e = new Error('Connection to Indexed Database server lost');
      e.name = 'UnknownError';
      throw e;
    }
    return 'recovered';
  });
  assert.strictEqual(res, 'recovered');
  assert.strictEqual(openCount, 2, '_withDb must reopen DB on WebKit UnknownError');

  const logger = new ctx.TripLogger();
  logger.start();
  const t0 = 1700000000000;
  logger.startWallTime = t0;
  logger.addPoint({ rpm: 2400 }, { timestampMs: t0 + 5000, skipCadence: true, skipCheckpoint: true });
  logger.addPoint({ rpm: 1800 }, { timestampMs: t0 + 2000, skipCadence: true, skipCheckpoint: true }); // NTP откат часов назад
  assert.strictEqual(logger.records[0][0], 5);
  assert.strictEqual(logger.records[1][0], 5, 'elapsedSec must remain monotonic on backwards NTP clock step');
  assert.strictEqual(logger.tripMaxRpm, 2400, 'TripLogger must track tripMaxRpm internally');

  // Тестируем функции sw.js в изолированном VM-контексте
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  class FakeHeaders {
    constructor(init = {}) {
      this._m = new Map();
      if (init instanceof FakeHeaders) {
        init._m.forEach((v, k) => this._m.set(k, v));
      } else {
        Object.entries(init).forEach(([k, v]) => this._m.set(k.toLowerCase(), v));
      }
    }
    get(k) { return this._m.get(k.toLowerCase()) || null; }
    delete(k) { this._m.delete(k.toLowerCase()); }
    has(k) { return this._m.has(k.toLowerCase()); }
  }
  class FakeResponse {
    constructor(body, opts = {}) {
      this.body = body;
      this.status = opts.status || 200;
      this.statusText = opts.statusText || 'OK';
      this.headers = opts.headers instanceof FakeHeaders ? opts.headers : new FakeHeaders(opts.headers);
      this.redirected = Boolean(opts.redirected);
    }
    async arrayBuffer() { return new ArrayBuffer(4); }
  }
  const swCtx = vm.createContext({
    self: {
      location: { origin: 'https://example.com' },
      addEventListener() {},
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() }
    },
    Headers: FakeHeaders,
    Response: FakeResponse,
    Request: class {},
    URL,
    caches: {},
    fetch: async () => new FakeResponse('', { status: 200 }),
    console
  });
  vm.runInContext(swSrc, swCtx, { filename: 'sw.js' });

  const captiveHtml = new FakeResponse('<html>Login</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  const validJs = new FakeResponse('console.log(1)', { status: 200, headers: { 'content-type': 'application/javascript' } });
  assert.strictEqual(swCtx.isValidResponseForUrl('./app.js?v=57.5', captiveHtml), false, 'SW must reject captive portal text/html for .js');
  assert.strictEqual(swCtx.isValidResponseForUrl('./app.js?v=57.5', validJs), true, 'SW must accept application/javascript for .js');

  const redirectedGzip = new FakeResponse('<html></html>', {
    status: 200,
    redirected: true,
    headers: { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': '123' }
  });
  const cleaned = await swCtx.cleanRedirectedResponse(redirectedGzip);
  assert.strictEqual(cleaned.headers.has('content-encoding'), false, 'cleanRedirectedResponse must strip content-encoding');
  assert.strictEqual(cleaned.headers.has('content-length'), false, 'cleanRedirectedResponse must strip content-length');
});

// 53. v57.5: Остановка RAF осциллографа при _lastPointTime===0, безопасный Info.plist upsert и дедупликация source.json по downloadURL
test('v57.5 widgets & iOS scripts: osc RAF stops without stream, Info.plist upsert handles nested dict & $&, source.json deduplicates downloadURL', async () => {
  const { app, win, getOrCreateEl } = makeTestApp();
  let rafCount = 0;
  let lastCb = null;
  win.requestAnimationFrame = (cb) => { rafCount++; lastCb = cb; return rafCount; };
  const dash = getOrCreateEl('tab-dashboard');
  dash.classList.add('active');
  getOrCreateEl('canvasO2');

  const wm = app.widgetManager;
  wm.oscHistory = [0.2, 0.7];
  wm.isOscPaused = false;
  wm._lastPointTime = 0;
  wm.drawOscilloscope = () => {};
  wm.ensureOscLoop();
  assert.strictEqual(rafCount, 1);
  lastCb(performance.now());
  assert.strictEqual(rafCount, 1, 'ensureOscLoop must NOT reschedule RAF infinitely when _lastPointTime === 0');
  assert.strictEqual(wm._oscAnimId, null);

  // Проверка patchInfoPlistXml (вложенный dict + $& + самозакрывающийся тег) и updateSourceJson (downloadURL dedup)
  const { patchInfoPlistXml } = await import(require('url').pathToFileURL(path.join(ROOT, 'scripts', 'prepare-ios.mjs')).href);
  const { updateSourceJson } = await import(require('url').pathToFileURL(path.join(ROOT, 'scripts', 'update-source-json.mjs')).href);

  const samplePlist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>CFBundleURLTypes</key>',
    '\t<array>',
    '\t\t<dict>',
    '\t\t\t<key>CFBundleName</key>',
    '\t\t\t<string>NestedKeepMe</string>',
    '\t\t</dict>',
    '\t</array>',
    '\t<key>CFBundleShortVersionString</key>',
    '\t<string/>',
    '</dict>',
    '</plist>'
  ].join('\n');
  const patched = patchInfoPlistXml(samplePlist, { version: '57.5', build: '11' });
  assert.ok(patched.includes('<string>NestedKeepMe</string>'), 'upsertPlistEntry must NOT overwrite nested dict CFBundleName');
  assert.ok(patched.includes('<key>CFBundleName</key>\n\t<string>M73 Diag</string>'), 'Root CFBundleName must be added');
  assert.ok(patched.includes('<key>CFBundleShortVersionString</key>\n\t<string>57.5</string>'), 'Self-closing <string/> must be replaced cleanly');
  assert.ok(!patched.includes('\t\t<array>'), 'Multi-line UIBackgroundModes must not have doubled tab indent');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm73-source-dedup-'));
  try {
    const fakeIpa = path.join(tmpDir, 'test.ipa');
    fs.writeFileSync(fakeIpa, Buffer.from('IPA_V1'));
    const tmpSource = path.join(tmpDir, 'source.json');
    fs.copyFileSync(path.join(ROOT, 'source.json'), tmpSource);
    updateSourceJson({ version: '57.5', build: '10', ipa: fakeIpa, downloadUrl: 'https://example.com/same.ipa', sourcePath: tmpSource });
    fs.writeFileSync(fakeIpa, Buffer.from('IPA_V2_NEW_SHA'));
    updateSourceJson({ version: '57.5', build: '11', ipa: fakeIpa, downloadUrl: 'https://example.com/same.ipa', sourcePath: tmpSource });
    const parsed = JSON.parse(fs.readFileSync(tmpSource, 'utf8'));
    const sameUrlEntries = parsed.apps[0].versions.filter(v => v.downloadURL === 'https://example.com/same.ipa');
    assert.strictEqual(sameUrlEntries.length, 1, 'updateSourceJson must deduplicate stale entry with same downloadURL');
    assert.strictEqual(sameUrlEntries[0].buildVersion, '11');
    assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(sameUrlEntries[0].date), 'date must be full ISO-8601 UTC timestamp');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 54. Регрессии по боевым iOS-логам: гонка focus/resume/cancel, защита .jsonl, быстрый ATFI на NO DATA и Swift BG↔FG дренаж
test('Field-log fixes: focus/cancel await native bg resume, unimported .jsonl preserved, 4x NO DATA triggers ATFI, and Swift BG/FG drain & verify', async () => {
  const baseHex = buildSample6101Hex();
  const t0 = 1796450077706;
  const order = [];
  let clearCalls = [];

  const mock = makeMockCapacitor({
    stopBgResult: {
      sessionFile: 'bg_focus_race.jsonl',
      tripId: t0,
      tripStartedAt: t0,
      pollCmd: '21011',
      frames: [
        { timestampMs: t0 + 1000, rttMs: 240, hex: baseHex },
        { timestampMs: t0 + 1300, rttMs: 250, hex: baseHex }
      ],
      events: [{ timestampMs: t0 + 500, level: 'sys', msg: 'NATIVE_BG_POLL_START reason=didEnterBackground cmd=21011 reg=none' }],
      releasedRegulatorId: '',
      busDirty: false,
      bleConnected: false
    }
  });
  mock.Capacitor.Plugins.M73Ble.stopBackgroundPolling = async () => {
    order.push('stopBackgroundPolling');
    await Promise.resolve();
    return {
      sessionFile: 'bg_focus_race.jsonl',
      tripId: t0,
      tripStartedAt: t0,
      pollCmd: '21011',
      frames: [
        { timestampMs: t0 + 1000, rttMs: 240, hex: baseHex },
        { timestampMs: t0 + 1300, rttMs: 250, hex: baseHex }
      ],
      events: [{ timestampMs: t0 + 500, level: 'sys', msg: 'NATIVE_BG_POLL_START reason=didEnterBackground cmd=21011 reg=none' }],
      releasedRegulatorId: '',
      busDirty: false,
      bleConnected: false
    };
  };
  mock.Capacitor.Plugins.M73Ble.clearPendingBackgroundLog = async (arg) => {
    clearCalls.push(arg);
  };

  // 1) Гонка window.focus после обрыва BLE в фоне: импорт 5133 кадров должен завершиться ДО performSilentReconnect
  const env = loadAppContext({ Capacitor: mock.Capacitor, setTimeout: () => 0, clearTimeout: () => {} });
  const app = vm.runInContext('new M73Application()', env.ctx);
  app.delay = async () => {};
  app.shouldBeConnected = true;
  app.elm.isConnected = false;
  app.elm.device = { id: 'DEV-1', name: 'OBD BLE', gatt: { connected: false } };
  app.logger.start();
  app.logger.startWallTime = t0;
  app.logger.currentTripId = t0;
  app.logger.saveCheckpoint = async () => {
    order.push('saveCheckpoint');
    return { id: t0, pointCount: app.logger.records.length, maxRpm: app.peakRpm };
  };
  app.performSilentReconnect = async () => {
    order.push('performSilentReconnect');
    assert.strictEqual(app.logger.records.length, 2, 'Background frames must already be imported before performSilentReconnect starts');
  };

  env.ctx.document.visibilityState = 'hidden';
  app._nativeBgActive = true;
  await app.handleUnexpectedDisconnect();
  assert.strictEqual(app._nativeBgPendingResume, true, 'Unexpected disconnect in background must arm _nativeBgPendingResume');

  env.ctx.document.visibilityState = 'visible';
  await app.handleWindowFocus();
  assert.deepStrictEqual(
    order.slice(0, 3),
    ['stopBackgroundPolling', 'saveCheckpoint', 'performSilentReconnect'],
    'handleWindowFocus must finish native background import BEFORE starting reconnect'
  );
  assert.strictEqual(clearCalls.length, 1, 'Imported session file should be cleared after checkpoint');

  // 2) Защита от удаления .jsonl, если запись уже остановлена (isRecording === false)
  clearCalls = [];
  app.logger.isRecording = false;
  app._nativeBgPendingResume = true;
  await app._resumeFromNativeBackground();
  assert.strictEqual(clearCalls.length, 0, 'Must NOT delete bg .jsonl when tripId > 0 frames could not be imported');
  assert.ok(
    app.rawLogger.getTail(20).some(e => e.msg && e.msg.includes('NATIVE_BG_PRESERVED_FILE')),
    'Preserving unimported bg .jsonl must log NATIVE_BG_PRESERVED_FILE'
  );

  // 3) Отмена реконнекта (toggleConnection) должна собрать фоновые кадры ДО elm.disconnect() и stopLogging()
  const cancelOrder = [];
  const env2 = loadAppContext({ Capacitor: mock.Capacitor, setTimeout: () => 0, clearTimeout: () => {} });
  const app2 = vm.runInContext('new M73Application()', env2.ctx);
  app2.delay = async () => {};
  app2.shouldBeConnected = true;
  app2.isReconnecting = true;
  app2._nativeBgPendingResume = true;
  app2.logger.start();
  app2.logger.startWallTime = t0;
  app2.logger.currentTripId = t0;
  app2.logger.saveCheckpoint = async () => {
    cancelOrder.push(`checkpoint:${app2.logger.records.length}`);
    return { id: t0, pointCount: app2.logger.records.length, maxRpm: app2.peakRpm };
  };
  app2.elm.disconnect = async () => {
    cancelOrder.push(`disconnect:${app2.logger.records.length}`);
  };
  app2.stopLogging = async () => {
    cancelOrder.push(`stopLogging:${app2.logger.records.length}`);
    app2.logger.isRecording = false;
  };
  await app2.toggleConnection();
  assert.deepStrictEqual(
    cancelOrder,
    ['checkpoint:2', 'disconnect:2', 'stopLogging:2'],
    'Cancel reconnect must import background frames before disconnect and stopLogging'
  );

  // 4) В активном _pollLoop 4 последовательных NO DATA на tab-dashboard запускают _tryFastKlineReinit сразу на 4-м сбое (не на 10-м)
  const env3 = loadAppContext();
  const app3 = vm.runInContext('new M73Application()', env3.ctx);
  app3.delay = async () => {};
  app3.currentTab = 'tab-dashboard';
  app3.elm.isConnected = true;
  app3.m73.isInitialized = true;
  let noDataCalls = 0;
  let reinitCalledAt = 0;
  app3.m73.sendRawFrame = async () => {
    noDataCalls++;
    return 'NO DATA';
  };
  app3._tryFastKlineReinit = async () => {
    reinitCalledAt = noDataCalls;
    app3.isPolling = false;
    return { fastOk: false, fiResp: '', data: null, bleDead: false };
  };
  app3.isPolling = true;
  await app3._pollLoop();
  assert.strictEqual(reinitCalledAt, 4, `Foreground NO DATA must trigger AT FI on 4th failure, got ${reinitCalledAt}`);

  // 5) Статическая проверка Swift-правок (симметричный дренаж BG↔FG, адаптивный resync, верификация 21011 в BackgroundPoller)
  const transportSwift = fs.readFileSync(path.join(ROOT, 'native', 'm73-ble-plugin', 'ios', 'Sources', 'M73BlePlugin', 'BleTransportManager.swift'), 'utf8');
  const pollerSwift = fs.readFileSync(path.join(ROOT, 'native', 'm73-ble-plugin', 'ios', 'Sources', 'M73BlePlugin', 'BackgroundPoller.swift'), 'utf8');
  assert.ok(transportSwift.includes('private func startTransitionDrainLocked(timeoutMs: Int)'), 'BleTransportManager must have shared startTransitionDrainLocked');
  assert.ok(transportSwift.includes('if !active && wasActive'), 'setBackgroundSessionActive(false) must not cancel an already-started FG transition drain');
  assert.ok(transportSwift.includes('scheduleAdaptiveResyncLocked'), 'BleTransportManager must use adaptive resync timer');
  assert.ok(pollerSwift.includes('NATIVE_BG_REINIT_VERIFY_FAIL'), 'BackgroundPoller must verify 21011 frame before declaring KLINE_REINIT_OK');
  assert.ok(pollerSwift.includes('raw=\\(snippet)'), 'BackgroundPoller must log sanitized response snippet on NATIVE_BG_BAD_FRAME');
});

// 55. Zero-sacrifice оптимизации частоты и стабильности опроса (0-hop стрим, АЦП конвейер, гармонические Гц, CR-повтор, stable AT ST 19, Canvas cache)
test('Zero-sacrifice polling optimizations: 0-hop native stream, ADC prefetch reuse, harmonic Hz, CR repeat, stable suffix timing, and Swift binary RX', async () => {
  const baseHex = buildSample6101Hex();
  const adcBytes = new Array(22).fill(0);
  adcBytes[0] = 0x61; adcBytes[1] = 0x03; adcBytes[6] = 205;
  const adcHex = adcBytes.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('');

  // 1) Нативный 0-hop стрим: startPollingStream -> pollFrame -> запись в logger -> чистый stopPollingStream при stopPolling
  const streamEvents = [];
  let streamStopped = 0;
  let streamStartedCfg = null;
  const mock = makeMockCapacitor({});
  mock.Capacitor.Plugins.M73Ble.startPollingStream = async (cfg) => {
    streamStartedCfg = cfg;
    streamEvents.push('start');
    // Эмулируем приход 2 валидных кадров 6101 и остановку
    setTimeout(() => {
      const fns = mock.listeners.get('pollFrame') || [];
      for (const fn of fns) {
        fn({ target: '2101', response: baseHex, rttMs: 198, timestampMs: Date.now() });
        fn({ target: '2101', response: baseHex, rttMs: 202, timestampMs: Date.now() + 200 });
      }
      app.stopPolling();
    }, 5);
  };
  mock.Capacitor.Plugins.M73Ble.stopPollingStream = async () => {
    streamStopped++;
    streamEvents.push('stop');
  };

  const env = loadAppContext({ Capacitor: mock.Capacitor });
  const app = vm.runInContext('new M73Application()', env.ctx);
  app.elm.isConnected = true;
  app.m73.isInitialized = true;
  app.m73.singleFrameSuffixSupported = true;
  app.currentTab = 'tab-dashboard';
  app.logger.start();
  app.isPolling = true;
  await app._pollLoop();

  assert.ok(streamStartedCfg && streamStartedCfg.primaryCmd === '21011', 'Native stream must start with 21011 on dashboard');
  assert.strictEqual(app.logger.records.length, 2, 'Native 0-hop stream must record every pollFrame into TripLogger');
  assert.strictEqual(streamStopped, 1, 'stopPollingStream must be awaited cleanly when polling stops');
  assert.deepStrictEqual(streamEvents, ['start', 'stop'], 'Stream lifecycle must be start -> stop');

  // 2) Вкладка АЦП: prefetched 2103 не должен выбрасываться при переходе порога since2101 >= 2800
  const envAdc = loadAppContext({ setTimeout: () => 0, clearTimeout: () => {} });
  const appAdc = vm.runInContext('new M73Application()', envAdc.ctx);
  appAdc.delay = async () => {};
  appAdc.elm.isConnected = true;
  appAdc.m73.isInitialized = true;
  appAdc.m73.singleFrameSuffixSupported = true;
  appAdc.currentTab = 'tab-adc';
  const nowBase = Date.now();
  // Задаём _lastFrame2101At так, чтобы при первом префетче было <2600мс, а к следующему кадру >2800мс
  appAdc.m73._lastFrame2101At = nowBase - 2500;
  const sentTargets = [];
  const committedTargets = [];
  const origCommit = appAdc.m73.commitRawFrame.bind(appAdc.m73);
  appAdc.m73.commitRawFrame = async (target, raw, clean) => {
    committedTargets.push(target);
    if (committedTargets.length >= 3) appAdc.isPolling = false;
    return origCommit(target, raw, clean);
  };
  appAdc.m73.sendRawFrame = async (target) => {
    sentTargets.push(target);
    if (sentTargets.length === 2) {
      // Эмулируем переход времени через границу 2800 мс пока prefetched 2103 в полёте
      appAdc.m73._lastFrame2101At = Date.now() - 2900;
    }
    return target === '2103' ? adcHex : baseHex;
  };
  appAdc.isPolling = true;
  await appAdc._pollLoop();
  // Все отправленные кадры 2103/2101 должны быть потреблены без выброса prefetched 2103
  assert.strictEqual(committedTargets[0], '2103', 'First ADC frame must be 2103');
  assert.strictEqual(committedTargets[1], '2103', 'Second ADC frame must reuse prefetched 2103 without discarding');
  assert.strictEqual(committedTargets[2], '2101', 'Third ADC frame must be scheduled sync 2101');

  // 3) Гармоническое среднее частоты Гц (без завышения по неравенству Йенсена)
  const logger = vm.runInContext('new TripLogger()', envAdc.ctx);
  logger.resetCadence();
  let t = 1000;
  logger._recordFrameTiming(t);
  for (const dt of [190, 260, 190, 260, 190, 260, 190, 260]) {
    t += dt;
    logger._recordFrameTiming(t);
  }
  assert.strictEqual(logger.currentHz, 4.4, `Harmonic Hz for [190,260]ms must be 4.4 Hz, got ${logger.currentHz}`);

  // 4) Стабильный тайминг AT AT 0 + AT ST 19 при подтверждённом суффиксе 1
  const m73Env = loadAppContext();
  const m73Ctx = m73Env.ctx;
  const busCmds = [];
  let fakeNow = 1000;
  m73Ctx.performance = { now: () => fakeNow };
  const fakeElm = {
    isConnected: true,
    log: () => {},
    send: async (cmd) => {
      busCmds.push(cmd);
      if (cmd === '21011') {
        fakeNow += 205;
        return baseHex;
      }
      return 'OK';
    }
  };
  const proto = new m73Ctx.ItelmaM73Protocol(fakeElm);
  proto.singleFrameSuffixSupported = true;
  proto._2101SuffixVerified = true;
  const stableOk = await proto._probeStableSuffixTiming(200);
  assert.strictEqual(stableOk, true, 'Stable suffix timing probe must succeed when RTT stays within +25ms');
  assert.strictEqual(proto._useStableSuffixTiming, true);
  busCmds.length = 0;
  proto._busConfigDirty = true;
  await proto.restoreBusConfig();
  assert.ok(busCmds.includes('AT AT 0') && busCmds.includes('AT ST 19'), 'restoreBusConfig must restore AT AT 0 + AT ST 19 when stable suffix timing is active');

  // 5) Elm327BLE fast-path при свободной очереди + <CR> повтор в M73
  const bleCtx = loadAppContext().ctx;
  const writtenPayloads = [];
  const elm = new bleCtx.Elm327BLE();
  elm.isConnected = true;
  elm.txCharacteristic = {
    properties: { writeWithoutResponse: true, write: true },
    writeValueWithoutResponse: (data) => {
      writtenPayloads.push(Array.from(data));
      setTimeout(() => {
        const enc = new TextEncoder().encode(baseHex + '\r>');
        elm._onDataReceived({ target: { value: enc } });
      }, 0);
      return Promise.resolve();
    }
  };
  const m73Cr = new bleCtx.ItelmaM73Protocol(elm);
  m73Cr.singleFrameSuffixSupported = true;
  m73Cr._2101SuffixVerified = true;
  const p1 = m73Cr.sendRawFrame('2101');
  // Fast-path: запись 21011\r должна уйти синхронно до первого await
  assert.strictEqual(writtenPayloads.length, 1, 'Elm327BLE idle fast-path must dispatch writeValueWithoutResponse synchronously');
  await p1;
  await m73Cr.sendRawFrame('2101');
  assert.deepStrictEqual(writtenPayloads[1], [0x0D], 'Second consecutive identical 21011 must probe 1-byte <CR> repeat');
  assert.strictEqual(m73Cr._crRepeatSupported, true, 'Valid 6101 response to <CR> must enable _crRepeatSupported');

  // 6) Статические проверки Swift бинарного RX, 0-hop стримера, stateSnapshotLock и zero-regex BackgroundPoller
  const transportSwift = fs.readFileSync(path.join(ROOT, 'native', 'm73-ble-plugin', 'ios', 'Sources', 'M73BlePlugin', 'BleTransportManager.swift'), 'utf8');
  const pluginSwift = fs.readFileSync(path.join(ROOT, 'native', 'm73-ble-plugin', 'ios', 'Sources', 'M73BlePlugin', 'M73BlePlugin.swift'), 'utf8');
  const pollerSwift = fs.readFileSync(path.join(ROOT, 'native', 'm73-ble-plugin', 'ios', 'Sources', 'M73BlePlugin', 'BackgroundPoller.swift'), 'utf8');
  assert.ok(transportSwift.includes('struct PollingStreamConfig') && transportSwift.includes('func startPollingStream(') && transportSwift.includes('func stopPollingStream('), 'BleTransportManager must expose 0-hop native polling stream');
  assert.ok(transportSwift.includes('private var rxData = Data(') && transportSwift.includes('data.contains(0x3E)'), 'BleTransportManager must accumulate binary rxData and scan 0x3E');
  assert.ok(transportSwift.includes('monotonicNowMs()') && transportSwift.includes('stateSnapshotLock'), 'BleTransportManager must use monotonic timing and lock-protected snapshots');
  assert.ok(pluginSwift.includes('CAPPluginMethod(name: "startPollingStream"') && pluginSwift.includes('notifyListeners("pollFrame"'), 'M73BlePlugin must expose startPollingStream and pollFrame events');
  assert.ok(!pollerSwift.includes('extractCleanFrameHex(_ raw: String, expectedHeader: String, minHexLen: Int) -> String? {\n        let compact = raw\n            .replacingOccurrences'), 'BackgroundPoller extractCleanFrameHex must not compile regex per frame');
});

(async () => {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`PASS: ${t.name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL: ${t.name}\n  ${err && err.stack ? err.stack : err}`);
    }
  }
  console.log(`\nSummary: ${passed}/${tests.length} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
