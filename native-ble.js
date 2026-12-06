/**
 * Нативный мост Capacitor и транспорт BLE (`NativeElm327BLE`) для iOS (.ipa) и будущего Android (.apk).
 * В обычном браузерном режиме (PWA на GitHub Pages) модуль не перехватывает работу `Elm327BLE`.
 */
(function (global) {
  'use strict';

  const LAST_DEVICE_STORAGE_KEY = 'm73_last_ble_device';

  function getPlugin() {
    if (
      typeof global.Capacitor === 'object' &&
      global.Capacitor &&
      typeof global.Capacitor.isNativePlatform === 'function' &&
      global.Capacitor.isNativePlatform() &&
      global.Capacitor.Plugins &&
      global.Capacitor.Plugins.M73Ble
    ) {
      return global.Capacitor.Plugins.M73Ble;
    }
    return null;
  }

  const M73Native = {
    isNative() {
      return Boolean(getPlugin());
    },

    getPlatform() {
      if (!this.isNative()) return 'web';
      if (typeof global.Capacitor.getPlatform === 'function') {
        return global.Capacitor.getPlatform() || 'ios';
      }
      return 'ios';
    },

    getPlugin,

    async startScan(showAll = false) {
      const p = getPlugin();
      if (!p) throw new Error('Нативный BLE плагин недоступен');
      return p.startScan({ showAll: Boolean(showAll) });
    },

    async stopScan() {
      const p = getPlugin();
      if (!p) return;
      return p.stopScan().catch(() => {});
    },

    async connect(deviceId, timeoutMs = 12000) {
      const p = getPlugin();
      if (!p) throw new Error('Нативный BLE плагин недоступен');
      return p.connect({ deviceId, timeoutMs });
    },

    async disconnect() {
      const p = getPlugin();
      if (!p) return;
      return p.disconnect().catch(() => {});
    },

    async send(cmd, timeoutMs = 1200) {
      const p = getPlugin();
      if (!p) throw new Error('Нативный BLE плагин недоступен');
      return p.send({ cmd, timeoutMs });
    },

    supportsPollingStream() {
      const p = getPlugin();
      return Boolean(p && typeof p.startPollingStream === 'function' && typeof p.stopPollingStream === 'function');
    },

    async startPollingStream(config) {
      const p = getPlugin();
      if (!p || typeof p.startPollingStream !== 'function') return false;
      await p.startPollingStream(config || {});
      return true;
    },

    async stopPollingStream() {
      const p = getPlugin();
      if (!p || typeof p.stopPollingStream !== 'function') return;
      return p.stopPollingStream().catch(() => {});
    },

    async setKeepScreenOn(enabled) {
      const p = getPlugin();
      if (!p) return;
      return p.setKeepScreenOn({ enabled: Boolean(enabled) }).catch(() => {});
    },

    async setAudioKeepAlive(enabled) {
      const p = getPlugin();
      if (!p) return;
      return p.setAudioKeepAlive({ enabled: Boolean(enabled) }).catch(() => {});
    },

    async configureBackgroundPolling(config) {
      const p = getPlugin();
      if (!p) return;
      return p.configureBackgroundPolling(config || {}).catch(() => {});
    },

    async startBackgroundPolling() {
      const p = getPlugin();
      if (!p) return;
      return p.startBackgroundPolling().catch(() => {});
    },

    async stopBackgroundPolling() {
      const p = getPlugin();
      if (!p) return null;
      return p.stopBackgroundPolling();
    },

    async getPendingBackgroundLog() {
      const p = getPlugin();
      if (!p) return { hasPending: false };
      return p.getPendingBackgroundLog();
    },

    async clearPendingBackgroundLog(sessionFile = null) {
      const p = getPlugin();
      if (!p) return;
      return p.clearPendingBackgroundLog(sessionFile ? { sessionFile } : {}).catch(() => {});
    },

    async saveAndShareFile(fileName, base64Data, mimeType = 'application/octet-stream') {
      const p = getPlugin();
      if (!p) throw new Error('Нативный экспорт недоступен');
      return p.saveAndShareFile({ fileName, base64Data, mimeType });
    },

    async getAppInfo() {
      const p = getPlugin();
      if (!p) return null;
      return p.getAppInfo().catch(() => null);
    },

    addListener(eventName, fn) {
      const p = getPlugin();
      if (!p || typeof p.addListener !== 'function') return Promise.resolve(null);
      return p.addListener(eventName, fn);
    },

    getLastSavedDevice() {
      try {
        const raw = global.localStorage && global.localStorage.getItem(LAST_DEVICE_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.id === 'string' && parsed.id) return parsed;
      } catch (e) {}
      return null;
    },

    setLastSavedDevice(dev) {
      try {
        if (!global.localStorage || !dev || !dev.id) return;
        global.localStorage.setItem(LAST_DEVICE_STORAGE_KEY, JSON.stringify({
          id: String(dev.id),
          name: String(dev.name || 'ELM327 BLE')
        }));
      } catch (e) {}
    },

    bytesToBase64(uint8Array) {
      const chunkSize = 0x4000;
      let binary = '';
      for (let i = 0; i < uint8Array.length; i += chunkSize) {
        const slice = uint8Array.subarray(i, Math.min(i + chunkSize, uint8Array.length));
        binary += String.fromCharCode.apply(null, slice);
      }
      return btoa(binary);
    },

    async blobToBase64(blob) {
      if (blob && typeof blob.arrayBuffer === 'function') {
        const buf = await blob.arrayBuffer();
        return this.bytesToBase64(new Uint8Array(buf));
      }
      if (blob && typeof blob.textContent === 'string' && typeof TextEncoder !== 'undefined') {
        return this.bytesToBase64(new TextEncoder().encode(blob.textContent));
      }
      throw new Error('Невозможно прочитать содержимое файла для экспорта');
    }
  };

  /**
   * Нативная реализация транспорта ELM327 с тем же публичным контрактом, что у Elm327BLE.
   */
  class NativeElm327BLE {
    constructor() {
      this.isConnected = false;
      this.device = null;
      this.onLog = null;
      this.onDisconnect = null;
      this.onStreamFrame = null;
      this.onStreamError = null;
      this.consecutiveZeroRxTimeouts = 0;
      this._userCancelled = false;
      this._connGen = 0;
      this._listenersReady = false;
      this._ensurePluginListeners();
    }

    log(type, msg, meta = null) {
      if (this.onLog) this.onLog(type, msg, meta);
    }

    _ensurePluginListeners() {
      if (this._listenersReady || !M73Native.isNative()) return;
      this._listenersReady = true;

      M73Native.addListener('log', (ev) => {
        if (ev && ev.msg) {
          this.log(ev.type || 'info', ev.msg);
        }
      });

      M73Native.addListener('disconnected', (ev) => {
        const explicit = Boolean(ev && ev.explicit);
        this._connGen += 1;
        this.isConnected = false;
        this.consecutiveZeroRxTimeouts = 0;
        if (this.device && this.device.gatt) {
          this.device.gatt.connected = false;
        }
        if (!explicit && this.onDisconnect) {
          this.onDisconnect();
        }
      });

      M73Native.addListener('pollFrame', (ev) => {
        if (!ev || !this.isConnected) return;
        this.consecutiveZeroRxTimeouts = 0;
        const resp = typeof ev.response === 'string' ? ev.response : '';
        const rttMs = typeof ev.rttMs === 'number' ? ev.rttMs : undefined;
        if (this.onStreamFrame) {
          this.onStreamFrame(ev);
        }
        this.log('rx', resp || '<пустой ответ>', rttMs !== undefined ? { rttMs, stream: true } : { stream: true });
      });

      M73Native.addListener('pollError', (ev) => {
        if (!ev || !this.isConnected) return;
        const code = String(ev.code || '');
        const msg = String(ev.message || 'Ошибка потокового опроса');
        if (typeof ev.zeroRxTimeouts === 'number') {
          this.consecutiveZeroRxTimeouts = ev.zeroRxTimeouts;
        }
        const isTimeout = code.startsWith('TIMEOUT_');
        if (isTimeout) {
          this.log('err', msg, { isTimeout: true, stream: true });
        } else if (ev.rawResponse) {
          this.log('rx', ev.rawResponse, typeof ev.rttMs === 'number' ? { rttMs: ev.rttMs, stream: true } : { stream: true });
        } else {
          this.log('warn', msg, { stream: true });
        }
        if (this.onStreamError) {
          this.onStreamError(ev);
        }
      });
    }

    supportsPollingStream() {
      return M73Native.supportsPollingStream();
    }

    async startPollingStream(config) {
      if (!this.isConnected) return false;
      this._ensurePluginListeners();
      return M73Native.startPollingStream(config);
    }

    async stopPollingStream() {
      return M73Native.stopPollingStream();
    }

    async requestAndConnect() {
      this._ensurePluginListeners();
      this._userCancelled = false;

      if (!global.M73App || typeof global.M73App.pickNativeBleDevice !== 'function') {
        throw new Error('Диалог выбора нативного BLE-адаптера не инициализирован');
      }

      const selected = await global.M73App.pickNativeBleDevice(this);
      if (!selected || !selected.id) {
        const cancelErr = new Error('Поиск устройства отменен пользователем');
        cancelErr.isCancelled = true;
        throw cancelErr;
      }

      return this._connectById(selected.id, selected.name || 'ELM327 BLE', 12000);
    }

    async silentReconnect() {
      this._ensurePluginListeners();
      const target = (this.device && this.device.id)
        ? { id: this.device.id, name: this.device.name || 'OBD BLE' }
        : M73Native.getLastSavedDevice();

      if (!target || !target.id) {
        throw new Error('Адаптер ранее не выбирался, тихое подключение невозможно');
      }

      this._userCancelled = false;
      this.log('info', `Тихое переподключение к "${target.name}"...`);
      await this._connectById(target.id, target.name, 10000);
      return true;
    }

    async _connectById(deviceId, deviceName, timeoutMs) {
      const myGen = ++this._connGen;
      this.log('info', `Подключение к GATT серверу адаптера "${deviceName}"...`);
      const info = await M73Native.connect(deviceId, timeoutMs);
      if (this._userCancelled || myGen !== this._connGen) {
        if (this._userCancelled) {
          await M73Native.disconnect();
          const cancelErr = new Error('Подключение отменено пользователем');
          cancelErr.isCancelled = true;
          throw cancelErr;
        }
        throw new Error('Соединение разорвано во время подключения');
      }
      const finalId = (info && info.id) || deviceId;
      const finalName = (info && info.name) || deviceName || 'ELM327 BLE';
      this.device = {
        id: finalId,
        name: finalName,
        gatt: { connected: true }
      };
      this.isConnected = true;
      this.consecutiveZeroRxTimeouts = 0;
      M73Native.setLastSavedDevice({ id: finalId, name: finalName });
    }

    async send(command, timeoutMs = 1200) {
      if (!this.isConnected) {
        throw new Error('Адаптер не подключен');
      }
      const trimmed = String(command || '').trim();
      this.log('tx', trimmed, { timeoutMs, writeMode: 'native' });
      try {
        const res = await M73Native.send(trimmed, timeoutMs);
        const resp = (res && typeof res.response === 'string') ? res.response : '';
        const rttMs = (res && typeof res.rttMs === 'number') ? res.rttMs : undefined;
        this.consecutiveZeroRxTimeouts = (res && typeof res.zeroRxTimeouts === 'number') ? res.zeroRxTimeouts : 0;
        // RawCommandLogger лениво экранирует переносы строк при отображении/экспорте —
        // избегаем regex-замены на каждом 150-символьном кадре горячего пути
        this.log('rx', resp || '<пустой ответ>', rttMs !== undefined ? { rttMs } : null);
        return resp;
      } catch (err) {
        const msg = (err && (err.message || err.code)) ? String(err.message || err.code) : String(err);
        const errCode = (err && err.code) ? String(err.code) : '';
        if (msg === 'BG_HANDOFF' || msg.includes('BG_HANDOFF') || errCode === 'BG_HANDOFF') {
          const handoffErr = new Error('BG_HANDOFF');
          handoffErr.isBgHandoff = true;
          throw handoffErr;
        }
        const timeoutCodeMatch = errCode.match(/^TIMEOUT_(\d+)$/);
        if (timeoutCodeMatch || /Таймаут/i.test(msg)) {
          if (timeoutCodeMatch) {
            this.consecutiveZeroRxTimeouts = parseInt(timeoutCodeMatch[1], 10);
          } else {
            this.consecutiveZeroRxTimeouts += 1;
          }
          this.log('err', msg, { isTimeout: true });
        } else {
          this.log('err', msg);
        }
        throw err;
      }
    }

    async disconnect() {
      this._userCancelled = true;
      this._connGen += 1;
      this.isConnected = false;
      this.consecutiveZeroRxTimeouts = 0;
      if (this.device && this.device.gatt) {
        this.device.gatt.connected = false;
      }
      await M73Native.disconnect();
      this.log('info', 'Отключено от Bluetooth адаптера');
    }
  }

  global.M73Native = M73Native;
  global.NativeElm327BLE = NativeElm327BLE;
})(typeof window !== 'undefined' ? window : globalThis);
