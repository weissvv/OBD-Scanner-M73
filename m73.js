/**
 * Протокол взаимодействия с ЭБУ Итэлма М73 (Лада Приора / Калина / 2114)
 * Стандарт KWP2000 (ISO 14230), Fast Init, 10400 бод.
 * Полный эталонный набор параметров OpenDiag Mobile и ReadLogs (кадры 21 01 и 21 03).
 */

// Быстрое арифметическое округление без строковых аллокаций toFixed() (0 GC на горячем пути)
function _round1(v) {
  return (v < 0 ? -Math.round(-v * 10) : Math.round(v * 10)) / 10;
}
function _round2(v) {
  return (v < 0 ? -Math.round(-v * 100) : Math.round(v * 100)) / 100;
}
function _round3(v) {
  return (v < 0 ? -Math.round(-v * 1000) : Math.round(v * 1000)) / 1000;
}

class ItelmaM73Protocol {
  constructor(elm) {
    this.elm = elm;
    this.isInitialized = false;
    this._abortActuatorTest = false;
    this._regulatorBusActive = false;
    this._busConfigDirty = false;

    // Режим Турбо: суффикс 1, конвейерный предзапрос (Request Pipelining), чистый таймаут шины AT ST 10 (~64 мс)
    this.singleFrameSuffixSupported = null; // null = не проверено, true = '21011', false = '2101'
    this._2101SuffixVerified = false;
    this._useStableSuffixTiming = false; // true = подтверждён 0-мс суффикс 1 с AT AT 0 + AT ST 19 (без ложных NO DATA на высоких RPM)
    this._crRepeatSupported = null;      // null = не проверено, true = повтор через 1-байтный <CR>, false = отключён
    this._lastFastCmd = null;
    this._lastParsedProbe = null;
    this._lastFrame2101At = 0;
    this._frame2101Bytes = new Uint8Array(80);
    this._frame2103Bytes = new Uint8Array(32);

    // Кэш для объединения данных из всех параметров ЭБУ (Кадр 21 01 и 21 03)
    this.latestData = {
      timestamp: new Date(),

      // 1. Ошибки и пуск
      dtcCount: 0,
      tempAtStart: 0,

      // 2. Базовые датчики двигателя
      rpm: 0,
      temp: 0,
      intakeTemp: 0,
      voltage: 0,
      speed: 0,
      throttle: 0,
      maf: 0,
      spark: 0,
      sparkRetard: 0,

      // 3. Нагрузка и воздух
      frlLoad: 0,           // Параметр нагрузки FRL (%)
      calcLoad: 0,          // Расчётная нагрузка (%)
      altitudeFactor: 1.0,  // Фактор высотной коррекции / барокоррекция (-)
      cycleAir: 0,          // Цикловой расход воздуха (мг/такт)
      airTargetIdle: 0,     // Желаемый расход воздуха на ХХ (кг/ч)

      // 4. Топливоподача и впрыск
      injTime: 0,           // Длительность впрыска (мс)
      dutyCycle: 0,         // Загрузка форсунок (%)
      fuelRate: 0,          // Расход топлива (л/ч)
      lambdaCorr: 1.0,      // Коэффициент коррекции времени впрыска
      targetLambda: 1.0,    // Заданное значение лямбда
      purgeRate: 0,         // Коэффициент продувки адсорбера (%)
      multAdapt: 1.0,       // Мультипликативная составляющая коррекции (FRA)
      addAdapt: 0.0,        // Аддитивная составляющая коррекции (TRA / ХХ, %)

      // 5. Холостой ход
      idleTarget: 0,        // Желаемые обороты холостого хода (об/мин)
      iacSteps: 0,          // Позиция шагового двигателя РХХ (шаги)
      idleAdapt: 0,         // Параметр адаптации регулировки ХХ (%)
      idleTorqueI: 0,       // Потребность в моменте для ХХ: I-часть (%)
      idleTorquePD: 0,      // Потребность в моменте для ХХ: PD-часть (%)
      idleRpm: 0,           // Обороты на холостом ходу (об/мин)

      // 6. Датчики кислорода (Лямбда)
      o2Volt: 0,            // Сигнал ДК1 до нейтрализатора (В)
      o2Volt2: 0,           // Сигнал ДК2 после нейтрализатора (В)
      o2Period: 0,          // Период сигнала ДК1 (с)
      o2_2_integralDelay: 0,// Интегральная задержка ОС по второму датчику (с)
      o2_2_amplitude: 0,    // Корректированная амплитуда ДК2 (-)

      // 7. Детонация, неравномерность и динамика
      knockVolt: 0,         // Нормализованный уровень сигнала датчика детонации (В)
      unbalanceRpm: 0,      // Среднее значение неравномерности вращения коленвала (об/с²)
      damperAdapt: 0,       // Адаптация угловой погрешности зубьев венца демпфера (об/с²)
      roughRoad: 0.0,       // Сигнал датчика неровной дороги (ускорение кузова в g)
      enginePower: 0,       // Расчётная мощность по ДМРВ (л.с.)
      engineTorque: 0,      // Расчётный крутящий момент по ДМРВ (Н·м)

      // 8. Пропуски воспламенения и сброс
      misfires: { cyl1: 0, cyl2: 0, cyl3: 0, cyl4: 0, total: 0, cylSum: 0, cycle: 0 },
      timeSinceReset: 0,    // Время с момента последнего сброса ЭБУ (мин)
      timeSinceResetHours: 0, // Время с момента последнего сброса ЭБУ (ч)
      ecuChecksum: 0,

      // 9. Каналы АЦП (Кадр 21 03)
      adc: {
        volt: 0, temp: 0, maf: 0, tps: 0, o2: 0,
        airTemp: null, o2_2: null, o2Resist1: null, roughRoad: null,
        roughRoadG: null, valvePurge: null, o2Resist2: null
      },

      // 10. Флаги готовности и режимов работы
      readiness: {
        cat: false,
        purge: false,
        o2: false,
        o2Heater: false
      },
      flags: {
        idle: true,
        fullLoad: false,
        acRequest: false,
        acAllowed: false,
        fuelPump: false,
        fan1: false,
        fan2: false,
        mil: false,

        knock: false,
        chassis: false,
        startChar: false,
        lambda: false,
        fuelCut: false,
        o2Ready: false,
        baseAdapt: false,
        purgeActive: false,

        misfirePaused: false,
        roughRoadFlag: false,
        o2_2_loop: false,
        o2_2_ready: false
      }
    };
  }

  static get CORE_ELM_CMDS() {
    return ["AT E0", "AT L0", "AT AL", "AT AT 2", "AT S0", "AT SW 00", "AT ST 10"];
  }

  _isAtOk(resp) {
    const clean = (resp || "").replace(/[\s\r\n>]/g, '').toUpperCase();
    return clean.includes("OK") && !/ERROR|\?/.test(clean);
  }

  _isWebBgFrozen() {
    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      return false;
    }
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  /**
   * Сверхбыстрая инициализация ELM327 под тайминги М73
   */
  async initEcu(options = null) {
    const preserveSuffix = Boolean(options && options.preserveSuffix);
    this.elm.log('info', 'Инициализация адаптера под ЭБУ Итэлма М73...');
    this.isInitialized = false;
    this._regulatorBusActive = false;
    this._busConfigDirty = true;

    await this.elm.send("AT Z", 1500).catch(() => {});
    if (this._isWebBgFrozen()) {
      throw new Error("Инициализация приостановлена уходом в фон");
    }
    await this.delay(100);
    if (this._isWebBgFrozen()) {
      throw new Error("Инициализация приостановлена уходом в фон");
    }

    // Базовая конфигурация с фиксированным окном (AT AT 0 + AT ST 40) на время Fast Init
    for (const cmd of ["AT E0", "AT L0", "AT AL", "AT AT 0", "AT S0"]) {
      await this.elm.send(cmd);
    }
    // Сначала выбираем протокол 5 (ISO 14230-4 Fast Init), затем задаём адрес и заголовок —
    // исключает сброс AT SH на дефолт C1 33 F1 на строгих адаптерах и клонах ELM327
    await this.elm.send("AT SP 5");
    await this.elm.send("AT IIA 10"); // Адрес ЭБУ для Fast Init
    await this.elm.send("AT SH 81 10 F1");
    await this.elm.send("AT SW 00");  // Отключение авто-Wakeup ELM327 (управление сессией выполняется явно)
    await this.elm.send("AT ST 40");  // Расширенное окно (~256 мс) на время Fast Init при холодном старте/просадке

    this.elm.log('info', 'Открытие диагностической сессии (AT FI)...');

    let session = { clean: "", ok: false };
    const maxFiAttempts = 3;
    for (let attempt = 1; attempt <= maxFiAttempts; attempt++) {
      try {
        const resp = await this.elm.send("AT FI", 3000);
        const clean = (resp || "").replace(/\s+/g, '').toUpperCase();
        session = { clean, ok: this.isFastInitResponseOk(resp) };
        if (session.ok) break;
      } catch (e) {
        session = { clean: (e && e.message) || "", ok: false };
      }
      if (attempt < maxFiAttempts) {
        if (!this.elm || !this.elm.isConnected) {
          throw new Error("Связь с Bluetooth адаптером разорвана во время инициализации");
        }
        if (this._isWebBgFrozen()) {
          throw new Error("Инициализация приостановлена уходом в фон");
        }
        this.elm.log('warn', `Fast Init попытка ${attempt} не ответила (${session.clean}), повтор через 200мс...`);
        await this.delay(200);
      }
    }

    if (!session.ok) {
      if (!this.elm || !this.elm.isConnected) {
        throw new Error("Связь с Bluetooth адаптером разорвана во время инициализации");
      }
      this.elm.log('err', 'Не удалось открыть сессию с ЭБУ М73: ' + session.clean);
      throw new Error("ЭБУ М73 не отвечает на Fast Init. Проверьте, включено ли зажигание!");
    }

    // Сбрасываем зондирование суффикса только ПОСЛЕ успешного Fast Init (при выключенном зажигании не теряем турбо-режим)
    if (!preserveSuffix) {
      this.singleFrameSuffixSupported = null;
      this._2101SuffixVerified = false;
      this._useStableSuffixTiming = false;
      this._crRepeatSupported = null;
    }
    this._lastFastCmd = null;
    this._lastParsedProbe = null;

    // Отключаем заголовки (AT H0) и переключаемся в турбо-режим (AT AT 2 + AT ST 10 ~64 мс) для скоростного опроса
    await this.elm.send("AT H0");
    await this.elm.send("AT AT 2");
    await this.elm.send("AT ST 10");
    this._busConfigDirty = false;

    // Проверяем живой отклик и сразу активируем турбо-суффикс 21011 до старта конвейера
    this.elm.log('info', 'Тестовый опрос кадра 21 01...');
    const tProbe0 = performance.now();
    const testResp = await this._sendFastRead("2101");
    const baselineRttMs = performance.now() - tProbe0;
    const alreadyParsed = this._lastParsedProbe && this._lastParsedProbe.cmd === "2101" && this._lastParsedProbe.raw === testResp;
    this._lastParsedProbe = null;
    if (!alreadyParsed && !this.parseFrame2101(testResp)) {
      throw new Error("ЭБУ открыл сессию, но не отдает кадр 21 01: " + testResp);
    }

    // Если адаптер подтвердил суффикс 21011 на реальной шине (RTT >= 40 мс) — проверяем стабильный режим
    // AT AT 0 + AT ST 19 (~100 мс): 0 мс потерь на 21011, но полностью исключает ложные NO DATA при скачках P2 на высоких оборотах
    if (this.singleFrameSuffixSupported === true && this._2101SuffixVerified && baselineRttMs >= 40) {
      await this._probeStableSuffixTiming(baselineRttMs);
    }

    this._lastFrame2101At = Date.now();
    this.isInitialized = true;
    this.elm.log('info', '>>> СВЯЗЬ С ЭБУ ИТЭЛМА М73 УСПЕШНО УСТАНОВЛЕНА И ПРОВЕРЕНА! <<<');
    return true;
  }

