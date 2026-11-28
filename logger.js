/**
 * Хранилище логов в энергонезависимой памяти браузера (IndexedDB)
 * Автоматически сохраняет поездки при выключении зажигания и защищает от потери данных.
 */
class TripStorage {
  constructor() {
    this.dbName = 'Priora_M73_Logs';
    this.storeName = 'trips';
    this.metaStoreName = 'trips_meta';
    this.version = 2;
    this.db = null;
    this._openPromise = null;
    this._writeQueue = Promise.resolve();
  }

  async _openDb() {
    if (this.db) return this.db;
    if (this._openPromise) return this._openPromise;

    this._openPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, this.version);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        const tx = e.target.transaction;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(this.metaStoreName)) {
          db.createObjectStore(this.metaStoreName, { keyPath: 'id' });
        }
        // Миграция метаданных существующих поездок с v1 без потери логов
        if (e.oldVersion > 0 && e.oldVersion < 2) {
          const metaStore = tx.objectStore(this.metaStoreName);
          tx.objectStore(this.storeName).openCursor().onsuccess = (ev) => {
            const cursor = ev.target.result;
            if (cursor) {
              const t = cursor.value;
              metaStore.put({
                id: t.id,
                dateStr: t.dateStr,
                fileName: t.fileName,
                pointCount: t.pointCount,
                maxRpm: t.maxRpm
              });
              cursor.continue();
            }
          };
        }
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        db.onclose = () => {
          if (this.db === db) this.db = null;
        };
        db.onversionchange = () => {
          try { db.close(); } catch (err) {}
          if (this.db === db) this.db = null;
        };
        this.db = db;
        this._openPromise = null;
        resolve(db);
      };
      req.onerror = (e) => {
        this._openPromise = null;
        reject(e.target.error);
      };
      req.onblocked = () => {
        this._openPromise = null;
        reject(new Error('IndexedDB open blocked'));
      };
    });

    return this._openPromise;
  }

  async _withDb(fn) {
    let db = await this._openDb();
    try {
      return await fn(db);
    } catch (err) {
      if (err && (err.name === 'InvalidStateError' || /closing|closed/i.test(err.message || ''))) {
        this.db = null;
        db = await this._openDb();
        return await fn(db);
      }
      throw err;
    }
  }

  _enqueueWrite(task) {
    const next = this._writeQueue.catch(() => {}).then(task);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  async saveTrip(records, maxRpm = 0, existingId = null, skipPrune = false) {
    if (!records || records.length === 0) return null;
    const task = async () => {
      const tripId = existingId || Date.now();
      const now = new Date(tripId);
      const dateFormatted = `${String(now.getDate()).padStart(2, '0')}.${String(now.getMonth() + 1).padStart(2, '0')}.${now.getFullYear()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const fileDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;

      const meta = {
        id: tripId,
        dateStr: dateFormatted,
        fileName: `Приора_М73_Лог_${fileDateStr}.csv`,
        pointCount: records.length,
        maxRpm: maxRpm
      };
      const trip = {
        id: tripId,
        dateStr: dateFormatted,
        fileName: meta.fileName,
        pointCount: records.length,
        maxRpm: maxRpm,
        records: records
      };

      await this._withDb((db) => new Promise((resolve, reject) => {
        const tx = db.transaction([this.storeName, this.metaStoreName], 'readwrite');
        tx.objectStore(this.storeName).put(trip);
        tx.objectStore(this.metaStoreName).put(meta);
        tx.oncomplete = () => resolve(trip);
        tx.onerror = (e) => reject(e.target.error);
        tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB transaction aborted'));
      }));

      if (!skipPrune) {
        try {
          await this._pruneOldTrips();
        } catch (e) {}
      }
      return trip;
    };

    return this._enqueueWrite(task);
  }

  async _pruneOldTrips(maxCount = 10) {
    const trips = await this.getAllTripsMeta();
    if (trips.length > maxCount) {
      trips.sort((a, b) => b.id - a.id);
      const toDelete = trips.slice(maxCount);
      return this._withDb((db) => new Promise((resolve) => {
        const tx = db.transaction([this.storeName, this.metaStoreName], 'readwrite');
        const store = tx.objectStore(this.storeName);
        const metaStore = tx.objectStore(this.metaStoreName);
        for (const t of toDelete) {
          store.delete(t.id);
          metaStore.delete(t.id);
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      }));
    }
  }

  async getAllTripsMeta() {
    return this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(this.metaStoreName, 'readonly');
      const store = tx.objectStore(this.metaStoreName);
      const req = store.getAll();
      req.onsuccess = (e) => {
        const meta = (e.target && e.target.result) ? e.target.result.slice() : [];
        meta.sort((a, b) => b.id - a.id);
        resolve(meta);
      };
      req.onerror = (e) => reject(e.target.error);
    }));
  }

  async getTrip(id) {
    return this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readonly');
      const store = tx.objectStore(this.storeName);
      const req = store.get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = (e) => reject(e.target.error);
    }));
  }

  async deleteTrip(id) {
    return this._enqueueWrite(() => this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([this.storeName, this.metaStoreName], 'readwrite');
      tx.objectStore(this.storeName).delete(id);
      tx.objectStore(this.metaStoreName).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error);
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB transaction aborted'));
    })));
  }

  async clearAll() {
    return this._enqueueWrite(() => this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([this.storeName, this.metaStoreName], 'readwrite');
      tx.objectStore(this.storeName).clear();
      tx.objectStore(this.metaStoreName).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error);
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB transaction aborted'));
    })));
  }
}

/**
 * Модуль скоростного логирования телеметрии и экспорта в формат Excel (.xlsx)
 * Полностью согласован со структурой и названиями колонок OpenDiag Mobile.
 * Включает фоновый режим работы на iOS (Silent Audio Loop), WakeLock и автосохранение.
 */
class TripLogger {
  constructor() {
    this.isRecording = false;
    this.records = [];
    this.startTime = null;
    this.storage = new TripStorage();
    this.lastSavedTrip = null;
    
    // Метрики частоты опроса
    this.lastFrameTime = 0;
    this.hzHistory = [];
    this.currentHz = 0;
    this.currentMs = 0;

    // Фоновый звук для защиты от засыпания на iOS
    this.silentAudio = null;
    this.wakeLock = null;

    this.onStatsUpdate = null; // (stats: { count: number, hz: number, ms: number }) => void
  }

  _enableBackgroundMode() {
    if (window.M73App && window.M73App.bgKeeper) {
      window.M73App.bgKeeper.start();
      if (window.M73App.wakeLockMgr) {
        window.M73App.wakeLockMgr.request();
      }
      return;
    }

    if ('audioSession' in navigator) {
      try { navigator.audioSession.type = 'ambient'; } catch (e) {}
    }
    try {
      if (!this.silentAudio) {
        const silentWav = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAAAAAA==";
        this.silentAudio = new Audio(silentWav);
        this.silentAudio.loop = true;
        this.silentAudio.volume = 0.01;
        this.silentAudio.setAttribute('playsinline', '');
        this.silentAudio.setAttribute('webkit-playsinline', '');
      }
      this.silentAudio.play().catch(e => console.log("Фоновый звук ожидает взаимодействия"));
    } catch (e) {
      console.warn("Ошибка запуска фонового режима:", e);
    }

    if ('wakeLock' in navigator) {
      navigator.wakeLock.request('screen').then(wl => {
        this.wakeLock = wl;
      }).catch(() => {});
    }
  }

  _disableBackgroundMode() {
    if (window.M73App && window.M73App.bgKeeper) {
      // Если связь с адаптером всё ещё продолжается, сохраняем фоновый режим и удержание экрана активными для панели
      if (!window.M73App.elm || !window.M73App.elm.isConnected) {
        window.M73App.bgKeeper.stop();
        if (window.M73App.wakeLockMgr) {
          window.M73App.wakeLockMgr.release();
        }
      }
      return;
    }

    if (this.silentAudio) {
      this.silentAudio.pause();
    }
    if (this.wakeLock) {
      this.wakeLock.release().catch(() => {});
      this.wakeLock = null;
    }
  }

  start() {
    this.records = [];
    this.currentTripId = Date.now();
    this.startTime = performance.now();
    this._lastCheckpointTime = performance.now();
    this._checkpointBusy = false;
    this._lastSavedRecordCount = 0;
    this.isRecording = true;
    this.lastFrameTime = performance.now();
    this.hzHistory = [];
    this._enableBackgroundMode();
  }

  async saveCheckpoint(maxRpm = 0) {
    if (this.records && this.records.length >= 2) {
      if (this._lastSavedRecordCount === this.records.length && this.lastSavedTrip) {
        return this.lastSavedTrip;
      }
      try {
        const saved = await this.storage.saveTrip(this.records, maxRpm, this.currentTripId, true);
        this.lastSavedTrip = saved;
        this._lastSavedRecordCount = this.records.length;
        return saved;
      } catch (err) {
        console.warn("Ошибка контрольной точки лога:", err);
      }
    }
    return null;
  }

  async stop(maxRpm = 0) {
    this.isRecording = false;
    this._disableBackgroundMode();
    if (this.records && this.records.length >= 2) {
      try {
        const saved = await this.storage.saveTrip(this.records, maxRpm, this.currentTripId, false);
        this.lastSavedTrip = saved;
        this._lastSavedRecordCount = this.records.length;
        return saved;
      } catch (err) {
        console.warn("Ошибка автосохранения поездки:", err);
      }
    }
    return null;
  }

  resetCadence() {
    this.lastFrameTime = 0;
    this.hzHistory = [];
    this.currentHz = 0;
    this.currentMs = 0;
  }

  /**
   * Общий расчёт каденса опроса (Гц / мс) с фильтрацией длинных пауз (> 3 с),
   * возникающих при сворачивании приложения, переключении на сервисные вкладки или реконнекте.
   */
  _recordFrameTiming(now) {
    if (this.lastFrameTime > 0) {
      const deltaMs = now - this.lastFrameTime;
      if (deltaMs > 3000) {
        this.hzHistory = [];
        this.currentMs = 0;
      } else {
        this.currentMs = Math.round(deltaMs);
        const instantHz = 1000 / Math.max(1, deltaMs);

        this.hzHistory.push(instantHz);
        if (this.hzHistory.length > 10) this.hzHistory.shift();

        const sumHz = this.hzHistory.reduce((a, b) => a + b, 0);
        this.currentHz = parseFloat((sumHz / this.hzHistory.length).toFixed(1));
      }
    }
    this.lastFrameTime = now;
  }

  /**
   * Обновление только метрик частоты опроса (Гц и мс) без добавления строки в массив записей лога.
   * Используется на вкладке АЦП (21 03), чтобы индикатор частоты в шапке не замирал во время записи.
   */
  updateCadenceOnly() {
    this._recordFrameTiming(performance.now());

    if (this.onStatsUpdate) {
      this.onStatsUpdate({
        count: this.records.length,
        hz: this.currentHz,
        ms: this.currentMs
      });
    }
  }

  /**
   * Добавление точки данных в лог
   */
  addPoint(params) {
    const now = performance.now();
    this._recordFrameTiming(now);

    if (this.isRecording) {
      const elapsedSec = ((now - this.startTime) / 1000).toFixed(3);
      const f = params.flags || {};
      const mis = params.misfires || {};

      // Полный эталонный набор параметров OpenDiag Mobile и ReadLogs (66 каналов)
      const record = {
        "Время (сек)": parseFloat(elapsedSec),
        "Обороты двигателя (об/мин)": params.rpm || 0,
        "Скорость автомобиля (км/ч)": params.speed || 0,
        "Угол открытия дроссельной заслонки (%)": params.throttle !== undefined ? params.throttle : 0,
        "Параметр нагрузки (%)": params.frlLoad !== undefined ? params.frlLoad : 0,
        "Расчётная нагрузка (%)": params.calcLoad !== undefined ? params.calcLoad : 0,
        "Фактор высотной коррекции (-)": params.altitudeFactor !== undefined ? params.altitudeFactor : 1.0,
        "Массовый расход воздуха (кг/ч)": params.maf || 0,
        "Цикловой расход воздуха (мг/такт)": params.cycleAir || 0,
        "Длительность впрыска (мс)": params.injTime || 0,
        "Загрузка форс (%)": params.dutyCycle || 0,
        "Расход топлива (л/ч)": params.fuelRate || 0,
        "Угол опережения зажигания (°П.К.В)": params.spark !== undefined ? params.spark : 0,
        "Величина отскока УОЗ при детонации (°П.К.В)": params.sparkRetard !== undefined ? params.sparkRetard : 0,
        "Сигнал датчика детонации (В)": params.knockVolt !== undefined ? params.knockVolt : 0,
        "Температура охлаждающей жидкости (°C)": params.temp !== undefined ? params.temp : 0,
        "Температура ОЖ при пуске (°C)": params.tempAtStart !== undefined ? params.tempAtStart : 0,
        "Температура впускного воздуха (°C)": params.intakeTemp !== undefined ? params.intakeTemp : 0,
        "Напряжение питания (В)": params.voltage || 0,
        "Желаемые обороты холостого хода (об/мин)": params.idleTarget || 0,
        "Обороты холостого хода (об/мин)": params.idleRpm || 0,
        "Позиция шагового двигателя (шаг)": params.iacSteps !== undefined ? params.iacSteps : 0,
        "Желаемый расход воздуха на ХХ (кг/ч)": params.airTargetIdle !== undefined ? params.airTargetIdle : 0,
        "Параметр адаптации регулировки ХХ (%)": params.idleAdapt !== undefined ? params.idleAdapt : 0,
        "Момент для регулирования ХХ: I-часть (%)": params.idleTorqueI !== undefined ? params.idleTorqueI : 0,
        "Момент для регулирования ХХ: PD-часть (%)": params.idleTorquePD !== undefined ? params.idleTorquePD : 0,
        "Сигнал датчика кислорода до нейтрализатора (В)": params.o2Volt !== undefined ? params.o2Volt : 0,
        "Сигнал датчика кислорода после нейтрализатора (В)": params.o2Volt2 !== undefined ? params.o2Volt2 : 0,
        "Текущий коэффициент коррекции впрыска (FR) (-)": params.lambdaCorr !== undefined ? params.lambdaCorr : 1.0,
        "Заданное значение лямбда (-)": params.targetLambda !== undefined ? params.targetLambda : 1.0,
        "Мультипликативная составляющая коррекции (FRA) (-)": params.multAdapt !== undefined ? params.multAdapt : 1.0,
        "Аддитивная составляющая коррекции (TRA) (%)": params.addAdapt !== undefined ? params.addAdapt : 0,
        "Период сигнала ДК1 (с)": params.o2Period !== undefined ? params.o2Period : 0,
        "Задержка ОС по второму датчику (с)": params.o2_2_integralDelay !== undefined ? params.o2_2_integralDelay : 0,
        "Коэффициент продувки адсорбера (%)": params.purgeRate !== undefined ? params.purgeRate : 0,
        "Сигнал датчика неровной дороги (g)": params.roughRoad !== undefined ? params.roughRoad : 0,
        "Неравномерность вращения коленвала (об/с2)": params.unbalanceRpm !== undefined ? params.unbalanceRpm : 0,
        "Адаптация зубьев венца демпфера (об/с2)": params.damperAdapt !== undefined ? params.damperAdapt : 0,
        "Мощность по ДМРВ (л.с.)": params.enginePower !== undefined ? params.enginePower : 0,
        "Момент по ДМРВ (Н/м)": params.engineTorque !== undefined ? params.engineTorque : 0,
        "Пропуски цилиндр 1 (-)": mis.cyl1 || 0,
        "Пропуски цилиндр 2 (-)": mis.cyl2 || 0,
        "Пропуски цилиндр 3 (-)": mis.cyl3 || 0,
        "Пропуски цилиндр 4 (-)": mis.cyl4 || 0,
        "Суммарный счётчик пропусков (влияет на нейтрализатор)": mis.total !== undefined ? mis.total : 0,
        "Сумма пропусков по цилиндрам": mis.cylSum !== undefined ? mis.cylSum : ((mis.cyl1 || 0) + (mis.cyl2 || 0) + (mis.cyl3 || 0) + (mis.cyl4 || 0)),
        "Время с момента сброса контроллера (мин)": params.timeSinceReset !== undefined ? params.timeSinceReset : 0,
        "Время с момента сброса контроллера (ч)": params.timeSinceResetHours !== undefined ? params.timeSinceResetHours : 0,
        "Количество ошибок DTC (-)": params.dtcCount !== undefined ? params.dtcCount : 0,

        // Битовые флаги состояния ЭБУ
        "Флаг холостого хода": f.idle ? 'Да' : 'Нет',
        "Флаг полной нагрузки": f.fullLoad ? 'Да' : 'Нет',
        "Контроль детонации активен": f.knock ? 'Да' : 'Нет',
        "Отсечка топливоподачи": f.fuelCut ? 'Да' : 'Нет',
        "Обратная связь по ДК1": f.lambda ? 'Да' : 'Нет',
        "Готовность датчика О2 до катализатора": f.o2Ready ? 'Да' : 'Нет',
        "Обратная связь по ДК2": f.o2_2_loop ? 'Да' : 'Нет',
        "Готовность датчика О2 после катализатора": f.o2_2_ready ? 'Да' : 'Нет',
        "Реле бензонасоса": f.fuelPump ? 'Да' : 'Нет',
        "Реле вентилятора 1": f.fan1 ? 'Да' : 'Нет',
        "Реле вентилятора 2": f.fan2 ? 'Да' : 'Нет',
        "Лампа Check Engine": f.mil ? 'Да' : 'Нет',
        "Запрос кондиционера": f.acRequest ? 'Да' : 'Нет',
        "Разрешение кондиционера": f.acAllowed ? 'Да' : 'Нет',
        "Продувка адсорбера активирована": f.purgeActive ? 'Да' : 'Нет',
        "Неровная дорога (блокировка)": f.roughRoadFlag ? 'Да' : 'Нет',
        "Интервал_опроса (мс)": this.currentMs
      };

      this.records.push(record);

      // Периодическая контрольная точка в IndexedDB каждые 45 секунд во время поездки
      if (this.records.length >= 10 && !this._checkpointBusy && (now - (this._lastCheckpointTime || 0) >= 45000)) {
        this._lastCheckpointTime = now;
        this._checkpointBusy = true;
        const maxRpm = (window.M73App && window.M73App.peakRpm) || 0;
        this.saveCheckpoint(maxRpm).catch(() => {}).finally(() => {
          this._checkpointBusy = false;
        });
      }
    }

    if (this.onStatsUpdate) {
      this.onStatsUpdate({
        count: this.records.length,
        hz: this.currentHz,
        ms: this.currentMs
      });
    }
  }

  _notify(msg, title = 'Экспорт логов') {
    if (window.M73App && typeof window.M73App.showAlert === 'function') {
      return window.M73App.showAlert(msg, { title });
    }
    alert(msg);
  }

  /**
   * Генерация компактного файла .csv (стандарт OpenDiag Mobile / ReadLogs / MegaLogViewer / Excel)
   * Размер лога в 5-6 раз меньше чем .xlsx, мгновенная генерация без зависаний памяти на iOS.
   */
  async exportToCsv(recordsToExport = null, customFileName = null) {
    const data = recordsToExport || this.records;
    if (!data || data.length === 0) {
      this._notify("Нет записанных данных для сохранения!");
      return;
    }

    const headers = Object.keys(data[0]);

    const escapeCsv = (val) => {
      if (val === null || val === undefined) return '';
      // Если число с плавающей точкой — для русской локали Excel заменяем точку на запятую,
      // чтобы русский Excel на ПК не конвертировал значения вроде 22.3 в дату «22.мар»!
      if (typeof val === 'number') {
        return String(val).replace('.', ',');
      }
      const str = String(val);
      if (str.includes(';') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    const lines = [];
    lines.push(headers.map(escapeCsv).join(';'));

    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      const rowValues = headers.map(h => escapeCsv(row[h]));
      lines.push(rowValues.join(';'));
    }

    // UTF-8 BOM (\uFEFF) для мгновенного и корректного открытия в Excel, OpenDiag и ReadLogs
    const csvContent = '\uFEFF' + lines.join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });

    const now = new Date();
    const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
    let fileName = customFileName || `Приора_М73_Лог_${dateStr}.csv`;
    if (!fileName.toLowerCase().endsWith('.csv')) {
      fileName = fileName.replace(/\.[^/.]+$/, "") + ".csv";
    }

    const file = new File([blob], fileName, { type: 'text/csv' });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          files: [file]
        });
        return;
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.warn('Share error fallback:', err);
        } else {
          return;
        }
      }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  /**
   * Ленивая подгрузка библиотеки SheetJS (xlsx.full.min.js) при первом экспорте или фоновом прогреве
   */
  ensureXlsxLoaded() {
    if (typeof XLSX !== 'undefined') return Promise.resolve();
    if (TripLogger._xlsxLoadPromise) return TripLogger._xlsxLoadPromise;

    TripLogger._xlsxLoadPromise = new Promise((resolve, reject) => {
      // Удаляем возможный «зависший»/неуспешный тег от предыдущей попытки, чтобы повторная загрузка не зависала
      const stale = document.querySelector('script[data-xlsx-loader="true"]');
      if (stale) stale.remove();

      const script = document.createElement('script');
      script.src = 'xlsx.full.min.js';
      script.async = true;
      script.setAttribute('data-xlsx-loader', 'true');
      script.onload = () => {
        if (typeof XLSX !== 'undefined') {
          resolve();
        } else {
          script.remove();
          TripLogger._xlsxLoadPromise = null;
          reject(new Error('Библиотека SheetJS не инициализировалась'));
        }
      };
      script.onerror = () => {
        script.remove();
        TripLogger._xlsxLoadPromise = null;
        reject(new Error('Не удалось загрузить xlsx.full.min.js'));
      };
      document.head.appendChild(script);
    });

    return TripLogger._xlsxLoadPromise;
  }

  /**
   * Генерация таблицы .xlsx (Microsoft Excel) и вызов меню «Поделиться»
   */
  async exportToXlsx(recordsToExport = null, customFileName = null) {
    const data = recordsToExport || this.records;
    if (!data || data.length === 0) {
      this._notify("Нет записанных данных для сохранения!");
      return;
    }

    if (typeof XLSX === "undefined") {
      try {
        await this.ensureXlsxLoaded();
      } catch (err) {
        this._notify("Ошибка: библиотека SheetJS не загружена (" + (err.message || err) + ")");
        return;
      }
    }

    const worksheet = XLSX.utils.json_to_sheet(data);

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Лог М73");

    const now = new Date();
    const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
    let fileName = customFileName || `Приора_М73_Лог_${dateStr}.xlsx`;
    if (!fileName.toLowerCase().endsWith('.xlsx')) {
      fileName = fileName.replace(/\.[^/.]+$/, "") + ".xlsx";
    }

    const wbout = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([wbout], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

    const file = new File([blob], fileName, { type: blob.type });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          files: [file]
        });
        return;
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.warn('Share error fallback:', err);
        } else {
          return;
        }
      }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

window.TripLogger = TripLogger;

/**
 * Изолированное хранилище сырых диагностических логов ELM327 / K-Line (IndexedDB)
 * Хранит до 5 последних сессий/инцидентов без пересечения с базой телеметрии поездок.
 */
class RawLogStorage {
  constructor() {
    this.dbName = 'Priora_M73_RawLogs';
    this.storeName = 'raw_logs';
    this.metaStoreName = 'raw_logs_meta';
    this.version = 1;
    this.db = null;
    this._openPromise = null;
    this._writeQueue = Promise.resolve();
  }

  async _openDb() {
    if (this.db) return this.db;
    if (this._openPromise) return this._openPromise;

    this._openPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, this.version);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(this.metaStoreName)) {
          db.createObjectStore(this.metaStoreName, { keyPath: 'id' });
        }
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        db.onclose = () => {
          if (this.db === db) this.db = null;
        };
        db.onversionchange = () => {
          try { db.close(); } catch (err) {}
          if (this.db === db) this.db = null;
        };
        this.db = db;
        this._openPromise = null;
        resolve(db);
      };
      req.onerror = (e) => {
        this._openPromise = null;
        reject(e.target.error);
      };
      req.onblocked = () => {
        this._openPromise = null;
        reject(new Error('IndexedDB raw logs open blocked'));
      };
    });

    return this._openPromise;
  }

  async _withDb(fn) {
    let db = await this._openDb();
    try {
      return await fn(db);
    } catch (err) {
      if (err && (err.name === 'InvalidStateError' || /closing|closed/i.test(err.message || ''))) {
        this.db = null;
        db = await this._openDb();
        return await fn(db);
      }
      throw err;
    }
  }

  _enqueueWrite(task) {
    const next = this._writeQueue.catch(() => {}).then(task);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  async saveSession(sessionPayload, maxCount = 5) {
    if (!sessionPayload || !sessionPayload.entries || sessionPayload.entries.length === 0) return null;
    const task = async () => {
      const meta = {
        id: sessionPayload.id,
        dateStr: sessionPayload.dateStr,
        fileName: sessionPayload.fileName,
        appVersion: sessionPayload.appVersion || '',
        deviceName: sessionPayload.deviceName || '—',
        entryCount: sessionPayload.entries.length,
        droppedCount: sessionPayload.droppedCount || 0,
        errorCount: sessionPayload.stats ? sessionPayload.stats.err : 0,
        timeoutCount: sessionPayload.stats ? sessionPayload.stats.timeout : 0,
        nak7fCount: sessionPayload.stats ? sessionPayload.stats.nak7f : 0,
        reason: sessionPayload.reason || 'сессия',
        updatedAt: Date.now()
      };

      await this._withDb((db) => new Promise((resolve, reject) => {
        const tx = db.transaction([this.storeName, this.metaStoreName], 'readwrite');
        tx.objectStore(this.storeName).put(sessionPayload);
        tx.objectStore(this.metaStoreName).put(meta);
        tx.oncomplete = () => resolve(meta);
        tx.onerror = (e) => reject(e.target.error);
        tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB raw log tx aborted'));
      }));

      try {
        await this._pruneOldLogs(maxCount);
      } catch (e) {}
      return meta;
    };

    return this._enqueueWrite(task);
  }

  async _pruneOldLogs(maxCount = 5) {
    const list = await this.getAllMeta();
    if (list.length > maxCount) {
      list.sort((a, b) => b.id - a.id);
      const toDelete = list.slice(maxCount);
      return this._withDb((db) => new Promise((resolve) => {
        const tx = db.transaction([this.storeName, this.metaStoreName], 'readwrite');
        const store = tx.objectStore(this.storeName);
        const metaStore = tx.objectStore(this.metaStoreName);
        for (const item of toDelete) {
          store.delete(item.id);
          metaStore.delete(item.id);
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      }));
    }
  }

  async getAllMeta() {
    return this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(this.metaStoreName, 'readonly');
      const req = tx.objectStore(this.metaStoreName).getAll();
      req.onsuccess = (e) => {
        const meta = (e.target && e.target.result) ? e.target.result.slice() : [];
        meta.sort((a, b) => b.id - a.id);
        resolve(meta);
      };
      req.onerror = (e) => reject(e.target.error);
    }));
  }

  async getSession(id) {
    return this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readonly');
      const req = tx.objectStore(this.storeName).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = (e) => reject(e.target.error);
    }));
  }

  async deleteSession(id) {
    return this._enqueueWrite(() => this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([this.storeName, this.metaStoreName], 'readwrite');
      tx.objectStore(this.storeName).delete(id);
      tx.objectStore(this.metaStoreName).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error);
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB raw log delete aborted'));
    })));
  }

  async clearAll() {
    return this._enqueueWrite(() => this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([this.storeName, this.metaStoreName], 'readwrite');
      tx.objectStore(this.storeName).clear();
      tx.objectStore(this.metaStoreName).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error);
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB raw log clear aborted'));
    })));
  }
}

/**
 * Высокоскоростной «чёрный ящик» (Flight Recorder) сырого обмена ELM327 / K-Line.
 * Кольцевой буфер O(1) на 16 000 записей без форматирования строк и DOM-операций в горячем цикле опроса.
 */
class RawCommandLogger {
  constructor(capacity = 16000) {
    this.capacity = capacity;
    this.storage = new RawLogStorage();
    this.appVersion = 'v56.1';
    this._resetRing();
  }

  _resetRing() {
    this._ring = new Array(this.capacity);
    this._writePos = 0;
    this._count = 0;
    this._dropped = 0;
    this._seq = 0;
    this._lastMono = 0;
    this._lastSavedSeq = 0;
    this._lastAutoSaveMono = 0;
    this._saveInFlight = 0;
    this.sessionId = Date.now();
    this.startedAt = this.sessionId;
    this.stats = {
      tx: 0,
      rx: 0,
      info: 0,
      warn: 0,
      err: 0,
      sys: 0,
      timeout: 0,
      nak7f: 0,
      reconnect: 0
    };
  }

  static shortTab(tabId) {
    if (tabId === 'tab-dashboard') return 'dash';
    if (tabId === 'tab-dtc') return 'dtc';
    if (tabId === 'tab-adc') return 'adc';
    if (tabId === 'tab-actuators') return 'act';
    if (tabId === 'tab-terminal') return 'term';
    return tabId ? String(tabId).slice(0, 6) : '-';
  }

  /**
   * Запись одного события за O(1) без аллокации Date и без форматирования строк.
   */
  record(type, msg, tabId = '', meta = null) {
    const mono = performance.now();
    const dt = this._lastMono > 0 ? Math.max(0, Math.round(mono - this._lastMono)) : 0;
    this._lastMono = mono;

    const seq = ++this._seq;
    const textMsg = typeof msg === 'string' ? msg : String(msg === undefined || msg === null ? '' : msg);
    const rtt = (meta && typeof meta.rttMs === 'number') ? meta.rttMs : null;
    const extra = (meta && type === 'tx' && meta.timeoutMs)
      ? ` [to=${meta.timeoutMs}ms wr=${meta.writeMode || '?'}]`
      : '';
    const entry = {
      seq,
      ts: Date.now(),
      dt,
      rtt,
      tab: RawCommandLogger.shortTab(tabId),
      type: type || 'info',
      msg: extra ? (textMsg + extra) : textMsg,
      text: null
    };

    this._ring[this._writePos] = entry;
    this._writePos = (this._writePos + 1) % this.capacity;
    if (this._count < this.capacity) {
      this._count++;
    } else {
      this._dropped++;
    }

    if (type === 'tx') this.stats.tx++;
    else if (type === 'rx') {
      this.stats.rx++;
      // Отрицательный ответ KWP2000 (7F <SID> <NRC>) короткий; длинные кадры 6101/6103 отсекаются за O(1) без regex
      if (textMsg.length <= 24 && textMsg.indexOf('7F') !== -1) {
        const cleanRx = textMsg.replace(/\s+/g, '').toUpperCase();
        if (cleanRx.startsWith('7F') && cleanRx.length >= 6) {
          this.stats.nak7f++;
        }
      }
    } else if (type === 'err') {
      this.stats.err++;
      if (meta && meta.isTimeout) this.stats.timeout++;
    } else if (type === 'warn') this.stats.warn++;
    else if (type === 'sys') {
      this.stats.sys++;
      if (textMsg.startsWith('RECONNECT_START')) this.stats.reconnect++;
    } else {
      this.stats.info++;
    }

    return entry;
  }

  get count() {
    return this._count;
  }

  get dropped() {
    return this._dropped;
  }

  get totalSeq() {
    return this._seq;
  }

  clear() {
    this._resetRing();
  }

  /**
   * Возвращает последние limit записей в хронологическом порядке (для быстрого рендера DOM-терминала).
   */
  getTail(limit = 300) {
    const n = Math.min(limit, this._count);
    if (n <= 0) return [];
    const out = new Array(n);
    let idx = (this._writePos - n + this.capacity) % this.capacity;
    for (let i = 0; i < n; i++) {
      out[i] = this._ring[idx];
      idx = (idx + 1) % this.capacity;
    }
    return out;
  }

  getAllEntries(maxEntries = this.capacity) {
    return this.getTail(Math.min(maxEntries, this._count));
  }

  static formatTimeMs(ts) {
    const d = new Date(ts || Date.now());
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
  }

  static formatDateTime(ts) {
    const d = new Date(ts || Date.now());
    const dd = String(d.getDate()).padStart(2, '0');
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${dd}.${mo}.${yyyy} ${hh}:${mm}`;
  }

  static sanitizeMsg(msg) {
    return String(msg === undefined || msg === null ? '' : msg)
      .replace(/\r\n/g, ' ↵ ')
      .replace(/[\r\n]/g, ' ↵ ')
      .trim();
  }

  /**
   * Компактная строка для отображения внутри вкладки «Терминал».
   */
  static formatTerminalLine(entry) {
    if (entry.text) return entry.text;
    const t = RawCommandLogger.formatTimeMs(entry.ts);
    const rttPart = (entry.rtt !== null && entry.rtt !== undefined) ? ` ${entry.rtt}ms` : '';
    const dtPart = entry.dt > 0 ? ` +${entry.dt}ms` : '';
    const tag = String(entry.type || 'info').toUpperCase();
    entry.text = `[${t}${dtPart}${rttPart}] ${tag}: ${RawCommandLogger.sanitizeMsg(entry.msg)}`;
    return entry.text;
  }

  buildSessionSnapshot(context = {}, reason = 'manual', maxEntries = this.capacity) {
    const entries = this.getAllEntries(maxEntries);
    const id = this.sessionId;
    const now = new Date(id);
    const fileDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}-${String(now.getSeconds()).padStart(2, '0')}`;

    // Компактные кортежи [seq, ts, dt, rtt, tab, type, msg] для быстрого structured clone в IndexedDB
    const compact = new Array(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      compact[i] = [e.seq, e.ts, e.dt, e.rtt, e.tab, e.type, e.msg];
    }

    return {
      id,
      startedAt: this.startedAt,
      exportedAt: Date.now(),
      dateStr: RawCommandLogger.formatDateTime(id),
      fileName: `M73_RawLog_${fileDateStr}.txt`,
      appVersion: this.appVersion,
      deviceName: context.deviceName || '—',
      suffixSupported: context.suffixSupported,
      activeTab: context.activeTab || '-',
      stateSummary: context.stateSummary || '',
      userAgent: (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '',
      droppedCount: this._dropped,
      reason,
      stats: { ...this.stats },
      entries: compact
    };
  }

  /**
   * Сборка человекочитаемого инженерного .log файла с шапкой, статистикой и миллисекундными таймингами.
   */
  static formatLogFileText(snapshot) {
    const lines = [];
    const st = snapshot.stats || {};
    const suffixText = snapshot.suffixSupported === true
      ? 'true (21011 / 21031)'
      : (snapshot.suffixSupported === false ? 'false (2101 / 2103)' : 'unknown');

    lines.push('================================================================================');
    lines.push('PRIORA DIAG M73 — RAW DIAGNOSTIC FLIGHT LOG');
    lines.push('================================================================================');
    lines.push(`App Version:    ${snapshot.appVersion || 'v56.1'}`);
    lines.push(`Session ID:     ${snapshot.id}`);
    lines.push(`Started At:     ${RawCommandLogger.formatDateTime(snapshot.startedAt || snapshot.id)} (${new Date(snapshot.startedAt || snapshot.id).toISOString()})`);
    lines.push(`Saved/Exported: ${RawCommandLogger.formatDateTime(snapshot.exportedAt || Date.now())} (${new Date(snapshot.exportedAt || Date.now()).toISOString()})`);
    lines.push(`Trigger Reason: ${snapshot.reason || 'manual'}`);
    lines.push(`Device:         ${snapshot.deviceName || '—'}`);
    lines.push(`ECU Suffix '1': ${suffixText}`);
    lines.push(`Active Tab:     ${snapshot.activeTab || '-'}`);
    if (snapshot.stateSummary) {
      lines.push(`App State:      ${snapshot.stateSummary}`);
    }
    lines.push(`User-Agent:     ${snapshot.userAgent || '-'}`);
    lines.push(`Entries:        ${snapshot.entries ? snapshot.entries.length : 0} (dropped by ring: ${snapshot.droppedCount || 0})`);
    lines.push(`Stats:          TX=${st.tx || 0} | RX=${st.rx || 0} | INFO=${st.info || 0} | WARN=${st.warn || 0} | ERR=${st.err || 0} | SYS=${st.sys || 0} | TIMEOUT=${st.timeout || 0} | 7F=${st.nak7f || 0} | RECONNECT=${st.reconnect || 0}`);
    lines.push('================================================================================');
    lines.push('SEQ    TIME           +DELTA   RTT     TAB   TYPE  MESSAGE');
    lines.push('--------------------------------------------------------------------------------');

    const entries = snapshot.entries || [];
    for (let i = 0; i < entries.length; i++) {
      const row = entries[i];
      const seq = String(row[0]).padStart(6, '0');
      const timeStr = RawCommandLogger.formatTimeMs(row[1]);
      const dtStr = `+${row[2]}ms`.padStart(8, ' ');
      const rttStr = (row[3] !== null && row[3] !== undefined) ? `${row[3]}ms`.padStart(6, ' ') : '     -';
      const tabStr = String(row[4] || '-').padEnd(5, ' ');
      const typeStr = String(row[5] || 'info').toUpperCase().padEnd(5, ' ');
      const msgStr = RawCommandLogger.sanitizeMsg(row[6]);
      lines.push(`${seq} ${timeStr} ${dtStr} ${rttStr}  ${tabStr} ${typeStr} ${msgStr}`);
    }

    lines.push('================================================================================');
    return lines.join('\r\n');
  }

  /**
   * Асинхронное сохранение снимка в IndexedDB с троттлингом (никогда не вызывается в цикле кадров).
   */
  async persistSnapshot(context = {}, reason = 'auto', options = {}) {
    if (this._count < (options.minEntries || 3)) return null;
    if (!options.force && this._seq === this._lastSavedSeq) return null;
    const nowMono = performance.now();
    const minIntervalMs = options.minIntervalMs || 0;
    if (!options.force && minIntervalMs > 0 && (nowMono - this._lastAutoSaveMono) < minIntervalMs) {
      return null;
    }
    if (this._saveInFlight > 0 && !options.force) return null;

    this._saveInFlight++;
    this._lastAutoSaveMono = nowMono;
    const seqAtStart = this._seq;
    const sessionAtStart = this.sessionId;
    try {
      const maxEntries = options.maxEntries || this.capacity;
      const snapshot = this.buildSessionSnapshot(context, reason, maxEntries);
      const savedMeta = await this.storage.saveSession(snapshot, 5);
      if (savedMeta && this.sessionId === sessionAtStart) {
        this._lastSavedSeq = Math.max(this._lastSavedSeq, seqAtStart);
      }
      return savedMeta;
    } catch (e) {
      return null;
    } finally {
      this._saveInFlight = Math.max(0, this._saveInFlight - 1);
    }
  }

  async shareOrDownloadText(content, fileName) {
    const blob = new Blob(['\uFEFF' + content], { type: 'text/plain;charset=utf-8;' });
    const file = new File([blob], fileName, { type: 'text/plain' });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return true;
      } catch (err) {
        if (err && err.name === 'AbortError') return false;
      }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return true;
  }

  async exportCurrentLog(context = {}) {
    if (this._count === 0) {
      if (window.M73App && typeof window.M73App.showAlert === 'function') {
        window.M73App.showAlert('В буфере терминала пока нет записей для экспорта.', { title: 'Экспорт сырого лога' });
      } else {
        alert('В буфере терминала пока нет записей для экспорта.');
      }
      return false;
    }
    const snapshot = this.buildSessionSnapshot(context, 'manual_export', this.capacity);
    const text = RawCommandLogger.formatLogFileText(snapshot);
    return this.shareOrDownloadText(text, snapshot.fileName);
  }

  async exportSavedSession(id) {
    const snapshot = await this.storage.getSession(id);
    if (!snapshot || !snapshot.entries || snapshot.entries.length === 0) {
      if (window.M73App && typeof window.M73App.showAlert === 'function') {
        window.M73App.showAlert('Сохранённый сырой лог не найден или пуст.', { title: 'Архив логов' });
      }
      return false;
    }
    const text = RawCommandLogger.formatLogFileText(snapshot);
    const rawName = snapshot.fileName || `M73_RawLog_${id}.txt`;
    const fileName = rawName.toLowerCase().endsWith('.txt') ? rawName : rawName.replace(/\.[^/.]+$/, '') + '.txt';
    return this.shareOrDownloadText(text, fileName);
  }
}

window.RawLogStorage = RawLogStorage;
window.RawCommandLogger = RawCommandLogger;
