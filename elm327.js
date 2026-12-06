/**
 * Драйвер скоростной связи с адаптером ELM327 по Bluetooth Low Energy (BLE)
 * Полностью адаптирован под iOS (браузер Bluefy) и адаптер "OBD BLE" (PIC18F25K80 BT 5.1).
 */

class Elm327BLE {
  constructor() {
    this.device = null;
    this.server = null;
    this.service = null;
    this.txCharacteristic = null;
    this.rxCharacteristic = null;
    
    this.isConnected = false;
    this.rxBuffer = "";
    this.activeResolver = null;
    this.activeRejecter = null;
    this.commandTimeoutTimer = null;
    this._needsResync = false;
    this._lastUnsolicitedRxAt = 0;
    this.consecutiveZeroRxTimeouts = 0;
    this._connGen = 0;
    this._userCancelled = false;
    this._forceWriteWithResponse = false;
    this._writeNoRespFailures = 0;
    this._activeWritePromise = null;
    this._queue = Promise.resolve(); // Последовательная очередь команд (Mutex)
    this._queueDepth = 0;
    this._lastWireCmd = null;

    // Единые ссылки на обработчики: повторная регистрация одной и той же функции
    // браузером игнорируется, поэтому после переподключения пакеты не задваиваются
    this._rxHandler = (e) => this._onDataReceived(e);
    this._gattHandler = () => this._onGattDisconnected();
    
    this.onLog = null;
    this.onDisconnect = null;

    // Реиспользуемые декодер/энкодер и кэш бинарных команд (Uint8Array) для устранения GC-пауз и микро-задержек TX/RX (v55.2)
    this._decoder = new TextDecoder('utf-8');
    this._encoder = new TextEncoder();
    this._encodedCmdCache = new Map();
  }

  _resetActiveState(rejectMsg, resetQueue = false) {
    this._connGen++;
    this.isConnected = false;
    if (this.rxCharacteristic) {
      try { this.rxCharacteristic.removeEventListener('characteristicvaluechanged', this._rxHandler); } catch (e) {}
    }
    this.txCharacteristic = null;
    this.rxCharacteristic = null;
    this.server = null;

    if (this.commandTimeoutTimer) {
      clearTimeout(this.commandTimeoutTimer);
      this.commandTimeoutTimer = null;
    }
    const pendingReject = this.activeRejecter;
    this.activeResolver = null;
    this.activeRejecter = null;
    this.rxBuffer = "";
    this._needsResync = false;
    this._lastUnsolicitedRxAt = 0;
    this.consecutiveZeroRxTimeouts = 0;
    this._forceWriteWithResponse = false;
    this._writeNoRespFailures = 0;
    this._activeWritePromise = null;
    this._lastWireCmd = null;
    if (this._decoder) this._decoder.decode();
    if (pendingReject) {
      try { pendingReject(new Error(rejectMsg || "Состояние BLE сброшено")); } catch (e) {}
    }
    if (resetQueue) {
      this._queue = Promise.resolve();
      this._queueDepth = 0;
    }
  }

  _safeCloseGatt(device) {
    if (!device) return;
    try { device.removeEventListener('gattserverdisconnected', this._gattHandler); } catch (e) {}
    try {
      if (device.gatt && device.gatt.connected) {
        device.gatt.disconnect();
      }
    } catch (e) {}
  }

  _onGattDisconnected() {
    // Немедленно очищаем характеристики и отклоняем зависшую команду при обрыве GATT
    this._resetActiveState("Связь с адаптером потеряна", true);
    this.log('err', 'Связь с Bluetooth адаптером разорвана');
    if (this.onDisconnect) this.onDisconnect();
  }