  async _probeStableSuffixTiming(baselineRttMs) {
    if (!this.elm || !this.elm.isConnected || this._isWebBgFrozen()) return false;
    try {
      const at0 = await this.elm.send("AT AT 0", 500);
      const st19 = await this.elm.send("AT ST 19", 500);
      if (!this._isAtOk(at0) || !this._isAtOk(st19)) {
        await this.elm.send("AT AT 2", 500).catch(() => {});
        await this.elm.send("AT ST 10", 500).catch(() => {});
        this._useStableSuffixTiming = false;
        return false;
      }
      const t0 = performance.now();
      const verifyResp = await this.elm.send("21011", 1000);
      const stableRttMs = performance.now() - t0;
      if (this.parseFrame2101(verifyResp) && stableRttMs <= baselineRttMs + 25) {
        this._useStableSuffixTiming = true;
        this._lastFastCmd = "21011";
        this.elm.log('info', `Стабильный турбо-тайминг активирован: AT AT 0 + AT ST 19 (RTT ${Math.round(stableRttMs)}мс vs ${Math.round(baselineRttMs)}мс)`);
        return true;
      }
      await this.elm.send("AT AT 2", 500).catch(() => {});
      await this.elm.send("AT ST 10", 500).catch(() => {});
      this._useStableSuffixTiming = false;
      this._lastFastCmd = null;
      return false;
    } catch (e) {
      this._useStableSuffixTiming = false;
      this._lastFastCmd = null;
      await this.elm.send("AT AT 2", 500).catch(() => {});
      await this.elm.send("AT ST 10", 500).catch(() => {});
      return false;
    }
  }

  /**
   * Штатное закрытие диагностической сессии KWP2000 (StopCommunication 0x82 -> 0xC2)
   */
  async stopSession() {
    const wasInit = this.isInitialized;
    this.isInitialized = false;
    if (!wasInit || !this.elm || !this.elm.isConnected) {
      this._regulatorBusActive = false;
      this._busConfigDirty = false;
      return false;
    }
    if (this._busConfigDirty || this._regulatorBusActive) {
      const restored = await this.restoreBusConfig();
      if (!restored) return false;
    }
    this.elm.log('info', 'Закрытие диагностической сессии KWP2000 (82)...');
    try {
      const resp = await this.elm.send("82", 400);
      return this.cleanRawHex(resp).includes("C2");
    } catch (e) {
      return false;
    }
  }

  /**
   * Валидация ответа адаптера на команду Fast Init (AT FI)
   */
  isFastInitResponseOk(resp) {
    const clean = (resp || "").replace(/\s+/g, '').toUpperCase();
    if (!clean) return false;
    const hasError = /ERROR|NODATA|UNABLE|\?|CANBUS|BUSBUSY|FBERROR|DATAERROR/.test(clean);
    return !hasError && (
      clean.includes("C1") ||
      clean.includes("8110F1") ||
      clean.includes("BUSINIT:OK") ||
      clean.includes("OK")
    );
  }

  /**
   * Проверка активности ЭБУ коротким запросом TesterPresent (3E) на сервисных вкладках
   * Отличает живой ответ ЭБУ (7E / 7F 3E) от текстового "NO DATA" адаптера при выключенном зажигании.
   */
  async checkEcuAlive() {
    if (this._busConfigDirty || this._regulatorBusActive) {
      const restored = await this.restoreBusConfig();
      if (!restored) return false;
    }
    const resp = await this.elm.send("3E", 500);
    const clean = (resp || "").replace(/[\s\r\n>]/g, '').toUpperCase();
    if (!clean || /NODATA|ERROR|UNABLE|\?|BUSINIT|BUSBUSY|FBERROR|DATAERROR/.test(clean)) {
      return false;
    }
    return clean.startsWith("7E") || clean.startsWith("7F3E");
  }

