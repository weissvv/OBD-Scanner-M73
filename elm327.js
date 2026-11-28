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
    this._connGen = 0;
    this._queue = Promise.resolve(); // Последовательная очередь команд (Mutex)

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
    if (this._decoder) this._decoder.decode();
    if (pendingReject && rejectMsg) {
      try { pendingReject(new Error(rejectMsg)); } catch (e) {}
    }
    if (resetQueue) {
      this._queue = Promise.resolve();
    }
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

  /**
   * Запуск системного окна iOS для подключения к "OBD BLE"
   */
  async requestAndConnect() {
    if (!navigator.bluetooth) {
      throw new Error("Web Bluetooth не поддерживается. Откройте страницу в приложении Bluefy на iOS!");
    }

    const connectGen = ++this._connGen;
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
          { namePrefix: "V-LINK" },
          { namePrefix: "vLinker" },
          { namePrefix: "Veepeak" },
          { namePrefix: "Vgate" },
          { namePrefix: "ELM" },
          { namePrefix: "iCar" },
          { namePrefix: "KONNWEI" },
          { namePrefix: "CARISTA" },
          { namePrefix: "Android" },
          { namePrefix: "K-Line" }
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

    if (connectGen !== this._connGen) {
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

    if (this.device && this.device !== selectedDevice) {
      try { this.device.removeEventListener('gattserverdisconnected', this._gattHandler); } catch (e) {}
    }
    this.device = selectedDevice;

    this.log('info', `Выбран адаптер: ${this.device.name || 'Безымянный'}`);

    this.device.addEventListener('gattserverdisconnected', this._gattHandler);

    this.log('info', 'Подключение к GATT серверу адаптера...');
    this.server = await this.device.gatt.connect();

    if (connectGen !== this._connGen) {
      try { if (this.device.gatt && this.device.gatt.connected) await this.device.gatt.disconnect(); } catch (e) {}
      const cancelErr = new Error("Подключение отменено пользователем");
      cancelErr.isCancelled = true;
      throw cancelErr;
    }

    await this._discoverSerialPort();

    if (connectGen !== this._connGen) {
      this._resetActiveState(null, true);
      try { if (this.device.gatt && this.device.gatt.connected) await this.device.gatt.disconnect(); } catch (e) {}
      const cancelErr = new Error("Подключение отменено пользователем");
      cancelErr.isCancelled = true;
      throw cancelErr;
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

    this.log('info', `Тихое переподключение к "${this.device.name || 'OBD BLE'}"...`);

    // Немедленно блокируем отправку новых команд, повышаем поколение соединения и очищаем очередь
    this._resetActiveState("Переподключение", true);
    const reconnectGen = this._connGen;

    // Отключаем обработчик обрыва до принудительного закрытия GATT, чтобы не плодить ложные события
    try {
      this.device.removeEventListener('gattserverdisconnected', this._gattHandler);
    } catch (e) {}

    // Если GATT числился подключенным, производим аккуратный дисконнект перед новым коннектом
    try {
      if (this.device.gatt && this.device.gatt.connected) {
        await this.device.gatt.disconnect();
      }
    } catch (e) {}

    if (reconnectGen !== this._connGen) {
      throw new Error("Переподключение прервано");
    }

    // Гарантируем регистрацию обработчика разрыва связи для нового соединения
    this.device.addEventListener('gattserverdisconnected', this._gattHandler);

    this.log('info', 'Подключение к GATT серверу адаптера...');
    this.server = await this.device.gatt.connect();

    if (reconnectGen !== this._connGen) {
      try { if (this.device.gatt && this.device.gatt.connected) await this.device.gatt.disconnect(); } catch (e) {}
      throw new Error("Переподключение прервано");
    }

    await this._discoverSerialPort();

    if (reconnectGen !== this._connGen) {
      this._resetActiveState(null, true);
      try { if (this.device.gatt && this.device.gatt.connected) await this.device.gatt.disconnect(); } catch (e) {}
      throw new Error("Переподключение прервано");
    }

    this.isConnected = true;
    this.log('info', 'Порт BLE успешно переподключен!');
    return true;
  }

  /**
   * Перебор профилей BLE для нахождения портов TX/RX
   */
  async _discoverSerialPort() {
    for (const candidate of Elm327BLE.CANDIDATE_SERVICES) {
      try {
        const service = await this.server.getPrimaryService(candidate.service);
        const rxChar = await service.getCharacteristic(candidate.rx);
        const txChar = (candidate.tx === candidate.rx) 
          ? rxChar 
          : await service.getCharacteristic(candidate.tx);

        // Включаем уведомления от ELM до фиксации ссылок характеристик
        await rxChar.startNotifications();
        rxChar.addEventListener('characteristicvaluechanged', this._rxHandler);

        this.service = service;
        this.rxCharacteristic = rxChar;
        this.txCharacteristic = txChar;

        this.log('info', `Определен тип порта: ${candidate.name}`);
        return;
      } catch (e) {
        // Пробуем следующий сервис
      }
    }

    // Если стандартные не подошли, пробуем получить все сервисы устройства
    try {
      const services = await this.server.getPrimaryServices();
      for (const s of services) {
        const chars = await s.getCharacteristics();
        let rx = null;
        let tx = null;
        for (const c of chars) {
          if (c.properties.notify || c.properties.indicate) rx = c;
          if (c.properties.write || c.properties.writeWithoutResponse) tx = c;
        }
        if (rx && tx) {
          await rx.startNotifications();
          rx.addEventListener('characteristicvaluechanged', this._rxHandler);
          this.service = s;
          this.rxCharacteristic = rx;
          this.txCharacteristic = tx;
          this.log('info', `Автоматически подобран порт в сервисе ${s.uuid}`);
          return;
        }
      }
    } catch (e) {}

    throw new Error("Не удалось найти последовательный порт (SPP/UART) на адаптере");
  }

  _onDataReceived(event) {
    const value = event.target.value;
    if (!this.activeResolver) {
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

      const fullResponse = this.rxBuffer.replace(/>/g, '').trim();
      this.rxBuffer = "";
      if (this._decoder) this._decoder.decode();

      if (this.activeResolver) {
        const resolve = this.activeResolver;
        this.activeResolver = null;
        this.activeRejecter = null;
        resolve(fullResponse);
      }
    }
  }

  send(command, timeoutMs = 1200) {
    if (!this.isConnected || !this.txCharacteristic) {
      return Promise.reject(new Error("Адаптер не подключен"));
    }

    const sendGen = this._connGen;

    // Последовательная очередь (Mutex) без промежуточного .catch()-микротаска на входе
    const run = async () => {
      if (sendGen !== this._connGen || !this.isConnected || !this.txCharacteristic) {
        throw new Error("Адаптер не подключен");
      }

      // Если предыдущая команда завершилась по таймауту или сбою записи —
      // выдерживаем короткую паузу тишины (140 мс) при закрытом activeResolver,
      // чтобы запоздавшие пакеты BLE от старой команды были отброшены и не сдвинули очередь
      if (this._needsResync) {
        this._needsResync = false;
        this.rxBuffer = "";
        if (this._decoder) this._decoder.decode();
        this.log('warn', 'BLE resync pause 140ms (сброс запоздавших пакетов)', { gen: sendGen, resync: true });
        await new Promise(r => setTimeout(r, 140));
        if (sendGen !== this._connGen || !this.isConnected || !this.txCharacteristic) {
          throw new Error("Адаптер не подключен");
        }
      }

      return new Promise((resolve, reject) => {
        const txChar = this.txCharacteristic;
        if (sendGen !== this._connGen || !this.isConnected || !txChar) {
          return reject(new Error("Адаптер не подключен"));
        }

        this.rxBuffer = "";
        if (this._decoder) this._decoder.decode();

        const trimmed = typeof command === 'string' ? command.trim() : String(command).trim();
        let data = this._encodedCmdCache.get(trimmed);
        if (!data) {
          data = this._encoder.encode(trimmed + "\r");
          if (this._encodedCmdCache.size < 64) {
            this._encodedCmdCache.set(trimmed, data);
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
          this.log('rx', resp, { cmd: trimmed, rttMs, gen: sendGen });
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
          if (this._decoder) this._decoder.decode();
          this.activeResolver = null;
          this.activeRejecter = null;
          const partialNote = partial ? ` | partial=${JSON.stringify(partial)}` : '';
          this.log('err', `Таймаут команды ${trimmed} (${timeoutMs}мс)${partialNote}`, { cmd: trimmed, rttMs, timeoutMs, gen: sendGen, isTimeout: true });
          reject(new Error(`Timeout: ${trimmed}. Ответ: ${partial}`));
        }, timeoutMs);

        // Проверяем РЕАЛЬНУЮ поддержку writeWithoutResponse характеристикой GATT,
        // а не просто наличие метода в прототипе Web Bluetooth.
        const props = txChar.properties;
        const canWriteNoResp = Boolean(props && props.writeWithoutResponse && txChar.writeValueWithoutResponse);
        const writePromise = canWriteNoResp
          ? txChar.writeValueWithoutResponse(data).catch(() => {
              if (sendGen !== this._connGen || !this.isConnected || this.txCharacteristic !== txChar) {
                return Promise.reject(new Error("Адаптер не подключен"));
              }
              this.log('warn', `Fallback writeValue для ${trimmed}`, { cmd: trimmed, gen: sendGen });
              return txChar.writeValue(data);
            })
          : txChar.writeValue(data);

        this.log('tx', trimmed, { timeoutMs, writeMode: canWriteNoResp ? 'noResp' : 'resp', gen: sendGen });

        writePromise.catch((err) => {
          if (settled) return;
          settled = true;
          if (this.commandTimeoutTimer) {
            clearTimeout(this.commandTimeoutTimer);
            this.commandTimeoutTimer = null;
          }
          this._needsResync = true;
          this.activeResolver = null;
          this.activeRejecter = null;
          const rttMs = Math.round(performance.now() - txMono);
          this.log('err', `Ошибка BLE записи ${trimmed}: ${(err && err.message) || err}`, { cmd: trimmed, rttMs, gen: sendGen });
          reject(err);
        });
      });
    };

    const taskPromise = this._queue.then(run, run);
    this._queue = taskPromise.catch(() => {});
    return taskPromise;
  }

  async disconnect() {
    // Сбрасываем статус и поколение соединения до асинхронного disconnect(),
    // чтобы ни один ожидающий send() не проскочил поверх закрытия/нового коннекта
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