  // 128-битные строковые UUID (строго требуется для iOS WebKit / Bluefy)
  static get CANDIDATE_SERVICES() {
    return [
      // 1. Стандартный чип BLE (Vgate, Viecar, OBD BLE, PIC18F25K80)
      {
        name: "FFF0 (Стандартный SPP BLE)",
        service: "0000fff0-0000-1000-8000-00805f9b34fb",
        tx: "0000fff2-0000-1000-8000-00805f9b34fb",
        rx: "0000fff1-0000-1000-8000-00805f9b34fb"
      },
      // 2. Альтернативный чип CC2541 / HM-10 (FFE0)
      {
        name: "FFE0 (HM-10 / CC2541)",
        service: "0000ffe0-0000-1000-8000-00805f9b34fb",
        tx: "0000ffe1-0000-1000-8000-00805f9b34fb",
        rx: "0000ffe1-0000-1000-8000-00805f9b34fb"
      },
      // 3. Nordic UART Service
      {
        name: "Nordic UART",
        service: "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
        tx: "6e400002-b5a3-f393-e0a9-e50e24dcca9e",
        rx: "6e400003-b5a3-f393-e0a9-e50e24dcca9e"
      },
      // 4. OBDLink / Carista
      {
        name: "18F0 (OBDLink)",
        service: "000018f0-0000-1000-8000-00805f9b34fb",
        tx: "00002af0-0000-1000-8000-00805f9b34fb",
        rx: "00002af1-0000-1000-8000-00805f9b34fb"
      }
    ];
  }

  log(type, msg, meta = null) {
    if (this.onLog) this.onLog(type, msg, meta);
  }