  /**
   * Сверхбыстрая отправка запроса кадра с автоматическим зондированием (Auto-Probe)
   * суффикса '1' (21011 / 21031) для мгновенного закрытия кадра (0 мс ожидания тишины)
   * и железной фиксацией на AT ST 10 (без искусственных замедлений и откатов на AT ST 20).
   */
  async _sendFastRead(baseCmd) {
    if (this._busConfigDirty || this._regulatorBusActive) {
      const restored = await this.restoreBusConfig();
      if (!restored) {
        throw new Error("Не удалось восстановить конфигурацию шины ELM327");
      }
    }
    // 1. Если поддержка суффикса '1' еще не проверена — тестируем с защитой от единичной помехи (до 2 попыток)
    if (this.singleFrameSuffixSupported === null) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const probeResp = await this.elm.send(baseCmd + "1", 1000);
          const cleanProbe = (probeResp || "").replace(/[\s\r\n]/g, '').toUpperCase();
          const expectedHeader = "61" + baseCmd.substring(2, 4);
          const idx = cleanProbe.indexOf(expectedHeader);
          const minHexLen = baseCmd === "2101" ? 148 : 34;
          const parsedOk = baseCmd === "2101"
            ? Boolean(this.parseFrame2101(probeResp))
            : Boolean(this.parseFrame2103(probeResp));
          if (idx !== -1 && (cleanProbe.length - idx) >= minHexLen && parsedOk) {
            this.singleFrameSuffixSupported = true;
            if (baseCmd === "2101") {
              this._2101SuffixVerified = true;
            }
            this._lastParsedProbe = { cmd: baseCmd, raw: probeResp };
            this.elm.log('info', `Турбо-опрос активирован: адаптер поддерживает ${baseCmd}1 (закрытие кадра 0 мс)`);
            return probeResp;
          }
          // Если адаптер явно ответил '?' или 'ERROR' на 5-символьную команду — суффикс точно не поддерживается
          if (cleanProbe.includes("?") || cleanProbe.includes("ERROR")) {
            break;
          }
        } catch (e) {
          if ((e && e.isBgHandoff) || !this.elm || !this.elm.isConnected) {
            throw e;
          }
          // Ошибка или одиночный таймаут — повторяем ещё раз перед отключением суффикса
        }
      }
      this.singleFrameSuffixSupported = false;
      this.elm.log('info', `Адаптер не поддерживает суффикс 1 в режиме AT AL, используется стандартный ${baseCmd}`);
    }

    const cmdToSend = this.singleFrameSuffixSupported ? (baseCmd + "1") : baseCmd;

    // Повтор идентичной команды 1-байтным <CR> на реальном Elm327BLE (экономит 5 байт UART/BLE)
    const canTryCr = Boolean(
      this.singleFrameSuffixSupported !== null &&
      this._lastFastCmd === cmdToSend &&
      this.elm &&
      this.elm._lastWireCmd === cmdToSend
    );
    if (canTryCr && this._crRepeatSupported === true) {
      return this.elm.send("", 1200);
    }
    if (canTryCr && this._crRepeatSupported === null) {
      try {
        const crResp = await this.elm.send("", 1000);
        const cleanCr = this.cleanRawHex(crResp);
        if (this.isRawFrameValidForPipeline(baseCmd, cleanCr, true)) {
          this._crRepeatSupported = true;
          this.elm.log('info', `Короткий повтор <CR> активирован для ${cmdToSend} (TX 1 байт)`);
          return crResp;
        }
      } catch (e) {
        if ((e && e.isBgHandoff) || !this.elm || !this.elm.isConnected) throw e;
      }
      this._crRepeatSupported = false;
      this._lastFastCmd = null;
    }

    this._lastFastCmd = cmdToSend;
    return this.elm.send(cmdToSend, 1200);
  }

  /**
   * Отправка сырого запроса кадра KWP2000 (2101 / 2103) в шину BLE/K-Line без ожидания парсинга.
   * Используется для конвейерного опроса (Request Pipelining v55.2): пока CPU iPhone парсит предыдущий кадр,
   * обновляет DOM/Canvas и пишет лог, адаптер ELM327 уже запрашивает следующий кадр у ЭБУ М73.
   */
  sendRawFrame(target = '2101') {
    const baseCmd = target === '2103' ? '2103' : '2101';
    return this._sendFastRead(baseCmd);
  }

  cleanRawHex(rawStr) {
    if (typeof rawStr !== 'string' || !rawStr) return '';
    // Однопроходная очистка пробелов/CR/LF/> + апперкейс без аллокации промежуточной строки
    const len = rawStr.length;
    let needsClean = false;
    for (let i = 0; i < len; i++) {
      const c = rawStr.charCodeAt(i);
      if (c <= 32 || c === 62 || (c >= 97 && c <= 122)) {
        needsClean = true;
        break;
      }
    }
    if (!needsClean) return rawStr;
    return rawStr.replace(/[\s\r\n>]/g, '').toUpperCase();
  }

  _hexToBytes(hex, startOffset, outBuf) {
    let byteCount = 0;
    const maxLen = outBuf.length;
    for (let i = startOffset; i + 1 < hex.length && byteCount < maxLen; i += 2) {
      const c1 = hex.charCodeAt(i);
      const c2 = hex.charCodeAt(i + 1);
      const n1 = (c1 >= 48 && c1 <= 57) ? (c1 - 48) : ((c1 >= 65 && c1 <= 70) ? (c1 - 55) : -1);
      const n2 = (c2 >= 48 && c2 <= 57) ? (c2 - 48) : ((c2 >= 65 && c2 <= 70) ? (c2 - 55) : -1);
      // Останавливаемся на первом не-hex символе: короткий битый пакет отсечётся проверкой byteLen < minLen,
      // а валидный кадр с текстовым хвостом адаптера (STOPPED и т.п.) не потеряется
      if (n1 === -1 || n2 === -1) break;
      outBuf[byteCount++] = (n1 << 4) | n2;
    }
    return byteCount;
  }

  _isPureHexSlice(str, start, len) {
    const end = start + len;
    if (end > str.length) return false;
    for (let i = start; i < end; i++) {
      const c = str.charCodeAt(i);
      const isHex = (c >= 48 && c <= 57) || (c >= 65 && c <= 70);
      if (!isHex) return false;
    }
    return true;
  }

  /**
   * Быстрая проверка валидности сырого ответа кадра перед запуском конвейерного предзапроса (Request Pipelining v55.6).
   * Гарантирует, что предзапрос следующего кадра отправляется только тогда, когда ЭБУ ответил полным валидным пакетом.
   */
  isRawFrameValidForPipeline(target = '2101', rawOrCleanHex = '', preCleaned = false) {
    if (this.singleFrameSuffixSupported === null || !rawOrCleanHex || typeof rawOrCleanHex !== 'string') return false;
    const clean = preCleaned ? rawOrCleanHex : this.cleanRawHex(rawOrCleanHex);
    if (target === '2103') {
      const idx = clean.indexOf("6103");
      return idx !== -1 && (clean.length - idx) >= 34 && this._isPureHexSlice(clean, idx, 34);
    }
    const idx = clean.indexOf("6101");
    return idx !== -1 && (clean.length - idx) >= 148 && this._isPureHexSlice(clean, idx, 148);
  }

  /**
   * Разбор и фиксация полученного сырого ответа кадра (2101 / 2103) с защитой от отключения турбо-суффикса единичной помехой.
   */
  async commitRawFrame(target = '2101', raw, preCleanedHex = null) {
    if (target === '2103') {
      const alreadyParsedAdc = this._lastParsedProbe && this._lastParsedProbe.cmd === "2103" && this._lastParsedProbe.raw === raw;
      this._lastParsedProbe = null;
      if (alreadyParsedAdc || this.parseFrame2103(raw, preCleanedHex)) {
        this.latestData.timestamp = Date.now();
        return this.latestData;
      }
      return null;
    }

    // По умолчанию — базовый скоростной Кадр 1 (21 01)
    let raw1 = raw;
    const alreadyParsed2101 = this._lastParsedProbe && this._lastParsedProbe.cmd === "2101" && this._lastParsedProbe.raw === raw1;
    this._lastParsedProbe = null;
    if (!alreadyParsed2101 && !this.parseFrame2101(raw1, preCleanedHex)) {
      // Если суффикс '1' был активирован на коротком кадре 2103, но полный 21011 ещё не подтверждён — откатываемся на 2101
      const clean1 = preCleanedHex || this.cleanRawHex(raw1);
      if (this.singleFrameSuffixSupported && !this._2101SuffixVerified && clean1.includes("6101")) {
        this.singleFrameSuffixSupported = false;
        this._useStableSuffixTiming = false;
        this._lastFastCmd = null;
        this.elm.log('info', 'Суффикс 1 обрезал длинный кадр 2101, переключение на стандартный 2101');
        raw1 = await this.elm.send("2101", 1200);
        if (!this.parseFrame2101(raw1)) return null;
      } else {
        return null;
      }
    }

    if (this.singleFrameSuffixSupported) {
      this._2101SuffixVerified = true;
    }
    this.latestData.timestamp = Date.now();
    this._lastFrame2101At = Date.now();
    return this.latestData;
  }

  /**
   * ДИНАМИЧЕСКИЙ ОПРОС КАДРОВ (РАЗДЕЛЬНЫЙ ОПРОС КАК В OPENDIAG)
   */
  async readConfiguredCycle(configOrFrame = '2101') {
    let target = '2101';
    if (typeof configOrFrame === 'string') {
      target = configOrFrame;
    } else if (configOrFrame && typeof configOrFrame === 'object') {
      target = configOrFrame.targetFrame || (configOrFrame.frame2 ? '2103' : '2101');
    }

    const raw = await this.sendRawFrame(target);
    return await this.commitRawFrame(target, raw);
  }

  /**
   * Разбор Кадра 1 (21 01, ответ 61 01) — Полная карта всех 72 параметров М73
   * Выверена до последнего бита по эталонам ReadLogs 3.3.5.1 и OpenDiag Mobile (hk.java)
   */
  parseFrame2101(rawStr, preCleanedHex = null, options = null) {
    const hex = preCleanedHex || this.cleanRawHex(rawStr);
    const idx = hex.indexOf("6101");
    if (idx === -1) return null;

    const stateless = Boolean(options && options.stateless);
    const bytes = stateless ? new Uint8Array(80) : this._frame2101Bytes;
    const byteLen = this._hexToBytes(hex, idx + 4, bytes);
    if (byteLen < 72) return null;
    const target = stateless ? { misfires: {}, readiness: {}, flags: {} } : this.latestData;

    // 0: Количество ошибок DTC
    const dtcCount = bytes[0];
    // 1: Температура ОЖ при пуске (°C)
    const tempAtStart = _round1(bytes[1] * 0.75 - 48);
    // 2: Температура охлаждающей жидкости (°C)
    const temp = _round1(bytes[2] * 0.75 - 48);
    // 3: Температура впускного воздуха (°C)
    const intakeTemp = _round1(bytes[3] * 0.75 - 48);
    // 4: Напряжение бортовой сети (В)
    const voltage = _round2(bytes[4] * 0.073765);
    // 5: Скорость автомобиля (км/ч)
    const speed = Math.round(bytes[5] * 1.25);
    // 6: Положение дроссельной заслонки (%)
    const throttle = _round2((bytes[6] * 100.0) / 255.0);
    // 7: Обороты коленвала (шаг 40 об/мин)
    const rpm = bytes[7] * 40;
    // 8-9: Массовый расход воздуха ДМРВ (кг/ч)
    const rawMaf = (bytes[8] << 8) | bytes[9];
    let maf = _round1(rawMaf / 10.0);
    if (rawMaf >= 0xFF00 || rawMaf === 0xFFFE || (rpm < 300 && maf > 100)) {
      maf = 0;
    }
    // 10: УОЗ (°ПКВ, знаковый)
    const b10 = bytes[10];
    const spark = _round2((b10 > 127 ? b10 - 256 : b10) * 0.75);
    // 11: Отскок УОЗ по детонации (°ПКВ)
    const b11 = bytes[11];
    const sparkRetard = _round2(0 - (b11 > 127 ? b11 - 256 : b11) * 0.75);

    // 12-13: Параметр нагрузки FRL (%)
    const frlLoad = _round2((((bytes[12] << 8) | bytes[13]) * 75.0) / 3200.0);
    // 14: Расчётная нагрузка (%)
    const calcLoad = _round1(bytes[14] * 0.75);
    // 15: Фактор высотной коррекции / барокоррекция (-)
    const altitudeFactor = _round3(bytes[15] / 64.0);

    // 16-17: Длительность впрыска форсунок (мс)
    const injTime = _round2(((bytes[16] << 8) | bytes[17]) / 75.0);
    // 18: Желаемые обороты холостого хода (об/мин)
    const idleTarget = bytes[18] * 10;
    // 19: Позиция шагового двигателя РХХ (шаги)
    const iacSteps = bytes[19];
    // 20-21: Желаемый расход воздуха на ХХ (кг/ч)
    const airTargetIdle = _round2(((bytes[20] << 8) | bytes[21]) / 640.0);
    // 22-23: Параметр адаптации регулировки ХХ (%)
    const w22 = (bytes[22] << 8) | bytes[23];
    const idleAdapt = _round2(((w22 > 32767 ? w22 - 65536 : w22) * 100.0) / 32768.0);

    // 24: Сигнал датчика кислорода ДК1 (В)
    const o2Volt = _round3(bytes[24] / 192.0 - 0.2);
    // 25-26: Текущий коэффициент коррекции времени впрыска (-)
    const lambdaCorr = _round3(((bytes[25] << 8) | bytes[26]) / 32768.0);
    // 27-28: Заданное значение лямбда (-)
    const targetLambda = _round3(((bytes[27] << 8) | bytes[28]) / 4096.0);
    // 29: Коэффициент продувки адсорбера (%)
    const purgeRate = _round1((bytes[29] * 100.0) / 256.0);

    // 30-31: Нормализованный уровень сигнала датчика детонации (В)
    const knockVolt = _round2((((bytes[30] << 8) | bytes[31]) * 10.0) / 512.0);
    // 32-33: Среднее значение неравномерности вращения коленвала (об/с²)
    const unbalanceRpm = _round1(((bytes[32] << 8) | bytes[33]) * 0.57554);
    // 34-35: Адаптация зубьев венца демпфера (об/с²)
    const w34 = (bytes[34] << 8) | bytes[35];
    const damperAdapt = _round1((w34 > 32767 ? w34 - 65536 : w34) * 0.57554);

    // 36-43: Счётчики пропусков воспламенения по цилиндрам, влияющих на токсичность (порядок в М73: 1, 3, 4, 2)
    const mis = target.misfires;
    mis.cyl1 = (bytes[36] << 8) | bytes[37];
    mis.cyl3 = (bytes[38] << 8) | bytes[39];
    mis.cyl4 = (bytes[40] << 8) | bytes[41];
    mis.cyl2 = (bytes[42] << 8) | bytes[43];
    // 44-45 (байт 46 кадра 2101 в OpenDiag hk.java): Суммарный счётчик пропусков зажигания, влияющих на нейтрализатор
    const totalMis = (bytes[44] << 8) | bytes[45];
    mis.total = totalMis;
    mis.cycle = totalMis; // синоним для обратной совместимости
    mis.cylSum = mis.cyl1 + mis.cyl2 + mis.cyl3 + mis.cyl4;

    // 46-47 (байты 48-49 пакета 61 01): Время с момента последнего сброса контроллера
    const w46 = (bytes[46] << 8) | bytes[47];
    const timeSinceResetHours = _round1(w46 / 10.0);
    const timeSinceReset = Math.round(w46 * 6);
    // 48-49: Контрольная сумма ЭБУ
    const ecuChecksum = (bytes[48] << 8) | bytes[49];
    // 50-51: Часовой расход топлива (л/ч)
    const fuelRate = _round2(((bytes[50] << 8) | bytes[51]) * 0.00215);

    // 52: Флаги завершения тестов OBD-II (обновление на месте без аллокации нового объекта)
    const b52 = bytes[52];
    const rd = target.readiness;
    rd.cat = (b52 & 0x01) !== 0;
    rd.purge = (b52 & 0x04) !== 0;
    rd.o2 = (b52 & 0x20) !== 0;
    rd.o2Heater = (b52 & 0x40) !== 0;

    // 53-54: Потребность в моменте для регулирования ХХ: I-часть (%)
    const w53 = (bytes[53] << 8) | bytes[54];
    const idleTorqueI = _round2(((w53 > 32767 ? w53 - 65536 : w53) * 100.0) / 32768.0);
    // 55-56: Потребность в моменте для регулирования ХХ: PD-часть (%)
    const w55 = (bytes[55] << 8) | bytes[56];
    const idleTorquePD = _round2(((w55 > 32767 ? w55 - 65536 : w55) * 100.0) / 32768.0);
    // 57-58: Мультипликативная составляющая коррекции смеси FR / FRA2 (-)
    const multAdapt = _round3(((bytes[57] << 8) | bytes[58]) / 32768.0);
    // 59-60: Аддитивная составляющая коррекции смеси самообучением (TRA, %)
    const w59 = (bytes[59] << 8) | bytes[60];
    const addAdapt = _round2(((w59 > 32767 ? w59 - 65536 : w59) * 3.0) / 64.0);

    // 62, 63, 64: Битовые флаги состояния (обновление на месте без аллокации нового объекта)
    const b62 = bytes[62];
    const b63 = bytes[63];
    const b64 = bytes[64];
    const flags = target.flags;
    flags.idle = (b62 & 0x01) !== 0;
    flags.fullLoad = (b62 & 0x02) !== 0;
    flags.acRequest = (b62 & 0x04) !== 0;
    flags.acAllowed = (b62 & 0x08) !== 0;
    flags.fuelPump = (b62 & 0x10) !== 0;
    flags.fan1 = (b62 & 0x20) !== 0;
    flags.fan2 = (b62 & 0x40) !== 0;
    flags.mil = (b62 & 0x80) !== 0;

    flags.knock = (b63 & 0x01) !== 0;
    flags.chassis = (b63 & 0x02) !== 0;
    flags.startChar = (b63 & 0x04) !== 0;
    flags.lambda = (b63 & 0x08) !== 0;
    flags.fuelCut = (b63 & 0x10) !== 0;
    flags.o2Ready = (b63 & 0x20) !== 0;
    flags.baseAdapt = (b63 & 0x40) !== 0;
    flags.purgeActive = (b63 & 0x80) !== 0;

    flags.misfirePaused = (b64 & 0x01) !== 0;
    flags.roughRoadFlag = (b64 & 0x02) !== 0;
    flags.o2_2_loop = (b64 & 0x04) !== 0;
    flags.o2_2_ready = (b64 & 0x08) !== 0;

    // 65: Обороты двигателя на холостом ходу (об/мин)
    const idleRpm = bytes[65] * 10;
    // 66: Сигнал датчика кислорода ДК2 после нейтрализатора (В)
    const o2Volt2 = _round3(bytes[66] / 192.0 - 0.2);
    // 67: Период сигнала ДК1 до нейтрализатора (с)
    const o2Period = _round2(bytes[67] / 25.0);
    // 68: Интегральная часть задержки ОС по второму датчику (с)
    const b68 = bytes[68];
    const o2_2_integralDelay = _round2((b68 > 127 ? b68 - 256 : b68) / 100.0);
    // 69: Корректированное среднее значение амплитуды ДК2 (-)
    const b69 = bytes[69];
    const o2_2_amplitude = _round3((b69 > 127 ? b69 - 256 : b69) / 256.0);
    // 70-71: Сигнал датчика неровной дороги ДНД (ускорение в g)
    const roughRoad = _round3((((bytes[70] << 8) | bytes[71]) * 6.25 / 32768.0) - 6.25);

    // Расчетные величины (физика мотора Приоры ВАЗ 21126 16V)
    const cycleAir = (rpm > 100 && maf > 0) ? _round1((maf * 8333.33) / rpm) : 0.0;
    const dutyCycle = (rpm > 100 && injTime > 0) ? _round1(Math.min(100, Math.max(0, (injTime * rpm) / 1200))) : 0.0;
    const rawPower = maf / 3.49;
    const enginePower = (maf > 0) ? _round2(rawPower) : 0.0;
    const engineTorque = (rpm > 200 && maf > 0) ? _round2((rawPower * 7016.0) / rpm) : 0.0;

    // Запись в целевой объект (latestData или stateless-копия для crash recovery)
    target.dtcCount = dtcCount;
    target.tempAtStart = tempAtStart;
    target.temp = temp;
    target.intakeTemp = intakeTemp;
    target.voltage = voltage;
    target.speed = speed;
    target.throttle = throttle;
    target.rpm = rpm;
    target.maf = maf;
    target.spark = spark;
    target.sparkRetard = sparkRetard;

    target.frlLoad = frlLoad;
    target.calcLoad = calcLoad;
    target.altitudeFactor = altitudeFactor;
    target.cycleAir = cycleAir;
    target.airTargetIdle = airTargetIdle;

    target.injTime = injTime;
    target.dutyCycle = dutyCycle;
    target.fuelRate = fuelRate;
    target.lambdaCorr = lambdaCorr;
    target.targetLambda = targetLambda;
    target.purgeRate = purgeRate;
    target.multAdapt = multAdapt;
    target.addAdapt = addAdapt;

    target.idleTarget = idleTarget;
    target.iacSteps = iacSteps;
    target.idleAdapt = idleAdapt;
    target.idleTorqueI = idleTorqueI;
    target.idleTorquePD = idleTorquePD;
    target.idleRpm = idleRpm;

    target.o2Volt = o2Volt;
    target.o2Volt2 = o2Volt2;
    target.o2Period = o2Period;
    target.o2_2_integralDelay = o2_2_integralDelay;
    target.o2_2_amplitude = o2_2_amplitude;

    target.knockVolt = knockVolt;
    target.unbalanceRpm = unbalanceRpm;
    target.damperAdapt = damperAdapt;
    target.roughRoad = roughRoad;
    target.enginePower = enginePower;
    target.engineTorque = engineTorque;

    target.timeSinceReset = timeSinceReset;
    target.timeSinceResetHours = timeSinceResetHours;
    target.ecuChecksum = ecuChecksum;
    target.flags = flags;

    return target;
  }

    /**
   * Разбор Кадра АЦП (в М73 это 21 03, ответ 61 03)
   * Точная калибровка каналов из OpenDiag Mobile (hk.java, метод E1)
   */
  parseFrame2103(rawStr, preCleanedHex = null) {
    const hex = preCleanedHex || this.cleanRawHex(rawStr);
    const idx = hex.indexOf("6103");
    if (idx === -1) return null;

    // Срез байтов, начиная с заголовка 61 03 (байт 0 = 0x61, байт 1 = 0x03)
    const bytes = this._frame2103Bytes;
    const byteLen = this._hexToBytes(hex, idx, bytes);
    if (byteLen < 17) return null;

    // Точная карта каналов АЦП из OpenDiag Mobile (hk.java -> E1):
    // Байты 2-3 (2B, param_84): Напряжение бортовой сети (В)
    const adc = this.latestData.adc;
    adc.volt = _round2(((bytes[2] << 8) | bytes[3]) * 0.0176);

    // Байт 4 (1B, param_82): ДТОЖ (В) -> (raw * 10.0) / 512.0
    adc.temp = _round3((bytes[4] * 10.0) / 512.0);

    // Байты 5-6 (2B, param_83): ДМРВ — Датчик массового расхода воздуха (В) -> (raw * 1.25) / 256.0
    adc.maf = _round3((((bytes[5] << 8) | bytes[6]) * 1.25) / 256.0);

    // Байты 7-8 (2B, param_191): ДПДЗ — Датчик положения дроссельной заслонки (В) -> (raw * 1.25) / 16384.0
    adc.tps = _round3((((bytes[7] << 8) | bytes[8]) * 1.25) / 16384.0);

    // Байты 9-10 (2B, param_193): ДК1 — Управляющий лямбда-зонд до нейтрализатора (В) -> (raw * 1.25) / 256.0
    adc.o2 = _round3((((bytes[9] << 8) | bytes[10]) * 1.25) / 256.0);

    // Байт 11 (1B, param_192): ДТВ — Датчик температуры впускного воздуха (В) -> (raw * 10.0) / 512.0
    adc.airTemp = _round3((bytes[11] * 10.0) / 512.0);

    // Байты 12-13 (2B, param_194): ДК2 — Диагностический зонд после нейтрализатора (В) -> (raw * 1.25) / 256.0
    adc.o2_2 = _round3((((bytes[12] << 8) | bytes[13]) * 1.25) / 256.0);

    // Байты 14-15 (2B, param_195): Сопротивление нагревателя ДК1 (Ом) -> raw * 2
    adc.o2Resist1 = byteLen >= 16 ? (((bytes[14] << 8) | bytes[15]) * 2) : null;

    // Байт 16 (1B, param_196): Сигнал датчика неровной дороги ДНД
    adc.roughRoad = _round3((bytes[16] * 10.0) / 512.0);
    adc.roughRoadG = _round3(((bytes[16] * 6.25) / 128.0) - 6.25);

    // Байты 17-18 (2B, param_197): Напряжение клапана продувки адсорбера (В) -> (raw * 1.25) / 256.0
    adc.valvePurge = byteLen >= 19 ? _round3((((bytes[17] << 8) | bytes[18]) * 1.25) / 256.0) : null;

    // Байты 19-20 (2B, param_198): Сопротивление нагревателя ДК2 (Ом) -> raw * 2
    adc.o2Resist2 = byteLen >= 21 ? (((bytes[19] << 8) | bytes[20]) * 2) : null;

    return this.latestData;
  }


  /**
   * Удаляет промежуточные кадры ожидания KWP2000 NRC 0x78 (ResponsePending: 7F <SID> 78)
   * перед разбором итогового ответа ЭБУ.
   */
  _stripPending78(hex, sidHex = '') {
    if (!hex) return '';
    const sid = String(sidHex || '').toUpperCase();
    // Вырезаем только ведущие кадры 7F <SID> 78, чтобы не повредить совпадение байтов внутри полезной нагрузки (например, 58 ...)
    const re = sid ? new RegExp(`^(?:7F${sid}78)+`) : /^(?:7F[0-9A-F]{2}78)+/;
    return hex.replace(re, '');
  }

  /**
   * ЧТЕНИЕ ОШИБОК ЭБУ (DTC)
   * KWP2000 Service 0x18: 18 00 FF 00 (ответ 58 [count] [DTC1] [Status1] ...)
   */
  async readDtcCodes() {
    this.elm.log('info', 'Запрос кодов неисправностей DTC (18 00 FF 00)...');
    this._regulatorBusActive = false;
    this._busConfigDirty = true;
    try {
      // Отключаем агрессивное сжатие окна AT AT 2 на время сервисного чтения (чистые 256 мс AT ST 40)
      await this.elm.send("AT AT 0", 500).catch(() => {});
      await this.elm.send("AT ST 40", 500).catch(() => {});
      await this.elm.send("AT SH 84 10 F1", 500);
      const cleanDtcResp = (r) => {
        const cleaned = (r || "")
          .replace(/[\s\r\n>]/g, '')
          .toUpperCase()
          .replace(/SEARCHING\.+/g, '')
          .replace(/BUSINIT:?\.*OK/g, '');
        return {
          hadPending78: /^7F1878/.test(cleaned),
          hex: this._stripPending78(cleaned, '18')
        };
      };

      let raw = await this.elm.send("1800FF00", 2500);
      let { hadPending78, hex } = cleanDtcResp(raw);

      // Мягкий автоповтор при разовом NO DATA или незавершённом 7F 18 78 с расширенным окном AT ST 60 (~384 мс)
      if ((hex === "NODATA" || (!hex && hadPending78)) && this.elm && this.elm.isConnected) {
        this.elm.log('warn', 'Нет ответа ЭБУ на запрос DTC (NO DATA), повтор с расширенным окном AT ST 60...');
        await this.delay(120);
        if (this.elm && this.elm.isConnected) {
          await this.elm.send("AT ST 60", 500).catch(() => {});
          raw = await this.elm.send("1800FF00", 2500);
          ({ hadPending78, hex } = cleanDtcResp(raw));
        }
      }

      const dtcList = [];

      if (!hex && hadPending78) {
        throw new Error("ЭБУ не успел завершить чтение ошибок (7F 18 78 ResponsePending). Повторите запрос.");
      }
      if (/NODATA|ERROR|UNABLE|\?/.test(hex)) throw new Error("ЭБУ не ответил на запрос ошибок");
      if (!hex.startsWith("58")) {
        if (hex.startsWith("7F") || hex.includes("7F18")) {
          throw new Error("ЭБУ отклонил запрос чтения ошибок (отрицательный ответ " + hex.substring(0, 6) + ")");
        }
        throw new Error("Некорректный ответ ЭБУ: " + (hex || "пусто"));
      }

      const payload = hex.substring(2);
      if (payload.length < 2) {
        throw new Error("Неполный ответ ЭБУ на запрос ошибок (отсутствует счётчик DTC)");
      }

      const countHex = payload.substring(0, 2);
      if (!/^[0-9A-F]{2}$/.test(countHex)) {
        throw new Error("Повреждённый счётчик DTC в ответе ЭБУ: " + countHex);
      }
      const count = parseInt(countHex, 16);
      if (count === 0) return dtcList;

      const expectedHexLen = 2 + count * 6;
      if (payload.length < expectedHexLen) {
        const gotRecords = Math.max(0, Math.floor((payload.length - 2) / 6));
        throw new Error(`Неполный ответ ЭБУ на запрос ошибок: получено ${gotRecords} из ${count} записей. Повторите чтение.`);
      }

      let zeroRecords = 0;
      for (let i = 2; i + 6 <= payload.length && (dtcList.length + zeroRecords) < count; i += 6) {
        const recHex = payload.substring(i, i + 6);
        if (!/^[0-9A-F]{6}$/.test(recHex)) {
          throw new Error(`Повреждённая запись DTC в ответе ЭБУ (${recHex}). Повторите чтение.`);
        }
        const b1 = parseInt(recHex.substring(0, 2), 16);
        const b2 = parseInt(recHex.substring(2, 4), 16);
        const statusByte = parseInt(recHex.substring(4, 6), 16);
        if (b1 === 0 && b2 === 0) {
          zeroRecords++;
          continue;
        }

        const codeStr = this._formatDtcCode(b1, b2);
        const desc = ItelmaM73Protocol.DTC_DICTIONARY[codeStr] || "Неизвестный код ошибки контроллера ВАЗ";
        // ISO 14230-3 statusOfDTC (биты 6-5): 01 (0x20) = только сохранённая, 10/11 (бит 6 = 0x40) = текущая (активная)
        const isActive = (statusByte & 0x40) !== 0;
        const statusText = isActive ? "Текущая" : "Сохранённая";
        dtcList.push({ code: codeStr, desc, statusByte, isActive, statusText });
      }

      if (count > 0 && dtcList.length === 0) {
        throw new Error(`ЭБУ сообщил о наличии ошибок (${count}), но коды не декодировались. Повторите чтение.`);
      }

      if (dtcList.length > 0) {
        const summary = dtcList.map(d => `${d.code}(0x${d.statusByte.toString(16).toUpperCase().padStart(2, '0')} ${d.statusText})`).join(', ');
        this.elm.log('info', `Найдено DTC (${dtcList.length}): ${summary}`);
      }

      return dtcList;
    } finally {
      await this.restoreBusConfig();
    }
  }

  _formatDtcCode(b1, b2) {
    const typeChar = ["P", "C", "B", "U"][(b1 >> 6) & 0x03];
    const d1 = (b1 >> 4) & 0x03;
    const d2 = b1 & 0x0F;
    const d3 = (b2 >> 4) & 0x0F;
    const d4 = b2 & 0x0F;
    return `${typeChar}${d1}${d2.toString(16)}${d3.toString(16)}${d4.toString(16)}`.toUpperCase();
  }

  async clearDtcCodes() {
    this.elm.log('info', 'Сброс ошибок ЭБУ (14 FF 00)...');
    this._regulatorBusActive = false;
    this._busConfigDirty = true;
    try {
      // Стирание EEPROM может предваряться 7F 14 78 (ResponsePending) и занимать > 256 мс —
      // выключаем AT AT 2 (AT AT 0) и ставим AT ST FF (~1020 мс), чтобы ELM327 реально выдержал полное окно до 54 FF
      await this.elm.send("AT AT 0", 500).catch(() => {});
      await this.elm.send("AT ST FF", 500).catch(() => {});
      await this.elm.send("AT SH 83 10 F1", 500);
      const rawResp = (await this.elm.send("14FF00", 3500)).replace(/[\s\r\n>]/g, '').toUpperCase();
      const hadPending78 = rawResp.includes("7F1478");
      const resp = this._stripPending78(rawResp, '14');
      if (resp.startsWith("54") || resp.includes("54FF") || resp.includes("5400")) return true;
      if (!resp && hadPending78) {
        throw new Error("ЭБУ сообщил об ожидании стирания EEPROM (7F 14 78), но финальный ответ не успел прийти — считайте ошибки повторно");
      }
      if (resp.startsWith("7F") || resp.includes("7F14")) return false;
      if (!resp || /NODATA|ERROR|UNABLE|\?/.test(resp)) {
        throw new Error("Нет ответа от ЭБУ на команду сброса ошибок (проверьте зажигание)");
      }
      throw new Error(`Некорректный ответ ЭБУ на сброс ошибок: ${resp}`);
    } finally {
      await this.restoreBusConfig();
    }
  }
  /**
   * Полный справочник всех 14 дискретных исполнительных механизмов Итэлма М73
   * Выверен по res/menu/m73_im_menu.xml и FragmentParams.java из OpenDiag Mobile
   */
  static get ACTUATOR_MAP() {
    return {
      // Реле и индикация
      pump_on:    { id: "09", duration: 3000, name: "Реле бензонасоса" },
      fan1_on:    { id: "0A", duration: 4000, name: "Вентилятор охлаждения 1 (низкая ск.)" },
      fan2_on:    { id: "0D", duration: 4000, name: "Вентилятор охлаждения 2 (высокая ск.)" },
      ac_on:      { id: "0B", duration: 3500, name: "Реле кондиционера" },
      mil_test:   { id: "0C", duration: 3500, name: "Лампа Check Engine (MIL)" },
      starter_on: { id: "0E", duration: 2500, name: "Реле блокировки стартера" },

      // Топливные форсунки
      inj1_test:  { id: "01", duration: 2500, name: "Форсунка цилиндра 1" },
      inj2_test:  { id: "02", duration: 2500, name: "Форсунка цилиндра 2" },
      inj3_test:  { id: "03", duration: 2500, name: "Форсунка цилиндра 3" },
      inj4_test:  { id: "04", duration: 2500, name: "Форсунка цилиндра 4" },

      // Катушки зажигания (индивидуальные ИКЗ 16V)
      coil1_test: { id: "05", duration: 2500, name: "Катушка зажигания цилиндра 1" },
      coil2_test: { id: "06", duration: 2500, name: "Катушка зажигания цилиндра 2" },
      coil3_test: { id: "07", duration: 2500, name: "Катушка зажигания цилиндра 3" },
      coil4_test: { id: "08", duration: 2500, name: "Катушка зажигания цилиндра 4" }
    };
  }

  /**
   * Выполнение теста дискретного исполнительного механизма (тип <ID>NFF в OpenDiag)
   * Последовательность KWP2000:
   *  1) AT SH 83 10 F1 -> 30 <ID> 01 (вход в режим управления ИМ / проверка статуса)
   *  2) AT SH 84 10 F1 -> 30 <ID> 06 FF (принудительное включение механизма)
   *  3) Удержание в течение duration мс с опросом 30 <ID> 01 каждые 650 мс
   *  4) AT SH 84 10 F1 -> 30 <ID> 06 00 (выключение) и AT SH 83 10 F1 -> 30 <ID> 00 (возврат ЭБУ)
   */
  async runActuatorTest(testType) {
    const target = ItelmaM73Protocol.ACTUATOR_MAP[testType];
    if (!target) throw new Error("Неизвестный тест механизма: " + testType);
    if (this._abortActuatorTest) {
      this._abortActuatorTest = false;
      return false;
    }

    this.elm.log('info', `[Тест ИМ] Подготовка теста: ${target.name} (ID ${target.id})`);
    await this.delay(120);
    if (this._abortActuatorTest) {
      this._abortActuatorTest = false;
      return false;
    }

    const idUpper = String(target.id).toUpperCase();
    const checkNegativeResponse = (rawResp, name) => {
      const hadPending78 = rawResp.includes("7F3078");
      const resp = this._stripPending78(rawResp, '30');
      if (resp.startsWith("70") || resp.includes("70" + idUpper)) return;
      if (resp.includes("7F3022") || resp.startsWith("7F22")) {
        const err = new Error("ЭБУ отклонил тест (код 7F 30 22: условия не соблюдены). Проверьте условия безопасности (стоянка / обороты двигателя).");
        err.isExplicitReject = true;
        throw err;
      }
      if (resp.includes("7F3011") || resp.includes("7F3012") || resp.includes("7F3031") || resp.includes("7F3080")) {
        const err = new Error(`Механизм «${name}» не поддерживается в комплектации данной прошивки ЭБУ (${resp})`);
        err.isExplicitReject = true;
        throw err;
      }
      if (resp.startsWith("7F") || resp.includes("7F30")) {
        const err = new Error(`ЭБУ отклонил команду управления (код: ${resp})`);
        err.isExplicitReject = true;
        throw err;
      }
      if (!resp && hadPending78) {
        throw new Error(`ЭБУ не успел завершить команду управления «${name}» (7F 30 78 ResponsePending).`);
      }
      throw new Error(`Нет подтверждения от ЭБУ (${resp || "пустой ответ"}). Проверьте зажигание.`);
    };

    if (this._abortActuatorTest) {
      this._abortActuatorTest = false;
      return false;
    }
    let controlAcquired = false;
    let activationAttempted = false;
    let activationRejectedBy7F = false;
    this._regulatorBusActive = false;
    this._busConfigDirty = true;

    try {
      await this.elm.send("AT AT 0", 500).catch(() => {});
      await this.elm.send("AT ST 40", 500).catch(() => {});

      // Шаг 1: Запрос статуса / захват управления ИМ (3 байта: 30 <ID> 01)
      await this.elm.send("AT SH 83 10 F1", 1000);
      const initCmd = `30${target.id}01`;
      const rawInit = await this.elm.send(initCmd, 1500);
      const respInit = (rawInit || "").replace(/[\s\r\n>]/g, '').toUpperCase();
      checkNegativeResponse(respInit, target.name);
      controlAcquired = true;

      if (this._abortActuatorTest) return false;

      // Шаг 2: Непосредственное ВКЛЮЧЕНИЕ механизма (4 байта: 30 <ID> 06 FF)
      await this.elm.send("AT SH 84 10 F1", 1000);
      const cmdOn = `30${target.id}06FF`;
      this.elm.log('info', `[Тест ИМ] Включение ${target.name}: ${cmdOn}`);
      // Взводим флаг ДО отправки: даже если ответ потеряется по таймауту, finally обязан послать явное выключение 30 <ID> 06 00
      activationAttempted = true;
      const rawOn = await this.elm.send(cmdOn, 2000);
      const respOn = (rawOn || "").replace(/[\s\r\n>]/g, '').toUpperCase();
      this.elm.log('info', `[Тест ИМ] Ответ ЭБУ: ${respOn}`);
      try {
        checkNegativeResponse(respOn, target.name);
      } catch (e) {
        if (e && e.isExplicitReject) activationRejectedBy7F = true;
        throw e;
      }

      this.elm.log('info', `[Тест ИМ] ${target.name} АКТИВИРОВАН! Удержание ${target.duration / 1000} сек...`);

      // Шаг 3: Точное удержание активного состояния без перелёта длительности и с поддержкой досрочного прерывания
      await this.elm.send("AT SH 83 10 F1", 1000);
      const startTime = Date.now();
      while (true) {
        if (this._abortActuatorTest) break;
        if (!this.elm.isConnected) {
          throw new Error("Связь с адаптером потеряна во время теста");
        }
        const remaining = target.duration - (Date.now() - startTime);
        if (remaining <= 0) break;

        await this.delay(Math.min(650, remaining));
        if (this._abortActuatorTest) break;
        if (!this.elm.isConnected) {
          throw new Error("Связь с адаптером потеряна во время теста");
        }
        if (target.duration - (Date.now() - startTime) <= 150) break;

        try {
          await this.elm.send(`30${target.id}01`, 800);
        } catch (e) {
          if (!this.elm.isConnected) throw e;
        }
      }

      const wasAborted = this._abortActuatorTest;
      this.elm.log('info', `[Тест ИМ] ${target.name}: ${wasAborted ? 'тест прерван досрочно' : `тест завершён по таймеру (${target.duration / 1000} сек)`}.`);
      return !wasAborted;
    } finally {
      this._abortActuatorTest = false;
      const needOff = activationAttempted && !activationRejectedBy7F;
      // Выключение и возврат управления отправляются гарантированно, если попытка включения была (кроме явного отказа 7F)
      if (this.elm && this.elm.isConnected) {
        let offOk = false;
        if (needOff) {
          try {
            await this.elm.send("AT SH 84 10 F1", 1000);
            const rawOff = await this.elm.send(`30${target.id}0600`, 1200);
            const cleanOff = this._stripPending78((rawOff || "").replace(/[\s\r\n>]/g, '').toUpperCase(), '30');
            offOk = cleanOff.startsWith("70") || cleanOff.includes("70" + idUpper);
            if (!offOk) {
              this.elm.log('warn', `[Тест ИМ] Выключение 30${target.id}0600 не подтверждено 70 (ответ: ${cleanOff || 'пусто'})`);
            }
          } catch (e) {
            this.elm.log('warn', `[Тест ИМ] Сбой отправки выключения 30${target.id}0600: ${(e && e.message) || e}`);
          }
        }

        if (controlAcquired && this.elm.isConnected) {
          if (needOff) await this.delay(80);
          try {
            await this.elm.send("AT SH 83 10 F1", 1000);
            const rawRel = await this.elm.send(`30${target.id}00`, 1200);
            const cleanRel = this._stripPending78((rawRel || "").replace(/[\s\r\n>]/g, '').toUpperCase(), '30');
            if (cleanRel.startsWith("7F") || cleanRel.includes("7F30")) {
              await this.elm.send("AT SH 84 10 F1", 1000);
              await this.elm.send(`30${target.id}0000`, 1200);
            }
          } catch (e) {
            this.elm.log('warn', `[Тест ИМ] Сбой возврата управления 30${target.id}00: ${(e && e.message) || e}`);
          }
        }

        if (this.elm.isConnected) {
          await this.restoreBusConfig();
          if (controlAcquired) await this.delay(100);
        } else {
          this._busConfigDirty = false;
          this._regulatorBusActive = false;
        }
        if (controlAcquired) {
          this.elm.log('info', `[Тест ИМ] ${target.name}: выключение (${needOff ? (offOk ? 'OK' : 'WARN') : 'не требовалось'}) и возврат управления ЭБУ выполнены.`);
        }
      } else {
        this._busConfigDirty = false;
        this._regulatorBusActive = false;
      }
    }
  }

  /**
   * Гарантированный возврат заголовка AT SH 81 10 F1, режима AT AT 2 и таймаута AT ST 10 после любой сервисной операции
   * (DTC, тесты ИМ, регуляторы, сброс ЭБУ). Флаг _busConfigDirty снимается ТОЛЬКО после подтверждённого "OK"
   * обеих критических команд; если приложение свёрнуто в фон или проскочил сбой, восстановление повторится при возврате.
   */
  async restoreBusConfig() {
    if (!this._busConfigDirty && !this._regulatorBusActive) return true;
    this._regulatorBusActive = false;
    if (!this.elm || !this.elm.isConnected) {
      this._busConfigDirty = false;
      return false;
    }
    if (this._isWebBgFrozen()) {
      this._busConfigDirty = true;
      return false;
    }
    try {
      this._lastFastCmd = null;
      const atCmd = this._useStableSuffixTiming ? "AT AT 0" : "AT AT 2";
      const stCmd = this._useStableSuffixTiming ? "AT ST 19" : "AT ST 10";
      const shResp = await this.elm.send("AT SH 81 10 F1", 1000);
      await this.elm.send(atCmd, 500).catch(() => {});
      const stResp = await this.elm.send(stCmd, 500);
      if (this._isAtOk(shResp) && this._isAtOk(stResp)) {
        this._busConfigDirty = false;
        return true;
      }
      this._busConfigDirty = true;
      return false;
    } catch (e) {
      this._busConfigDirty = true;
      return false;
    }
  }

  async restoreRegulatorBusConfig() {
    return this.restoreBusConfig();
  }

  /**
   * Плавное управление уставками (тип X07 в m73_im_menu.xml):
   *  - idHex = "41" (РХХ, 0..255 шагов, rawByte = steps)
   *  - idHex = "42" (Обороты ХХ, 0..2550 об/мин, rawByte = Math.round(rpm / 10))
   *  - idHex = "43" (Клапан продувки адсорбера, 0..100 %, rawByte = percent)
   * В режиме keepBusConfig=true параметры AT ST 40 / AT SH 84 10 F1 выставляются один раз
   * и не дёргаются на каждом 650-мс такте удержания (возврат через releaseActuatorControl/restoreBusConfig).
   */
  async setActuatorSetpoint(idHex, rawByte, options = null) {
    const keepBusConfig = Boolean(options && options.keepBusConfig);
    const isCancelled = (options && typeof options.isCancelled === 'function') ? options.isCancelled : null;
    const clamped = Math.max(0, Math.min(255, Math.round(rawByte)));
    const hexVal = clamped.toString(16).toUpperCase().padStart(2, '0');
    if (isCancelled && isCancelled()) {
      if (!keepBusConfig) await this.restoreBusConfig();
      return false;
    }
    try {
      if (!this._regulatorBusActive) {
        this._busConfigDirty = true;
        await this.elm.send("AT AT 0", 500).catch(() => {});
        await this.elm.send("AT ST 40", 500).catch(() => {});
        if (isCancelled && isCancelled()) {
          await this.restoreBusConfig();
          return false;
        }
        const shResp = await this.elm.send("AT SH 84 10 F1", 1000);
        if (!this._isAtOk(shResp)) {
          throw new Error(`Адаптер отклонил заголовок AT SH 84 10 F1 (${shResp || 'пусто'})`);
        }
        this._regulatorBusActive = true;
      }
      if (isCancelled && isCancelled()) {
        await this.restoreBusConfig();
        return false;
      }
      const cmd = `30${idHex}07${hexVal}`;
      this.elm.log('info', `[Уставка ИМ] Отправка ${cmd}`);
      const rawResp = await this.elm.send(cmd, 1800);
      const rawClean = (rawResp || "").replace(/[\s\r\n>]/g, '').toUpperCase();
      const resp = this._stripPending78(rawClean, '30');

      const idUpper = String(idHex).toUpperCase();
      if (resp.startsWith("70") || resp.includes("70" + idUpper)) {
        return true;
      }
      if (resp.includes("7F3022") || resp.startsWith("7F22")) {
        throw new Error("Условия не соблюдены (7F 30 22). Для управления оборотами ХХ двигатель должен работать на холостом ходу.");
      }
      if (resp.startsWith("7F") || resp.includes("7F30")) {
        throw new Error(`ЭБУ отклонил уставку (ответ: ${resp})`);
      }
      throw new Error(`Нет ответа от ЭБУ (${resp || "пусто"})`);
    } finally {
      if (!keepBusConfig) {
        await this.restoreBusConfig();
      }
    }
  }

  /**
   * Возврат управления регулятором обратно ЭБУ (30 <ID> 00 + принудительный опрос 21 01 для мгновенного снятия удержания в М73).
   * Возвращает true только если получено положительное подтверждение 70 или успешно считан последующий кадр 21 01.
   */
  async releaseActuatorControl(idHex) {
    let confirmedBy70 = false;
    let confirmedBy2101 = false;
    const wasRegBus = this._regulatorBusActive;
    this._regulatorBusActive = false;
    this._busConfigDirty = true;
    try {
      const idUpper = String(idHex).toUpperCase();
      try {
        if (!wasRegBus) {
          await this.elm.send("AT AT 0", 500).catch(() => {});
          await this.elm.send("AT ST 40", 500).catch(() => {});
        }
        await this.elm.send("AT SH 83 10 F1", 1000);
        const rawResp = await this.elm.send(`30${idHex}00`, 1200);
        const cleanResp = this._stripPending78((rawResp || "").replace(/[\s\r\n>]/g, '').toUpperCase(), '30');
        if (cleanResp.startsWith("70") || cleanResp.includes("70" + idUpper)) {
          confirmedBy70 = true;
        } else if (cleanResp.startsWith("7F") || cleanResp.includes("7F30")) {
          // Некоторые ревизии прошивок М73 требуют 4-байтный формат освобождения 30 <ID> 00 00
          await this.elm.send("AT SH 84 10 F1", 1000);
          const rawResp4 = await this.elm.send(`30${idHex}0000`, 1200);
          const cleanResp4 = this._stripPending78((rawResp4 || "").replace(/[\s\r\n>]/g, '').toUpperCase(), '30');
          if (cleanResp4.startsWith("70") || cleanResp4.includes("70" + idUpper)) {
            confirmedBy70 = true;
          }
        }
      } catch (e) {
        this.elm.log('warn', `[Уставка ИМ] Сбой отправки 30${idHex}00: ${(e && e.message) || e}`);
      }
      const restored = await this.restoreBusConfig();
      const isHidden = this._isWebBgFrozen();
      if (restored && !isHidden) {
        await this.delay(80);
        // Принудительное чтение кадра 21 01 выводит прошивку М73 из подрежима удержания IOControl (идентично переходу на вкладку Приборы)
        try {
          confirmedBy2101 = Boolean(await this.readConfiguredCycle("2101"));
        } catch (e) {}
      }
      if (confirmedBy70 || confirmedBy2101) {
        this.elm.log('info', `[Уставка ИМ] Управление ${idHex} возвращено ЭБУ (${confirmedBy70 ? `70${idUpper}` : '21 01 OK'})`);
        return true;
      }
      this.elm.log('warn', `[Уставка ИМ] Возврат управления ${idHex} не подтверждён ответом ЭБУ (нет 70 / 21 01)`);
      return false;
    } catch (e) {
      return false;
    } finally {
      await this.restoreBusConfig();
    }
  }


  /**
   * Сброс ЭБУ (KWP2000 ECUReset 11 01).
   * Возвращает:
   *  - 'ok'        — получено явное подтверждение ЭБУ (51 01)
   *  - 'uncertain' — заголовок принят и 11 01 отправлена, но ответ не пришёл / связь оборвалась во время перезапуска
   *  - 'failed'    — ошибка заголовка, ошибка адаптера до отправки или отрицательный ответ 7F
   */
  async resetWithInit() {
    this.elm.log('info', 'Выполнение сброса ЭБУ с инициализацией (KWP2000 Reset 11 01)...');
    // Фиксируем wasInitialized ДО отправки 1101: при обрыве BLE _onGattDisconnected синхронно сбрасывает isInitialized=false
    const wasInitialized = this.isInitialized;
    let resetCmdDispatched = false;
    this._regulatorBusActive = false;
    this._busConfigDirty = true;
    try {
      // Подготовка таймаута (AT AT 0 + AT ST FF ~1020 мс под EEPROM + 7F 11 78) и заголовка ВЫНЕСЕНА до отправки 11 01:
      // если адаптер не принял AT SH 82 10 F1, команда сброса не отправлялась -> строго 'failed'
      await this.elm.send("AT AT 0", 500).catch(() => {});
      await this.elm.send("AT ST FF", 500).catch(() => {});
      const shResp = await this.elm.send("AT SH 82 10 F1", 700);
      if (!this._isAtOk(shResp)) {
        this.elm.log('err', 'Адаптер не подтвердил заголовок AT SH 82 10 F1: ' + shResp);
        return 'failed';
      }

      try {
        resetCmdDispatched = true;
        const resp = await this.elm.send("1101", 3500);
        const rawClean = (resp || "").replace(/[\s\r\n>]/g, '').toUpperCase();
        const hadPending78 = /^7F1178/.test(rawClean);
        const clean = this._stripPending78(rawClean, '11');
        if (clean.startsWith("5101") || clean.includes("5101")) {
          return 'ok';
        }
        if (/ERROR|UNABLE|\?|BUSBUSY|FBERROR|DATAERROR/.test(clean) || clean.startsWith("7F") || clean.includes("7F11")) {
          return 'failed';
        }
        if ((clean.includes("NODATA") || (!clean && hadPending78)) && wasInitialized) {
          return 'uncertain';
        }
        return 'failed';
      } catch (e) {
        // Команда 1101 уже была передана в очередь BLE на активной сессии — даже при обрыве BLE ЭБУ мог перезагрузиться
        if (resetCmdDispatched && wasInitialized) {
          return 'uncertain';
        }
        return 'failed';
      }
    } catch (e) {
      return 'failed';
    } finally {
      await this.restoreBusConfig();
    }
  }

  delay(ms) {
    return new Promise(res => setTimeout(res, ms));
  }

  static get DTC_DICTIONARY() {
    return {
      "P0030": "Неисправность цепи нагревателя датчика кислорода 1 (до нейтрализатора)",
      "P0031": "Низкий уровень сигнала в цепи нагревателя датчика кислорода 1 (КЗ на массу)",
      "P0032": "Высокий уровень сигнала в цепи нагревателя датчика кислорода 1 (КЗ на +12В / обрыв)",
      "P0036": "Неисправность цепи нагревателя датчика кислорода 2 (после нейтрализатора)",
      "P0037": "Низкий уровень сигнала в цепи нагревателя датчика кислорода 2 (КЗ на массу)",
      "P0038": "Высокий уровень сигнала в цепи нагревателя датчика кислорода 2 (КЗ на +12В / обрыв)",
      "P0102": "Низкий уровень сигнала в цепи датчика расхода воздуха (ДМРВ)",
      "P0103": "Высокий уровень сигнала в цепи датчика расхода воздуха (ДМРВ)",
      "P0112": "Низкий уровень сигнала датчика температуры впускного воздуха",
      "P0113": "Высокий уровень сигнала датчика температуры впускного воздуха",
      "P0116": "Выход сигнала датчика температуры ОЖ за допустимый диапазон",
      "P0117": "Низкий уровень сигнала датчика температуры ОЖ (ДТОЖ)",
      "P0118": "Высокий уровень сигнала датчика температуры ОЖ (ДТОЖ)",
      "P0122": "Низкий уровень сигнала датчика положения дроссельной заслонки (ДПДЗ)",
      "P0123": "Высокий уровень сигнала датчика положения дроссельной заслонки (ДПДЗ)",
      "P0130": "Неисправность цепи датчика кислорода (лямбда 1)",
      "P0131": "Низкий уровень сигнала датчика кислорода до нейтрализатора",
      "P0132": "Высокий уровень сигнала датчика кислорода до нейтрализатора",
      "P0133": "Медленный отклик датчика кислорода 1 (до нейтрализатора)",
      "P0134": "Отсутствие отклика датчика кислорода до нейтрализатора",
      "P0135": "Неисправность нагревателя датчика кислорода 1",
      "P0136": "Неисправность цепи датчика кислорода 2 (после нейтрализатора)",
      "P0137": "Низкий уровень сигнала датчика кислорода 2",
      "P0138": "Высокий уровень сигнала датчика кислорода 2",
      "P0139": "Медленный отклик датчика кислорода 2 (после нейтрализатора)",
      "P0140": "Обрыв цепи сигнала датчика кислорода 2",
      "P0141": "Неисправность нагревателя датчика кислорода 2",
      "P0171": "Слишком бедная смесь в системе",
      "P0172": "Слишком богатая смесь в системе",
      "P0201": "Обрыв цепи управления форсункой цилиндра 1",
      "P0202": "Обрыв цепи управления форсункой цилиндра 2",
      "P0203": "Обрыв цепи управления форсункой цилиндра 3",
      "P0204": "Обрыв цепи управления форсункой цилиндра 4",
      "P0230": "Неисправность первичной цепи управления реле бензонасоса",
      "P0261": "Замыкание на массу цепи управления форсункой цилиндра 1",
      "P0262": "Замыкание на +12В цепи управления форсункой цилиндра 1",
      "P0264": "Замыкание на массу цепи управления форсункой цилиндра 2",
      "P0265": "Замыкание на +12В цепи управления форсункой цилиндра 2",
      "P0267": "Замыкание на массу цепи управления форсункой цилиндра 3",
      "P0268": "Замыкание на +12В цепи управления форсункой цилиндра 3",
      "P0270": "Замыкание на массу цепи управления форсункой цилиндра 4",
      "P0271": "Замыкание на +12В цепи управления форсункой цилиндра 4",
      "P0300": "Случайные/множественные пропуски зажигания",
      "P0301": "Пропуски зажигания в 1-м цилиндре",
      "P0302": "Пропуски зажигания во 2-м цилиндре",
      "P0303": "Пропуски зажигания в 3-м цилиндре",
      "P0304": "Пропуски зажигания в 4-м цилиндре",
      "P0325": "Обрыв цепи датчика детонации",
      "P0326": "Выход сигнала датчика детонации за допустимый диапазон",
      "P0327": "Низкий уровень сигнала датчика детонации",
      "P0328": "Высокий уровень сигнала датчика детонации",
      "P0335": "Ошибка в цепи датчика положения коленвала (ДПКВ)",
      "P0336": "Ошибка сигнала датчика положения коленвала (ДПКВ)",
      "P0340": "Неисправность датчика фаз (распредвала)",
      "P0342": "Низкий уровень сигнала датчика фаз (распредвала)",
      "P0343": "Высокий уровень сигнала датчика фаз (распредвала)",
      "P0351": "Неисправность первичной/вторичной цепи катушки зажигания 1",
      "P0352": "Неисправность первичной/вторичной цепи катушки зажигания 2",
      "P0353": "Неисправность первичной/вторичной цепи катушки зажигания 3",
      "P0354": "Неисправность первичной/вторичной цепи катушки зажигания 4",
      "P0363": "Обнаружены пропуски воспламенения — отключение топливоподачи (форсунок)",
      "P0420": "Низкая эффективность каталитического нейтрализатора",
      "P0422": "Эффективность нейтрализатора ниже порога",
      "P0441": "Некорректный расход воздуха через клапан продувки адсорбера",
      "P0443": "Неисправность цепи управления клапаном продувки адсорбера",
      "P0444": "Обрыв или замыкание на массу цепи клапана продувки адсорбера",
      "P0445": "Замыкание на +12В цепи клапана продувки адсорбера",
      "P0480": "Неисправность цепи управления реле вентилятора 1",
      "P0481": "Неисправность цепи управления реле вентилятора 2",
      "P0482": "Неисправность цепи управления реле вентилятора 3",
      "P0500": "Неисправность в цепи датчика скорости автомобиля",
      "P0501": "Сигнал датчика скорости автомобиля вне допустимого диапазона",
      "P0505": "Неисправность регулятора холостого хода (РХХ)",
      "P0506": "Слишком низкие обороты холостого хода",
      "P0507": "Слишком высокие обороты холостого хода",
      "P0560": "Неисправность напряжения питания системы",
      "P0562": "Пониженное напряжение бортовой сети",
      "P0563": "Повышенное напряжение бортовой сети",
      "P0601": "Ошибка контрольной суммы ПЗУ (ЭБУ)",
      "P0603": "Ошибка ОЗУ контроллера (внешнего/внутреннего)",
      "P0604": "Ошибка оперативной памяти (ОЗУ) контроллера",
      "P0615": "Неисправность цепи управления реле блокировки стартера",
      "P0627": "Обрыв цепи управления реле бензонасоса",
      "P0645": "Неисправность цепи управления реле муфты кондиционера",
      "P0650": "Неисправность цепи управления лампой Check Engine (MIL)",
      "P1301": "Критические пропуски зажигания в 1-м цилиндре (угроза нейтрализатору)",
      "P1302": "Критические пропуски зажигания во 2-м цилиндре (угроза нейтрализатору)",
      "P1303": "Критические пропуски зажигания в 3-м цилиндре (угроза нейтрализатору)",
      "P1304": "Критические пропуски зажигания в 4-м цилиндре (угроза нейтрализатору)",
      "P1386": "Ошибка канала обнаружения детонации (тест контроллера)",
      "P1410": "Замыкание на +12В цепи управления клапаном продувки адсорбера",
      "P1425": "Замыкание на массу цепи управления клапаном продувки адсорбера",
      "P1426": "Обрыв цепи управления клапаном продувки адсорбера",
      "P1501": "Замыкание на массу цепи управления реле бензонасоса",
      "P1502": "Замыкание на +12В цепи управления реле бензонасоса",
      "P1509": "Перегрузка цепи управления регулятором холостого хода (РХХ)",
      "P1513": "Замыкание на массу цепи управления РХХ",
      "P1514": "Обрыв или замыкание на +12В цепи управления РХХ",
      "P1541": "Обрыв цепи управления реле бензонасоса",
      "P1545": "Неисправность привода дроссельной заслонки / отклонение положения",
      "P1570": "Ошибка иммобилайзера (нет положительного ответа от АПС)",
      "P1600": "Нет связи с иммобилайзером (АПС)",
      "P1602": "Пропадание напряжения бортовой сети на ЭБУ (снятие клеммы АКБ)",
      "P1603": "Ошибка энергонезависимой памяти EEPROM контроллера",
      "P1606": "Неисправность датчика неровной дороги (ДНД)",
      "P1612": "Ошибка сброса процессора контроллера",
      "P2187": "Слишком бедная смесь на холостом ходу",
      "P2188": "Слишком богатая смесь на холостом ходу"
    };
  }
}

window.ItelmaM73Protocol = ItelmaM73Protocol;
