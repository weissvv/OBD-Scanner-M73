'use strict';

/**
 * Автономный smoke-набор регрессионных тестов для Priora Diag M73 (v56.9).
 * Запуск: node tests/smoke.test.js
 * Не подключается в index.html и sw.js.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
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
    ...extraGlobals
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;

  const ctx = vm.createContext(win);
  for (const file of ['elm327.js', 'm73.js', 'logger.js', 'dashboard-widgets.js', 'app.js']) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    vm.runInContext(src, ctx, { filename: file });
  }
  return { ctx, doc, win, listeners, getOrCreateEl, elements, makeElement };
}

function makeTestApp() {
  const env = loadAppContext();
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

// 16. Синхронность версии v56.9 во всех файлах + vendor-кэш и защита от redirect/non-JS в sw.js
test('Version 56.9 is consistent across sw.js, index.html, app.js, logger.js and sw.js guards vendor/redirect', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const logSrc = fs.readFileSync(path.join(ROOT, 'logger.js'), 'utf8');
  assert.ok(swSrc.includes("const APP_VERSION = '56.9'"), 'sw.js APP_VERSION must be 56.9');
  assert.ok(swSrc.includes("const VENDOR_CACHE_PREFIX = 'm73-vendor-cache-'"), 'sw.js must define VENDOR_CACHE_PREFIX');
  assert.ok(swSrc.includes('function isValidJsResponse('), 'sw.js must validate JS Content-Type for vendor cache');
  assert.ok(swSrc.includes('async function cleanRedirectedResponse('), 'sw.js must unwrap redirected navigate responses');
  assert.ok(htmlSrc.includes('styles.css?v=56.9') && htmlSrc.includes('>v56.9<'), 'index.html must reference v56.9');
  assert.ok(!htmlSrc.includes('56.8'), 'index.html must not contain stale 56.8 references');
  assert.ok(appSrc.includes("const APP_VERSION = 'v56.9'"), 'app.js APP_VERSION must be v56.9');
  assert.ok(logSrc.includes("'v56.9'") && !logSrc.includes("'v56.8'"), 'logger.js fallback version must be v56.9');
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
  ctx.performance.now = () => fakeNow;

  const rawLogger = new ctx.RawCommandLogger();
  let saveCalls = 0;
  rawLogger.storage.saveSession = async (snap) => {
    saveCalls++;
    return { id: snap.id, count: snap.entries.length };
  };
  for (let i = 0; i < 5; i++) rawLogger.record('info', `e-${i}`, 'tab-dashboard');

  // 1) Сразу на t=5000ms (меньше minIntervalMs=15000) сохранение должно сработать (_lastAutoSaveMono = -Infinity)
  const first = await rawLogger.persistSnapshot({}, 'auto', { minIntervalMs: 15000 });
  assert.ok(first && saveCalls === 1, 'first autosave within 15s of load must succeed');

  // 2) Пропускаем strictMaxEntries на t=25000ms -> _lastAutoSaveMono не должен обновиться
  fakeNow = 25000;
  rawLogger.record('info', 'e-new', 'tab-dashboard');
  rawLogger._lastSavedEntryCount = 5000;
  const skipped = await rawLogger.persistSnapshot({}, 'pagehide', { maxEntries: 3000, strictMaxEntries: true, minIntervalMs: 15000 });
  assert.strictEqual(skipped, null);

  // 3) Сразу на t=25100ms нормальный auto-save должен пройти без ложного 15с троттлинга
  fakeNow = 25100;
  const second = await rawLogger.persistSnapshot({}, 'auto', { minIntervalMs: 15000 });
  assert.ok(second && saveCalls === 2, 'skipped strictMaxEntries save must NOT throttle next autosave');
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