  _connectGattWithTimeout(device, timeoutMs = 9000, expectedGen = this._connGen) {
    let timer = null;
    let timedOut = false;
    const connectPromise = device.gatt.connect();
    // Защита от «зомби-подключения»: закрываем поздний gatt.connect() только если это всё ещё то же поколение
    // (либо другое устройство), чтобы никогда не оборвать более новую успешную попытку реконнекта
    connectPromise.then(() => {
      if (timedOut && (expectedGen === this._connGen || device !== this.device)) {
        this._safeCloseGatt(device);
      }
    }).catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (expectedGen === this._connGen) {
          this._safeCloseGatt(device);
        }
        reject(new Error(`Таймаут подключения к GATT адаптера (${Math.round(timeoutMs / 1000)} с)`));
      }, timeoutMs);
    });
    return Promise.race([
      connectPromise,
      timeoutPromise
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  _discoverSerialPortWithTimeout(server, timeoutMs = 8000, expectedGen = this._connGen) {
    let timer = null;
    let timedOut = false;
    const discoverPromise = this._discoverSerialPort(server, expectedGen);
    discoverPromise.then(() => {
      if (timedOut && expectedGen === this._connGen) {
        this._resetActiveState("Таймаут открытия BLE-порта", true);
        this._safeCloseGatt(this.device);
      }
    }).catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (expectedGen === this._connGen) {
          this._resetActiveState("Таймаут открытия BLE-порта", true);
          this._safeCloseGatt(this.device);
        }
        reject(new Error(`Таймаут открытия BLE-порта адаптера (${Math.round(timeoutMs / 1000)} с)`));
      }, timeoutMs);
    });
    return Promise.race([
      discoverPromise,
      timeoutPromise
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async _writePayload(txChar, data, sendGen, trimmed, isSettled = null) {
    const isAborted = () => Boolean((isSettled && isSettled()) || sendGen !== this._connGen || !this.isConnected || this.txCharacteristic !== txChar);
    const props = txChar.properties;
    const supportsWriteWithResp = Boolean(
      (!props || props.write) &&
      (typeof txChar.writeValueWithResponse === 'function' || typeof txChar.writeValue === 'function')
    );
    const canWriteNoResp = !this._forceWriteWithResponse && Boolean(props && props.writeWithoutResponse && txChar.writeValueWithoutResponse);
    const writeWithResp = (chunk) => (
      typeof txChar.writeValueWithResponse === 'function'
        ? txChar.writeValueWithResponse(chunk)
        : txChar.writeValue(chunk)
    );
    const writeChunk = (chunk) => {
      if (isAborted()) {
        return Promise.reject(new Error("Команда отменена или адаптер не подключен"));
      }
      if (canWriteNoResp && !this._forceWriteWithResponse) {
        return txChar.writeValueWithoutResponse(chunk).then(() => {
          this._writeNoRespFailures = 0;
        }, (err) => {
          if (isAborted()) {
            return Promise.reject(new Error("Команда отменена или адаптер не подключен"));
          }
          if (!supportsWriteWithResp) {
            // Характеристика поддерживает только writeWithoutResponse — fallback на writeWithResponse сломает TX
            return Promise.reject(err);
          }
          const errName = (err && err.name) ? String(err.name) : '';
          const permanentUnsupported = errName === 'NotSupportedError' || errName === 'NotAllowedError' || errName === 'TypeError';
          this._writeNoRespFailures++;
          if (permanentUnsupported || this._writeNoRespFailures >= 3) {
            // Кэшируем переключение на writeWithResponse только при неподдерживаемости или 3 сбоях подряд
            this._forceWriteWithResponse = true;
            this.log('warn', `Переключение на writeWithResponse (кэшировано для сессии, ${permanentUnsupported ? errName : `сбоев: ${this._writeNoRespFailures}`}) на команде ${trimmed}`, { cmd: trimmed, gen: sendGen });
          } else {
            this.log('warn', `Разовый сбой writeWithoutResponse (#${this._writeNoRespFailures}) на ${trimmed}, fallback writeWithResponse`, { cmd: trimmed, gen: sendGen });
          }
          return writeWithResp(chunk);
        });
      }
      return writeWithResp(chunk);
    };

    // Быстрый путь без накладных расходов для всех штатных команд (<= 20 байт ATT_MTU)
    if (data.length <= 20) {
      return writeChunk(data);
    }

    // Фрагментация длинных ручных команд терминала по 20 байт (BLE ATT_MTU)
    for (let offset = 0; offset < data.length; offset += 20) {
      if (isAborted()) {
        throw new Error("Команда отменена или адаптер не подключен");
      }
      const chunk = data.subarray(offset, Math.min(offset + 20, data.length));
      await writeChunk(chunk);
      if (offset + 20 < data.length) {
        await new Promise(r => setTimeout(r, 15));
      }
    }
  }

  /**
   * Запуск системного окна iOS для подключения к "OBD BLE"
   */
  async requestAndConnect() {
    if (!navigator.bluetooth) {
      throw new Error("Web Bluetooth не поддерживается. Откройте страницу в приложении Bluefy на iOS!");
    }

    this._userCancelled = false;
    const prevGen = this._connGen;
    this.log('info', 'Поиск адаптера "OBD BLE"...');

    // Только строковые 128-битные UUID (исправляет ошибку Bluefy: "Request payload could not be parsed")
    const optionalServices = [
      "0000fff0-0000-1000-8000-00805f9b34fb",
      "0000ffe0-0000-1000-8000-00805f9b34fb",
      "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
      "000018f0-0000-1000-8000-00805f9b34fb"
    ];

    let selectedDevice = null;
    try {
      // Ищем адаптер "OBD BLE" или любые устройства с диагностическими префиксами
      selectedDevice = await navigator.bluetooth.requestDevice({
        filters: [
          { name: "OBD BLE" },
          { namePrefix: "OBD" },
          { namePrefix: "OBDII" },
          { namePrefix: "IOS" },
          { namePrefix: "Viecar" },
          { namePrefix: "VIECAR" },
          { namePrefix: "V-LINK" },
          { namePrefix: "vLinker" },
          { namePrefix: "VLINKER" },
          { namePrefix: "Veepeak" },
          { namePrefix: "VEEPEAK" },
          { namePrefix: "Vgate" },
          { namePrefix: "VGATE" },
          { namePrefix: "ELM" },
          { namePrefix: "iCar" },
          { namePrefix: "ICAR" },
          { namePrefix: "KONNWEI" },
          { namePrefix: "CARISTA" },
          { namePrefix: "Android" },
          { namePrefix: "ANDROID" },
          { namePrefix: "K-Line" },
          { namePrefix: "K-LINE" },
          { namePrefix: "BT05" },
          { namePrefix: "MLT-BT05" },
          { namePrefix: "JDY-" },
          { namePrefix: "AT-09" },
          { namePrefix: "CarScanner" },
          { namePrefix: "CARSCANNER" },
          { namePrefix: "BLE" },
          { namePrefix: "V1.5" }
        ],
        optionalServices: optionalServices
      });
    } catch (err) {
      const msg = (err && err.message) ? String(err.message) : '';
      const isUserCancel = !err || err.name === 'NotFoundError' || err.name === 'AbortError' || /cancel|dismiss|closed|user|chosen/i.test(msg);
      if (isUserCancel) {
        this.log('info', 'Окно выбора адаптера закрыто');
        const cancelErr = new Error("Поиск устройства отменен пользователем");
        cancelErr.isCancelled = true;
        throw cancelErr;
      }
      this.log('err', 'Ошибка Bluetooth: ' + (msg || err));
      throw err;
    }

    if (this._userCancelled || prevGen !== this._connGen) {
      try {
        if (selectedDevice && selectedDevice.gatt && selectedDevice.gatt.connected) {
          await selectedDevice.gatt.disconnect();
        }
      } catch (e) {}
      const cancelErr = new Error("Подключение отменено пользователем");
      cancelErr.isCancelled = true;
      throw cancelErr;
    }

    if (!selectedDevice) {
      const cancelErr = new Error("Адаптер не выбран");
      cancelErr.isCancelled = true;
      throw cancelErr;
    }

    const connectGen = ++this._connGen;
    if (this.device && this.device !== selectedDevice) {
      try { this.device.removeEventListener('gattserverdisconnected', this._gattHandler); } catch (e) {}
      this._safeCloseGatt(this.device);
    }
    this._resetActiveState(null);
    this.device = selectedDevice;

    this.log('info', `Выбран адаптер: ${this.device.name || 'Безымянный'}`);

    this.device.addEventListener('gattserverdisconnected', this._gattHandler);

    this.log('info', 'Подключение к GATT серверу адаптера...');
    const server = await this._connectGattWithTimeout(this.device, 9000, connectGen);

    if (connectGen !== this._connGen) {
      if (selectedDevice !== this.device) this._safeCloseGatt(selectedDevice);
      if (this._userCancelled) {
        const cancelErr = new Error("Подключение отменено пользователем");
        cancelErr.isCancelled = true;
        throw cancelErr;
      }
      throw new Error("Разрыв Bluetooth соединения при подключении к адаптеру");
    }
    this.server = server;

    try {
      await this._discoverSerialPortWithTimeout(server, 8000, connectGen);
    } catch (discErr) {
      if (connectGen === this._connGen) {
        this._resetActiveState("Ошибка открытия BLE-порта", true);
        this._safeCloseGatt(this.device);
      }
      throw discErr;
    }

    if (connectGen !== this._connGen) {
      if (this._userCancelled) {
        const cancelErr = new Error("Подключение отменено пользователем");
        cancelErr.isCancelled = true;
        throw cancelErr;
      }
      throw new Error("Разрыв Bluetooth соединения во время открытия BLE-порта");
    }

    this.isConnected = true;
    this.log('info', 'Порт BLE успешно открыт и готов к работе!');
  }

  /**
   * Тихое переподключение к уже авторизованному адаптеру без показа окна выбора устройства iOS.
   * Позволяет мгновенно восстанавливать связь после сворачивания браузера (музыка, навигатор).
   */
  async silentReconnect() {
    if (!this.device) {
      throw new Error("Адаптер ранее не выбирался, тихое подключение невозможно");
    }

    this._userCancelled = false;
    this.log('info', `Тихое переподключение к "${this.device.name || 'OBD BLE'}"...`);

    // Немедленно блокируем отправку новых команд, повышаем поколение соединения и очищаем очередь
    this._resetActiveState("Переподключение", true);
    const reconnectGen = this._connGen;

    // Отключаем обработчик обрыва до принудительного закрытия GATT, чтобы не плодить ложные события
    try {
      this.device.removeEventListener('gattserverdisconnected', this._gattHandler);
    } catch (e) {}

    // Если GATT числился подключенным, производим аккуратный дисконнект и даём чипу BLE паузу 250 мс на рекламу
    try {
      if (this.device.gatt && this.device.gatt.connected) {
        await this.device.gatt.disconnect();
        await new Promise(r => setTimeout(r, 250));
      }
    } catch (e) {}

    if (reconnectGen !== this._connGen) {
      throw new Error("Переподключение прервано");
    }

    // Гарантируем регистрацию обработчика разрыва связи для нового соединения
    this.device.addEventListener('gattserverdisconnected', this._gattHandler);

    this.log('info', 'Подключение к GATT серверу адаптера...');
    const server = await this._connectGattWithTimeout(this.device, 9000, reconnectGen);

    if (reconnectGen !== this._connGen) {
      throw new Error("Переподключение прервано");
    }
    this.server = server;

    try {
      await this._discoverSerialPortWithTimeout(server, 8000, reconnectGen);
    } catch (discErr) {
      if (reconnectGen === this._connGen) {
        this._resetActiveState("Ошибка открытия BLE-порта", true);
        this._safeCloseGatt(this.device);
      }
      throw discErr;
    }

    if (reconnectGen !== this._connGen) {
      throw new Error("Переподключение прервано");
    }

    this.isConnected = true;
    this.log('info', 'Порт BLE успешно переподключен!');
    return true;
  }

  /**
   * Перебор профилей BLE для нахождения портов TX/RX (строго по локальному server и expectedGen)
   */
  async _discoverSerialPort(server = this.server, expectedGen = this._connGen) {
    const ensureCurrent = () => {
      if (expectedGen !== this._connGen || !server) {
        throw new Error("Соединение устарело");
      }
    };
    ensureCurrent();

    for (const candidate of Elm327BLE.CANDIDATE_SERVICES) {
      ensureCurrent();
      try {
        const service = await server.getPrimaryService(candidate.service);
        ensureCurrent();
        const rxChar = await service.getCharacteristic(candidate.rx);
        ensureCurrent();
        const txChar = (candidate.tx === candidate.rx)
          ? rxChar
          : await service.getCharacteristic(candidate.tx);
        ensureCurrent();

        // Включаем уведомления от ELM до фиксации ссылок характеристик
        await rxChar.startNotifications();
        ensureCurrent();
        rxChar.addEventListener('characteristicvaluechanged', this._rxHandler);

        this.service = service;
        this.rxCharacteristic = rxChar;
        this.txCharacteristic = txChar;

        this.log('info', `Определен тип порта: ${candidate.name}`);
        return;
      } catch (e) {
        if (expectedGen !== this._connGen) throw e;
        // Пробуем следующий сервис
      }
    }

    // Если стандартные не подошли, пробуем получить все сервисы устройства
    // (пропускаем системные профили 1800/1801/180a/180f и изолируем ошибки каждого сервиса)
    const IGNORED_SERVICE_PREFIXES = ['00001800', '00001801', '0000180a', '0000180f'];
    try {
      ensureCurrent();
      const services = await server.getPrimaryServices();
      ensureCurrent();
      for (const s of services) {
        ensureCurrent();
        const uuidLower = String(s.uuid || '').toLowerCase();
        if (IGNORED_SERVICE_PREFIXES.some(p => uuidLower.startsWith(p))) continue;
        try {
          const chars = await s.getCharacteristics();
          ensureCurrent();
          let rx = null;
          let tx = null;
          for (const c of chars) {
            if (c.properties.notify || c.properties.indicate) rx = c;
            if (c.properties.write || c.properties.writeWithoutResponse) tx = c;
          }
          if (rx && tx) {
            await rx.startNotifications();
            ensureCurrent();
            rx.addEventListener('characteristicvaluechanged', this._rxHandler);
            this.service = s;
            this.rxCharacteristic = rx;
            this.txCharacteristic = tx;
            this.log('info', `Автоматически подобран порт в сервисе ${s.uuid}`);
            return;
          }
        } catch (serviceErr) {
          if (expectedGen !== this._connGen) throw serviceErr;
          // Пропускаем неподходящий сервис и пробуем следующий
        }
      }
    } catch (e) {
      if (expectedGen !== this._connGen) throw e;
    }

    throw new Error("Не удалось найти последовательный порт (SPP/UART) на адаптере");
  }

  _onDataReceived(event) {
    this.consecutiveZeroRxTimeouts = 0;
    const value = event.target.value;
    if (!this.activeResolver) {
      this._lastUnsolicitedRxAt = performance.now();
      this.rxBuffer = "";
      try {
        const stray = this._decoder.decode(value).replace(/[\r\n]+/g, ' ↵ ').trim();
        if (stray) {
          this.log('warn', `UNSOLICITED_RX: ${stray}`, { gen: this._connGen, unsolicited: true });
        }
      } catch (e) {}
      return;
    }
    const chunk = this._decoder.decode(value, { stream: true });
    
    this.rxBuffer += chunk;

    if (chunk.indexOf('>') !== -1) {
      if (this.commandTimeoutTimer) {
        clearTimeout(this.commandTimeoutTimer);
        this.commandTimeoutTimer = null;
      }

      const rawBuf = this.rxBuffer;
      this.rxBuffer = "";
      if (this._decoder) this._decoder.decode();
      // Быстрая очистка '>' без regex, когда '>' единственный в конце кадра (99.9% ответов ELM327)
      const firstGt = rawBuf.indexOf('>');
      const fullResponse = (firstGt === rawBuf.length - 1)
        ? rawBuf.slice(0, firstGt).trim()
        : rawBuf.replace(/>/g, '').trim();

      if (this.activeResolver) {
        const resolve = this.activeResolver;
        this.activeResolver = null;
        this.activeRejecter = null;
        resolve(fullResponse);
      }
    }
  }

  _dispatchCommandNow(command, timeoutMs, sendGen) {
    return new Promise((resolve, reject) => {
      const txChar = this.txCharacteristic;
      if (sendGen !== this._connGen || !this.isConnected || !txChar) {
        return reject(new Error("Адаптер не подключен"));
      }

      this.rxBuffer = "";
      if (this._decoder) this._decoder.decode();

      const trimmed = typeof command === 'string' ? command.trim() : String(command).trim();
      const cacheKey = trimmed;
      let data = this._encodedCmdCache.get(cacheKey);
      if (!data) {
        data = this._encoder.encode(trimmed + "\r");
        if (this._encodedCmdCache.size < 64) {
          this._encodedCmdCache.set(cacheKey, data);
        }
      }

      const txMono = performance.now();
      let settled = false;
      this.activeResolver = (resp) => {
        if (settled) return;
        settled = true;
        const rttMs = Math.round(performance.now() - txMono);
        // Сначала пробуждаем конвейер опроса (Request Pipelining), затем логируем в терминал
        resolve(resp);
        this.log('rx', resp, { cmd: trimmed || '<CR>', rttMs, gen: sendGen });
      };
      this.activeRejecter = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      this.commandTimeoutTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const rttMs = Math.round(performance.now() - txMono);
        const partial = this.rxBuffer;
        this.rxBuffer = "";
        this._needsResync = true;
        this._lastWireCmd = null;
        if (this._decoder) this._decoder.decode();
        this.activeResolver = null;
        this.activeRejecter = null;
        const partialNote = partial ? ` | partial=${JSON.stringify(partial)}` : '';
        const isBgHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
        if (isBgHidden) {
          this.log('warn', `Кадр ${trimmed || '<CR>'} прерван уходом в фон (${timeoutMs}мс)${partialNote}`, { cmd: trimmed || '<CR>', rttMs, timeoutMs, gen: sendGen, bgInterrupted: true });
        } else {
          if (!partial) {
            this.consecutiveZeroRxTimeouts++;
          } else {
            this.consecutiveZeroRxTimeouts = 0;
          }
          this.log('err', `Таймаут команды ${trimmed || '<CR>'} (${timeoutMs}мс)${partialNote}`, { cmd: trimmed || '<CR>', rttMs, timeoutMs, gen: sendGen, isTimeout: true });
        }
        reject(new Error(`Timeout: ${trimmed || '<CR>'}. Ответ: ${partial}`));
      }, timeoutMs);

      if (trimmed) {
        this._lastWireCmd = trimmed;
      }

      // Проверяем РЕАЛЬНУЮ поддержку writeWithoutResponse характеристикой GATT,
      // с фрагментацией длинных команд (>20 байт ATT_MTU) и приоритетом writeValueWithResponse.
      const props = txChar.properties;
      const canWriteNoResp = !this._forceWriteWithResponse && Boolean(props && props.writeWithoutResponse && txChar.writeValueWithoutResponse);
      const writePromise = this._writePayload(txChar, data, sendGen, trimmed || '<CR>', () => settled);
      const trackedWrite = writePromise.catch(() => {}).finally(() => {
        if (this._activeWritePromise === trackedWrite) {
          this._activeWritePromise = null;
        }
      });
      this._activeWritePromise = trackedWrite;

      this.log('tx', trimmed || '<CR>', { timeoutMs, writeMode: canWriteNoResp ? 'noResp' : 'resp', gen: sendGen });

      writePromise.catch((err) => {
        if (settled) return;
        settled = true;
        if (this.commandTimeoutTimer) {
          clearTimeout(this.commandTimeoutTimer);
          this.commandTimeoutTimer = null;
        }
        this._needsResync = true;
        this._lastWireCmd = null;
        this.activeResolver = null;
        this.activeRejecter = null;
        const rttMs = Math.round(performance.now() - txMono);
        this.log('err', `Ошибка BLE записи ${trimmed || '<CR>'}: ${(err && err.message) || err}`, { cmd: trimmed || '<CR>', rttMs, gen: sendGen });
        reject(err);
      });
    });
  }

  send(command, timeoutMs = 1200) {
    if (!this.isConnected || !this.txCharacteristic) {
      return Promise.reject(new Error("Адаптер не подключен"));
    }

    const sendGen = this._connGen;

    // Fast-path без лишних микротасков очереди, когда шина BLE свободна и resync не требуется
    if (this._queueDepth === 0 && !this._activeWritePromise && !this._needsResync) {
      this._queueDepth = 1;
      const taskPromise = this._dispatchCommandNow(command, timeoutMs, sendGen);
      const tail = taskPromise.then(
        () => { if (sendGen === this._connGen && this._queueDepth > 0) this._queueDepth--; },
        () => { if (sendGen === this._connGen && this._queueDepth > 0) this._queueDepth--; }
      );
      this._queue = tail;
      return taskPromise;
    }

    // Последовательная очередь (Mutex) при занятой шине или активном resync
    const run = async () => {
      if (sendGen !== this._connGen || !this.isConnected || !this.txCharacteristic) {
        throw new Error("Адаптер не подключен");
      }

      // Не допускаем параллельной BLE-записи, если предыдущая команда истекла по таймауту, пока writePromise ещё в полёте
      if (this._activeWritePromise) {
        await Promise.race([this._activeWritePromise, new Promise(r => setTimeout(r, 800))]);
        if (sendGen !== this._connGen || !this.isConnected || !this.txCharacteristic) {
          throw new Error("Адаптер не подключен");
        }
      }

      // Если предыдущая команда завершилась по таймауту или сбою записи —
      // выдерживаем адаптивную паузу тишины (220 мс, с продлением до 450 мс при поступающих хвостах RX)
      // при закрытом activeResolver, чтобы запоздавшие пакеты BLE от старой команды не сдвинули очередь
      if (this._needsResync) {
        this._needsResync = false;
        this._lastWireCmd = null;
        this.rxBuffer = "";
        if (this._decoder) this._decoder.decode();
        const resyncStart = performance.now();
        this.log('warn', 'BLE resync pause 220ms (сброс запоздавших пакетов)', { gen: sendGen, resync: true });
        await new Promise(r => setTimeout(r, 220));
        while (
          sendGen === this._connGen &&
          this.isConnected &&
          this._lastUnsolicitedRxAt > resyncStart &&
          (performance.now() - this._lastUnsolicitedRxAt) < 100 &&
          (performance.now() - resyncStart) < 450
        ) {
          await new Promise(r => setTimeout(r, 60));
        }
        if (sendGen !== this._connGen || !this.isConnected || !this.txCharacteristic) {
          throw new Error("Адаптер не подключен");
        }
        this.rxBuffer = "";
        if (this._decoder) this._decoder.decode();
      }

      return this._dispatchCommandNow(command, timeoutMs, sendGen);
    };

    this._queueDepth++;
    const taskPromise = this._queue.then(run, run);
    this._queue = taskPromise.then(
      () => { if (sendGen === this._connGen && this._queueDepth > 0) this._queueDepth--; },
      () => { if (sendGen === this._connGen && this._queueDepth > 0) this._queueDepth--; }
    );
    return taskPromise;
  }

  async disconnect() {
    // Сбрасываем статус и поколение соединения до асинхронного disconnect(),
    // чтобы ни один ожидающий send() не проскочил поверх закрытия/нового коннекта
    this._userCancelled = true;
    this._resetActiveState("Соединение с адаптером разорвано", true);

    if (this.device) {
      try {
        this.device.removeEventListener('gattserverdisconnected', this._gattHandler);
      } catch (e) {}
      if (this.device.gatt && this.device.gatt.connected) {
        try {
          await this.device.gatt.disconnect();
        } catch (e) {}
      }
    }
  }
}

window.Elm327BLE = Elm327BLE;
