/**
 * Хранилище логов в энергонезависимой памяти браузера (IndexedDB)
 * Автоматически сохраняет поездки при выключении зажигания и защищает от потери данных.
 */
class TripStorage {
  constructor() {
    this.dbName = 'Priora_M73_Logs';
    this.storeName = 'trips';
    this.metaStoreName = 'trips_meta';
    this.chunkStoreName = 'trip_chunks';
    this.version = 3;
    this.db = null;
    this._openPromise = null;
    this._writeQueue = Promise.resolve();
  }

  async _openDb() {
    if (this.db) return this.db;
    if (this._openPromise) return this._openPromise;

    const openPromise = new Promise((resolve, reject) => {
      let settled = false;
      let blockedTimer = null;
      const clearPending = () => {
        if (blockedTimer) {
          clearTimeout(blockedTimer);
          blockedTimer = null;
        }
        if (this._openPromise === openPromise) {
          this._openPromise = null;
        }
      };

      let req;
      try {
        req = indexedDB.open(this.dbName, this.version);
      } catch (syncErr) {
        settled = true;
        clearPending();
        reject(syncErr);
        return;
      }
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        const tx = e.target.transaction;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(this.metaStoreName)) {
          db.createObjectStore(this.metaStoreName, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(this.chunkStoreName)) {
          const chunkStore = db.createObjectStore(this.chunkStoreName, { keyPath: ['tripId', 'chunkIndex'] });
          chunkStore.createIndex('by_trip', 'tripId', { unique: false });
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
        if (settled) {
          try { db.close(); } catch (err) {}
          return;
        }
        settled = true;
        clearPending();
        db.onclose = () => {
          if (this.db === db) this.db = null;
        };
        db.onversionchange = () => {
          try { db.close(); } catch (err) {}
          if (this.db === db) this.db = null;
        };
        this.db = db;
        resolve(db);
      };
      req.onerror = (e) => {
        if (settled) return;
        settled = true;
        clearPending();
        reject(e.target.error);
      };
      req.onblocked = () => {
        if (settled || blockedTimer) return;
        blockedTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          clearPending();
          reject(new Error('IndexedDB open blocked'));
        }, 6000);
      };
    });

    this._openPromise = openPromise;
    openPromise.catch(() => {
      if (this._openPromise === openPromise) {
        this._openPromise = null;
      }
    });
    return openPromise;
  }

  async _withDb(fn) {
    let db = await this._openDb();
    try {
      return await fn(db);
    } catch (err) {
      const name = (err && err.name) || '';
      const msg = (err && err.message) || '';
      if (
        name === 'InvalidStateError' ||
        name === 'UnknownError' ||
        /closing|closed|lost|terminated|connection/i.test(msg)
      ) {
        try { if (db && typeof db.close === 'function') db.close(); } catch (e) {}
        if (this.db === db) this.db = null;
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

  /**
   * Инкрементальное сохранение поездки чанками по 1000 строк (O(1) на чекпоинт независимо от длины поездки).
   * Полностью устраняет фризы structured clone на длинных поездках (1.5–2.5 ч) на iOS.
   */
  async saveTrip(records, maxRpm = 0, existingId = null, skipPrune = false, fromIndex = 0) {
    if (!records || records.length === 0) return null;
    const chunkSize = TripStorage.CHUNK_SIZE;
    const totalCount = records.length;
    const isCompact = Array.isArray(records[0]);
    const safeFrom = Math.max(0, Math.min(fromIndex || 0, totalCount));
    const endChunk = Math.floor((totalCount - 1) / chunkSize);
    const startChunk = safeFrom < totalCount ? Math.floor(safeFrom / chunkSize) : (endChunk + 1);

    // Снимаем только незафиксированные чанки прямо сейчас (O(1) памяти и времени) —
    // без удержания ссылки на весь массив records в замыкании _writeQueue
    const chunksToWrite = [];
    for (let c = startChunk; c <= endChunk; c++) {
      const start = c * chunkSize;
      const end = Math.min(totalCount, start + chunkSize);
      chunksToWrite.push({
        tripId: existingId || 0,
        chunkIndex: c,
        rows: records.slice(start, end)
      });
    }

    const task = async () => {
      const tripId = existingId || Date.now();
      for (let i = 0; i < chunksToWrite.length; i++) {
        chunksToWrite[i].tripId = tripId;
      }
      const now = new Date(tripId);
      const dateFormatted = `${String(now.getDate()).padStart(2, '0')}.${String(now.getMonth() + 1).padStart(2, '0')}.${now.getFullYear()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const fileDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;

      const columns = (isCompact && typeof TripLogger !== 'undefined' && Array.isArray(TripLogger.COLUMNS))
        ? TripLogger.COLUMNS
        : undefined;
      const flagRange = (isCompact && typeof TripLogger !== 'undefined')
        ? [TripLogger.FLAG_START, TripLogger.FLAG_END]
        : undefined;

      const meta = {
        id: tripId,
        dateStr: dateFormatted,
        fileName: `Приора_М73_Лог_${fileDateStr}.csv`,
        pointCount: totalCount,
        maxRpm: maxRpm,
        schemaVersion: isCompact ? 3 : 1
      };
      const tripHeader = {
        id: tripId,
        dateStr: dateFormatted,
        fileName: meta.fileName,
        pointCount: totalCount,
        maxRpm: maxRpm,
        schemaVersion: isCompact ? 3 : 1,
        chunked: true,
        chunkCount: endChunk + 1,
        columns,
        flagRange
      };

      const writeTx = () => this._withDb((db) => new Promise((resolve, reject) => {
        const tx = db.transaction([this.storeName, this.metaStoreName, this.chunkStoreName], 'readwrite');
        const chunkStore = tx.objectStore(this.chunkStoreName);
        for (let i = 0; i < chunksToWrite.length; i++) {
          chunkStore.put(chunksToWrite[i]);
        }
        tx.objectStore(this.storeName).put(tripHeader);
        tx.objectStore(this.metaStoreName).put(meta);
        tx.oncomplete = () => resolve(tripHeader);
        tx.onerror = (e) => reject((e && e.target && e.target.error) || tx.error || new Error('IndexedDB write error'));
        tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB transaction aborted'));
      }));

      try {
        await writeTx();
      } catch (err) {
        const isQuota = Boolean(err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message || '')));
        if (!isQuota) throw err;
        // Освобождаем место (удаляем старейшие поездки кроме текущей) и повторяем запись один раз
        await this._pruneOldTrips(3, tripId);
        await writeTx();
      }

      if (!skipPrune) {
        try {
          await this._pruneOldTrips(10, tripId);
        } catch (e) {}
      }
      // Возвращаем только метаданные (без ссылки на живой массив records), чтобы на iOS WebKit
      // старые поездки (до 45 000 кортежей) не удерживались в RAM через lastAutoSavedTrip/lastSavedTrip
      return { ...tripHeader };
    };

    return this._enqueueWrite(task);
  }

  _deleteTripChunksInTx(chunkStore, tripId) {
    const range = IDBKeyRange.bound([tripId, 0], [tripId, Number.MAX_SAFE_INTEGER]);
    chunkStore.delete(range);
  }

  async _pruneOldTrips(maxCount = 10, keepTripId = null) {
    const trips = await this.getAllTripsMeta();
    const candidates = keepTripId !== null ? trips.filter(t => t.id !== keepTripId) : trips;
    const allowedOthers = keepTripId !== null ? Math.max(0, maxCount - 1) : maxCount;
    if (candidates.length > allowedOthers) {
      candidates.sort((a, b) => b.id - a.id);
      const toDelete = candidates.slice(allowedOthers);
      return this._withDb((db) => new Promise((resolve) => {
        const tx = db.transaction([this.storeName, this.metaStoreName, this.chunkStoreName], 'readwrite');
        const store = tx.objectStore(this.storeName);
        const metaStore = tx.objectStore(this.metaStoreName);
        const chunkStore = tx.objectStore(this.chunkStoreName);
        for (const t of toDelete) {
          store.delete(t.id);
          metaStore.delete(t.id);
          this._deleteTripChunksInTx(chunkStore, t.id);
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
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB readonly tx aborted'));
      tx.onerror = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB readonly tx error'));
      const store = tx.objectStore(this.metaStoreName);
      const req = store.getAll();
      req.onsuccess = (e) => {
        try {
          const meta = (e.target && e.target.result) ? e.target.result.slice() : [];
          meta.sort((a, b) => b.id - a.id);
          resolve(meta);
        } catch (err) {
          reject(err);
        }
      };
      req.onerror = (e) => reject(e.target.error);
    }));
  }

  async getTrip(id) {
    return this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([this.storeName, this.chunkStoreName], 'readonly');
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB getTrip tx aborted'));
      tx.onerror = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB getTrip tx error'));
      const store = tx.objectStore(this.storeName);
      const req = store.get(id);
      req.onsuccess = () => {
        try {
          const trip = req.result;
          if (!trip || !trip.chunked) {
            resolve(trip);
            return;
          }
          const chunkStore = tx.objectStore(this.chunkStoreName);
          const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
          const chunksReq = chunkStore.getAll(range);
          chunksReq.onsuccess = () => {
            try {
              const chunks = chunksReq.result || [];
              chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
              const merged = [];
              for (let i = 0; i < chunks.length; i++) {
                const rows = chunks[i].rows;
                if (Array.isArray(rows)) {
                  for (let j = 0; j < rows.length; j++) merged.push(rows[j]);
                }
              }
              trip.records = merged;
              resolve(trip);
            } catch (err) {
              reject(err);
            }
          };
          chunksReq.onerror = (e) => reject(e.target.error);
        } catch (err) {
          reject(err);
        }
      };
      req.onerror = (e) => reject(e.target.error);
    }));
  }

  async deleteTrip(id) {
    return this._enqueueWrite(() => this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([this.storeName, this.metaStoreName, this.chunkStoreName], 'readwrite');
      tx.objectStore(this.storeName).delete(id);
      tx.objectStore(this.metaStoreName).delete(id);
      this._deleteTripChunksInTx(tx.objectStore(this.chunkStoreName), id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error);
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB transaction aborted'));
    })));
  }

  async clearAll() {
    return this._enqueueWrite(() => this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([this.storeName, this.metaStoreName, this.chunkStoreName], 'readwrite');
      tx.objectStore(this.storeName).clear();
      tx.objectStore(this.metaStoreName).clear();
      tx.objectStore(this.chunkStoreName).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error);
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB transaction aborted'));
    })));
  }
}

TripStorage.CHUNK_SIZE = 1000;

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
    
    // Метрики частоты опроса (гармоническое среднее по кольцевому окну deltaMs без смещения Йенсена)
    this.lastFrameTime = 0;
    this.hzHistory = [];
    this._deltaWindow = new Float64Array(12);
    this._deltaPos = 0;
    this._deltaCount = 0;
    this._deltaSum = 0;
    this.currentHz = 0;
    this.currentMs = 0;

    // Фоновый звук для защиты от засыпания на iOS
    this.silentAudio = null;
    this.wakeLock = null;

    this._maxLimitNotified = false;
    this.hasUnsavedTrip = false;
    this.lastSaveError = null;
    this.startWallTime = null;
    this.tripMaxRpm = 0;
    this._storageEpoch = 0;
    this._checkpointToken = 0;
    this._checkpointFailStreak = 0;
    this.onStatsUpdate = null; // (stats: { count: number, hz: number, ms: number }) => void
    this.onMaxRecordsReached = null; // (maxCount: number) => void
    this.onSaveError = null; // (errMsg: string, count: number) => void
  }

  bumpStorageEpoch() {
    this._storageEpoch = (this._storageEpoch || 0) + 1;
  }

  _enableBackgroundMode() {
    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      // В нативном Capacitor-приложении звук/фон держит Swift-плагин (SilentAudioKeeper + CoreBluetooth),
      // поэтому не запускаем HTML5 audio и navigator.audioSession в WebKit во избежание конфликта AVAudioSession
      if (window.M73App && window.M73App.wakeLockMgr) {
        window.M73App.wakeLockMgr.request();
      }
      return;
    }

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
    this.startWallTime = this.currentTripId;
    this.startTime = performance.now();
    this._lastCheckpointTime = performance.now();
    this._checkpointBusy = false;
    this._checkpointToken = (this._checkpointToken || 0) + 1;
    this._checkpointFailStreak = 0;
    this._lastSavedRecordCount = 0;
    this.tripMaxRpm = 0;
    this._maxLimitNotified = false;
    this.hasUnsavedTrip = false;
    this.lastSaveError = null;
    this.isRecording = true;
    this.lastFrameTime = performance.now();
    this.hzHistory = [];
    this._deltaPos = 0;
    this._deltaCount = 0;
    this._deltaSum = 0;
    this._enableBackgroundMode();
  }

  async saveCheckpoint(maxRpm = 0) {
    if (this.records && this.records.length >= 2) {
      if (this._lastSavedRecordCount === this.records.length && this.lastSavedTrip) {
        return this.lastSavedTrip;
      }
      const tripIdAtStart = this.currentTripId;
      const recordsAtStart = this.records;
      const targetCount = recordsAtStart.length;
      const epochAtStart = this._storageEpoch || 0;
      const effectiveMaxRpm = Math.max(this.tripMaxRpm || 0, maxRpm || 0);
      try {
        const saved = await this.storage.saveTrip(
          recordsAtStart,
          effectiveMaxRpm,
          tripIdAtStart,
          false,
          this._lastSavedRecordCount || 0
        );
        if (this.currentTripId === tripIdAtStart && this.records === recordsAtStart && (this._storageEpoch || 0) === epochAtStart) {
          this.lastSavedTrip = saved;
          this._lastSavedRecordCount = Math.max(this._lastSavedRecordCount || 0, targetCount);
          this.hasUnsavedTrip = false;
          this.lastSaveError = null;
          this._checkpointFailStreak = 0;
        }
        return saved;
      } catch (err) {
        const msg = (err && err.message) ? err.message : String(err);
        if (this.currentTripId === tripIdAtStart && this.records === recordsAtStart) {
          this.lastSaveError = msg;
          this.hasUnsavedTrip = true;
          this._checkpointFailStreak = (this._checkpointFailStreak || 0) + 1;
          if ((this._checkpointFailStreak >= 2 || /quota/i.test(msg)) && typeof this.onSaveError === 'function') {
            this.onSaveError(msg, recordsAtStart.length);
          }
        }
        console.warn("Ошибка контрольной точки лога:", err);
      }
    }
    return null;
  }

  async stop(maxRpm = 0) {
    this.isRecording = false;
    this._disableBackgroundMode();
    if (this.records && this.records.length >= 2) {
      const tripIdAtStart = this.currentTripId;
      const recordsAtStart = this.records;
      const targetCount = recordsAtStart.length;
      const epochAtStart = this._storageEpoch || 0;
      const effectiveMaxRpm = Math.max(this.tripMaxRpm || 0, maxRpm || 0);
      try {
        const saved = await this.storage.saveTrip(
          recordsAtStart,
          effectiveMaxRpm,
          tripIdAtStart,
          false,
          this._lastSavedRecordCount || 0
        );
        if (this.currentTripId === tripIdAtStart && this.records === recordsAtStart && (this._storageEpoch || 0) === epochAtStart) {
          this.lastSavedTrip = saved;
          this._lastSavedRecordCount = Math.max(this._lastSavedRecordCount || 0, targetCount);
          this.hasUnsavedTrip = false;
          this.lastSaveError = null;
        }
        return saved;
      } catch (err) {
        const msg = (err && err.message) ? err.message : String(err);
        if (this.currentTripId === tripIdAtStart && this.records === recordsAtStart) {
          this.hasUnsavedTrip = true;
          this.lastSaveError = msg;
          if (typeof this.onSaveError === 'function') {
            this.onSaveError(msg, recordsAtStart.length);
          }
        }
        console.warn("Ошибка автосохранения поездки:", err);
      }
    }
    return null;
  }

  async retrySaveUnsaved(maxRpm = 0) {
    if (!this.records || this.records.length < 2) {
      this.hasUnsavedTrip = false;
      this.lastSaveError = null;
      return null;
    }
    const prevTripId = this.currentTripId;
    const tripId = prevTripId || Date.now();
    const recordsAtStart = this.records;
    const targetCount = recordsAtStart.length;
    // Для несохранённой прошлой поездки берём её собственный tripMaxRpm (если накоплен), чтобы новые кадры не искажали пик
    const effectiveMaxRpm = (this.tripMaxRpm && this.tripMaxRpm > 0) ? this.tripMaxRpm : (maxRpm || 0);
    const saved = await this.storage.saveTrip(
      recordsAtStart,
      effectiveMaxRpm,
      tripId,
      false,
      0
    );
    if (this.records === recordsAtStart && (this.currentTripId === prevTripId || this.currentTripId === tripId)) {
      this.currentTripId = tripId;
      this.lastSavedTrip = saved;
      this._lastSavedRecordCount = targetCount;
      this.hasUnsavedTrip = false;
      this.lastSaveError = null;
    }
    return saved;
  }

  resetCadence() {
    this.lastFrameTime = 0;
    this.hzHistory = [];
    this._deltaPos = 0;
    this._deltaCount = 0;
    this._deltaSum = 0;
    this.currentHz = 0;
    this.currentMs = 0;
  }

  /**
   * Общий расчёт каденса опроса (Гц / мс) с фильтрацией длинных пауз (> 3 с),
   * возникающих при сворачивании приложения, переключении на сервисные вкладки или реконнекте.
   * Использует точное гармоническое среднее N * 1000 / sum(deltaMs) за O(1) без аллокаций и без завышения при джиттере.
   */
  _recordFrameTiming(now) {
    if (this.lastFrameTime > 0) {
      const deltaMs = now - this.lastFrameTime;
      if (deltaMs > 3000) {
        this.hzHistory = [];
        this._deltaPos = 0;
        this._deltaCount = 0;
        this._deltaSum = 0;
        this.currentMs = 0;
      } else {
        const clampedDelta = Math.max(1, deltaMs);
        this.currentMs = Math.round(clampedDelta);
        const cap = this._deltaWindow.length;
        if (this._deltaCount < cap) {
          this._deltaWindow[this._deltaPos] = clampedDelta;
          this._deltaSum += clampedDelta;
          this._deltaCount++;
        } else {
          this._deltaSum += clampedDelta - this._deltaWindow[this._deltaPos];
          this._deltaWindow[this._deltaPos] = clampedDelta;
        }
        this._deltaPos = (this._deltaPos + 1) % cap;
        const avgHz = (this._deltaCount * 1000) / Math.max(1, this._deltaSum);
        this.currentHz = Math.round(avgHz * 10) / 10;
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

  buildTuple(params, elapsedSec = 0, intervalMs = 0) {
    const f = params.flags || {};
    const mis = params.misfires || {};
    const c1 = mis.cyl1 || 0;
    const c2 = mis.cyl2 || 0;
    const c3 = mis.cyl3 || 0;
    const c4 = mis.cyl4 || 0;

    // Полный эталонный набор параметров OpenDiag Mobile и ReadLogs (66 каналов, порядок соответствует TripLogger.COLUMNS)
    return [
      elapsedSec,
      params.rpm || 0,
      params.speed || 0,
      params.throttle !== undefined ? params.throttle : 0,
      params.frlLoad !== undefined ? params.frlLoad : 0,
      params.calcLoad !== undefined ? params.calcLoad : 0,
      params.altitudeFactor !== undefined ? params.altitudeFactor : 1.0,
      params.maf || 0,
      params.cycleAir || 0,
      params.injTime || 0,
      params.dutyCycle || 0,
      params.fuelRate || 0,
      params.spark !== undefined ? params.spark : 0,
      params.sparkRetard !== undefined ? params.sparkRetard : 0,
      params.knockVolt !== undefined ? params.knockVolt : 0,
      params.temp !== undefined ? params.temp : 0,
      params.tempAtStart !== undefined ? params.tempAtStart : 0,
      params.intakeTemp !== undefined ? params.intakeTemp : 0,
      params.voltage || 0,
      params.idleTarget || 0,
      params.idleRpm || 0,
      params.iacSteps !== undefined ? params.iacSteps : 0,
      params.airTargetIdle !== undefined ? params.airTargetIdle : 0,
      params.idleAdapt !== undefined ? params.idleAdapt : 0,
      params.idleTorqueI !== undefined ? params.idleTorqueI : 0,
      params.idleTorquePD !== undefined ? params.idleTorquePD : 0,
      params.o2Volt !== undefined ? params.o2Volt : 0,
      params.o2Volt2 !== undefined ? params.o2Volt2 : 0,
      params.lambdaCorr !== undefined ? params.lambdaCorr : 1.0,
      params.targetLambda !== undefined ? params.targetLambda : 1.0,
      params.multAdapt !== undefined ? params.multAdapt : 1.0,
      params.addAdapt !== undefined ? params.addAdapt : 0,
      params.o2Period !== undefined ? params.o2Period : 0,
      params.o2_2_integralDelay !== undefined ? params.o2_2_integralDelay : 0,
      params.purgeRate !== undefined ? params.purgeRate : 0,
      params.roughRoad !== undefined ? params.roughRoad : 0,
      params.unbalanceRpm !== undefined ? params.unbalanceRpm : 0,
      params.damperAdapt !== undefined ? params.damperAdapt : 0,
      params.enginePower !== undefined ? params.enginePower : 0,
      params.engineTorque !== undefined ? params.engineTorque : 0,
      c1,
      c2,
      c3,
      c4,
      mis.total !== undefined ? mis.total : 0,
      mis.cylSum !== undefined ? mis.cylSum : (c1 + c2 + c3 + c4),
      params.timeSinceReset !== undefined ? params.timeSinceReset : 0,
      params.timeSinceResetHours !== undefined ? params.timeSinceResetHours : 0,
      params.dtcCount !== undefined ? params.dtcCount : 0,
      // Битовые флаги состояния ЭБУ (индексы 49..64)
      f.idle ? 1 : 0,
      f.fullLoad ? 1 : 0,
      f.knock ? 1 : 0,
      f.fuelCut ? 1 : 0,
      f.lambda ? 1 : 0,
      f.o2Ready ? 1 : 0,
      f.o2_2_loop ? 1 : 0,
      f.o2_2_ready ? 1 : 0,
      f.fuelPump ? 1 : 0,
      f.fan1 ? 1 : 0,
      f.fan2 ? 1 : 0,
      f.mil ? 1 : 0,
      f.acRequest ? 1 : 0,
      f.acAllowed ? 1 : 0,
      f.purgeActive ? 1 : 0,
      f.roughRoadFlag ? 1 : 0,
      intervalMs
    ];
  }

  /**
   * Добавление точки данных в лог (компактный кортеж из 66 чисел/флагов вместо объекта со строковыми ключами —
   * экономит >80% RAM на iOS и ускоряет контрольные точки IndexedDB в разы).
   * Опции { timestampMs, intervalMs, skipCadence, skipCheckpoint } используются при импорте фоновых кадров.
   */
  addPoint(params, options = null) {
    const now = performance.now();
    const skipCadence = Boolean(options && options.skipCadence);
    const skipCheckpoint = Boolean(options && options.skipCheckpoint);
    const hasCustomTs = Boolean(options && typeof options.timestampMs === 'number' && Number.isFinite(options.timestampMs));
    const hasCustomInterval = Boolean(options && typeof options.intervalMs === 'number' && Number.isFinite(options.intervalMs));

    if (!skipCadence) {
      this._recordFrameTiming(now);
    }

    if (this.isRecording) {
      if (this.records.length >= TripLogger.MAX_RECORDS) {
        if (!this._maxLimitNotified) {
          this._maxLimitNotified = true;
          if (typeof this.onMaxRecordsReached === 'function') {
            this.onMaxRecordsReached(TripLogger.MAX_RECORDS);
          }
        }
      } else {
        // Wall-clock время не замирает при глубоком сне вкладки iOS WebKit в фоне;
        // дополнительно защищаем монотонность от шага назад системных часов (NTP)
        const pointTs = hasCustomTs ? options.timestampMs : Date.now();
        let elapsedSec = Math.max(0, pointTs - (this.startWallTime || pointTs)) / 1000;
        if (this.records.length > 0) {
          const prevSec = Number(this.records[this.records.length - 1][0]);
          if (Number.isFinite(prevSec) && elapsedSec < prevSec) {
            elapsedSec = prevSec;
          }
        }
        const pointInterval = hasCustomInterval ? Math.max(0, Math.round(options.intervalMs)) : this.currentMs;
        if (params && typeof params.rpm === 'number' && Number.isFinite(params.rpm) && params.rpm > (this.tripMaxRpm || 0)) {
          this.tripMaxRpm = params.rpm;
        }

        const tuple = this.buildTuple(params, elapsedSec, pointInterval);
        this.records.push(tuple);

        if (this.records.length >= TripLogger.MAX_RECORDS && !this._maxLimitNotified) {
          this._maxLimitNotified = true;
          if (typeof this.onMaxRecordsReached === 'function') {
            this.onMaxRecordsReached(TripLogger.MAX_RECORDS);
          }
        }

        // Периодическая контрольная точка в IndexedDB каждые 90 секунд во время поездки
        if (!skipCheckpoint && this.records.length >= 10 && !this._checkpointBusy && (now - (this._lastCheckpointTime || 0) >= 90000)) {
          this._lastCheckpointTime = now;
          this._checkpointBusy = true;
          const cpToken = this._checkpointToken || 0;
          const maxRpm = Math.max(this.tripMaxRpm || 0, (window.M73App && window.M73App.peakRpm) || 0);
          this.saveCheckpoint(maxRpm).catch(() => {}).finally(() => {
            if ((this._checkpointToken || 0) === cpToken) {
              this._checkpointBusy = false;
            }
          });
        }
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
   * Генерация компактного файла .csv (стандарт OpenDiag Mobile / ReadLogs / Excel: разделитель ';', десятичная запятая ',').
   * Обратная совместимость как с новыми кортежами v56.4, так и со старыми объектными записями в IndexedDB.
   */
  async exportToCsv(recordsToExport = null, customFileName = null, customColumns = null, customFlagRange = null) {
    const data = recordsToExport || this.records;
    if (!data || data.length === 0) {
      this._notify("Нет записанных данных для сохранения!");
      return;
    }

    const isCompact = Array.isArray(data[0]);
    const headers = isCompact
      ? ((Array.isArray(customColumns) && customColumns.length === data[0].length)
        ? customColumns
        : TripLogger.COLUMNS.slice(0, data[0].length))
      : Object.keys(data[0]);
    const flagStart = (Array.isArray(customFlagRange) && customFlagRange.length === 2) ? customFlagRange[0] : TripLogger.FLAG_START;
    const flagEnd = (Array.isArray(customFlagRange) && customFlagRange.length === 2) ? customFlagRange[1] : TripLogger.FLAG_END;

    const escapeCsv = (val, isFlagCol = false) => {
      if (val === null || val === undefined) return '';
      if (isFlagCol) {
        return (val === 1 || val === true || val === 'Да') ? 'Да' : 'Нет';
      }
      // Если число с плавающей точкой — для русской локали Excel заменяем точку на запятую,
      // чтобы русский Excel на ПК не конвертировал значения вроде 22.3 в дату «22.мар»
      if (typeof val === 'number') {
        return Number.isFinite(val) ? String(val).replace('.', ',') : '';
      }
      let str = String(val);
      // Защита от CSV formula injection для строковых полей (числа уже обработаны выше)
      if (/^[=+\-@\t\r]/.test(str)) {
        str = `'${str}`;
      }
      if (str.includes(';') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    // Потоковая сборка Blob чанками по 2000 строк без одновременного удержания массива всех 45 000 строк в RAM
    const blobParts = ['\uFEFF', headers.map((h) => escapeCsv(h, false)).join(';')];
    const CHUNK_LINES = 2000;
    const colCount = headers.length;
    for (let offset = 0; offset < data.length; offset += CHUNK_LINES) {
      const end = Math.min(data.length, offset + CHUNK_LINES);
      const chunkLines = new Array(end - offset);
      if (isCompact) {
        for (let i = offset; i < end; i++) {
          const row = data[i];
          const cells = new Array(colCount);
          for (let c = 0; c < colCount; c++) {
            const isFlag = c >= flagStart && c <= flagEnd;
            cells[c] = escapeCsv(row[c], isFlag);
          }
          chunkLines[i - offset] = cells.join(';');
        }
      } else {
        for (let i = offset; i < end; i++) {
          const row = data[i];
          chunkLines[i - offset] = headers.map((h) => escapeCsv(row[h], false)).join(';');
        }
      }
      blobParts.push('\r\n' + chunkLines.join('\r\n'));
    }
    const blob = new Blob(blobParts, { type: 'text/csv;charset=utf-8;' });

    const now = new Date();
    const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
    let fileName = customFileName || `Приора_М73_Лог_${dateStr}.csv`;
    if (!fileName.toLowerCase().endsWith('.csv')) {
      fileName = fileName.replace(/\.[^/.]+$/, "") + ".csv";
    }

    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      const base64Data = await window.M73Native.blobToBase64(blob);
      await window.M73Native.saveAndShareFile(fileName, base64Data, 'text/csv');
      return;
    }

    const file = new File([blob], fileName, { type: 'text/csv' });
    let canShareFile = false;
    try {
      canShareFile = Boolean(navigator.canShare && navigator.canShare({ files: [file] }));
    } catch (e) {}

    if (canShareFile) {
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
    setTimeout(() => URL.revokeObjectURL(url), 60000);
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

      let settled = false;
      const script = document.createElement('script');
      script.src = 'xlsx.full.min.js';
      script.async = true;
      script.setAttribute('data-xlsx-loader', 'true');

      const finishErr = (msg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        script.remove();
        TripLogger._xlsxLoadPromise = null;
        reject(new Error(msg));
      };

      const timeoutId = setTimeout(() => {
        finishErr('Таймаут загрузки xlsx.full.min.js');
      }, 20000);

      script.onload = () => {
        if (settled) return;
        if (typeof XLSX !== 'undefined') {
          settled = true;
          clearTimeout(timeoutId);
          resolve();
        } else {
          // Удаляем возможно усечённый кэш vendor-скрипта, чтобы повторная попытка скачала свежий файл
          if (typeof caches !== 'undefined' && caches.open) {
            caches.open('m73-vendor-cache-v1').then(c => c.delete('./xlsx.full.min.js')).catch(() => {});
          }
          finishErr('Библиотека SheetJS не инициализировалась');
        }
      };
      script.onerror = () => {
        finishErr('Не удалось загрузить xlsx.full.min.js');
      };
      document.head.appendChild(script);
    });

    return TripLogger._xlsxLoadPromise;
  }

  /**
   * Генерация таблицы .xlsx (Microsoft Excel) и вызов меню «Поделиться»
   */
  async exportToXlsx(recordsToExport = null, customFileName = null, customColumns = null, customFlagRange = null) {
    const data = recordsToExport || this.records;
    if (!data || data.length === 0) {
      this._notify("Нет записанных данных для сохранения!");
      return;
    }

    if (data.length > 25000 && window.M73App && typeof window.M73App.showConfirm === 'function') {
      const ok = await window.M73App.showConfirm(
        `Поездка содержит ${data.length} точек. Формирование файла .xlsx на iPhone требует много оперативной памяти — для больших записей рекомендуем экспорт в CSV. Продолжить создание XLSX?`,
        { title: 'Большой файл Excel', confirmText: 'Создать XLSX' }
      );
      if (!ok) return;
    }

    if (typeof XLSX === "undefined") {
      try {
        await this.ensureXlsxLoaded();
      } catch (err) {
        this._notify("Ошибка: библиотека SheetJS не загружена (" + (err.message || err) + ")");
        return;
      }
    }

    let worksheet;
    if (Array.isArray(data[0])) {
      const headers = (Array.isArray(customColumns) && customColumns.length === data[0].length)
        ? customColumns
        : TripLogger.COLUMNS.slice(0, data[0].length);
      const flagStart = (Array.isArray(customFlagRange) && customFlagRange.length === 2) ? customFlagRange[0] : TripLogger.FLAG_START;
      const flagEnd = (Array.isArray(customFlagRange) && customFlagRange.length === 2) ? customFlagRange[1] : TripLogger.FLAG_END;
      const colCount = headers.length;
      const aoa = new Array(data.length + 1);
      aoa[0] = headers;
      for (let i = 0; i < data.length; i++) {
        const src = data[i];
        const row = new Array(colCount);
        for (let c = 0; c < colCount; c++) {
          if (c >= flagStart && c <= flagEnd) {
            row[c] = (src[c] === 1 || src[c] === true || src[c] === 'Да') ? 'Да' : 'Нет';
          } else {
            const v = src[c];
            row[c] = (typeof v === 'number' && !Number.isFinite(v)) ? '' : v;
          }
        }
        aoa[i + 1] = row;
      }
      worksheet = XLSX.utils.aoa_to_sheet(aoa);
    } else {
      const sanitized = data.map((row) => {
        const cleanRow = {};
        for (const k of Object.keys(row || {})) {
          const v = row[k];
          cleanRow[k] = (typeof v === 'number' && !Number.isFinite(v)) ? '' : v;
        }
        return cleanRow;
      });
      worksheet = XLSX.utils.json_to_sheet(sanitized);
    }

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

    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      const base64Data = window.M73Native.bytesToBase64(new Uint8Array(wbout));
      await window.M73Native.saveAndShareFile(fileName, base64Data, blob.type);
      return;
    }

    const file = new File([blob], fileName, { type: blob.type });
    let canShareXlsx = false;
    try {
      canShareXlsx = Boolean(navigator.canShare && navigator.canShare({ files: [file] }));
    } catch (e) {}

    if (canShareXlsx) {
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
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

TripLogger.MAX_RECORDS = 45000;
TripLogger.FLAG_START = 49;
TripLogger.FLAG_END = 64;
TripLogger.COLUMNS = [
  "Время (сек)",
  "Обороты двигателя (об/мин)",
  "Скорость автомобиля (км/ч)",
  "Угол открытия дроссельной заслонки (%)",
  "Параметр нагрузки (%)",
  "Расчётная нагрузка (%)",
  "Фактор высотной коррекции (-)",
  "Массовый расход воздуха (кг/ч)",
  "Цикловой расход воздуха (мг/такт)",
  "Длительность впрыска (мс)",
  "Загрузка форс (%)",
  "Расход топлива (л/ч)",
  "Угол опережения зажигания (°П.К.В)",
  "Величина отскока УОЗ при детонации (°П.К.В)",
  "Сигнал датчика детонации (В)",
  "Температура охлаждающей жидкости (°C)",
  "Температура ОЖ при пуске (°C)",
  "Температура впускного воздуха (°C)",
  "Напряжение питания (В)",
  "Желаемые обороты холостого хода (об/мин)",
  "Обороты холостого хода (об/мин)",
  "Позиция шагового двигателя (шаг)",
  "Желаемый расход воздуха на ХХ (кг/ч)",
  "Параметр адаптации регулировки ХХ (%)",
  "Момент для регулирования ХХ: I-часть (%)",
  "Момент для регулирования ХХ: PD-часть (%)",
  "Сигнал датчика кислорода до нейтрализатора (В)",
  "Сигнал датчика кислорода после нейтрализатора (В)",
  "Текущий коэффициент коррекции впрыска (FR) (-)",
  "Заданное значение лямбда (-)",
  "Мультипликативная составляющая коррекции (FRA) (-)",
  "Аддитивная составляющая коррекции (TRA) (%)",
  "Период сигнала ДК1 (с)",
  "Задержка ОС по второму датчику (с)",
  "Коэффициент продувки адсорбера (%)",
  "Сигнал датчика неровной дороги (g)",
  "Неравномерность вращения коленвала (об/с2)",
  "Адаптация зубьев венца демпфера (об/с2)",
  "Мощность по ДМРВ (л.с.)",
  "Момент по ДМРВ (Н/м)",
  "Пропуски цилиндр 1 (-)",
  "Пропуски цилиндр 2 (-)",
  "Пропуски цилиндр 3 (-)",
  "Пропуски цилиндр 4 (-)",
  "Суммарный счётчик пропусков (влияет на нейтрализатор)",
  "Сумма пропусков по цилиндрам",
  "Время с момента сброса контроллера (мин)",
  "Время с момента сброса контроллера (ч)",
  "Количество ошибок DTC (-)",
  "Флаг холостого хода",
  "Флаг полной нагрузки",
  "Контроль детонации активен",
  "Отсечка топливоподачи",
  "Обратная связь по ДК1",
  "Готовность датчика О2 до катализатора",
  "Обратная связь по ДК2",
  "Готовность датчика О2 после катализатора",
  "Реле бензонасоса",
  "Реле вентилятора 1",
  "Реле вентилятора 2",
  "Лампа Check Engine",
  "Запрос кондиционера",
  "Разрешение кондиционера",
  "Продувка адсорбера активирована",
  "Неровная дорога (блокировка)",
  "Интервал_опроса (мс)"
];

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

    const openPromise = new Promise((resolve, reject) => {
      let settled = false;
      let blockedTimer = null;
      const clearPending = () => {
        if (blockedTimer) {
          clearTimeout(blockedTimer);
          blockedTimer = null;
        }
        if (this._openPromise === openPromise) {
          this._openPromise = null;
        }
      };

      let req;
      try {
        req = indexedDB.open(this.dbName, this.version);
      } catch (syncErr) {
        settled = true;
        clearPending();
        reject(syncErr);
        return;
      }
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
        if (settled) {
          try { db.close(); } catch (err) {}
          return;
        }
        settled = true;
        clearPending();
        db.onclose = () => {
          if (this.db === db) this.db = null;
        };
        db.onversionchange = () => {
          try { db.close(); } catch (err) {}
          if (this.db === db) this.db = null;
        };
        this.db = db;
        resolve(db);
      };
      req.onerror = (e) => {
        if (settled) return;
        settled = true;
        clearPending();
        reject(e.target.error);
      };
      req.onblocked = () => {
        if (settled || blockedTimer) return;
        blockedTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          clearPending();
          reject(new Error('IndexedDB raw logs open blocked'));
        }, 6000);
      };
    });

    this._openPromise = openPromise;
    openPromise.catch(() => {
      if (this._openPromise === openPromise) {
        this._openPromise = null;
      }
    });
    return openPromise;
  }

  async _withDb(fn) {
    let db = await this._openDb();
    try {
      return await fn(db);
    } catch (err) {
      const name = (err && err.name) || '';
      const msg = (err && err.message) || '';
      if (
        name === 'InvalidStateError' ||
        name === 'UnknownError' ||
        /closing|closed|lost|terminated|connection/i.test(msg)
      ) {
        try { if (db && typeof db.close === 'function') db.close(); } catch (e) {}
        if (this.db === db) this.db = null;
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

      const writeTx = () => this._withDb((db) => new Promise((resolve, reject) => {
        const tx = db.transaction([this.storeName, this.metaStoreName], 'readwrite');
        tx.objectStore(this.storeName).put(sessionPayload);
        tx.objectStore(this.metaStoreName).put(meta);
        tx.oncomplete = () => resolve(meta);
        tx.onerror = (e) => reject((e && e.target && e.target.error) || tx.error || new Error('IndexedDB raw log write error'));
        tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB raw log tx aborted'));
      }));

      try {
        await writeTx();
      } catch (err) {
        const isQuota = Boolean(err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message || '')));
        if (!isQuota) throw err;
        await this._pruneOldLogs(1, sessionPayload.id);
        await writeTx();
      }

      try {
        await this._pruneOldLogs(maxCount, sessionPayload.id);
      } catch (e) {}
      return meta;
    };

    return this._enqueueWrite(task);
  }

  async _pruneOldLogs(maxCount = 5, keepId = null) {
    const list = await this.getAllMeta();
    const candidates = keepId !== null ? list.filter(i => i.id !== keepId) : list;
    const allowedOthers = keepId !== null ? Math.max(0, maxCount - 1) : maxCount;
    if (candidates.length > allowedOthers) {
      candidates.sort((a, b) => b.id - a.id);
      const toDelete = candidates.slice(allowedOthers);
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
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB raw logs readonly tx aborted'));
      tx.onerror = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB raw logs readonly tx error'));
      const req = tx.objectStore(this.metaStoreName).getAll();
      req.onsuccess = (e) => {
        try {
          const meta = (e.target && e.target.result) ? e.target.result.slice() : [];
          meta.sort((a, b) => b.id - a.id);
          resolve(meta);
        } catch (err) {
          reject(err);
        }
      };
      req.onerror = (e) => reject(e.target.error);
    }));
  }

  async getSession(id) {
    return this._withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readonly');
      tx.onabort = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB raw log getSession aborted'));
      tx.onerror = (e) => reject(tx.error || (e && e.target && e.target.error) || new Error('IndexedDB raw log getSession error'));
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
 * Кольцевой буфер O(1) на 45 000 записей без форматирования строк и DOM-операций в горячем цикле опроса.
 */
class RawCommandLogger {
  constructor(capacity = 45000) {
    this.capacity = capacity;
    this.storage = new RawLogStorage();
    this.appVersion = (typeof window !== 'undefined' && window.M73_APP_VERSION) ? window.M73_APP_VERSION : 'v57.6';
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
    this._lastSavedEntryCount = 0;
    this._lastAutoSaveAt = -Infinity;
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
    const customTs = (meta && typeof meta.ts === 'number' && Number.isFinite(meta.ts) && meta.ts > 0) ? meta.ts : null;
    const entry = {
      seq,
      ts: customTs !== null ? customTs : Date.now(),
      dt: customTs !== null ? 0 : dt,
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
      // Отрицательный ответ KWP2000 (7F <SID> <NRC>) короткий; длинные кадры 6101/6103 отсекаются за O(1)
      if (textMsg.length <= 40 && /7F/i.test(textMsg)) {
        const cleanRx = textMsg.replace(/\s+/g, '').toUpperCase();
        if (/(?:^|7F)[0-9A-F]{4}/.test(cleanRx) && (cleanRx.startsWith('7F') || /(?:^|[\s↵])7F\s*[0-9A-F]{2}\s*[0-9A-F]{2}/i.test(textMsg))) {
          this.stats.nak7f++;
        }
      }
    } else if (type === 'err') {
      this.stats.err++;
      if (meta && (meta.isTimeout || meta.timeout)) this.stats.timeout++;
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

  static formatDateTimeMs(ts) {
    const d = new Date(ts || Date.now());
    const dd = String(d.getDate()).padStart(2, '0');
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return `${dd}.${mo}.${yyyy} ${RawCommandLogger.formatTimeMs(d.getTime())}`;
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
      connectedAt: context.connectedAt || null,
      tripStartedAt: context.tripStartedAt || null,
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
    lines.push(`App Version:    ${snapshot.appVersion || ((typeof window !== 'undefined' && window.M73_APP_VERSION) || 'v57.6')}`);
    lines.push(`Session ID:     ${snapshot.id}`);
    lines.push(`Started At:     ${RawCommandLogger.formatDateTimeMs(snapshot.startedAt || snapshot.id)} (${new Date(snapshot.startedAt || snapshot.id).toISOString()})`);
    if (snapshot.connectedAt) {
      lines.push(`Connected At:   ${RawCommandLogger.formatDateTimeMs(snapshot.connectedAt)} (${new Date(snapshot.connectedAt).toISOString()})`);
    }
    if (snapshot.tripStartedAt) {
      lines.push(`Trip Started:   ${RawCommandLogger.formatDateTimeMs(snapshot.tripStartedAt)} (${new Date(snapshot.tripStartedAt).toISOString()})`);
    }
    lines.push(`Saved/Exported: ${RawCommandLogger.formatDateTimeMs(snapshot.exportedAt || Date.now())} (${new Date(snapshot.exportedAt || Date.now()).toISOString()})`);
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
    const nowWall = Date.now();
    const minIntervalMs = options.minIntervalMs || 0;
    const elapsedWall = nowWall - this._lastAutoSaveAt;
    if (!options.force && minIntervalMs > 0 && elapsedWall >= 0 && elapsedWall < minIntervalMs) {
      return null;
    }
    if (this._saveInFlight > 0 && !options.force) return null;

    this._saveInFlight++;
    const seqAtStart = this._seq;
    const sessionAtStart = this.sessionId;
    try {
      const requestedMax = options.maxEntries || this.capacity;
      // Не перезаписываем более полный уже сохранённый снимок сессии урезанным хвостом на pagehide
      if (options.strictMaxEntries && this._lastSavedEntryCount > 0 && requestedMax < this._lastSavedEntryCount) {
        return null;
      }
      const effectiveMax = options.strictMaxEntries
        ? Math.min(this.capacity, requestedMax)
        : Math.min(this.capacity, Math.max(requestedMax, this._lastSavedEntryCount || 0));
      const snapshot = this.buildSessionSnapshot(context, reason, effectiveMax);
      const savedMeta = await this.storage.saveSession(snapshot, 5);
      if (savedMeta && this.sessionId === sessionAtStart) {
        this._lastAutoSaveAt = nowWall;
        this._lastSavedSeq = Math.max(this._lastSavedSeq, seqAtStart);
        this._lastSavedEntryCount = Math.max(this._lastSavedEntryCount, snapshot.entries.length);
      }
      return savedMeta;
    } catch (e) {
      return null;
    } finally {
      if (this.sessionId === sessionAtStart) {
        this._saveInFlight = Math.max(0, this._saveInFlight - 1);
      }
    }
  }

  async shareOrDownloadText(content, fileName) {
    const blob = new Blob(['\uFEFF' + content], { type: 'text/plain;charset=utf-8;' });

    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      const base64Data = await window.M73Native.blobToBase64(blob);
      await window.M73Native.saveAndShareFile(fileName, base64Data, 'text/plain');
      return true;
    }

    const file = new File([blob], fileName, { type: 'text/plain' });
    let canShareText = false;
    try {
      canShareText = Boolean(navigator.canShare && navigator.canShare({ files: [file] }));
    } catch (e) {}

    if (canShareText) {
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
    setTimeout(() => URL.revokeObjectURL(url), 60000);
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
