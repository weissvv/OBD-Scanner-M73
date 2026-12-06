/**
 * Главный контроллер приложения «Диагностика М73» для Лада Приора
 * Полная русификация, строгая визуальная иерархия и эргономика интерфейса.
 */

const APP_VERSION = 'v57.6';
window.M73_APP_VERSION = APP_VERSION;

/**
 * Менеджер удержания экрана активным (Screen Wake Lock API / нативный isIdleTimerDisabled)
 * Предотвращает засыпание дисплея iPhone при установке в держатель на панели Приоры.
 */
class WakeLockManager {
  constructor() {
    this.wakeLock = null;
    this.isEnabled = false;
  }

  async request() {
    this.isEnabled = true;
    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      await window.M73Native.setKeepScreenOn(true);
      return;
    }
    if (!('wakeLock' in navigator)) return;
    try {
      if (this.wakeLock && !this.wakeLock.released) return;
      const lock = await navigator.wakeLock.request('screen');
      if (!this.isEnabled) {
        try { await lock.release(); } catch (e) {}
        return;
      }
      this.wakeLock = lock;
      this.wakeLock.addEventListener('release', () => {
        if (this.wakeLock === lock) this.wakeLock = null;
      });
    } catch (err) {
      // Игнорируем ограничения батареи или неактивного экрана
    }
  }

  async release() {
    this.isEnabled = false;
    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      await window.M73Native.setKeepScreenOn(false);
      return;
    }
    if (this.wakeLock) {
      try {
        await this.wakeLock.release();
      } catch (e) {}
      this.wakeLock = null;
    }
  }

  async reapplyIfNeeded() {
    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      if (this.isEnabled) await this.request();
      return;
    }
    if (this.isEnabled && (!this.wakeLock || this.wakeLock.released)) {
      await this.request();
    }
  }
}

/**
 * Фоновый хранитель активности WebKit на iOS (Silent Audio Loop + Ambient Audio Session)
 * Позволяет таймерам JS не засыпать при переключении на музыку или навигатор,
 * при этом НЕ заглушает и НЕ прерывает музыку пользователя (Яндекс Музыка, Apple Music, Spotify).
 */
class BackgroundKeeper {
  constructor() {
    this.audioElement = null;
    this.audioCtx = null;
    this.bufferSource = null;
    this.isActive = false;
    this._blobUrl = null;
  }

  _initAmbientAudioSession() {
    // Режим 'ambient' сообщает iOS WebKit: микшировать с другими приложениями, не глушить музыку
    if ('audioSession' in navigator) {
      try {
        navigator.audioSession.type = 'ambient';
      } catch (e) {}
    }
  }

  _createSilentAudioBlobUrl() {
    if (this._blobUrl) return this._blobUrl;
    // Генерируем валидный 2-секундный PCM WAV файл тишины (8 кГц, 8 бит моно = 16 КБ)
    const sampleRate = 8000;
    const durationSec = 2;
    const numSamples = sampleRate * durationSec;
    const buffer = new ArrayBuffer(44 + numSamples);
    const view = new DataView(buffer);

    // RIFF header
    view.setUint32(0, 0x52494646, false); // "RIFF"
    view.setUint32(4, 36 + numSamples, true);
    view.setUint32(8, 0x57415645, false); // "WAVE"

    // fmt subchunk
    view.setUint32(12, 0x666d7420, false); // "fmt "
    view.setUint32(16, 16, true);          // Subchunk1Size (16 for PCM)
    view.setUint16(20, 1, true);           // AudioFormat (1 = PCM)
    view.setUint16(22, 1, true);           // NumChannels (1 = mono)
    view.setUint32(24, sampleRate, true);  // SampleRate
    view.setUint32(28, sampleRate, true);  // ByteRate
    view.setUint16(32, 1, true);           // BlockAlign
    view.setUint16(34, 8, true);           // BitsPerSample (8 bit)

    // data subchunk
    view.setUint32(36, 0x64617461, false); // "data"
    view.setUint32(40, numSamples, true);

    // 8-bit PCM тишина — уровень 128 (0x80)
    const pcm = new Uint8Array(buffer, 44, numSamples);
    pcm.fill(128);

    const blob = new Blob([buffer], { type: 'audio/wav' });
    this._blobUrl = URL.createObjectURL(blob);
    return this._blobUrl;
  }

  start() {
    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      return;
    }
    if (this.isActive) return;
    this.isActive = true;
    this._initAmbientAudioSession();

    // 1. Web Audio API фоновый генератор тишины (нативно микшируется на iOS)
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) {
        if (!this.audioCtx) {
          this.audioCtx = new AudioContextClass();
        }
        if (this.audioCtx.state !== 'running') {
          this.audioCtx.resume().catch(() => {});
        }
        if (!this.bufferSource) {
          const silentBuffer = this.audioCtx.createBuffer(1, this.audioCtx.sampleRate * 2, this.audioCtx.sampleRate);
          this.bufferSource = this.audioCtx.createBufferSource();
          this.bufferSource.buffer = silentBuffer;
          this.bufferSource.loop = true;
          this.bufferSource.connect(this.audioCtx.destination);
          this.bufferSource.start();
        }
      }
    } catch (e) {}

    // 2. Фоновый HTML5 аудио-луп тишины для удержания процесса при скрытии вкладки
    try {
      if (!this.audioElement) {
        this.audioElement = new Audio();
        this.audioElement.src = this._createSilentAudioBlobUrl();
        this.audioElement.loop = true;
        this.audioElement.volume = 0.01;
        this.audioElement.setAttribute('playsinline', '');
        this.audioElement.setAttribute('webkit-playsinline', '');
      }
      this.audioElement.play().catch(() => {});
    } catch (e) {}
  }

  stop() {
    this.isActive = false;
    if (this.audioElement) {
      try {
        this.audioElement.pause();
      } catch (e) {}
    }
    if (this.bufferSource) {
      try {
        this.bufferSource.stop();
        this.bufferSource.disconnect();
      } catch (e) {}
      this.bufferSource = null;
    }
    if (this.audioCtx) {
      try {
        this.audioCtx.suspend().catch(() => {});
      } catch (e) {}
    }
  }

  resumeIfNeeded() {
    if (typeof window !== 'undefined' && window.M73Native && window.M73Native.isNative()) {
      return;
    }
    if (!this.isActive) return;
    this._initAmbientAudioSession();
    if (this.audioCtx && this.audioCtx.state !== 'running') {
      this.audioCtx.resume().catch(() => {});
    }
    if (this.audioElement && this.audioElement.paused) {
      this.audioElement.play().catch(() => {});
    }
  }
}

class M73Application {
  constructor() {
    this.isNativeApp = Boolean(window.M73Native && window.M73Native.isNative());
    if (this.isNativeApp && document.documentElement) {
      document.documentElement.classList.add('native-ios-app');
    }
    this.elm = (this.isNativeApp && window.NativeElm327BLE) ? new window.NativeElm327BLE() : new Elm327BLE();
    this.m73 = new ItelmaM73Protocol(this.elm);
    this.logger = new TripLogger();
    this.rawLogger = new RawCommandLogger(45000);
    this.rawLogger.appVersion = APP_VERSION;

    try {
      this._nativeBgAudioEnabled = localStorage.getItem('m73_native_bg_audio') !== 'false';
    } catch (e) {
      this._nativeBgAudioEnabled = true;
    }
    this._nativeResumePromise = null;
    this._nativeBgActive = false;
    this._nativeBgPendingResume = false;
    this._nativeSuffixSynced = false;
    this._nativeStreamWake = null;
    this._uiRafId = null;
    this._pendingDashData = null;
    this._pendingAdcData = null;
    this._nativePickerResolve = null;
    this._nativeScanShowAll = false;
    this._nativeScannedDevices = new Map();

    this.isPolling = false;
    this.currentTab = 'tab-dashboard';
    this.peakRpm = 0;

    // Состояние подключения и терминала
    this.connecting = false;
    this._cancellingConnect = false;
    this._disconnecting = false;
    this._resettingEcu = false;
    this._connectSeq = 0;
    this._hadConnectedSession = false;
    this.pollPromise = null;
    this.TERM_LIMIT = 300;
    this._lastManualTerminalAt = 0;
    this._terminalDirtySession = false;
    this._terminalNeedsFullReinit = false;
    this._deferredTerminalReinit = false;
    this._deferredTerminalRestore = false;
    this._lastTerminalHeaderCmd = null;
    this._stoppingLog = false;
    this._checkingSwUpdate = false;

    // Фоновая устойчивость, WakeLock и авто-реконнект
    this.wakeLockMgr = new WakeLockManager();
    this.bgKeeper = new BackgroundKeeper();
    this.userExplicitDisconnect = false;
    this.isReconnecting = false;
    this.shouldBeConnected = false;
    this.needsReconnectOnVisible = false;
    this._hiddenAt = 0;
    this._bgPauseWaitResolve = null;
    this._resumeBgRecoveryPending = false;
    this._needsAtSt10Restore = false;
    this._connectedAt = 0;

    // Состояние управления исполнительными механизмами и уставками (v56.1 Mutex)
    this.isActuatorBusy = false;
    this._cancelRegulatorRequested = false;
    this._forceRegulatorSend = false;
    this._regHoldFailCount = 0;
    this._confirmResolve = null;
    this._confirmMode = null;
    this._alertQueue = [];
    this._pendingReleases = new Set(); // ID регуляторов, которые надо вернуть ЭБУ, когда канал освободится
    this.activeRegulator = null; // { key: 'rxx'|'idleRpm'|'purge', idHex: '41'|'42'|'43', rawByte: 0 }
    this.regulatorValues = {
      idleRpm: 880, // об/мин (ID 42, шаг 20/40, диапазон 600..1800)
      rxx: 60,      // шагов (ID 41, шаг 5, диапазон 10..200)
      purge: 20     // % (ID 43, шаг 10, диапазон 0..100)
    };
    this.lastAutoSavedTrip = null;
    this._o2AdcWindow = [];
    this._o2OutSince = 0;
    this._o2_2OutSince = 0;
    this.isEuro2Mode = false;
    this._hasAdcFrame = false;

    this.initElements();
    this.bindEvents();
    if (window.DashboardWidgetManager) {
      this.widgetManager = new DashboardWidgetManager(this);
      this.widgetManager.init();
    }
  }

  initElements() {
    this.btnConnect = document.getElementById('btnConnect');
    this.btnConnectText = document.getElementById('btnConnectText');
    this.connIndicator = document.getElementById('connIndicator');
    this.connStateText = document.getElementById('connStateText');
    this.connAlertBanner = document.getElementById('connAlertBanner');
    this.hzValue = document.getElementById('hzValue');

    // Логгер
    this.btnToggleLog = document.getElementById('btnToggleLog');
    this.btnExportCsv = document.getElementById('btnExportCsv');
    this.btnExportXlsx = document.getElementById('btnExportXlsx');
    this.loggerStatusDot = document.getElementById('loggerStatusDot');
    this.loggerStatsText = document.getElementById('loggerStatsText');
    this.recBtnLabel = document.getElementById('recBtnLabel');
    this.chkAutoRecord = document.getElementById('chkAutoRecord');
    this.btnOpenHistory = document.getElementById('btnOpenHistory');
    this.historyCount = document.getElementById('historyCount');
    this.tripSavedAlert = document.getElementById('tripSavedAlert');
    this.tripSavedIcon = document.getElementById('tripSavedIcon');
    this.tripSavedTitle = document.getElementById('tripSavedTitle');
    this.tripSavedDetails = document.getElementById('tripSavedDetails');
    this.btnRetrySaveTrip = document.getElementById('btnRetrySaveTrip');
    this.btnQuickExport = document.getElementById('btnQuickExport');
    this.btnQuickExportXlsx = document.getElementById('btnQuickExportXlsx');
    this.historyModal = document.getElementById('historyModal');
    this.historyList = document.getElementById('historyList');
    this.btnCloseHistory = document.getElementById('btnCloseHistory');
    this.btnClearHistory = document.getElementById('btnClearHistory');

    // Главные приборы
    this.heroCardRpm = document.getElementById('heroCardRpm');
    this.valRpm = document.getElementById('valRpm');
    this.barRpm = document.getElementById('barRpm');
    this.valPeakRpm = document.getElementById('valPeakRpm');
    this.valSpeed = document.getElementById('valSpeed');
    this.valGearAux = document.getElementById('valGearAux');
    this.valThrottleSub = document.getElementById('valThrottleSub');

    // Сетка метрик
    this.valTemp = document.getElementById('valTemp');
    this.barTemp = document.getElementById('barTemp');
    this.valThrottle = document.getElementById('valThrottle');
    this.valMaf = document.getElementById('valMaf');
    this.valCycleAir = document.getElementById('valCycleAir');
    this.valSpark = document.getElementById('valSpark');
    this.valRetard = document.getElementById('valRetard');
    this.cardSpark = document.getElementById('cardSpark');
    this.valInjTime = document.getElementById('valInjTime');
    this.valDuty = document.getElementById('valDuty');
    this.valFuelRate = document.getElementById('valFuelRate');
    this.valIac = document.getElementById('valIac');
    this.valVoltage = document.getElementById('valVoltage');
    this.valMultAdapt = document.getElementById('valMultAdapt');
    this.valAddAdapt = document.getElementById('valAddAdapt');
    this.valIntakeTemp = document.getElementById('valIntakeTemp');
    this.valRoughRoad = document.getElementById('valRoughRoad');

    // Флаги
    this.flagIdle = document.getElementById('flagIdle');
    this.flagLambda = document.getElementById('flagLambda');
    this.flagKnock = document.getElementById('flagKnock');
    this.flagFuelCut = document.getElementById('flagFuelCut');

    // Новые метрики ReadLogs / OpenDiag v32
    this.valFrlLoad = document.getElementById('valFrlLoad');
    this.valCalcLoad = document.getElementById('valCalcLoad');
    this.valO2Volt = document.getElementById('valO2Volt');
    this.valO2Volt2 = document.getElementById('valO2Volt2');
    this.valLambdaCorr = document.getElementById('valLambdaCorr');
    this.valTargetLambda = document.getElementById('valTargetLambda');
    this.valPurgeRate = document.getElementById('valPurgeRate');
    this.valAltitude = document.getElementById('valAltitude');

    this.flagPump = document.getElementById('flagPump');
    this.flagFan1 = document.getElementById('flagFan1');
    this.flagFan2 = document.getElementById('flagFan2');
    this.flagMil = document.getElementById('flagMil');
    this.flagO2Ready = document.getElementById('flagO2Ready');
    this.flagAc = document.getElementById('flagAc');
    this.flagFullLoad = document.getElementById('flagFullLoad');
    this.flagPurgeActive = document.getElementById('flagPurgeActive');
    this.flagRoughRoad = document.getElementById('flagRoughRoad');
    this.flagO2Loop2 = document.getElementById('flagO2Loop2');

    // Ошибки DTC
    this.dtcList = document.getElementById('dtcList');
    this.btnReadDtc = document.getElementById('btnReadDtc');
    this.btnClearDtc = document.getElementById('btnClearDtc');

    // АЦП и здоровье датчиков
    this.adcMaf = document.getElementById('adcMaf');
    this.adcThrottle = document.getElementById('adcThrottle');
    this.adcTemp = document.getElementById('adcTemp');
    this.adcAirTemp = document.getElementById('adcAirTemp');
    this.adcRoughRoad = document.getElementById('adcRoughRoad');
    this.adcO2 = document.getElementById('adcO2');
    this.adcO2_2 = document.getElementById('adcO2_2');
    this.adcVolt = document.getElementById('adcVolt');
    this.adcO2Resist1 = document.getElementById('adcO2Resist1');
    this.adcO2Resist2 = document.getElementById('adcO2Resist2');
    this.adcValvePurge = document.getElementById('adcValvePurge');

    this.barAdcMaf = document.getElementById('barAdcMaf');
    this.barAdcThrottle = document.getElementById('barAdcThrottle');
    this.barAdcTemp = document.getElementById('barAdcTemp');
    this.barAdcAirTemp = document.getElementById('barAdcAirTemp');
    this.barAdcRoughRoad = document.getElementById('barAdcRoughRoad');
    this.barAdcO2 = document.getElementById('barAdcO2');
    this.barAdcO2_2 = document.getElementById('barAdcO2_2');
    this.barAdcVolt = document.getElementById('barAdcVolt');
    this.barAdcO2Resist1 = document.getElementById('barAdcO2Resist1');
    this.barAdcO2Resist2 = document.getElementById('barAdcO2Resist2');
    this.barAdcValvePurge = document.getElementById('barAdcValvePurge');

    this.healthAdcMaf = document.getElementById('healthAdcMaf');
    this.healthAdcThrottle = document.getElementById('healthAdcThrottle');
    this.healthAdcTemp = document.getElementById('healthAdcTemp');
    this.healthAdcAirTemp = document.getElementById('healthAdcAirTemp');
    this.healthAdcRoughRoad = document.getElementById('healthAdcRoughRoad');
    this.healthAdcO2 = document.getElementById('healthAdcO2');
    this.healthAdcO2_2 = document.getElementById('healthAdcO2_2');
    this.healthAdcVolt = document.getElementById('healthAdcVolt');
    this.healthAdcO2Resist1 = document.getElementById('healthAdcO2Resist1');
    this.healthAdcO2Resist2 = document.getElementById('healthAdcO2Resist2');
    this.healthAdcValvePurge = document.getElementById('healthAdcValvePurge');

    this.descAdcMaf = document.getElementById('descAdcMaf');
    this.descAdcThrottle = document.getElementById('descAdcThrottle');
    this.descAdcTemp = document.getElementById('descAdcTemp');
    this.descAdcAirTemp = document.getElementById('descAdcAirTemp');
    this.descAdcRoughRoad = document.getElementById('descAdcRoughRoad');
    this.descAdcO2 = document.getElementById('descAdcO2');
    this.descAdcO2_2 = document.getElementById('descAdcO2_2');
    this.descAdcVolt = document.getElementById('descAdcVolt');
    this.descAdcO2Resist1 = document.getElementById('descAdcO2Resist1');
    this.descAdcO2Resist2 = document.getElementById('descAdcO2Resist2');
    this.descAdcValvePurge = document.getElementById('descAdcValvePurge');

    this.chkEuro2Mode = document.getElementById('chkEuro2Mode');
    this.rowAdcO2_2 = document.getElementById('rowAdcO2_2');
    this.rowAdcO2Resist2 = document.getElementById('rowAdcO2Resist2');

    this.adcSummaryOrb = document.getElementById('adcSummaryOrb');
    this.adcSummaryText = document.getElementById('adcSummaryText');
    this.adcCountOk = document.getElementById('adcCountOk');
    this.adcCountWarn = document.getElementById('adcCountWarn');
    this.adcCountDanger = document.getElementById('adcCountDanger');

    this.modalAdcReference = document.getElementById('modalAdcReference');
    this.btnOpenAdcRefModal = document.getElementById('btnOpenAdcRefModal');
    this.btnCloseAdcRef = document.getElementById('btnCloseAdcRef');

    this.misCyl1 = document.getElementById('misCyl1');
    this.misCyl2 = document.getElementById('misCyl2');
    this.misCyl3 = document.getElementById('misCyl3');
    this.misCyl4 = document.getElementById('misCyl4');
    this.misCycle = document.getElementById('misCycle');

    // Элементы нижнего дока, тоста и модала неблокирующего подтверждения
    this.confirmModal = document.getElementById('modalConfirmDialog');
    this.confirmDialogTitle = document.getElementById('confirmDialogTitle');
    this.confirmDialogMessage = document.getElementById('confirmDialogMessage');
    this.confirmDialogMono = document.getElementById('confirmDialogMono');
    this.btnCloseConfirmDialog = document.getElementById('btnCloseConfirmDialog');
    this.btnConfirmCancel = document.getElementById('btnConfirmCancel');
    this.btnConfirmOk = document.getElementById('btnConfirmOk');
    this.appToast = document.getElementById('appToast');
    this.dockGlider = document.getElementById('dockGlider');
    this.dockDtcBadge = document.getElementById('dockDtcBadge');
    this.dockPeekHandle = document.getElementById('dockPeekHandle');

    // Терминал и архив сырых логов (Flight Recorder)
    this.terminalLog = document.getElementById('terminalLog');
    this.terminalInput = document.getElementById('terminalInput');
    this.terminalStatsText = document.getElementById('terminalStatsText');
    this.rawLogHistoryCount = document.getElementById('rawLogHistoryCount');
    this.rawLogHistoryModal = document.getElementById('rawLogHistoryModal');
    this.rawLogHistoryList = document.getElementById('rawLogHistoryList');
    this.btnCloseRawLogHistory = document.getElementById('btnCloseRawLogHistory');
    this.btnClearRawLogHistory = document.getElementById('btnClearRawLogHistory');

    // Нативное окно выбора BLE и тумблер фонового аудио-режима
    this.nativeBgAudioRow = document.getElementById('nativeBgAudioRow');
    this.chkNativeBgAudio = document.getElementById('chkNativeBgAudio');
    this.bleDeviceModal = document.getElementById('bleDeviceModal');
    this.bleScanStatus = document.getElementById('bleScanStatus');
    this.bleScanSpinner = document.getElementById('bleScanSpinner');
    this.bleDeviceList = document.getElementById('bleDeviceList');
    this.chkBleShowAll = document.getElementById('chkBleShowAll');
    this.btnCloseBleModal = document.getElementById('btnCloseBleModal');
    this.btnCancelBleScan = document.getElementById('btnCancelBleScan');
    this.btnRescanBle = document.getElementById('btnRescanBle');

    if (this.nativeBgAudioRow) {
      this.nativeBgAudioRow.style.display = this.isNativeApp ? 'flex' : 'none';
    }
    if (this.chkNativeBgAudio) {
      this.chkNativeBgAudio.checked = this._nativeBgAudioEnabled;
    }

    if (this.valPeakRpm && this.peakRpm > 0) {
      this._updateText(this.valPeakRpm, `Пик: ${this.peakRpm}`);
    }
  }

  _setConnectionStatus(text, level = 'normal') {
    if (this.connStateText) {
      this.connStateText.textContent = text;
    }
    if (!this.connAlertBanner) return;
    if (level === 'warn' || level === 'info' || level === 'danger') {
      this.connAlertBanner.textContent = text;
      this.connAlertBanner.className = `conn-alert-banner level-${level}`;
      this.connAlertBanner.style.display = 'flex';
    } else {
      this.connAlertBanner.style.display = 'none';
      this.connAlertBanner.textContent = '';
    }
  }

  bindEvents() {
    this.btnConnect.addEventListener('click', () => this.toggleConnection());

    const badge = document.getElementById('appVersionBadge');
    if (badge) {
      badge.style.cursor = 'pointer';
      badge.title = 'Нажмите для проверки обновлений';
      badge.addEventListener('click', async () => {
        if (this.isNativeApp && window.M73Native) {
          const info = (await window.M73Native.getAppInfo()) || {};
          const ver = info.version || APP_VERSION;
          const build = info.build || '1';
          const bundleId = info.bundleId || 'io.github.weissvv.prioradiagm73';
          const audioMode = this._nativeBgAudioEnabled ? 'включена (CoreBluetooth + тихое аудио)' : 'только CoreBluetooth (без аудио)';
          this.showAlert(
            `Нативное приложение iOS (Capacitor)\n` +
            `Версия сборки: v${ver} (build ${build})\n` +
            `Фоновая запись: ${audioMode}\n\n` +
            `Обновления .ipa и продление 7-дневной подписи выполняются через SideStore по source.json.`,
            {
              title: `Диагностика М73 — ${APP_VERSION}`,
              monoText: `Bundle ID: ${bundleId}`
            }
          );
          return;
        }
        if (this._checkingSwUpdate) return;
        this._checkingSwUpdate = true;
        let swReg = null;
        try {
          if ('serviceWorker' in navigator && !(window.M73Native && window.M73Native.isNative())) {
            swReg = await navigator.serviceWorker.getRegistration();
            if (swReg) {
              await swReg.update();
              if (!swReg.waiting && swReg.installing) {
                const installing = swReg.installing;
                await new Promise((resolve) => {
                  const timer = setTimeout(resolve, 4000);
                  const onState = () => {
                    if (installing.state === 'installed' || installing.state === 'redundant') {
                      clearTimeout(timer);
                      installing.removeEventListener('statechange', onState);
                      resolve();
                    }
                  };
                  installing.addEventListener('statechange', onState);
                });
              }
              if (swReg.waiting) {
                this._swUpdateReady = true;
              }
            }
          }
        } catch (e) {} finally {
          this._checkingSwUpdate = false;
        }

        const canReloadNow = () => Boolean(
          !this.elm.isConnected &&
          !this.connecting &&
          !this.isReconnecting &&
          !this.needsReconnectOnVisible &&
          !this._disconnecting &&
          (!this.logger || (!this.logger.isRecording && !this.logger.hasUnsavedTrip))
        );

        if (this._swUpdateReady && canReloadNow()) {
          if (await this.showConfirm("Доступна обновлённая версия приложения. Перезагрузить страницу сейчас?", {
            title: "Доступно обновление",
            confirmText: "Перезагрузить"
          })) {
            if (!canReloadNow()) {
              this.showAlert("Обновление отложено: завершите активную сессию или сохраните поездку.", { title: "Обновление отложено" });
              return;
            }
            this._swUpdateReady = false;
            this._reloadingForSwUpdate = true;
            if (swReg && swReg.waiting) {
              swReg.waiting.postMessage({ type: 'SKIP_WAITING' });
              setTimeout(() => window.location.reload(), 1500);
            } else {
              window.location.reload();
            }
            return;
          }
        }
        let swStatus = 'Не поддерживается';
        if ('serviceWorker' in navigator && !(window.M73Native && window.M73Native.isNative())) {
          swStatus = navigator.serviceWorker.controller
            ? 'Активен (оффлайн готов)'
            : 'Не активен (обновите страницу с интернетом)';
        }
        const updatePendingNote = (this._swUpdateReady && !canReloadNow())
          ? "Доступно обновление приложения: отключитесь от ЭБУ (и сохраните поездку, если есть несохранённая) и нажмите на бейдж версии ещё раз.\n\n"
          : "";
        this.showAlert(
          `${updatePendingNote}Service Worker: ${swStatus}\n\n` +
          `Обновления ${APP_VERSION}:\n` +
          "1) Фоновая пауза опроса K-Line (Bluefy): при сворачивании на музыку или навигатор отправка 21011/21031/3E встаёт на чистую паузу без ложных таймаутов и баннера «ЭБУ не отвечает», а при возврате после паузы ≥ 3.5 с при необходимости мгновенно переоткрывает сессию K-Line через быстрый AT FI\n" +
          "2) Точная синхронизация логов: в шапку сырого лога (.txt) добавлены миллисекундные метки подключения (Connected At) и старта записи поездки (Trip Started) для сопоставления 1-в-1 с CSV даже после переполнения кольцевого буфера\n" +
          "3) Протокол и BLE: порядок AT SP 5 -> AT IIA -> AT SH, таймауты GATT (9 с) и порта (8 с), AT ST 40/FF на сервисных операциях, обработка 7F xx 78, проверка живой скорости 21 01 и экономичный backoff при выключенном зажигании\n" +
          "4) Логи и PWA: чанковое хранилище поездок в IndexedDB v3 (O(1) без фризов), защита несохранённой поездки в ОЗУ и безопасное обновление SW без Version Skew",
          { title: `Диагностика М73 — ${APP_VERSION}` }
        );
      });
    }

    // Интеллектуальное автоскрытие нижнего дока при отсутствии взаимодействия и скролле вниз
    this.initDockAutoHide();

    // Режим скорости опроса K-Line: Постоянный Турбо + Конвейер
    const cadencePill = document.querySelector('.cadence-pill');
    if (cadencePill) {
      cadencePill.title = `Частота опроса K-Line: Турбо + Конвейер ${APP_VERSION}`;

      cadencePill.addEventListener('click', () => {
        const suffixInfo = this.m73 && this.m73.singleFrameSuffixSupported === true
          ? "Включен (21011 / 21031, закрытие кадра 0 мс)"
          : (this.m73 && this.m73.singleFrameSuffixSupported === false ? "Отключен адаптером (стандартный 2101)" : "Определяется...");
        this.showAlert(
          `Режим опроса: Турбо + Конвейер (Релиз ${APP_VERSION})\n\n` +
          `• Адаптивный тайминг: AT AT 2\n` +
          `• Таймаут шины: AT ST 10 (~64 мс, на сервисных операциях временно AT ST 40)\n` +
          `• Турбо-суффикс кадра: ${suffixInfo}\n` +
          `• Конвейер (Request Pipelining): Активен (BLE-запрос параллельно с рендером CPU)\n` +
          `• Главная панель (21011, 79 байт): до 4.1–4.5 Гц (~225–245 мс)\n` +
          `• Вкладка АЦП (21031 + синхронизация 2101 раз в ~3 с): ~5.0–5.3 Гц`,
          { title: "Режим опроса K-Line" }
        );
      });
    }

    
    document.querySelectorAll('.dock-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const targetTab = btn.getAttribute('data-tab');
        this.switchTab(targetTab);
      });
    });

    this.elm.onLog = (type, msg, meta) => this.appendTerminal(type, msg, meta);
    this.elm.onDisconnect = () => this.handleUnexpectedDisconnect();

    // Событие возврата нативного приложения из фона + выбор BLE и настройка аудио-режима
    if (this.isNativeApp && window.M73Native) {
      window.M73Native.addListener('scanResult', (dev) => this._handleNativeScanResult(dev));
      window.M73Native.addListener('appBackground', () => {
        if (this._shouldArmNativeBg()) {
          this._nativeBgActive = true;
          this._nativeBgPendingResume = true;
          if (!this._hiddenAt) this._hiddenAt = Date.now();
          this._wakeNativeStream();
        } else if (this.logger && this.logger.isRecording) {
          this._nativeBgPendingResume = true;
        }
      });
      window.M73Native.addListener('appForeground', () => this._triggerNativeForegroundResume());
      if (this.chkNativeBgAudio) {
        this.chkNativeBgAudio.addEventListener('change', (e) => {
          this._nativeBgAudioEnabled = Boolean(e.target.checked);
          try {
            localStorage.setItem('m73_native_bg_audio', String(this._nativeBgAudioEnabled));
          } catch (err) {}
          if (this.elm.isConnected && !this._disconnecting) {
            window.M73Native.setAudioKeepAlive(this._nativeBgAudioEnabled);
            this._syncNativeBgConfig();
          }
        });
      }
      if (this.btnCloseBleModal) {
        this.btnCloseBleModal.addEventListener('click', () => this._closeNativeBlePicker(null));
      }
      if (this.btnCancelBleScan) {
        this.btnCancelBleScan.addEventListener('click', () => this._closeNativeBlePicker(null));
      }
      if (this.bleDeviceModal) {
        this.bleDeviceModal.addEventListener('click', (e) => {
          if (e.target === this.bleDeviceModal) this._closeNativeBlePicker(null);
        });
      }
      if (this.chkBleShowAll) {
        this.chkBleShowAll.addEventListener('change', () => this._restartNativeScan());
      }
      if (this.btnRescanBle) {
        this.btnRescanBle.addEventListener('click', () => this._restartNativeScan());
      }
      if (this.bleDeviceList) {
        this.bleDeviceList.addEventListener('click', (e) => {
          const row = e.target.closest('button[data-ble-id]');
          if (!row) return;
          const id = row.getAttribute('data-ble-id');
          const name = row.getAttribute('data-ble-name') || 'ELM327 BLE';
          this._closeNativeBlePicker({ id, name });
        });
      }
      setTimeout(() => {
        this._checkPendingNativeBackgroundLogs().catch((err) => {
          this._logSys('err', `BG_RECOVERY_ERROR: ${(err && err.message) || err}`);
        });
      }, 700);
    }

    // Защита связи при сворачивании и переключении приложений (музыка, навигатор)
    document.addEventListener('visibilitychange', () => {
      Promise.resolve(this.handleVisibilityChange()).catch((err) => {
        this._logSys('err', `VISIBILITY_ERR: ${(err && err.message) || err}`);
      });
    });
    window.addEventListener('focus', () => {
      Promise.resolve(this.handleWindowFocus()).catch((err) => {
        this._logSys('err', `FOCUS_ERR: ${(err && err.message) || err}`);
      });
    });
    window.addEventListener('pagehide', () => {
      this._logSys('sys', `PAGEHIDE conn=${this.elm.isConnected ? 1 : 0} rec=${this.logger && this.logger.isRecording ? 1 : 0} reg=${this.activeRegulator ? this.activeRegulator.key : 'none'}`);
      if (this.activeRegulator) {
        this.releaseRegulator(this.activeRegulator.key);
      } else if (this.isActuatorBusy) {
        this._cancelRegulatorRequested = true;
        if (this.m73) this.m73._abortActuatorTest = true;
      }
      if (this.logger && this.logger.isRecording) {
        this.logger.saveCheckpoint(this.peakRpm || 0).catch(() => {});
      }
      const pagehideMax = Math.max(3000, (this.rawLogger && this.rawLogger._lastSavedEntryCount) || 0);
      this._saveRawLogSnapshot('pagehide', { maxEntries: pagehideMax, strictMaxEntries: true });
    });

    // Перехват непойманных JS-ошибок на iPhone (где недоступны DevTools) в сырой диагностический лог
    window.addEventListener('error', (ev) => {
      const loc = ev && ev.filename ? `${ev.filename.split('/').pop()}:${ev.lineno || 0}:${ev.colno || 0}` : 'unknown';
      this._logSys('err', `JS_ERROR ${loc} — ${(ev && ev.message) || 'Unknown error'}`);
      this._saveRawLogSnapshot('js_error', { minIntervalMs: 15000 });
    });
    window.addEventListener('unhandledrejection', (ev) => {
      const reason = ev && ev.reason;
      const msg = (reason && reason.message) ? reason.message : String(reason || 'Unhandled promise rejection');
      this._logSys('err', `UNHANDLED_REJECTION — ${msg}`);
      this._saveRawLogSnapshot('js_rejection', { minIntervalMs: 15000 });
    });

    if (this.terminalInput) {
      this.terminalInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.sendManualCommand();
        }
      });
    }

    this.logger.onStatsUpdate = (stats) => {
      this._updateText(this.hzValue, stats.hz.toFixed(1));
      if (this.logger.isRecording) {
        if (this.currentTab === 'tab-dashboard') {
          this._updateText(this.loggerStatsText, `Идёт запись • ${stats.count} точек (${stats.hz} Гц)`);
        } else {
          this._updateText(this.loggerStatsText, `Запись на паузе (откройте «Панель») • ${stats.count} точек`);
        }
      }
    };

    this.logger.onMaxRecordsReached = async (limit) => {
      this._logSys('warn', `TRIP_MAX_RECORDS reached=${limit}`);
      const saved = await this.stopLogging();
      this.showAlert(
        `Достигнут предел безопасного буфера записи (${limit} точек). ` +
        (saved
          ? `Поездка автоматически сохранена в память (${saved.pointCount} точек).`
          : 'Сохранение в память завершилось ошибкой — данные сохранены в ОЗУ, скачайте CSV на панели.'),
        { title: 'Запись завершена' }
      );
    };

    this.logger.onSaveError = (errMsg, count) => {
      this._logSys('err', `TRIP_SAVE_ERROR count=${count} err=${errMsg}`);
      this.showTripUnsavedBanner(count, errMsg);
    };

    // Виброустойчивый tap-обработчик для кнопок управления регуляторами на iOS WebKit / Bluefy:
    // при заведённом двигателе микродвижение пальца (5–15 px) внутри scroll-контейнера часто
    // отменяет синтетический click; pointerdown/pointerup с допуском <= 18 px, проверкой scrollTop
    // и дедупликацией click гарантирует срабатывание «Штатно (ЭБУ)», «Установить» и «+/−» с первого тапа.
    let regTouchPress = null;
    const findRegBtn = (target) => (target && typeof target.closest === 'function')
      ? target.closest('button[data-reg-release], button[data-reg-apply], button[data-reg-adjust]')
      : null;

    const dispatchRegBtn = (btn) => {
      if (!btn || btn.disabled) return;
      if (typeof btn.getAttribute === 'function') {
        const adj = btn.getAttribute('data-reg-adjust');
        if (adj) {
          this.adjustRegulator(adj, Number(btn.getAttribute('data-reg-delta')));
          return;
        }
        const apply = btn.getAttribute('data-reg-apply');
        if (apply) {
          this.applyRegulator(apply);
          return;
        }
        const rel = btn.getAttribute('data-reg-release');
        if (rel) {
          this.releaseRegulator(rel);
        }
      }
    };

    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
      const btn = findRegBtn(e.target);
      if (!btn || btn.disabled) {
        regTouchPress = null;
        return;
      }
      const scrollEl = document.querySelector('.app-scroll-view');
      regTouchPress = {
        btn,
        pointerId: e.pointerId,
        x: e.clientX || 0,
        y: e.clientY || 0,
        scrollTop: scrollEl ? (scrollEl.scrollTop || 0) : 0,
        at: performance.now()
      };
    }, { passive: true });

    document.addEventListener('pointerup', (e) => {
      if (!regTouchPress || e.pointerId !== regTouchPress.pointerId) return;
      const press = regTouchPress;
      regTouchPress = null;
      const scrollEl = document.querySelector('.app-scroll-view');
      const scrollDelta = scrollEl ? Math.abs((scrollEl.scrollTop || 0) - press.scrollTop) : 0;
      const dist = Math.hypot((e.clientX || 0) - press.x, (e.clientY || 0) - press.y);
      const elapsed = performance.now() - press.at;
      if (press.btn.isConnected && dist <= 18 && scrollDelta <= 8 && elapsed < 800 && findRegBtn(e.target) === press.btn) {
        press.btn._lastTouchTapAt = performance.now();
        dispatchRegBtn(press.btn);
      }
    }, { passive: true });

    document.addEventListener('pointercancel', () => {
      regTouchPress = null;
    }, { passive: true });

    // Делегированные обработчики логгера, истории, тестов ИМ и терминала (без inline onclick)
    document.addEventListener('click', (e) => {
      if (e.target.closest('#btnToggleLog')) {
        this.toggleLogging();
      } else if (e.target.closest('#btnExportCsv')) {
        Promise.resolve(this.logger.exportToCsv()).catch((err) => {
          this.showAlert('Ошибка экспорта CSV: ' + ((err && err.message) || err), { title: 'Экспорт лога' });
        });
      } else if (e.target.closest('#btnExportXlsx')) {
        Promise.resolve(this.logger.exportToXlsx()).catch((err) => {
          this.showAlert('Ошибка экспорта XLSX: ' + ((err && err.message) || err), { title: 'Экспорт лога' });
        });
      } else if (e.target.closest('#btnRetrySaveTrip')) {
        this.retrySaveUnsavedTrip();
      } else if (e.target.closest('#btnOpenHistory')) {
        this.openHistoryModal();
      } else if (e.target.closest('#btnQuickExport')) {
        this._exportLastAutoSavedTrip('csv');
      } else if (e.target.closest('#btnQuickExportXlsx')) {
        this._exportLastAutoSavedTrip('xlsx');
      } else {
        const regBtn = findRegBtn(e.target);
        if (regBtn) {
          if (regBtn._lastTouchTapAt && (performance.now() - regBtn._lastTouchTapAt) < 550) {
            return;
          }
          dispatchRegBtn(regBtn);
          return;
        }
        const actBtn = e.target.closest('button[data-actuator-test]');
        if (actBtn) {
          this.testActuator(actBtn.getAttribute('data-actuator-test'), actBtn);
          return;
        }
        const appBtn = e.target.closest('button[data-app-action]');
        if (appBtn) {
          const action = appBtn.getAttribute('data-app-action');
          if (action === 'resetWithInit') this.resetWithInit();
          else if (action === 'exportRawLog') this.exportRawLog();
          else if (action === 'openRawLogHistory') this.openRawLogHistoryModal();
          else if (action === 'clearTerminal') this.clearTerminal();
          else if (action === 'sendManualCommand') this.sendManualCommand();
        }
      }
    });

    // Режим Евро-2 (исключение ДК2 и нагревателя ДК2 из оценки АЦП)
    try {
      this.isEuro2Mode = localStorage.getItem('m73_euro2_mode') === 'true';
    } catch (e) {
      this.isEuro2Mode = false;
    }
    if (this.chkEuro2Mode) {
      this.chkEuro2Mode.checked = this.isEuro2Mode;
    }
    this._applyEuro2ModeUI();

    // Автозапись и история поездок
    if (this.chkAutoRecord) {
      let savedAutoRec = null;
      try {
        savedAutoRec = localStorage.getItem('m73_autorecord');
      } catch (e) {}
      this.chkAutoRecord.checked = savedAutoRec !== 'false' && savedAutoRec !== '0';
    }

    document.addEventListener('change', (e) => {
      const chkAuto = e.target.closest('#chkAutoRecord');
      if (chkAuto) {
        try {
          localStorage.setItem('m73_autorecord', String(chkAuto.checked));
        } catch (err) {}
        if (chkAuto.checked && this.elm.isConnected && !this.logger.isRecording && !this.logger.hasUnsavedTrip && !this._stoppingLog) {
          try {
            this.startLogging();
          } catch (err) {
            this._logSys('err', `AUTO_RECORD_START_ERROR: ${(err && err.message) || err}`);
            this.showAlert('Не удалось запустить автозапись поездки: ' + ((err && err.message) || err), { title: 'Логгер поездок' });
          }
        }
        return;
      }

      const chkEuro2 = e.target.closest('#chkEuro2Mode');
      if (chkEuro2) {
        this.isEuro2Mode = Boolean(chkEuro2.checked);
        try {
          localStorage.setItem('m73_euro2_mode', String(this.isEuro2Mode));
        } catch (err) {}
        this._applyEuro2ModeUI();
      }
    });

    if (this.btnCloseHistory) {
      this.btnCloseHistory.addEventListener('click', () => this.closeHistoryModal());
    }
    if (this.historyModal) {
      this.historyModal.addEventListener('click', (e) => {
        if (e.target === this.historyModal) this.closeHistoryModal();
      });
    }
    if (this.btnClearHistory) {
      this.btnClearHistory.addEventListener('click', async () => {
        if (await this.showConfirm("Удалить всю историю сохранённых поездок?", {
          title: "Очистка истории",
          confirmText: "Удалить всё",
          danger: true
        })) {
          try {
            // Сбрасываем курсор чанков ДО clearAll(), чтобы параллельный чекпоинт не записал хвост без чанков 0..N-1
            if (this.logger) {
              this.logger._lastSavedRecordCount = 0;
              this.logger.lastSavedTrip = null;
              if (typeof this.logger.bumpStorageEpoch === 'function') this.logger.bumpStorageEpoch();
            }
            await this.logger.storage.clearAll();
            await this.refreshHistory();
          } catch (err) {
            this.showAlert('Ошибка очистки истории: ' + ((err && err.message) || err), { title: 'История поездок' });
          }
        }
      });
    }
    if (this.historyList) {
      this.historyList.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-trip-action]');
        if (!btn) return;
        const id = Number(btn.getAttribute('data-trip-id'));
        if (!id) return;
        const action = btn.getAttribute('data-trip-action');
        if (action === 'csv') this.exportHistoryTrip(id, 'csv');
        else if (action === 'xlsx') this.exportHistoryTrip(id, 'xlsx');
        else if (action === 'delete') this.deleteHistoryTrip(id);
      });
    }

    // Справочник допусков АЦП
    if (this.btnOpenAdcRefModal) {
      this.btnOpenAdcRefModal.addEventListener('click', () => {
        if (this.modalAdcReference) {
          this.modalAdcReference.classList.add('open');
        }
      });
    }
    if (this.btnCloseAdcRef) {
      this.btnCloseAdcRef.addEventListener('click', () => {
        if (this.modalAdcReference) {
          this.modalAdcReference.classList.remove('open');
        }
      });
    }
    if (this.modalAdcReference) {
      this.modalAdcReference.addEventListener('click', (e) => {
        if (e.target === this.modalAdcReference) {
          this.modalAdcReference.classList.remove('open');
        }
      });
    }

    // Модал неблокирующих уведомлений и подтверждений для операций на K-Line
    if (this.btnCloseConfirmDialog) {
      this.btnCloseConfirmDialog.addEventListener('click', () => this._closeConfirm(false, { explicitCancel: false }));
    }
    if (this.btnConfirmCancel) {
      this.btnConfirmCancel.addEventListener('click', () => this._closeConfirm(false, { explicitCancel: true }));
    }
    if (this.btnConfirmOk) {
      this.btnConfirmOk.addEventListener('click', () => this._closeConfirm(true, { explicitCancel: false }));
    }
    if (this.confirmModal) {
      this.confirmModal.addEventListener('click', (e) => {
        if (e.target === this.confirmModal) this._closeConfirm(false, { explicitCancel: false });
      });
    }
    // Архив сырых диагностических логов ELM327 / K-Line
    if (this.btnCloseRawLogHistory) {
      this.btnCloseRawLogHistory.addEventListener('click', () => this.closeRawLogHistoryModal());
    }
    if (this.rawLogHistoryModal) {
      this.rawLogHistoryModal.addEventListener('click', (e) => {
        if (e.target === this.rawLogHistoryModal) this.closeRawLogHistoryModal();
      });
    }
    if (this.btnClearRawLogHistory) {
      this.btnClearRawLogHistory.addEventListener('click', async () => {
        if (await this.showConfirm("Удалить все сохранённые сырые логи терминала?", {
          title: "Очистка архива логов",
          confirmText: "Удалить всё",
          danger: true
        })) {
          try {
            await this.rawLogger.storage.clearAll();
            await this.refreshRawLogHistory();
          } catch (err) {
            this.showAlert('Ошибка очистки архива: ' + ((err && err.message) || err), { title: 'Архив логов' });
          }
        }
      });
    }
    if (this.rawLogHistoryList) {
      this.rawLogHistoryList.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-rawlog-action]');
        if (!btn) return;
        const id = Number(btn.getAttribute('data-rawlog-id'));
        if (!id) return;
        const action = btn.getAttribute('data-rawlog-action');
        if (action === 'export') this.exportSavedRawLog(id);
        else if (action === 'delete') this.deleteSavedRawLog(id);
      });
    }

    // Единое закрытие верхнего открытого модального окна по Escape
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.confirmModal && this.confirmModal.classList.contains('open')) {
        this._closeConfirm(false);
        return;
      }
      if (this.widgetManager && this.widgetManager.flagsModal && this.widgetManager.flagsModal.classList.contains('open')) {
        this.widgetManager.closeFlagsModal();
        return;
      }
      if (this.widgetManager && this.widgetManager.modalOsc && this.widgetManager.modalOsc.classList.contains('open')) {
        this.widgetManager.closeOscModal();
        return;
      }
      if (this.widgetManager && this.widgetManager.galleryModal && this.widgetManager.galleryModal.classList.contains('open')) {
        this.widgetManager.closeGallery();
        return;
      }
      if (this.modalAdcReference && this.modalAdcReference.classList.contains('open')) {
        this.modalAdcReference.classList.remove('open');
        return;
      }
      if (this.rawLogHistoryModal && this.rawLogHistoryModal.classList.contains('open')) {
        this.closeRawLogHistoryModal();
        return;
      }
      if (this.bleDeviceModal && this.bleDeviceModal.classList.contains('open')) {
        this._closeNativeBlePicker(null);
        return;
      }
      if (this.historyModal && this.historyModal.classList.contains('open')) {
        this.closeHistoryModal();
      }
    });

    this.refreshHistoryCount();
    this.refreshRawLogHistoryCount();
    this._logSys('sys', `APP_BOOT ${APP_VERSION} tab=${this.currentTab}`);

    this.btnReadDtc.addEventListener('click', () => this.readDtc());
    this.btnClearDtc.addEventListener('click', () => this.clearDtc());
  }

  /**
   * Неблокирующий диалог подтверждения (сохраняет активность цикла 3E и таймеров K-Line)
   */
  showConfirm(message, options = {}) {
    const returnDetail = Boolean(options && options.returnDetail);
    const makeResult = (confirmed, explicitCancel = false, busy = false) =>
      returnDetail ? { confirmed: Boolean(confirmed), explicitCancel: Boolean(explicitCancel), busy: Boolean(busy) } : Boolean(confirmed);

    if (!this.confirmModal) {
      const ok = confirm(message);
      return Promise.resolve(makeResult(ok, !ok, false));
    }
    if (this._confirmResolve) {
      if (this._confirmMode === 'alert' && !options.deferIfAlertOpen) {
        this._closeConfirm(false, { skipQueue: true });
      } else {
        return Promise.resolve(makeResult(false, false, true));
      }
    }

    if (document.activeElement && document.activeElement !== document.body && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }

    if (this.confirmDialogTitle) {
      this.confirmDialogTitle.textContent = options.title || 'Подтверждение';
    }
    if (this.confirmDialogMessage) {
      this.confirmDialogMessage.textContent = message;
    }
    if (this.confirmDialogMono) {
      this.confirmDialogMono.textContent = '';
      this.confirmDialogMono.hidden = true;
      this.confirmDialogMono.style.display = 'none';
    }
    if (this.btnConfirmCancel) {
      this.btnConfirmCancel.style.display = '';
      this.btnConfirmCancel.textContent = options.cancelText || 'Отмена';
    }
    if (this.btnConfirmOk) {
      const isDanger = Boolean(options.danger);
      this.btnConfirmOk.textContent = options.confirmText || 'Продолжить';
      this.btnConfirmOk.classList.toggle('btn-glass-danger', isDanger);
      this.btnConfirmOk.classList.toggle('btn-primary-glass', !isDanger);
    }

    this._confirmMode = 'confirm';
    this._confirmReturnDetail = returnDetail;
    this.confirmModal.classList.remove('is-alert-mode');
    this.confirmModal.classList.add('open');
    return new Promise((resolve) => {
      this._confirmResolve = resolve;
    });
  }

  /**
   * Неблокирующее уведомление (замена alert(), чтобы не останавливать опрос K-Line / 3E)
   */
  showAlert(message, options = {}) {
    if (!this.confirmModal) {
      alert(message);
      return Promise.resolve();
    }
    if (this._confirmResolve) {
      // Не теряем уведомление поверх открытого диалога подтверждения или другого уведомления — покажем по очереди
      return new Promise((resolve) => {
        this._alertQueue.push({ message, options, resolve });
      });
    }

    if (document.activeElement && document.activeElement !== document.body && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }

    if (this.confirmDialogTitle) {
      this.confirmDialogTitle.textContent = options.title || 'Уведомление';
    }
    if (this.confirmDialogMessage) {
      this.confirmDialogMessage.textContent = message;
    }
    if (this.confirmDialogMono) {
      if (options.monoText) {
        this.confirmDialogMono.textContent = options.monoText;
        this.confirmDialogMono.hidden = false;
        this.confirmDialogMono.style.display = '';
      } else {
        this.confirmDialogMono.textContent = '';
        this.confirmDialogMono.hidden = true;
        this.confirmDialogMono.style.display = 'none';
      }
    }
    if (this.btnConfirmCancel) {
      this.btnConfirmCancel.style.display = 'none';
    }
    if (this.btnConfirmOk) {
      const isDanger = Boolean(options.danger);
      this.btnConfirmOk.textContent = options.confirmText || 'Понятно';
      this.btnConfirmOk.classList.toggle('btn-glass-danger', isDanger);
      this.btnConfirmOk.classList.toggle('btn-primary-glass', !isDanger);
    }

    this._confirmMode = 'alert';
    this.confirmModal.classList.add('is-alert-mode');
    this.confirmModal.classList.add('open');
    return new Promise((resolve) => {
      this._confirmResolve = () => resolve();
    });
  }

  /**
   * Компактное всплывающее iOS-уведомление (не перекрывает экран и не требует нажатия ОК)
   */
  showToast(message, durationMs = 2500) {
    if (!message) return;
    if (!this.appToast) {
      this.showAlert(message);
      return;
    }
    this.appToast.textContent = String(message);
    this.appToast.classList.add('visible');
    if (this._toastTimer) {
      clearTimeout(this._toastTimer);
    }
    this._toastTimer = setTimeout(() => {
      if (this.appToast) {
        this.appToast.classList.remove('visible');
      }
      this._toastTimer = null;
    }, Math.max(800, Number(durationMs) || 2500));
  }

  _setDtcClearButtonMuted(muted) {
    if (this.btnClearDtc) {
      this.btnClearDtc.classList.toggle('btn-danger-muted', Boolean(muted));
    }
  }

  _renderDtcEmptyState(message) {
    if (!this.dtcList) return;
    this.dtcList.innerHTML = `
      <div class="empty-state-card">
        <svg class="empty-state-icon" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
          <path d="M9.5 12.2 11.3 14l3.5-4"/>
        </svg>
        <div class="empty-state-text"></div>
      </div>
    `;
    const textEl = this.dtcList.querySelector('.empty-state-text');
    if (textEl) textEl.textContent = message;
  }

  _closeConfirm(result, { skipQueue = false, explicitCancel = false } = {}) {
    if (this.confirmModal) {
      this.confirmModal.classList.remove('open');
    }
    const resolve = this._confirmResolve;
    const returnDetail = Boolean(this._confirmReturnDetail);
    this._confirmResolve = null;
    this._confirmMode = null;
    this._confirmReturnDetail = false;
    if (resolve) {
      resolve(returnDetail
        ? { confirmed: Boolean(result), explicitCancel: Boolean(explicitCancel), busy: false }
        : Boolean(result));
    }
    if (!skipQueue && !this._confirmResolve && this._alertQueue && this._alertQueue.length > 0) {
      const next = this._alertQueue.shift();
      this.showAlert(next.message, next.options).then(() => next.resolve());
    }
  }

  _closeConfirmIfPending() {
    if (this._confirmResolve && this._confirmMode === 'confirm') {
      this._closeConfirm(false, { explicitCancel: false });
    }
  }

  _clearActiveRegulatorLocal() {
    this._cancelRegulatorRequested = true;
    this._forceRegulatorSend = false;
    this._regHoldFailCount = 0;
    if (this._pendingReleases) this._pendingReleases.clear();
    if (this.activeRegulator) {
      this._updateRegulatorUI(this.activeRegulator.key, false);
      this.activeRegulator = null;
    }
  }

  _isEcuChannelReady() {
    return Boolean(
      this.elm &&
      this.elm.isConnected &&
      this.m73 &&
      this.m73.isInitialized &&
      !this.connecting &&
      !this.isReconnecting &&
      !this._disconnecting
    );
  }

  async toggleConnection() {
    if (this._cancellingConnect || this._disconnecting) return;
    if (this.isReconnecting || this.needsReconnectOnVisible) {
      this._logSys('sys', 'RECONNECT_CANCELLED_BY_USER');
      this._cancellingConnect = true;
      this._connectSeq++;
      this.userExplicitDisconnect = true;
      this.shouldBeConnected = false;
      this.isReconnecting = false;
      this.needsReconnectOnVisible = false;
      this.btnConnect.disabled = true;
      this.elm.log('info', 'Восстановление связи отменено пользователем');
      try {
        if (this._nativeResumePromise) {
          try { await this._nativeResumePromise; } catch (e) {}
        } else if (this.isNativeApp && window.M73Native && this._nativeBgPendingResume) {
          try { await this._triggerNativeForegroundResume(); } catch (e) {}
        }
        await this.elm.disconnect();
      } catch (e) {} finally {
        this._cancellingConnect = false;
        await this.handleDisconnectedState();
        this.btnConnect.disabled = false;
      }
      return;
    }

    // Если поиск уже идёт — повторное нажатие служит кнопкой быстрой отмены!
    if (this.connecting) {
      if (this._cancellingConnect) return;
      this._cancellingConnect = true;
      this._connectSeq++;
      this.connecting = false;
      if (this.m73) this.m73.isInitialized = false;
      this.userExplicitDisconnect = true;
      this.shouldBeConnected = false;
      this.btnConnect.disabled = true;
      this.btnConnectText.textContent = "Подключить";
      if (this.widgetManager) this.widgetManager.stopOscLoop();
      if (!this.logger.isRecording) this.bgKeeper.stop();
      this.btnConnect.classList.remove('connected');
      this.connIndicator.className = 'status-pulse';
      this._setConnectionStatus("Не подключено", 'normal');
      this.elm.log('info', 'Поиск отменён пользователем');
      try {
        await this.elm.disconnect();
      } catch (e) {} finally {
        this._cancellingConnect = false;
        this.btnConnect.disabled = false;
      }
      return;
    }

    if (this.elm.isConnected) {
      // Осознанное отключение пользователем: перед разрывом BLE дожидаемся завершения активного теста и возвращаем регуляторы ЭБУ
      this._logSys('sys', `DISCONNECT_EXPLICIT tab=${this.currentTab} busy=${this.isActuatorBusy ? 1 : 0} reg=${this.activeRegulator ? this.activeRegulator.key : 'none'}`);
      this._disconnecting = true;
      this.btnConnect.disabled = true;
      this._connectSeq++;
      this.userExplicitDisconnect = true;
      this.shouldBeConnected = false;
      try {
        if (this.isActuatorBusy) {
          this._cancelRegulatorRequested = true;
          if (this.m73) this.m73._abortActuatorTest = true;
          const waitUntil = Date.now() + 2500;
          while (this.isActuatorBusy && Date.now() < waitUntil) {
            await this.delay(50);
          }
          if (this.m73) this.m73._abortActuatorTest = false;
        }
        await this.stopPolling();
        const releaseIds = new Set(this._pendingReleases || []);
        if (this.activeRegulator && this.activeRegulator.idHex) {
          releaseIds.add(this.activeRegulator.idHex);
        }
        if (this._pendingReleases) this._pendingReleases.clear();
        for (const id of releaseIds) {
          try { await this.m73.releaseActuatorControl(id); } catch (e) {}
        }
        if (this.m73.isInitialized) {
          try { await this.m73.stopSession(); } catch (e) {}
        }
        await this.elm.disconnect();
        await this.handleDisconnectedState();
      } catch (err) {
        this._logSys('err', `DISCONNECT_ERR: ${(err && err.message) || err}`);
        await this.handleDisconnectedState().catch(() => {});
      } finally {
        if (this.m73) this.m73._abortActuatorTest = false;
        this._disconnecting = false;
        this.btnConnect.disabled = false;
      }
      return;
    }

    // Если предыдущая успешная сессия уже завершена и сохранена в архиве — начинаем новый чистый сырой лог
    if (this._hadConnectedSession && this.rawLogger && this.rawLogger.count > 0) {
      this._hadConnectedSession = false;
      this._connectedAt = 0;
      this.rawLogger.clear();
      if (this.currentTab === 'tab-terminal') this.renderTerminal();
    }

    const seq = ++this._connectSeq;
    this.userExplicitDisconnect = false;
    this.connecting = true;
    this._logSys('sys', `CONNECT_START seq=${seq} tab=${this.currentTab}`);

    // Активируем фоновый хранитель сразу по жесту клика пользователя (требование iOS WebKit)
    this.bgKeeper.start();

    // Оставляем кнопку активной с текстом "Отмена", чтобы пользователь мог прервать поиск в любой момент
    this.btnConnect.disabled = false;
    this.btnConnectText.textContent = "Отмена";

    try {
      await this.elm.requestAndConnect();

      if (seq !== this._connectSeq || !this.connecting || this.userExplicitDisconnect) {
        if (seq === this._connectSeq) {
          try { await this.elm.disconnect(); } catch (e) {}
        }
        return;
      }

      this.btnConnectText.textContent = "Связь...";
      await this.m73.initEcu();

      if (seq !== this._connectSeq || !this.connecting || this.userExplicitDisconnect || !this.elm.isConnected) {
        if (this.m73 && !this.shouldBeConnected) this.m73.isInitialized = false;
        if (seq === this._connectSeq) {
          if (!this.logger.isRecording) this.bgKeeper.stop();
          try { await this.elm.disconnect(); } catch (e) {}
        }
        return;
      }

      this.connecting = false;
      this.shouldBeConnected = true;
      this._hadConnectedSession = true;
      if (!this._connectedAt) this._connectedAt = Date.now();
      this._logSys('sys', `CONNECT_OK device=${(this.elm.device && this.elm.device.name) || 'unknown'} suffix=${String(this.m73.singleFrameSuffixSupported)} tab=${this.currentTab}`);
      this.btnConnect.classList.add('connected');
      this.btnConnectText.textContent = "Отключить";
      this.connIndicator.className = 'status-pulse connected';
      this._setConnectionStatus("Подключено к ЭБУ", 'normal');
      if (this.btnToggleLog) this.btnToggleLog.disabled = false;
      if (!(this.logger && this.logger.hasUnsavedTrip && this.logger.records.length > 0)) {
        this.peakRpm = 0;
        this._updateText(this.valPeakRpm, "Пик: 0");
      }
      this._hasAdcFrame = false;
      this._nativeSuffixSynced = false;
      this._resetAdcRowsPending();
      this._applyEuro2ModeUI();
      if (this.dtcList && this.dtcList.querySelector('.empty-state-card')) {
        this._renderDtcEmptyState('Нажмите «Считать ошибки» для опроса памяти ЭБУ');
      }

      // Скрываем прошлый баннер о сохранённой поездке (кроме предупреждения о несохранённой поездке в ОЗУ)
      if (this.tripSavedAlert && !this.logger.hasUnsavedTrip) this.tripSavedAlert.style.display = 'none';

      // Активируем удержание экрана включенным на приборной панели
      await this.wakeLockMgr.request();

      if (this.isNativeApp && window.M73Native) {
        // Предварительно активируем AVAudioSession в foreground (iOS не позволяет запускать аудиосессию лениво из фона)
        await window.M73Native.setAudioKeepAlive(this._nativeBgAudioEnabled);
        this._syncNativeBgConfig();
      }

      if (seq !== this._connectSeq || !this.elm.isConnected || this.userExplicitDisconnect || this._disconnecting) {
        return;
      }
      this.startContinuousPolling();

      // Автозапись при подключении (если тумблер включен и нет несохранённой поездки в ОЗУ)
      if (this.chkAutoRecord && this.chkAutoRecord.checked && !this.logger.isRecording) {
        if (this.logger.hasUnsavedTrip && this.logger.records.length > 0) {
          this._logSys('warn', `AUTOREC_SKIPPED_UNSAVED count=${this.logger.records.length}`);
          this.showTripUnsavedBanner(this.logger.records.length, this.logger.lastSaveError);
          this.showAlert(
            `Предыдущая поездка (${this.logger.records.length} точек) не сохранилась в память и остаётся в ОЗУ.\n\nАвтозапись приостановлена, чтобы не стереть данные. Нажмите «Повторить» или «CSV» на карточке логгера.`,
            { title: "Несохранённая поездка" }
          );
        } else {
          this.startLogging();
        }
      }
    } catch (err) {
      if (seq !== this._connectSeq) {
        return;
      }
      // Проверяем, была ли это намеренная отмена или закрытие окна пользователем
      const isCancelled = this.userExplicitDisconnect ||
                          err.isCancelled ||
                          err.name === 'NotFoundError' ||
                          err.name === 'AbortError' ||
                          (err.message && /user\s*cancel|отмен|dismiss|chooser|not\s*chosen/i.test(err.message));

      this.elm.log('info', isCancelled ? 'Подключение отменено пользователем' : 'Ошибка подключения: ' + (err.message || err));
      if (!isCancelled) {
        this._logSys('err', `CONNECT_FAIL ${(err && err.message) || err}`);
      }

      // Если Bluetooth уже открыт, а ЭБУ не ответил — закрываем канал
      try { await this.elm.disconnect(); } catch (e) {}
      await this.handleDisconnectedState();

      if (!isCancelled) {
        this.showAlert(err && err.message ? err.message : "Не удалось найти Bluetooth адаптер", { title: "Ошибка подключения" });
      }
    } finally {
      if (seq !== this._connectSeq) {
        return;
      }
      this.connecting = false;
      this.btnConnect.disabled = false;
      if (!this.elm.isConnected && !this.needsReconnectOnVisible && !this.isReconnecting) {
        this.btnConnectText.textContent = "Подключить";
        if (this.widgetManager) this.widgetManager.stopOscLoop();
        this.btnConnect.classList.remove('connected');
        this.connIndicator.className = 'status-pulse';
        this._setConnectionStatus("Не подключено", 'normal');
      }
    }
  }

  async handleUnexpectedDisconnect() {
    if (this._disconnecting || this._resettingEcu) {
      // Идёт штатное отключение или сброс ЭБУ (11 01) — не запускаем авто-реконнект
      return;
    }
    if (this.userExplicitDisconnect) {
      await this.handleDisconnectedState();
      return;
    }

    if (this.connecting) {
      // Первичное подключение ещё выполняется — очистку и уведомление обработает catch/finally в toggleConnection()
      this.elm.log('err', 'Обрыв BLE связи во время инициализации подключения');
      return;
    }

    if (this.isReconnecting) {
      // Во время активного silentReconnect отключение GATT ожидаемо (сброс стека перед переподключением)
      this.elm.log('warn', 'Разрыв BLE во время авто-реконнекта (обрабатывается циклом восстановления)');
      return;
    }

    if (!this.shouldBeConnected) {
      await this.handleDisconnectedState();
      return;
    }

    this.elm.log('err', 'Неожиданный разрыв BLE связи');
    this._logSys('sys', `DISCONNECT_GATT vis=${document.visibilityState} tab=${this.currentTab} reg=${this.activeRegulator ? this.activeRegulator.key : 'none'}`);
    // Безопасность: сразу прерываем активный тест ИМ, сбрасываем регулятор и незавершённое подтверждение,
    // чтобы после реконнекта тест/уставка не вклинились в initEcu() или новый опрос
    this._clearActiveRegulatorLocal();
    this._closeConfirmIfPending();
    this._resumeBgRecoveryPending = false;
    this._wakeBgPause();
    this._wakeNativeStream();
    if (this.m73) {
      this.m73._abortActuatorTest = true;
      this.m73.isInitialized = false;
      this.m73._regulatorBusActive = false;
      this.m73._busConfigDirty = false;
    }
    this._saveRawLogSnapshot('ble_disconnect', { minIntervalMs: 15000 });

    if (this.isNativeApp && window.M73Native) {
      if (this._nativeBgActive || document.visibilityState === 'hidden' || (this.logger && this.logger.isRecording)) {
        this._nativeBgPendingResume = true;
      }
      this._nativeBgActive = false;
      window.M73Native.configureBackgroundPolling({ armed: false });
    }
    if (document.visibilityState === 'hidden') {
      // Страница свёрнута: не сбрасываем поездку, взводим флаг для тихого восстановления при разворачивании
      this.needsReconnectOnVisible = true;
      if (this.btnToggleLog) this.btnToggleLog.disabled = true;
      this._setConnectionStatus("Связь приостановлена (в фоне)", 'warn');
      this.connIndicator.className = 'status-pulse reconnecting';
    } else {
      // Страница активна: пробуем тихо восстановить связь
      await this.performSilentReconnect();
    }
  }

  async handleVisibilityChange() {
    if (document.visibilityState === 'visible') {
      const hiddenMs = this._hiddenAt ? Math.max(0, Date.now() - this._hiddenAt) : 0;
      this._hiddenAt = 0;
      const wasNativeBg = Boolean(this.isNativeApp && (this._nativeBgActive || this._nativeBgPendingResume || this.shouldBeConnected));
      if (wasNativeBg) {
        await this._triggerNativeForegroundResume();
      }
      if (this.shouldBeConnected && hiddenMs >= 3500 && !wasNativeBg) {
        this._resumeBgRecoveryPending = true;
      }
      if (hiddenMs > 0 && this.logger && typeof this.logger.resetCadence === 'function') {
        this.logger.resetCadence();
      }
      this.bgKeeper.resumeIfNeeded();
      const bleLostNow = !this.elm.isConnected || (this.elm.device && this.elm.device.gatt && !this.elm.device.gatt.connected);
      this._logSys('sys', `VISIBILITY visible hiddenMs=${hiddenMs} shouldBeConn=${this.shouldBeConnected ? 1 : 0} bleLost=${bleLostNow ? 1 : 0} needsReconn=${this.needsReconnectOnVisible ? 1 : 0}`);
      this._wakeBgPause();

      if (this.shouldBeConnected) {
        await this.wakeLockMgr.reapplyIfNeeded();
        if (!this.shouldBeConnected || this.userExplicitDisconnect || this._disconnecting) return;

        const bleLost = !this.elm.isConnected || (this.elm.device && this.elm.device.gatt && !this.elm.device.gatt.connected);
        if (bleLost || this.needsReconnectOnVisible) {
          this.needsReconnectOnVisible = false;
          await this.performSilentReconnect();
        } else {
          // Канал Bluetooth активен — возобновляем опрос только если шина не занята тестом или реконнектом
          if (!this.isPolling && !this.isActuatorBusy && !this.isReconnecting && !this.connecting) {
            this.elm.log('info', 'Возобновление опроса после возврата в приложение...');
            this.startContinuousPolling();
          }
        }
      }
    } else if (document.visibilityState === 'hidden') {
      if (!this._hiddenAt) this._hiddenAt = Date.now();
      this._logSys('sys', `VISIBILITY hidden conn=${this.elm.isConnected ? 1 : 0} poll=${this.isPolling ? 1 : 0} rec=${this.logger && this.logger.isRecording ? 1 : 0} reg=${this.activeRegulator ? this.activeRegulator.key : 'none'}`);
      if (this.isNativeApp && window.M73Native && this._shouldArmNativeBg()) {
        // В нативном iOS передаём удержание в BackgroundPoller: сначала передаём activeRegulatorId в Swift,
        // затем сразу очищаем локальный activeRegulator, чтобы при возврате из фона уставка никогда не захватилась повторно
        if (this.isActuatorBusy) {
          this._cancelRegulatorRequested = true;
          if (this.m73) this.m73._abortActuatorTest = true;
        }
        if (this.logger && this.logger.isRecording) {
          this.logger.saveCheckpoint(this.peakRpm || 0).catch(() => {});
        }
        this._saveRawLogSnapshot('background_hidden', { minIntervalMs: 15000 });
        this._nativeBgActive = true;
        this._nativeBgPendingResume = true;
        this._wakeNativeStream();
        this._syncNativeBgConfig();
        if (this.activeRegulator) {
          this._clearActiveRegulatorLocal();
        }
        window.M73Native.startBackgroundPolling();
        return;
      }
      // Безопасность: не оставляем ручное удержание оборотов/РХХ/КПА активным при сворачивании приложения
      if (this.activeRegulator) {
        this.elm.log('warn', 'Приложение свёрнуто — возвращаем управление регулятором ЭБУ');
        this.releaseRegulator(this.activeRegulator.key);
      } else if (this.isActuatorBusy) {
        this._cancelRegulatorRequested = true;
        if (this.m73) this.m73._abortActuatorTest = true;
      }
      // При сворачивании приложения на iOS мгновенно сохраняем контрольную точку записи в IndexedDB
      if (this.logger && this.logger.isRecording) {
        this.logger.saveCheckpoint(this.peakRpm || 0).catch(() => {});
      }
      this._saveRawLogSnapshot('background_hidden', { minIntervalMs: 15000 });
    }
  }

  async handleWindowFocus() {
    if (this._nativeResumePromise) {
      try { await this._nativeResumePromise; } catch (e) {}
    } else if (
      this.isNativeApp &&
      window.M73Native &&
      document.visibilityState === 'visible' &&
      (this._nativeBgActive || this._nativeBgPendingResume)
    ) {
      try { await this._triggerNativeForegroundResume(); } catch (e) {}
    }
    if (this.shouldBeConnected && !this.connecting && !this.userExplicitDisconnect) {
      const bleLost = !this.elm.isConnected || (this.elm.device && !this.elm.device.gatt?.connected);
      if ((bleLost || this.needsReconnectOnVisible) && !this.isReconnecting) {
        if (document.visibilityState !== 'visible') {
          // На iOS Bluefy window.focus может прийти раньше visibilitychange('visible') — ждём видимости без ложного RECONNECT_PAUSED_BG
          this.needsReconnectOnVisible = true;
          return;
        }
        this.needsReconnectOnVisible = false;
        await this.performSilentReconnect();
      }
    }
  }

  /**
   * Бесшовный тихий авто-реконнект к адаптеру и перезапуск сессии ЭБУ
   * Сохраняет текущую поездку и продолжающуюся запись логов в один файл без разделения!
   */
  async performSilentReconnect(maxRetries = 3) {
    if (this.isReconnecting) return;
    if (!this.elm.device) {
      await this.handleDisconnectedState();
      return;
    }
    if (this.userExplicitDisconnect) return;

    const reconnSeq = ++this._connectSeq;
    this.isReconnecting = true;
    this.needsReconnectOnVisible = false;
    this._nativeSuffixSynced = false;
    if (this.btnToggleLog) this.btnToggleLog.disabled = true;
    this._logSys('sys', `RECONNECT_START seq=${reconnSeq} maxRetries=${maxRetries} tab=${this.currentTab}`);
    this._clearActiveRegulatorLocal();
    this._closeConfirmIfPending();
    this._resumeBgRecoveryPending = false;
    this._needsAtSt10Restore = false;
    this._wakeBgPause();
    this._wakeNativeStream();
    this._cancelPendingUiRender();
    if (this.m73) {
      this.m73._abortActuatorTest = true;
      this.m73.isInitialized = false;
      this.m73._regulatorBusActive = false;
      this.m73._busConfigDirty = false;
    }
    this.btnConnect.classList.remove('connected');
    this.btnConnect.disabled = false;
    this.btnConnectText.textContent = "Отмена";
    this._setConnectionStatus("Восстановление связи...", 'warn');
    this.connIndicator.className = 'status-pulse reconnecting';
    this.elm.log('info', 'Автоматическое восстановление связи с адаптером...');

    // Дожидаемся завершения активного теста ИМ (finally), чтобы 30 <ID> 06 00 не вклинилось в initEcu()
    if (this.isActuatorBusy) {
      const waitBusyUntil = Date.now() + 2500;
      while (this.isActuatorBusy && Date.now() < waitBusyUntil) {
        await this.delay(50);
      }
      if (reconnSeq !== this._connectSeq || this.userExplicitDisconnect || !this.isReconnecting) return;
    }

    await this.stopPolling();
    if (reconnSeq !== this._connectSeq || this.userExplicitDisconnect || !this.isReconnecting) return;

    // Защита от гонки на iOS Bluefy: window.focus может прийти на 4-5 мс раньше visibilitychange('visible'),
    // поэтому даём короткое окно 60 мс перед тем, как признать приложение действительно свёрнутым
    if (document.visibilityState === 'hidden') {
      await this.delay(60);
      if (reconnSeq !== this._connectSeq || this.userExplicitDisconnect || !this.isReconnecting) return;
    }

    let success = false;
    let pausedByBg = false;
    let lastAttempt = 0;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (reconnSeq !== this._connectSeq || this.userExplicitDisconnect || !this.isReconnecting) return;
      if (document.visibilityState === 'hidden') {
        pausedByBg = true;
        break;
      }
      lastAttempt = attempt;
      try {
        this.elm.log('info', `Попытка авто-реконнекта (${attempt}/${maxRetries})...`);

        // 1. Тихое переподключение BLE к сохраненному адаптеру
        await this.elm.silentReconnect();
        if (reconnSeq !== this._connectSeq || this.userExplicitDisconnect || !this.isReconnecting) {
          if (reconnSeq === this._connectSeq) {
            try { await this.elm.disconnect(); } catch (e) {}
          }
          return;
        }
        if (document.visibilityState === 'hidden') {
          pausedByBg = true;
          break;
        }

        // 2. Инициализация протокола ЭБУ М73 (Fast Init K-Line)
        this._setConnectionStatus("Инициализация ЭБУ...", 'warn');
        await this.m73.initEcu();
        if (reconnSeq !== this._connectSeq || this.userExplicitDisconnect || !this.isReconnecting) {
          if (reconnSeq === this._connectSeq) {
            try { await this.elm.disconnect(); } catch (e) {}
          }
          return;
        }
        if (document.visibilityState === 'hidden') {
          pausedByBg = true;
          break;
        }

        success = true;
        break;
      } catch (err) {
        if (reconnSeq !== this._connectSeq || this.userExplicitDisconnect || !this.isReconnecting) return;
        if (document.visibilityState === 'hidden') {
          pausedByBg = true;
          break;
        }
        this.elm.log('err', `Сбой попытки ${attempt}: ${err.message || err}`);
        if (attempt < maxRetries) {
          await this.delay(600);
          if (reconnSeq !== this._connectSeq || this.userExplicitDisconnect || !this.isReconnecting) return;
          if (document.visibilityState === 'hidden') {
            pausedByBg = true;
            break;
          }
        }
      }
    }

    if (reconnSeq !== this._connectSeq || this.userExplicitDisconnect) {
      this.isReconnecting = false;
      return;
    }

    this.isReconnecting = false;

    if (pausedByBg) {
      // Приложение свернули в процессе авто-реконнекта: не сжигаем попытки и не прерываем поездку,
      // а ждём возврата на экран (handleVisibilityChange возобновит подключение со свежими 3 попытками)
      this.needsReconnectOnVisible = true;
      this._logSys('sys', `RECONNECT_PAUSED_BG attempt=${lastAttempt}/${maxRetries} tab=${this.currentTab}`);
      this.elm.log('info', 'Авто-переподключение приостановлено (приложение в фоне) — продолжится при возврате.');
      this.btnConnect.classList.remove('connected');
      this.btnConnect.disabled = false;
      this.btnConnectText.textContent = "Отмена";
      this._setConnectionStatus("Связь приостановлена (в фоне)", 'warn');
      this.connIndicator.className = 'status-pulse reconnecting';
      if (this.logger && this.logger.isRecording && this.logger.records.length >= 2) {
        this.logger.saveCheckpoint(this.peakRpm || 0).catch(() => {});
      }
      return;
    }

    if (success) {
      this._cancelRegulatorRequested = false;
      this.shouldBeConnected = true;
      this._hadConnectedSession = true;
      if (!this._connectedAt) this._connectedAt = Date.now();
      this._logSys('sys', `RECONNECT_OK device=${(this.elm.device && this.elm.device.name) || 'unknown'} suffix=${String(this.m73.singleFrameSuffixSupported)} tab=${this.currentTab}`);
      this.btnConnect.classList.add('connected');
      this.btnConnectText.textContent = "Отключить";
      this.connIndicator.className = 'status-pulse connected';
      this._setConnectionStatus("Подключено к ЭБУ", 'normal');
      if (this.btnToggleLog) this.btnToggleLog.disabled = false;
      this.elm.log('info', 'Связь с ЭБУ М73 успешно восстановлена! Логирование продолжается.');

      this.startContinuousPolling();
      await this.wakeLockMgr.request();
      if (this.isNativeApp && window.M73Native) {
        await window.M73Native.setAudioKeepAlive(this._nativeBgAudioEnabled);
        this._syncNativeBgConfig();
      }
    } else {
      this._logSys('err', 'RECONNECT_FAIL all retries exhausted');
      this.elm.log('err', 'Не удалось восстановить связь автоматически. Пожалуйста, нажмите "Подключить".');
      this.shouldBeConnected = false;
      this.btnConnect.disabled = true;
      try {
        try { await this.elm.disconnect(); } catch (e) {}
        await this.handleDisconnectedState();
      } finally {
        this.btnConnect.disabled = false;
      }
    }
  }

  async handleDisconnectedState() {
    const disconnectSeq = this._connectSeq;
    this._logSys('sys', `DISCONNECTED_STATE explicit=${this.userExplicitDisconnect ? 1 : 0} tab=${this.currentTab}`);
    this.isPolling = false;
    this.shouldBeConnected = false;
    this.isReconnecting = false;
    this.needsReconnectOnVisible = false;
    this._hiddenAt = 0;
    this._resumeBgRecoveryPending = false;
    this._needsAtSt10Restore = false;
    this._wakeBgPause();
    this._wakeNativeStream();
    this._cancelPendingUiRender();
    this.isActuatorBusy = false;
    this._terminalDirtySession = false;
    this._terminalNeedsFullReinit = false;
    this._deferredTerminalReinit = false;
    this._deferredTerminalRestore = false;
    this._lastTerminalHeaderCmd = null;
    this._closeConfirmIfPending();
    if (this.m73) {
      this.m73.isInitialized = false;
      this.m73._abortActuatorTest = false;
      this.m73._regulatorBusActive = false;
      this.m73._busConfigDirty = false;
    }
    this._clearActiveRegulatorLocal();
    this._cancelRegulatorRequested = false;

    // Освобождаем блокировку экрана и фоновые процессы
    await this.wakeLockMgr.release();
    this.bgKeeper.stop();
    if (this._nativeResumePromise) {
      try { await this._nativeResumePromise; } catch (e) {}
    } else if (this.isNativeApp && window.M73Native && this._nativeBgPendingResume && this.logger && this.logger.isRecording) {
      try { await this._triggerNativeForegroundResume(); } catch (e) {}
    }
    if (this.isNativeApp && window.M73Native) {
      this._nativeBgActive = false;
      this._nativeBgPendingResume = false;
      window.M73Native.configureBackgroundPolling({ armed: false });
      window.M73Native.setAudioKeepAlive(false);
    }

    // Обрыв связи или выключение зажигания: корректно завершаем запись и сохраняем поездку в IndexedDB
    if (this.logger.isRecording) {
      try {
        await this.stopLogging();
      } catch (e) {
        this._logSys('err', `STOP_LOGGING_ERROR: ${(e && e.message) || e}`);
      }
    }
    try {
      await this._saveRawLogSnapshot(this.userExplicitDisconnect ? 'disconnect' : 'connection_lost', { force: true, minEntries: 5 });
    } catch (e) {}
    this._o2AdcWindow = [];
    this._o2OutSince = 0;
    this._o2_2OutSince = 0;
    if (disconnectSeq !== this._connectSeq) return;
    if (this.widgetManager) this.widgetManager.stopOscLoop();
    this.btnConnect.classList.remove('connected');
    this.btnConnectText.textContent = "Подключить";
    this.connIndicator.className = 'status-pulse';
    this._setConnectionStatus("Не подключено", 'normal');
    if (this.btnToggleLog) this.btnToggleLog.disabled = true;
    if (this.btnExportCsv) this.btnExportCsv.disabled = this.logger.records.length === 0;
    if (this.btnExportXlsx) this.btnExportXlsx.disabled = this.logger.records.length === 0;
    if (this.hzValue) this._updateText(this.hzValue, "0.0");
    this._nativeSuffixSynced = false;
    this._lastSyncedNativeSuffix = null;
    if (this.dtcList && this.dtcList.querySelector('.empty-state-card')) {
      this._renderDtcEmptyState('Подключитесь к адаптеру для чтения ошибок');
    }
    this._setDtcClearButtonMuted(true);
    this.refreshHistoryCount();
    this.refreshRawLogHistoryCount();
  }

  startContinuousPolling() {
    if (this.isPolling || this.pollPromise) return this.pollPromise;
    this.isPolling = true;
    this.pollPromise = this._pollLoop().finally(() => { this.pollPromise = null; });
    return this.pollPromise;
  }

  /**
   * Надёжная остановка опроса: ждём, пока завершится текущий запрос в цикле.
   * Исключает ситуацию, когда после чтения ошибок запускается второй параллельный цикл.
   */
  async stopPolling() {
    this.isPolling = false;
    this._wakeBgPause();
    this._wakeNativeStream();
    this._cancelPendingUiRender();
    if (this.pollPromise) {
      try { await this.pollPromise; } catch (e) {}
    }
  }

  _wakeNativeStream(payload = null) {
    const resolve = this._nativeStreamWake;
    this._nativeStreamWake = null;
    if (resolve) resolve(payload);
  }

  _cancelPendingUiRender() {
    if (this._uiRafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this._uiRafId);
      }
      this._uiRafId = null;
    }
    this._pendingDashData = null;
    this._pendingAdcData = null;
  }

  _scheduleDashboardRender(data) {
    if (!data) return;
    // Подаём свежую точку в буфер осциллографа синхронно для точного _lastPointTime, а DOM обновляем в rAF
    if (this.widgetManager && typeof this.widgetManager.feedOscilloscope === 'function') {
      try {
        this.widgetManager.feedOscilloscope(data);
      } catch (e) {}
    }
    this._pendingDashData = data;
    if (typeof requestAnimationFrame !== 'function') {
      const d = this._pendingDashData;
      this._pendingDashData = null;
      this.updateDashboardUI(d, { skipOscFeed: true });
      return;
    }
    if (this._uiRafId !== null) return;
    this._uiRafId = requestAnimationFrame(() => {
      this._uiRafId = null;
      const dashData = this._pendingDashData;
      this._pendingDashData = null;
      const adcData = this._pendingAdcData;
      this._pendingAdcData = null;
      if (dashData && this.currentTab === 'tab-dashboard') {
        try {
          this.updateDashboardUI(dashData, { skipOscFeed: true });
        } catch (uiErr) {
          this._logSys('err', `UI_DASHBOARD_ERROR: ${(uiErr && uiErr.message) || uiErr}`);
        }
      }
      if (adcData && this.currentTab === 'tab-adc') {
        try {
          this.updateAdcUI(adcData);
        } catch (uiErr) {
          this._logSys('err', `UI_ADC_ERROR: ${(uiErr && uiErr.message) || uiErr}`);
        }
      }
    });
  }

  _scheduleAdcRender(data) {
    if (!data) return;
    this._pendingAdcData = data;
    if (typeof requestAnimationFrame !== 'function') {
      const d = this._pendingAdcData;
      this._pendingAdcData = null;
      this.updateAdcUI(d);
      return;
    }
    if (this._uiRafId !== null) return;
    this._uiRafId = requestAnimationFrame(() => {
      this._uiRafId = null;
      const dashData = this._pendingDashData;
      this._pendingDashData = null;
      const adcData = this._pendingAdcData;
      this._pendingAdcData = null;
      if (dashData && this.currentTab === 'tab-dashboard') {
        try {
          this.updateDashboardUI(dashData, { skipOscFeed: true });
        } catch (uiErr) {
          this._logSys('err', `UI_DASHBOARD_ERROR: ${(uiErr && uiErr.message) || uiErr}`);
        }
      }
      if (adcData && this.currentTab === 'tab-adc') {
        try {
          this.updateAdcUI(adcData);
        } catch (uiErr) {
          this._logSys('err', `UI_ADC_ERROR: ${(uiErr && uiErr.message) || uiErr}`);
        }
      }
    });
  }

  _canUseNativeStream() {
    return Boolean(
      this.isNativeApp &&
      this.elm &&
      typeof this.elm.supportsPollingStream === 'function' &&
      this.elm.supportsPollingStream() &&
      this.m73 &&
      this.m73.singleFrameSuffixSupported !== null &&
      !this.m73._busConfigDirty &&
      !this.m73._regulatorBusActive &&
      !this._needsAtSt10Restore &&
      !this.isActuatorBusy &&
      document.visibilityState !== 'hidden' &&
      !this._nativeBgActive &&
      (this.currentTab === 'tab-dashboard' || this.currentTab === 'tab-adc')
    );
  }

  /**
   * 0-hop нативный потоковый опрос: Swift отправляет следующий BLE TX прямо внутри didUpdateValueFor
   * на bleQueue без перелёта через JS-мост, а кадры асинхронно поступают сюда для парсинга, логгера и rAF UI.
   */
  async _runNativeStreamSession(tabId, onGoodFrame) {
    const suffix = Boolean(this.m73.singleFrameSuffixSupported);
    const isAdc = tabId === 'tab-adc';
    const cfg = isAdc
      ? {
          primaryCmd: suffix ? '21031' : '2103',
          primaryTarget: '2103',
          expectedHeader: '6103',
          minHexLen: 34,
          syncCmd: suffix ? '21011' : '2101',
          syncTarget: '2101',
          syncHeader: '6101',
          syncMinHexLen: 148,
          syncIntervalMs: 2800,
          timeoutMs: 1200,
          allowCrRepeat: true
        }
      : {
          primaryCmd: suffix ? '21011' : '2101',
          primaryTarget: '2101',
          expectedHeader: '6101',
          minHexLen: 148,
          syncIntervalMs: 0,
          timeoutMs: 1200,
          allowCrRepeat: true
        };

    let settled = false;
    const sessionPromise = new Promise((resolve) => {
      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (this._nativeStreamWake === finish) {
          this._nativeStreamWake = null;
        }
        resolve(res || null);
      };
      this._nativeStreamWake = finish;

      this.elm.onStreamFrame = (ev) => {
        if (settled || !this.isPolling || !this.elm.isConnected || this.currentTab !== tabId || this._nativeBgActive || document.visibilityState === 'hidden') {
          finish(null);
          return;
        }
        const target = (ev && ev.target === '2103') ? '2103' : '2101';
        const raw = (ev && typeof ev.response === 'string') ? ev.response : '';
        const clean = this.m73.cleanRawHex(raw);
        let parsed = null;
        if (target === '2103') {
          parsed = this.m73.parseFrame2103(raw, clean);
        } else {
          parsed = this.m73.parseFrame2101(raw, clean);
          if (parsed) {
            this.m73._lastFrame2101At = Date.now();
            this.m73.latestData.timestamp = this.m73._lastFrame2101At;
          }
        }
        if (!parsed) {
          finish({ error: { target, message: `Пустой кадр ${target}`, code: 'BAD_FRAME', rawResponse: raw } });
          return;
        }
        if (tabId === 'tab-dashboard') {
          this._scheduleDashboardRender(parsed);
          try {
            this.logger.addPoint(parsed);
          } catch (logErr) {
            this._logSys('err', `LOGGER_ADD_POINT_ERROR: ${(logErr && logErr.message) || logErr}`);
          }
        } else if (tabId === 'tab-adc') {
          if (target === '2103') {
            this._scheduleAdcRender(parsed);
          }
          try {
            this.logger.updateCadenceOnly();
          } catch (logErr) {
            this._logSys('err', `LOGGER_CADENCE_ERROR: ${(logErr && logErr.message) || logErr}`);
          }
        }
        if (onGoodFrame) onGoodFrame();
      };

      this.elm.onStreamError = (ev) => {
        finish({ error: ev || { message: 'Ошибка потокового опроса', code: 'STREAM_ERR' } });
      };
    });

    try {
      const started = await this.elm.startPollingStream(cfg);
      if (!started) {
        this._wakeNativeStream(null);
        return { unsupported: true };
      }
      return await sessionPromise;
    } finally {
      this._nativeStreamWake = null;
      this.elm.onStreamFrame = null;
      this.elm.onStreamError = null;
      await this.elm.stopPollingStream().catch(() => {});
    }
  }

  _wakeBgPause() {
    const resolve = this._bgPauseWaitResolve;
    this._bgPauseWaitResolve = null;
    if (resolve) resolve();
  }

  _waitWhileHidden() {
    if ((document.visibilityState !== 'hidden' && !this._nativeBgActive) || !this.isPolling || !this.elm.isConnected) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this._bgPauseWaitResolve === finish) {
          this._bgPauseWaitResolve = null;
        }
        resolve();
      };
      const timer = setTimeout(finish, 500);
      this._bgPauseWaitResolve = finish;
    });
  }

  /**
   * Контрольный локальный пинг чипа ELM327 (AT I) для отличия «зомби-BLE» (0 байт RX на локальный AT)
   * от выключенного зажигания/молчащего ЭБУ (ELM327 всегда отвечает на AT I).
   */
  async _verifyBleChipAlive() {
    if (!this.elm || !this.elm.isConnected || document.visibilityState === 'hidden') return true;
    try {
      const resp = await this.elm.send("AT I", 500);
      return Boolean(resp && String(resp).trim().length > 0);
    } catch (e) {
      if (document.visibilityState === 'hidden') return true;
      return false;
    }
  }

  async _tryFastKlineReinit(attemptLabel = '#1', options = null) {
    const requirePolling = !(options && options.requirePolling === false);
    const shouldAbort = () => (
      (requirePolling && !this.isPolling) ||
      !this.elm.isConnected ||
      this._disconnecting ||
      this.userExplicitDisconnect ||
      document.visibilityState === 'hidden'
    );
    let fastOk = false;
    let fiResp = '';
    let data = null;
    let abortedByBg = false;
    let bleDead = false;
    if (this.m73) {
      this.m73._regulatorBusActive = false;
      this.m73._busConfigDirty = true;
    }
    try {
      this.elm.log('info', `Попытка автовосстановления сессии K-Line (AT FI, ${attemptLabel})...`);
      try {
        await this.elm.send("AT AT 0", 500);
        await this.elm.send("AT ST 40", 500);
      } catch (e) {
        if (document.visibilityState === 'hidden') {
          abortedByBg = true;
          return { fastOk: false, fiResp, data: null, bleDead: false };
        }
        if ((this.elm.consecutiveZeroRxTimeouts || 0) >= 2) {
          bleDead = true;
          return { fastOk: false, fiResp, data: null, bleDead: true };
        }
      }
      if (shouldAbort()) {
        abortedByBg = document.visibilityState === 'hidden';
        return { fastOk: false, fiResp, data: null, bleDead: false };
      }
      try {
        await this.elm.send("AT SH 81 10 F1", 500);
      } catch (e) {
        if (document.visibilityState === 'hidden') {
          abortedByBg = true;
          return { fastOk: false, fiResp, data: null, bleDead: false };
        }
        if ((this.elm.consecutiveZeroRxTimeouts || 0) >= 2) {
          bleDead = true;
          return { fastOk: false, fiResp, data: null, bleDead: true };
        }
        throw e;
      }
      if (shouldAbort()) {
        abortedByBg = document.visibilityState === 'hidden';
        return { fastOk: false, fiResp, data: null, bleDead: false };
      }
      // ISO 14230-2 требует паузу тишины T_idle >= 300 мс до 25-мс импульса Fast Init (~120 мс уже прошло на AT ST/SH)
      await this.delay(220);
      if (shouldAbort()) {
        abortedByBg = document.visibilityState === 'hidden';
        return { fastOk: false, fiResp, data: null, bleDead: false };
      }

      let fiOk = false;
      const maxFastFiAttempts = 2;
      for (let fiTry = 1; fiTry <= maxFastFiAttempts; fiTry++) {
        if (shouldAbort()) {
          abortedByBg = document.visibilityState === 'hidden';
          return { fastOk: false, fiResp, data: null, bleDead: false };
        }
        fiResp = await this.elm.send("ATFI", 2000);
        if (shouldAbort()) {
          abortedByBg = document.visibilityState === 'hidden';
          return { fastOk: false, fiResp, data: null, bleDead: false };
        }
        if (this.m73.isFastInitResponseOk(fiResp)) {
          fiOk = true;
          break;
        }
        if (fiTry < maxFastFiAttempts) {
          this.elm.log('warn', `AT FI (${attemptLabel}) попытка ${fiTry} не ответила (${fiResp || 'нет ответа'}), восстановление AT SP 5 / AT IIA 10 и повтор через 300мс...`);
          // Защита от сброса ELM327 на AT SP 0 после просадки АКБ при пуске стартера или ручного AT Z
          await this.elm.send("AT SP 5", 500).catch(() => {});
          await this.elm.send("AT IIA 10", 500).catch(() => {});
          await this.elm.send("AT SH 81 10 F1", 500).catch(() => {});
          await this.delay(300);
        }
      }

      if (fiOk) {
        for (const cmd of ItelmaM73Protocol.CORE_ELM_CMDS) {
          if (shouldAbort()) {
            abortedByBg = document.visibilityState === 'hidden';
            return { fastOk: false, fiResp, data: null, bleDead: false };
          }
          await this.elm.send(cmd, 800);
        }
        if (shouldAbort()) {
          abortedByBg = document.visibilityState === 'hidden';
          return { fastOk: false, fiResp, data: null, bleDead: false };
        }
        await this.elm.send("ATH0", 1000);
        await this.elm.send("AT SH 81 10 F1", 800);
        if (this.m73) this.m73._busConfigDirty = false;
        if (shouldAbort()) {
          abortedByBg = document.visibilityState === 'hidden';
          return { fastOk: false, fiResp, data: null, bleDead: false };
        }
        const verifyRaw = await this.m73.sendRawFrame('2101');
        const verifyData = this.m73.parseFrame2101(verifyRaw);
        if (verifyData) {
          this.m73._lastFrame2101At = Date.now();
          this.m73.isInitialized = true;
          fastOk = true;
          data = verifyData;
        }
      }
    } catch (e) {
      if (document.visibilityState === 'hidden') {
        abortedByBg = true;
      } else if ((this.elm.consecutiveZeroRxTimeouts || 0) >= 3) {
        bleDead = true;
      }
    } finally {
      if (!fastOk && !bleDead && this.elm.isConnected) {
        if (abortedByBg || document.visibilityState === 'hidden') {
          this._needsAtSt10Restore = true;
        } else if (this.m73) {
          this.m73._busConfigDirty = true;
          await this.m73.restoreBusConfig();
        }
      }
    }
    return { fastOk, fiResp, data, bleDead };
  }

  async _pollLoop() {
    const pollConnectSeq = this._connectSeq;
    let failures = 0;
    let recoveryAttempts = 0;
    let nextRecoveryAt = 0;
    let lastTesterPresent = Date.now();
    let adcTick = 0;
    let prefetched = null; // { target: '2101' | '2103', promise: Promise<string> }
    let bgPaused = false;
    let healthyBeforeBg = false;
    let zombieReconnectNeeded = false;

    const drainPrefetched = async () => {
      if (!prefetched) return;
      const pending = prefetched.promise;
      prefetched = null;
      try { await pending; } catch (e) {}
    };

    try {
      while (this.isPolling && this.elm.isConnected) {
        if (this._nativeResumePromise) {
          try { await this._nativeResumePromise; } catch (e) {}
          if (!this.isPolling || !this.elm.isConnected) break;
        }
        if (document.visibilityState === 'hidden' || this._nativeBgActive) {
          if (!bgPaused) {
            bgPaused = true;
            healthyBeforeBg = (failures === 0);
            if (!this._hiddenAt) this._hiddenAt = Date.now();
            this._logSys('sys', `POLL_PAUSED_BG tab=${this.currentTab} failures=${failures} nativeBg=${this._nativeBgActive ? 1 : 0}`);
            if (prefetched) {
              await drainPrefetched();
            }
            if (this.logger && typeof this.logger.resetCadence === 'function') {
              this.logger.resetCadence();
            }
          }
          if (this._nativeBgActive) {
            this._pollWasInNativeBg = true;
          }
          await this._waitWhileHidden();
          continue;
        }

        if (bgPaused) {
          bgPaused = false;
          const wasNativeBg = Boolean(this._pollWasInNativeBg || this._nativeBgActive);
          this._pollWasInNativeBg = false;
          // Защита от гонки на iOS Bluefy, когда 500-мс таймер _waitWhileHidden() просыпается раньше события visibilitychange
          if (!this._resumeBgRecoveryPending && !wasNativeBg && this.shouldBeConnected && this._hiddenAt && (Date.now() - this._hiddenAt) >= 3500) {
            this._resumeBgRecoveryPending = true;
          }
          this._logSys('sys', `POLL_RESUMED_BG tab=${this.currentTab} fastCheck=${(this._resumeBgRecoveryPending && failures === 0) ? 1 : 0} nativeBg=${wasNativeBg ? 1 : 0}`);
          if (this.m73 && (this.m73._busConfigDirty || this.m73._regulatorBusActive) && !this.activeRegulator) {
            await this.m73.restoreBusConfig();
          }
        }
        if (this._needsAtSt10Restore && document.visibilityState !== 'hidden') {
          if (this.m73) {
            this.m73._busConfigDirty = true;
            if (await this.m73.restoreBusConfig()) {
              this._needsAtSt10Restore = false;
            }
          } else {
            this._needsAtSt10Restore = false;
          }
        }

        try {
          if (this.currentTab !== 'tab-adc') {
            adcTick = 0;
          }
          // РАЗДЕЛЬНЫЙ ОПРОС ЭКРАНОВ (КАК В OPENDIAG):
          // 1. На вкладках Ошибок, Тестов или Терминала фоновый циклический опрос 2101/2103 приостанавливается,
          // чтобы не занимать шину K-Line и исключить коллизии с ручными сервисными запросами.
          if (this.currentTab === 'tab-dtc' || this.currentTab === 'tab-actuators' || this.currentTab === 'tab-terminal') {
            if (prefetched) {
              await drainPrefetched();
            }
            if (this.currentTab === 'tab-actuators' && this.activeRegulator) {
              // Удержание активной уставки регулятора (обороты ХХ, РХХ, адсорбер) каждые 650 мс или мгновенно по кнопкам +/-
              if (this._forceRegulatorSend || Date.now() - lastTesterPresent > 650) {
                this._forceRegulatorSend = false;
                if (this.activeRegulator) {
                  try {
                    const sent = await this.m73.setActuatorSetpoint(
                      this.activeRegulator.idHex,
                      this.activeRegulator.rawByte,
                      {
                        keepBusConfig: true,
                        isCancelled: () => !this.activeRegulator || this._cancelRegulatorRequested || !this.isPolling || !this.elm.isConnected
                      }
                    );
                    if (sent === false) {
                      await this.delay(120);
                      continue;
                    }
                    lastTesterPresent = Date.now();
                    this._regHoldFailCount = 0;
                    if (failures >= 3) {
                      this._logSys('sys', `POLL_RECOVERED after=${failures} tab=${this.currentTab}`);
                      this._setConnectionStatus("Подключено к ЭБУ", 'normal');
                      this.connIndicator.className = 'status-pulse connected';
                    }
                    failures = 0;
                    recoveryAttempts = 0;
                    nextRecoveryAt = 0;
                    this._resumeBgRecoveryPending = false;
                    healthyBeforeBg = false;
                  } catch (e) {
                    lastTesterPresent = Date.now();
                    const msg = String((e && e.message) || e || '');
                    const isExplicitReject = /7F/i.test(msg);
                    this._regHoldFailCount = (this._regHoldFailCount || 0) + 1;
                    // Сразу отпускаем при явном отказе ЭБУ (7F 30 22 при движении/газе) либо после 2 подряд сбоев
                    if (this.activeRegulator && (isExplicitReject || this._regHoldFailCount >= 2)) {
                      const failedReg = this.activeRegulator;
                      this._regHoldFailCount = 0;
                      this.activeRegulator = null;
                      this._updateRegulatorUI(failedReg.key, false);
                      try { await this.m73.releaseActuatorControl(failedReg.idHex); } catch (e2) {}
                      this.elm.log('warn', 'ЭБУ прекратил удержание регулятора: ' + msg);
                      this._saveRawLogSnapshot('reg_hold_fail', { minIntervalMs: 20000 });
                    } else if (this.activeRegulator) {
                      this.elm.log('warn', 'Краткий сбой удержания регулятора, повтор на следующем такте: ' + msg);
                    }
                  }
                }
              }
            } else if (
              !(this.currentTab === 'tab-terminal' && (this._terminalDirtySession || this._terminalNeedsFullReinit)) &&
              Date.now() - (this.currentTab === 'tab-terminal' ? Math.max(lastTesterPresent, this._lastManualTerminalAt || 0) : lastTesterPresent) > 1800
            ) {
              // Раз в 1.8 секунды отправляем лёгкий Tester Present (3E), чтобы сессия ЭБУ не закрылась по таймауту
              let alive = false;
              try {
                alive = await this.m73.checkEcuAlive();
              } catch (e) {}
              if (!alive) {
                // Выдерживаем паузу ~700 мс перед следующей проверкой 3E вместо каскада ошибок каждые 80 мс
                lastTesterPresent = Date.now() - 1100;
                throw new Error("Нет ответа ЭБУ на TesterPresent (3E)");
              }
              lastTesterPresent = Date.now();
              if (failures >= 3) {
                this._logSys('sys', `POLL_RECOVERED after=${failures} tab=${this.currentTab}`);
                this._setConnectionStatus("Подключено к ЭБУ", 'normal');
                this.connIndicator.className = 'status-pulse connected';
              }
              if (this.m73 && !this.connecting && !this.isReconnecting) this.m73.isInitialized = true;
          if (this.isNativeApp && this.m73 && this.m73.singleFrameSuffixSupported !== null && this._lastSyncedNativeSuffix !== this.m73.singleFrameSuffixSupported) {
            this._lastSyncedNativeSuffix = this.m73.singleFrameSuffixSupported;
            this._nativeSuffixSynced = true;
            this._syncNativeBgConfig();
          }
              failures = 0;
              recoveryAttempts = 0;
              nextRecoveryAt = 0;
              this._resumeBgRecoveryPending = false;
              healthyBeforeBg = false;
            }
            await this.delay(120);
            continue;
          }

          // 2. Нативный 0-hop потоковый опрос (Swift CoreBluetooth на bleQueue без JS-моста между кадрами)
          if (this._canUseNativeStream()) {
            await drainPrefetched();
            const streamTab = this.currentTab;
            const streamRes = await this._runNativeStreamSession(streamTab, () => {
              if (failures >= 3) {
                this._logSys('sys', `POLL_RECOVERED after=${failures} tab=${this.currentTab}`);
                this._setConnectionStatus("Подключено к ЭБУ", 'normal');
                this.connIndicator.className = 'status-pulse connected';
              }
              if (this.m73 && !this.connecting && !this.isReconnecting) this.m73.isInitialized = true;
              if (this.isNativeApp && this.m73 && this.m73.singleFrameSuffixSupported !== null && this._lastSyncedNativeSuffix !== this.m73.singleFrameSuffixSupported) {
                this._lastSyncedNativeSuffix = this.m73.singleFrameSuffixSupported;
                this._nativeSuffixSynced = true;
                this._syncNativeBgConfig();
              }
              failures = 0;
              recoveryAttempts = 0;
              nextRecoveryAt = 0;
              this._resumeBgRecoveryPending = false;
              healthyBeforeBg = false;
              lastTesterPresent = Date.now();
            });
            if (streamRes && streamRes.error) {
              const ev = streamRes.error;
              const streamErr = new Error(ev.message || 'Ошибка потокового опроса');
              const rawStr = String(ev.rawResponse || '');
              if (ev.code === 'BG_HANDOFF') streamErr.isBgHandoff = true;
              if (/BUS\s*INIT/i.test(rawStr)) streamErr.isBusInitFail = true;
              if (/NO\s*DATA/i.test(rawStr)) streamErr.isNoDataFail = true;
              throw streamErr;
            }
            continue;
          }

          // 3. Логика строго раздельного опроса (1 вкладка = 1 кадр) с конвейерным предзапросом (Request Pipelining):
          if (this.currentTab === 'tab-dashboard') {
            // Главная панель: опрашиваем ИСКЛЮЧИТЕЛЬНО Кадр 1 (21 01) на максимальной скорости K-Line.
            let raw1;
            if (prefetched && prefetched.target === '2101') {
              const p = prefetched.promise;
              prefetched = null;
              raw1 = await p;
            } else {
              await drainPrefetched();
              raw1 = await this.m73.sendRawFrame('2101');
            }

            const clean1 = this.m73.cleanRawHex(raw1);
            if (
              this.isPolling &&
              this.elm.isConnected &&
              !this.isActuatorBusy &&
              document.visibilityState !== 'hidden' &&
              this.currentTab === 'tab-dashboard' &&
              this.m73.isRawFrameValidForPipeline('2101', clean1, true)
            ) {
              const nextPromise = this.m73.sendRawFrame('2101');
              nextPromise.catch(() => {});
              prefetched = { target: '2101', promise: nextPromise };
            }

            const data = await this.m73.commitRawFrame('2101', raw1, clean1);
            if (data) {
              // Рендеринг UI через коалесцируемый rAF и фиксация в лог параллельно с K-Line запросом следующего кадра
              try {
                this._scheduleDashboardRender(data);
              } catch (uiErr) {
                this._logSys('err', `UI_DASHBOARD_ERROR: ${(uiErr && uiErr.message) || uiErr}`);
              }
              try {
                this.logger.addPoint(data);
              } catch (logErr) {
                this._logSys('err', `LOGGER_ADD_POINT_ERROR: ${(logErr && logErr.message) || logErr}`);
              }
            } else {
              await drainPrefetched();
              const emptyErr = new Error("Пустой кадр 21 01");
              if (/BUS\s*INIT/i.test(raw1 || '')) emptyErr.isBusInitFail = true;
              if (/NO\s*DATA/i.test(raw1 || '')) emptyErr.isNoDataFail = true;
              throw emptyErr;
            }
          } else if (this.currentTab === 'tab-adc') {
            // Вкладка АЦП: опрашиваем короткий Кадр 3 (21 03 / 21031) с конвейерным предзапросом,
            // подмешивая синхро-кадр 21 01 по времени (>= 2.8 с) без выброса уже запрошенного prefetched-кадра
            let wantTarget;
            let rawFrame;
            if (prefetched && (prefetched.target === '2103' || prefetched.target === '2101')) {
              wantTarget = prefetched.target;
              const p = prefetched.promise;
              prefetched = null;
              rawFrame = await p;
            } else {
              const since2101 = this.m73._lastFrame2101At ? (Date.now() - this.m73._lastFrame2101At) : Infinity;
              wantTarget = (adcTick > 0 && since2101 >= 2800) ? '2101' : '2103';
              await drainPrefetched();
              rawFrame = await this.m73.sendRawFrame(wantTarget);
            }

            const cleanFrame = this.m73.cleanRawHex(rawFrame);
            const nextSince2101 = this.m73._lastFrame2101At ? (Date.now() - this.m73._lastFrame2101At) : Infinity;
            const nextAdcTick = wantTarget === '2101' ? 0 : (adcTick + 1);
            const nextTarget = (wantTarget === '2101')
              ? '2103'
              : ((nextAdcTick > 0 && nextSince2101 >= 2600) ? '2101' : '2103');

            if (
              this.isPolling &&
              this.elm.isConnected &&
              !this.isActuatorBusy &&
              document.visibilityState !== 'hidden' &&
              this.currentTab === 'tab-adc' &&
              this.m73.isRawFrameValidForPipeline(wantTarget, cleanFrame, true)
            ) {
              const nextPromise = this.m73.sendRawFrame(nextTarget);
              nextPromise.catch(() => {});
              prefetched = { target: nextTarget, promise: nextPromise };
            }

            const parsedData = await this.m73.commitRawFrame(wantTarget, rawFrame, cleanFrame);
            if (parsedData) {
              adcTick = nextAdcTick;
              if (wantTarget === '2103') {
                try {
                  this._scheduleAdcRender(parsedData);
                } catch (uiErr) {
                  this._logSys('err', `UI_ADC_ERROR: ${(uiErr && uiErr.message) || uiErr}`);
                }
              }
              // Всегда обновляем частоту опроса (Гц / мс) без записи точек в лог поездки
              try {
                this.logger.updateCadenceOnly();
              } catch (logErr) {
                this._logSys('err', `LOGGER_CADENCE_ERROR: ${(logErr && logErr.message) || logErr}`);
              }
            } else {
              await drainPrefetched();
              const emptyErr = new Error(wantTarget === '2103' ? "Пустой кадр АЦП 21 03" : "Пустой синхро-кадр 21 01");
              if (/BUS\s*INIT/i.test(rawFrame || '')) emptyErr.isBusInitFail = true;
              if (/NO\s*DATA/i.test(rawFrame || '')) emptyErr.isNoDataFail = true;
              throw emptyErr;
            }
          }

          if (failures >= 3) {
            this._logSys('sys', `POLL_RECOVERED after=${failures} tab=${this.currentTab}`);
            this._setConnectionStatus("Подключено к ЭБУ", 'normal');
            this.connIndicator.className = 'status-pulse connected';
          }
          if (this.m73 && !this.connecting && !this.isReconnecting) this.m73.isInitialized = true;
          if (this.isNativeApp && this.m73 && this.m73.singleFrameSuffixSupported !== null && this._lastSyncedNativeSuffix !== this.m73.singleFrameSuffixSupported) {
            this._lastSyncedNativeSuffix = this.m73.singleFrameSuffixSupported;
            this._nativeSuffixSynced = true;
            this._syncNativeBgConfig();
          }
          failures = 0;
          recoveryAttempts = 0;
          nextRecoveryAt = 0;
          this._resumeBgRecoveryPending = false;
          healthyBeforeBg = false;
          lastTesterPresent = Date.now();
        } catch (err) {
          await drainPrefetched();
          if (err && err.isBgHandoff) {
            this._nativeBgActive = true;
            this._pollWasInNativeBg = true;
            if (!bgPaused) {
              bgPaused = true;
              healthyBeforeBg = (failures === 0);
              if (!this._hiddenAt) this._hiddenAt = Date.now();
              this._logSys('sys', `POLL_PAUSED_BG tab=${this.currentTab} handoff=1`);
              if (this.logger && typeof this.logger.resetCadence === 'function') {
                this.logger.resetCadence();
              }
            }
            await this._waitWhileHidden();
            continue;
          }
          if (document.visibilityState === 'hidden') {
            if (!bgPaused) {
              bgPaused = true;
              healthyBeforeBg = (failures === 0);
              if (healthyBeforeBg) this._resumeBgRecoveryPending = true;
              this._logSys('sys', `POLL_PAUSED_BG tab=${this.currentTab} afterInflight=1`);
              if (this.logger && typeof this.logger.resetCadence === 'function') {
                this.logger.resetCadence();
              }
            }
            await this._waitWhileHidden();
            continue;
          }

          if (this._resumeBgRecoveryPending && failures === 0) {
            this._resumeBgRecoveryPending = false;
            healthyBeforeBg = false;
            this._logSys('sys', `BG_KLINE_REINIT tab=${this.currentTab} err=${(err && err.message) || err}`);
            const bgRes = await this._tryFastKlineReinit('bg-resume');
            if (bgRes.bleDead && this.shouldBeConnected && this.elm.device && !this.userExplicitDisconnect && !this._disconnecting) {
              this._logSys('err', `ZOMBIE_BLE_DETECTED timeouts=${this.elm.consecutiveZeroRxTimeouts || 0} tab=${this.currentTab} via=bg-reinit`);
              this.elm.log('err', 'BLE-канал адаптера перестал отвечать (зависший GATT) — запуск авто-переподключения...');
              this._saveRawLogSnapshot('zombie_ble', { minIntervalMs: 15000 });
              zombieReconnectNeeded = true;
              this.isPolling = false;
              break;
            }
            if (bgRes.fastOk) {
              lastTesterPresent = Date.now();
              recoveryAttempts = 0;
              nextRecoveryAt = 0;
              continue;
            }
            if (document.visibilityState === 'hidden' || !this.isPolling || !this.elm.isConnected) {
              continue;
            }
          }

          failures++;
          this._logSys('warn', `POLL_FAIL #${failures} tab=${this.currentTab} err=${(err && err.message) || err}`);

          // Автодетект «зомби-BLE» (half-open GATT в iOS Bluefy: TX уходит без ошибки, но 0 байт RX подряд):
          // при >= 4 чистых видимых таймаутах проверяем сам чип ELM327 локальной командой AT I —
          // если даже чип молчит (0 RX), мгновенно переподключаем GATT вместо бесполезного ожидания зажигания.
          if (
            (this.elm.consecutiveZeroRxTimeouts || 0) >= 4 &&
            this.shouldBeConnected &&
            this.elm.device &&
            !this.userExplicitDisconnect &&
            !this._disconnecting &&
            document.visibilityState !== 'hidden'
          ) {
            if (this.logger && this.logger.isRecording && this.logger.records.length >= 2) {
              try {
                const saved = await this.logger.saveCheckpoint(this.peakRpm || 0);
                if (saved) {
                  this.lastAutoSavedTrip = saved;
                  this.refreshHistoryCount();
                }
              } catch (e) {}
            }
            const chipAlive = await this._verifyBleChipAlive();
            if (document.visibilityState === 'hidden' || !this.isPolling || !this.elm.isConnected) {
              continue;
            }
            if (!chipAlive) {
              this._logSys('err', `ZOMBIE_BLE_DETECTED timeouts=${this.elm.consecutiveZeroRxTimeouts || 0} tab=${this.currentTab}`);
              this.elm.log('err', 'BLE-канал адаптера перестал отвечать (зависший GATT) — запуск авто-переподключения...');
              this._saveRawLogSnapshot('zombie_ble', { minIntervalMs: 15000 });
              zombieReconnectNeeded = true;
              this.isPolling = false;
              break;
            }
          }

          const isServiceTab = (
            this.currentTab === 'tab-dtc' ||
            this.currentTab === 'tab-actuators' ||
            this.currentTab === 'tab-terminal'
          );
          const isBusInitErr = Boolean(err && err.isBusInitFail);
          const isNoDataErr = Boolean(err && err.isNoDataFail);
          const recoveryThreshold = isServiceTab
            ? 3
            : (recoveryAttempts === 0 ? (isBusInitErr ? 3 : (isNoDataErr ? 4 : 10)) : 10);

          let fastRecoveryRan = false;
          let fastRecoveryOk = false;
          let fastRecoveryFiResp = '';

          // На сервисных вкладках (3E ~1 раз/с) 3 сбоя = ~2.5-3 с тишины — пробуем быстрый AT FI сразу,
          // чтобы не ждать 11 с и не мигать ложным «проверьте зажигание» при одиночном обрыве сессии K-Line
          if (isServiceTab && failures === 3 && Date.now() >= nextRecoveryAt && this.isPolling && this.elm.isConnected) {
            fastRecoveryRan = true;
            const res = await this._tryFastKlineReinit(`#${recoveryAttempts + 1}`);
            if (res.bleDead && this.shouldBeConnected && this.elm.device && !this.userExplicitDisconnect && !this._disconnecting) {
              this._logSys('err', `ZOMBIE_BLE_DETECTED timeouts=${this.elm.consecutiveZeroRxTimeouts || 0} tab=${this.currentTab} via=service-reinit`);
              this.elm.log('err', 'BLE-канал адаптера перестал отвечать (зависший GATT) — запуск авто-переподключения...');
              this._saveRawLogSnapshot('zombie_ble', { minIntervalMs: 15000 });
              zombieReconnectNeeded = true;
              this.isPolling = false;
              break;
            }
            fastRecoveryOk = res.fastOk;
            fastRecoveryFiResp = res.fiResp;
            if (document.visibilityState === 'hidden' || !this.isPolling || !this.elm.isConnected) {
              continue;
            }
            if (fastRecoveryOk) {
              this._logSys('sys', `POLL_RECOVERED after=${failures} tab=${this.currentTab} via=fast-reinit`);
              this._setConnectionStatus("Подключено к ЭБУ", 'normal');
              this.connIndicator.className = 'status-pulse connected';
              failures = 0;
              recoveryAttempts = 0;
              nextRecoveryAt = 0;
              this._resumeBgRecoveryPending = false;
              healthyBeforeBg = false;
              lastTesterPresent = Date.now();
              continue;
            }
          }

          if (failures === 3) {
            this._setConnectionStatus("ЭБУ не отвечает — проверьте зажигание", 'warn');
            this.connIndicator.className = 'status-pulse reconnecting';
            this._updateText(this.hzValue, "0.0");
            if (this.logger && typeof this.logger.resetCadence === 'function') {
              this.logger.resetCadence();
            }
            this._saveRawLogSnapshot('ecu_no_response', { minIntervalMs: 20000 });
          }

          // В Ладе Приоре разъём OBD-II запитан от постоянных +12В АКБ, поэтому при выключении зажигания
          // Bluetooth-адаптер остаётся подключённым, а ЭБУ перестаёт отвечать. Сохраняем контрольную точку лога поездки!
          if ((failures === 3 || failures === 8) && this.logger.isRecording && this.logger.records.length >= 2) {
            try {
              const saved = await this.logger.saveCheckpoint(this.peakRpm || 0);
              if (saved) {
                this.lastAutoSavedTrip = saved;
                this.refreshHistoryCount();
              }
            } catch (e) {}
          }

          // Автовосстановление K-Line сессии с экспоненциальным backoff (защита от вечного AT Z при выключенном зажигании):
          if (!this.isPolling || !this.elm.isConnected) break;
          if (!isServiceTab && failures === 6) {
            try { await this.elm.send("3E", 500); } catch (e) {}
          } else if (failures >= recoveryThreshold && Date.now() >= nextRecoveryAt) {
            const backoffSchedule = [2000, 5000, 10000, 15000];
            const backoffMs = backoffSchedule[Math.min(recoveryAttempts, backoffSchedule.length - 1)];
            let fastOk = fastRecoveryOk;
            let fiResp = fastRecoveryFiResp;
            if (!fastRecoveryRan) {
              const res = await this._tryFastKlineReinit(`#${recoveryAttempts + 1}`);
              if (res.bleDead && this.shouldBeConnected && this.elm.device && !this.userExplicitDisconnect && !this._disconnecting) {
                this._logSys('err', `ZOMBIE_BLE_DETECTED timeouts=${this.elm.consecutiveZeroRxTimeouts || 0} tab=${this.currentTab} via=recovery-reinit`);
                this.elm.log('err', 'BLE-канал адаптера перестал отвечать (зависший GATT) — запуск авто-переподключения...');
                this._saveRawLogSnapshot('zombie_ble', { minIntervalMs: 15000 });
                zombieReconnectNeeded = true;
                this.isPolling = false;
                break;
              }
              fastOk = res.fastOk;
              fiResp = res.fiResp;
            }
            if (document.visibilityState === 'hidden' || !this.isPolling || !this.elm.isConnected) {
              continue;
            }
            if (!fastOk && this.isPolling && this.elm.isConnected) {
              if (recoveryAttempts === 0) {
                try {
                  this.elm.log('warn', `AT FI не восстановил сессию (${fiResp || 'нет ответа'}), однократный полный реинит...`);
                  await this.m73.initEcu({ preserveSuffix: true });
                  fastOk = true;
                } catch (e2) {}
              } else if (recoveryAttempts === 1) {
                this.elm.log('info', 'ЭБУ не отвечает (вероятно, выключено зажигание) — экономичное ожидание включения (AT FI раз в 10–15 с).');
              }
            }
            if (fastOk) {
              this._logSys('sys', `POLL_RECOVERED after=${failures} tab=${this.currentTab} via=recovery`);
              this._setConnectionStatus("Подключено к ЭБУ", 'normal');
              this.connIndicator.className = 'status-pulse connected';
              failures = 0;
              recoveryAttempts = 0;
              nextRecoveryAt = 0;
              this._resumeBgRecoveryPending = false;
              healthyBeforeBg = false;
              lastTesterPresent = Date.now();
              continue;
            } else {
              recoveryAttempts++;
              nextRecoveryAt = Date.now() + backoffMs;
            }
          }
          if (!this.isPolling || !this.elm.isConnected) break;
          const failDelayMs = failures < 5 ? 80 : (recoveryAttempts >= 1 ? 1000 : 250);
          await this.delay(failDelayMs);
        }
      }
    } finally {
      await drainPrefetched();
      // Цикл завершён (обрыв связи или остановка)
      this.isPolling = false;
      if (zombieReconnectNeeded && this._connectSeq === pollConnectSeq && this.shouldBeConnected && !this.userExplicitDisconnect && !this._disconnecting && !this.isReconnecting) {
        // Запускаем авто-реконнект асинхронно после выхода из _pollLoop, чтобы stopPolling() не ждал сам себя
        setTimeout(() => {
          if (this._connectSeq === pollConnectSeq && this.shouldBeConnected && !this.userExplicitDisconnect && !this._disconnecting && !this.isReconnecting) {
            if (document.visibilityState === 'hidden') {
              this.needsReconnectOnVisible = true;
              this._setConnectionStatus("Связь приостановлена (в фоне)", 'warn');
              this.connIndicator.className = 'status-pulse reconnecting';
            } else {
              this.performSilentReconnect();
            }
          }
        }, 0);
      }
    }
  }

  /**
   * Вспомогательные методы ультра-быстрого обновления DOM с Dirty Checking (v54.5):
   * Исключают холостые мутации DOM (70-80% экономии процессорного времени)
   */
  _updateText(el, val) {
    if (!el || val === undefined || val === null) return;
    const str = typeof val === 'string' ? val : String(val);
    if (el._lastText !== str) {
      el._lastText = str;
      el.textContent = str;
    }
  }

  _setStyle(el, prop, val) {
    if (!el) return;
    if (el['_lastStyle_' + prop] !== val) {
      el['_lastStyle_' + prop] = val;
      el.style[prop] = val;
    }
  }

  _setClass(el, className, condition) {
    if (!el) return;
    const has = Boolean(condition);
    const cacheKey = '_lastCls_' + className;
    if (el[cacheKey] !== has) {
      el[cacheKey] = has;
      if (has) el.classList.add(className);
      else el.classList.remove(className);
    }
  }

  /**
   * Безопасное чтение свежего кадра 21 01 перед запуском тестов, регуляторов или сброса ЭБУ
   * (1 мягкий повтор через 100 мс + 1 быстрый AT FI при отвале сессии K-Line после помехи)
   */
  async _readFresh2101ForSafety({ checkRegCancel = false } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.elm.isConnected || (checkRegCancel && this._cancelRegulatorRequested)) return null;
      try {
        const data = await this.m73.readConfiguredCycle('2101');
        if (data) {
          this._logSys('sys', `SAFETY_2101 ok attempt=${attempt + 1} rpm=${data.rpm} speed=${data.speed} temp=${data.temp} volt=${data.voltage}`);
          return data;
        }
      } catch (e) {
        this._logSys('warn', `SAFETY_2101 err attempt=${attempt + 1}: ${(e && e.message) || e}`);
      }
      if (attempt === 0 && this.elm.isConnected && !(checkRegCancel && this._cancelRegulatorRequested)) {
        await this.delay(100);
      }
    }
    if (
      this.elm.isConnected &&
      !this._disconnecting &&
      !this.userExplicitDisconnect &&
      document.visibilityState !== 'hidden' &&
      !(checkRegCancel && this._cancelRegulatorRequested)
    ) {
      this._logSys('warn', 'SAFETY_2101 reinit attempt=3 (AT FI)');
      const { fastOk, data } = await this._tryFastKlineReinit('safety-2101', { requirePolling: false });
      if (fastOk && data) {
        this._logSys('sys', `SAFETY_2101 ok attempt=3(reinit) rpm=${data.rpm} speed=${data.speed} temp=${data.temp} volt=${data.voltage}`);
        return data;
      }
    }
    this._logSys('err', 'SAFETY_2101 failed after 2 attempts + AT FI');
    return null;
  }

  /**
   * Обновление счётчика ошибок DTC на иконке нижнего дока
   */
  updateDockDtcBadge(count) {
    if (!this.dockDtcBadge) return;
    const num = Number(count) || 0;
    if (num > 0) {
      this._updateText(this.dockDtcBadge, String(num));
      this._setStyle(this.dockDtcBadge, 'display', 'inline-block');
    } else {
      this._setStyle(this.dockDtcBadge, 'display', 'none');
    }
  }

  /**
   * Отрисовка значений приборной панели (с поддержкой Dirty Checking v54.7)
   */
  updateDashboardUI(data, options = null) {
    if (!data) return;

    // Обороты (Аппаратное ускорение через transform: scaleX для 120 FPS + реактивное свечение зоны оборотов)
    this._updateText(this.valRpm, data.rpm);
    if (data.rpm > this.peakRpm) {
      this.peakRpm = data.rpm;
      if (this.valPeakRpm) {
        this._updateText(this.valPeakRpm, `Пик: ${this.peakRpm}`);
      }
    }
    if (this.barRpm) {
      const rpmRatio = Math.min(1, Math.max(0, data.rpm / 6800));
      this._setStyle(this.barRpm, 'transform', `scaleX(${rpmRatio})`);
    }
    if (this.heroCardRpm) {
      this._setClass(this.heroCardRpm, 'rpm-zone-power', data.rpm >= 2800 && data.rpm < 5200);
      this._setClass(this.heroCardRpm, 'rpm-zone-redline', data.rpm >= 5200);
    }

    // Скорость и передача
    this._updateText(this.valSpeed, data.speed);
    this._updateText(this.valThrottleSub, `${data.throttle.toFixed(1)}%`);
    const gear = this.estimateGear(data.rpm, data.speed);
    this._updateText(this.valGearAux, `КПП: ${gear}`);

    // ДМРВ и цикловой расход
    this._updateText(this.valMaf, data.maf.toFixed(1));
    this._updateText(this.valCycleAir, data.cycleAir.toFixed(1));

    // УОЗ и отскок детонации (симметричный сплит-виджет v49)
    this._updateText(this.valSpark, `${data.spark.toFixed(1)}°`);
    if (this.valRetard) {
      const isKnock = Math.abs(data.sparkRetard) > 0.05;
      this._updateText(this.valRetard, isKnock ? `-${Math.abs(data.sparkRetard).toFixed(1)}°` : `0.0°`);
      this._setClass(this.valRetard, 'active-knock', isKnock);
    }
    if (this.cardSpark) {
      const isKnock = Math.abs(data.sparkRetard) > 0.05;
      this._setClass(this.cardSpark, 'alert-knock', isKnock);
    }

    // Впрыск и форсунки (с цветовой индикацией высокой нагрузки)
    this._updateText(this.valInjTime, data.injTime.toFixed(2));
    this._updateText(this.valDuty, `${data.dutyCycle.toFixed(1)}%`);
    if (this.valDuty) {
      const dutyColor = data.dutyCycle >= 85
        ? 'var(--apple-rose)'
        : (data.dutyCycle >= 70 ? 'var(--apple-amber)' : 'var(--text-primary)');
      this._setStyle(this.valDuty, 'color', dutyColor);
    }
    this._updateText(this.valFuelRate, data.fuelRate.toFixed(2));
    this._updateText(this.valIac, data.iacSteps);

    // Топливные адаптации смеси (Мультипликатив и Аддитив, Кадр 21 01)
    if (this.valMultAdapt && data.multAdapt !== undefined && data.multAdapt !== null) {
      this._updateText(this.valMultAdapt, data.multAdapt.toFixed(3));
      const color = (data.multAdapt >= 0.95 && data.multAdapt <= 1.05)
        ? 'var(--apple-green)'
        : ((data.multAdapt >= 0.88 && data.multAdapt <= 1.12) ? 'var(--apple-amber)' : 'var(--apple-rose)');
      this._setStyle(this.valMultAdapt, 'color', color);
    }
    if (this.valAddAdapt && data.addAdapt !== undefined && data.addAdapt !== null) {
      const sign = data.addAdapt > 0 ? '+' : '';
      this._updateText(this.valAddAdapt, `${sign}${data.addAdapt.toFixed(2)}%`);
      const absAdd = Math.abs(data.addAdapt);
      const color = absAdd <= 3.0 ? 'var(--apple-green)' : (absAdd <= 7.0 ? 'var(--apple-amber)' : 'var(--apple-rose)');
      this._setStyle(this.valAddAdapt, 'color', color);
    }

    // Дроссель и температура ОЖ (Аппаратное ускорение + градация нормы/перегрева)
    this._updateText(this.valThrottle, data.throttle.toFixed(1));
    this._updateText(this.valTemp, data.temp);
    if (this.valTemp) {
      const tempCol = data.temp >= 103
        ? 'var(--apple-rose)'
        : (data.temp >= 97 ? 'var(--apple-amber)' : (data.temp < 60 && data.rpm > 300 ? '#64D2FF' : 'var(--text-primary)'));
      this._setStyle(this.valTemp, 'color', tempCol);
    }
    if (this.barTemp) {
      const tempRatio = Math.max(0, Math.min(1, data.temp / 115));
      this._setStyle(this.barTemp, 'transform', `scaleX(${tempRatio})`);
      const bg = data.temp >= 103
        ? 'var(--apple-rose)'
        : (data.temp >= 96
          ? 'var(--apple-amber)'
          : (data.temp < 60
            ? 'linear-gradient(90deg, #64D2FF, var(--apple-blue))'
            : 'linear-gradient(90deg, var(--apple-blue), var(--apple-green))'));
      this._setStyle(this.barTemp, 'background', bg);
    }
    this._updateText(this.valVoltage, data.voltage.toFixed(1));
    if (this.valVoltage) {
      const voltCol = data.rpm > 300
        ? (data.voltage >= 13.8 && data.voltage <= 14.7
          ? 'var(--apple-green)'
          : (data.voltage < 13.2 || data.voltage > 14.8 ? 'var(--apple-rose)' : 'var(--apple-amber)'))
        : (data.voltage >= 12.2 ? 'var(--text-primary)' : 'var(--apple-amber)');
      this._setStyle(this.valVoltage, 'color', voltCol);
    }

    // ДТВ (Температура впускного воздуха)
    if (data.intakeTemp !== undefined && data.intakeTemp !== null) {
      this._updateText(this.valIntakeTemp, data.intakeTemp.toFixed(1));
      if (this.valIntakeTemp) {
        const intakeCol = data.intakeTemp >= 75
          ? 'var(--apple-rose)'
          : (data.intakeTemp >= 55 ? 'var(--apple-amber)' : (data.intakeTemp < -25 ? '#64D2FF' : 'var(--text-primary)'));
        this._setStyle(this.valIntakeTemp, 'color', intakeCol);
      }
    }

    // ДНД (Датчик неровной дороги, вертикальное ускорение кузова)
    if (data.roughRoad !== undefined && data.roughRoad !== null) {
      const gVal = data.roughRoad;
      const sign = gVal > 0 ? '+' : '';
      this._updateText(this.valRoughRoad, `${sign}${gVal.toFixed(2)}g`);
      this._setStyle(this.valRoughRoad, 'color', Math.abs(gVal) >= 0.5 ? 'var(--apple-amber)' : 'var(--text-primary)');
    }

    // Новые параметры v32
    if (data.frlLoad !== undefined) this._updateText(this.valFrlLoad, data.frlLoad.toFixed(1));
    if (data.calcLoad !== undefined) this._updateText(this.valCalcLoad, data.calcLoad.toFixed(1));
    if (data.o2Volt2 !== undefined) {
      this._updateText(this.valO2Volt2, data.o2Volt2.toFixed(3));
      if (this.valO2Volt2) {
        const isStopped = data.rpm <= 300;
        const isFuelCutLow = Boolean(data.flags && data.flags.fuelCut && data.o2Volt2 < 0.05);
        const o2Col2 = (this.isEuro2Mode || isStopped || isFuelCutLow)
          ? 'var(--text-tertiary)'
          : ((data.o2Volt2 < 0.05 || data.o2Volt2 > 0.95)
            ? 'var(--apple-rose)'
            : ((data.o2Volt2 >= 0.55 && data.o2Volt2 <= 0.78)
              ? 'var(--apple-green)'
              : ((data.o2Volt2 >= 0.40 && data.o2Volt2 < 0.55) ? 'var(--apple-amber)' : 'var(--text-primary)')));
        this._setStyle(this.valO2Volt2, 'color', o2Col2);
      }
    }
    if (data.lambdaCorr !== undefined) this._updateText(this.valLambdaCorr, data.lambdaCorr.toFixed(3));
    if (data.targetLambda !== undefined) this._updateText(this.valTargetLambda, data.targetLambda.toFixed(3));
    if (data.purgeRate !== undefined) this._updateText(this.valPurgeRate, data.purgeRate.toFixed(1));
    if (data.altitudeFactor !== undefined) this._updateText(this.valAltitude, data.altitudeFactor.toFixed(3));

    // Флаги состояния (быстрый dirty check)
    if (data.flags) {
      this.setFlag(this.flagIdle, data.flags.idle);
      this.setFlag(this.flagLambda, data.flags.lambda);
      this.setFlag(this.flagKnock, data.flags.knock);
      this.setFlag(this.flagFuelCut, data.flags.fuelCut);
      if (this.flagPump) this.setFlag(this.flagPump, data.flags.fuelPump);
      if (this.flagFan1) this.setFlag(this.flagFan1, data.flags.fan1);
      if (this.flagFan2) this.setFlag(this.flagFan2, data.flags.fan2);
      if (this.flagMil) this.setFlag(this.flagMil, data.flags.mil);
      if (this.flagO2Ready) this.setFlag(this.flagO2Ready, data.flags.o2Ready);
      if (this.flagAc) this.setFlag(this.flagAc, data.flags.acRequest || data.flags.acAllowed);
      if (this.flagFullLoad) this.setFlag(this.flagFullLoad, data.flags.fullLoad);
      if (this.flagPurgeActive) this.setFlag(this.flagPurgeActive, data.flags.purgeActive);
      if (this.flagRoughRoad) this.setFlag(this.flagRoughRoad, data.flags.roughRoadFlag);
      if (this.flagO2Loop2) this.setFlag(this.flagO2Loop2, data.flags.o2_2_loop);
    }

    if (data.dtcCount !== undefined) {
      this.updateDockDtcBadge(data.dtcCount);
    }

    // Пропуски зажигания (Кадр 21 01)
    if (data.misfires && this.misCyl1) {
      this.updateMisfireBox(this.misCyl1, data.misfires.cyl1);
      this.updateMisfireBox(this.misCyl2, data.misfires.cyl2);
      this.updateMisfireBox(this.misCyl3, data.misfires.cyl3);
      this.updateMisfireBox(this.misCyl4, data.misfires.cyl4);
      if (this.misCycle && (data.misfires.total !== undefined || data.misfires.cycle !== undefined)) {
        this._updateText(this.misCycle, data.misfires.total !== undefined ? data.misfires.total : data.misfires.cycle);
      }
    }

    // Обновление модульной системы виджетов и осциллографа ДК1
    if (this.widgetManager) {
      this.widgetManager.updateDynamicWidgets(data, options);
    }
  }

  /**
   * Отрисовка напряжений каналов АЦП (Кадр 21 03) и оценка здоровья датчиков
   */
  updateAdcUI(data) {
    if (!data || !data.adc) return;
    const adc = data.adc;
    const toFinite = (v) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;

    const mafV = toFinite(adc.maf);
    const tpsV = toFinite(adc.tps);
    const tempV = toFinite(adc.temp);
    const airV = toFinite(adc.airTemp);
    const roughV = toFinite(adc.roughRoad);
    const o2V = toFinite(adc.o2);
    const o2_2V = toFinite(adc.o2_2);
    const voltV = toFinite(adc.volt);
    const r1 = toFinite(adc.o2Resist1);
    const r2 = toFinite(adc.o2Resist2);
    const vpV = toFinite(adc.valvePurge);

    this._updateText(this.adcMaf, mafV !== null ? `${mafV.toFixed(3)} В` : '—');
    this._updateText(this.adcThrottle, tpsV !== null ? `${tpsV.toFixed(3)} В` : '—');
    this._updateText(this.adcTemp, tempV !== null ? `${tempV.toFixed(3)} В` : '—');
    this._updateText(this.adcAirTemp, airV !== null ? `${airV.toFixed(3)} В` : '—');
    this._updateText(this.adcRoughRoad, roughV !== null ? `${roughV.toFixed(3)} В` : '—');
    this._updateText(this.adcO2, o2V !== null ? `${o2V.toFixed(3)} В` : '—');
    this._updateText(this.adcO2_2, o2_2V !== null ? `${o2_2V.toFixed(3)} В` : '—');
    this._updateText(this.adcVolt, voltV !== null ? `${voltV.toFixed(2)} В` : '—');
    if (this.adcO2Resist1) {
      this._updateText(this.adcO2Resist1, r1 !== null ? `${Math.round(r1)} Ом` : '—');
    }
    if (this.adcO2Resist2) {
      this._updateText(this.adcO2Resist2, r2 !== null ? `${Math.round(r2)} Ом` : '—');
    }
    if (this.adcValvePurge) {
      this._updateText(this.adcValvePurge, vpV !== null ? `${vpV.toFixed(3)} В` : '—');
    }

    // Вычисляем здоровье каждого датчика и обновляем бейджи со сводкой
    this._hasAdcFrame = true;
    this.evaluateAdcHealth(data);
  }

  evaluateAdcHealth(data, options = null) {
    if (!data || !data.adc) return;
    const skipWindowPush = Boolean(options && options.skipWindowPush);
    const adc = data.adc;
    const toFinite = (v) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
    const mafV = toFinite(adc.maf);
    const voltV = toFinite(adc.volt);
    // Приоритет — свежие обороты и флаги из 21 01 (синхронизируются раз в ~3 с), иначе оценка по АЦП
    const hasFresh2101 = Boolean(this.m73 && this.m73.latestData && this.m73._lastFrame2101At && (Date.now() - this.m73._lastFrame2101At <= 5000));
    const flags2101 = hasFresh2101 ? this.m73.latestData.flags : null;
    const isRunning = hasFresh2101
      ? (Number(this.m73.latestData.rpm) > 300)
      : ((voltV !== null && voltV >= 13.35) || (mafV !== null && mafV >= 1.22 && mafV <= 4.50 && voltV !== null && voltV >= 11.2));

    let countOk = 0;
    let countWarn = 0;
    let countDanger = 0;
    let countMissing = 0;

    const setBadge = (badgeEl, descEl, status, badgeText, descText, barEl = null, ratio = 0) => {
      if (!badgeEl) return;
      const nextClass = `badge-health badge-health-${status}`;
      if (badgeEl.className !== nextClass) badgeEl.className = nextClass;
      const nextHtml = `<span class="badge-dot"></span>${badgeText}`;
      if (badgeEl._lastHtml !== nextHtml) {
        badgeEl._lastHtml = nextHtml;
        badgeEl.innerHTML = nextHtml;
      }
      if (descEl && descText) this._updateText(descEl, descText);
      if (barEl) {
        const clamped = status === 'neutral' ? 0 : Math.max(0.04, Math.min(1, ratio));
        this._setStyle(barEl, 'transform', `scaleX(${clamped.toFixed(3)})`);
        const fillClass = `adc-mini-fill fill-${status === 'neutral' ? 'info' : status}`;
        if (barEl.className !== fillClass) barEl.className = fillClass;
      }
      if (status === 'ok') countOk++;
      else if (status === 'warn') countWarn++;
      else if (status === 'danger') countDanger++;
      else if (status === 'neutral' && badgeText === 'Нет данных') countMissing++;
    };

    // 1. ДМРВ (Bosch HFM5 0 280 218 116)
    if (mafV === null) {
      setBadge(this.healthAdcMaf, this.descAdcMaf, 'neutral', 'Нет данных', 'Канал ДМРВ не передан в ответе ЭБУ', this.barAdcMaf, 0);
      this._setStyle(this.adcMaf, 'color', 'var(--text-primary)');
    } else {
      const mafRatio = isRunning ? (mafV / 5.0) : Math.min(1, Math.max(0, (mafV - 0.95) / 0.15));
      if (!isRunning) {
        if (mafV >= 0.996 && mafV <= 1.020) {
          setBadge(this.healthAdcMaf, this.descAdcMaf, 'ok', 'Идеал', 'Покой: Новый датчик (0.996–1.020\u00A0В)', this.barAdcMaf, mafRatio);
          this._setStyle(this.adcMaf, 'color', 'var(--apple-green)');
        } else if (mafV >= 1.021 && mafV <= 1.035) {
          setBadge(this.healthAdcMaf, this.descAdcMaf, 'ok', 'Норма', 'Покой: Рабочий датчик (1.021–1.035\u00A0В)', this.barAdcMaf, mafRatio);
          this._setStyle(this.adcMaf, 'color', 'var(--apple-green)');
        } else if (mafV >= 1.036 && mafV <= 1.050) {
          setBadge(this.healthAdcMaf, this.descAdcMaf, 'warn', 'Износ', 'Покой: Износ кристалла. Повышенный расход топлива', this.barAdcMaf, mafRatio);
          this._setStyle(this.adcMaf, 'color', 'var(--apple-amber)');
        } else if (mafV > 1.050) {
          setBadge(this.healthAdcMaf, this.descAdcMaf, 'danger', 'Выше допуска', 'Покой >1.050 В (выше допуска Bosch HFM5 116). Проверьте массы, питание и датчик', this.barAdcMaf, mafRatio);
          this._setStyle(this.adcMaf, 'color', 'var(--apple-rose)');
        } else {
          setBadge(this.healthAdcMaf, this.descAdcMaf, 'danger', 'Ниже допуска', 'Покой <0.996 В (ниже допуска Bosch HFM5 116). Проверьте массы и цепь датчика', this.barAdcMaf, mafRatio);
          this._setStyle(this.adcMaf, 'color', 'var(--apple-rose)');
        }
      } else {
        if (mafV >= 1.01 && mafV <= 4.80) {
          setBadge(this.healthAdcMaf, this.descAdcMaf, 'ok', 'Активен', 'Двигатель запущен: динамический отклик расхода воздуха', this.barAdcMaf, mafRatio);
          this._setStyle(this.adcMaf, 'color', 'var(--apple-green)');
        } else {
          setBadge(this.healthAdcMaf, this.descAdcMaf, 'danger', 'Выход за пределы', 'Напряжение вне рабочего диапазона', this.barAdcMaf, mafRatio);
          this._setStyle(this.adcMaf, 'color', 'var(--apple-rose)');
        }
      }
    }

    // 2. ДПДЗ (Датчик положения дроссельной заслонки)
    const tpsV = toFinite(adc.tps);
    if (tpsV === null) {
      setBadge(this.healthAdcThrottle, this.descAdcThrottle, 'neutral', 'Нет данных', 'Канал ДПДЗ не передан в ответе ЭБУ', this.barAdcThrottle, 0);
    } else {
      const tpsRatio = tpsV / 5.0;
      if (tpsV >= 0.35 && tpsV <= 0.65) {
        setBadge(this.healthAdcThrottle, this.descAdcThrottle, 'ok', 'Закрыта (0%)', 'Калибровка нуля заслонки в норме (0.35–0.65\u00A0В)', this.barAdcThrottle, tpsRatio);
      } else if (tpsV > 0.65 && tpsV <= 0.75) {
        if (flags2101 && !flags2101.idle) {
          const openPct = Math.min(100, Math.max(1, ((tpsV - 0.5) / 4.0) * 100)).toFixed(0);
          setBadge(this.healthAdcThrottle, this.descAdcThrottle, 'info', `Приоткрыта (~${openPct}%)`, 'Флаг ХХ снят: педаль газа слегка нажата', this.barAdcThrottle, tpsRatio);
        } else {
          setBadge(this.healthAdcThrottle, this.descAdcThrottle, 'warn', 'Смещение нуля', 'Возможен перетяг троса газа или нагар на упоре дросселя', this.barAdcThrottle, tpsRatio);
        }
      } else if (tpsV > 0.75 && tpsV <= 4.70) {
        const openPct = Math.min(100, Math.max(0, ((tpsV - 0.5) / 4.0) * 100)).toFixed(0);
        setBadge(this.healthAdcThrottle, this.descAdcThrottle, 'info', `Открыта (~${openPct}%)`, 'Дроссельная заслонка открыта, сигнал изменяется плавно', this.barAdcThrottle, tpsRatio);
      } else if (tpsV < 0.35) {
        setBadge(this.healthAdcThrottle, this.descAdcThrottle, 'danger', 'КЗ на массу', 'Напряжение < 0.35 В. Замыкание сигнального провода на корпус', this.barAdcThrottle, tpsRatio);
      } else {
        setBadge(this.healthAdcThrottle, this.descAdcThrottle, 'danger', 'Обрыв цепи', 'Напряжение > 4.70 В. Обрыв сигнального провода или массы', this.barAdcThrottle, tpsRatio);
      }
    }

    // 3. Бортовая сеть (АКБ / Генератор)
    if (voltV === null) {
      setBadge(this.healthAdcVolt, this.descAdcVolt, 'neutral', 'Нет данных', 'Канал напряжения бортсети не передан в ответе ЭБУ', this.barAdcVolt, 0);
    } else {
      const voltRatio = Math.max(0, Math.min(1, (voltV - 10.0) / 5.5));
      if (!isRunning) {
        if (voltV >= 12.4) {
          setBadge(this.healthAdcVolt, this.descAdcVolt, 'ok', 'АКБ заряжен', 'Покой: Напряжение батареи в норме (80-100% заряда)', this.barAdcVolt, voltRatio);
        } else if (voltV >= 12.0) {
          setBadge(this.healthAdcVolt, this.descAdcVolt, 'warn', 'Разряжен АКБ', 'Покой: Низкое напряжение батареи (требуется подзарядка)', this.barAdcVolt, voltRatio);
        } else {
          setBadge(this.healthAdcVolt, this.descAdcVolt, 'danger', 'Глубокий разряд', 'Покой: Напряжение АКБ < 12.0 В. Риск отказа запуска', this.barAdcVolt, voltRatio);
        }
      } else {
        if (voltV >= 13.8 && voltV <= 14.7) {
          setBadge(this.healthAdcVolt, this.descAdcVolt, 'ok', 'Зарядка ОК', 'Работа: Генератор выдает стабильные 13.8–14.7\u00A0В', this.barAdcVolt, voltRatio);
        } else if (voltV >= 13.2 && voltV < 13.8) {
          setBadge(this.healthAdcVolt, this.descAdcVolt, 'warn', 'Под нагрузкой', 'Работа: Небольшая просадка напряжения генератора', this.barAdcVolt, voltRatio);
        } else if (voltV < 13.2) {
          setBadge(this.healthAdcVolt, this.descAdcVolt, 'danger', 'Недозаряд', 'Работа: Генератор не справляется (<13.2В). Проверьте ремень/щетки', this.barAdcVolt, voltRatio);
        } else {
          setBadge(this.healthAdcVolt, this.descAdcVolt, 'danger', 'Перезаряд', 'Работа: Опасное перенапряжение (>14.7В). Пробит реле-регулятор', this.barAdcVolt, voltRatio);
        }
      }
    }

    // 4. ДТОЖ (Охлаждающая жидкость)
    const tempV = toFinite(adc.temp);
    if (tempV === null) {
      setBadge(this.healthAdcTemp, this.descAdcTemp, 'neutral', 'Нет данных', 'Канал ДТОЖ не передан в ответе ЭБУ', this.barAdcTemp, 0);
    } else {
      const tempRatio = tempV / 5.0;
      if (tempV >= 0.20 && tempV <= 4.80) {
        setBadge(this.healthAdcTemp, this.descAdcTemp, 'ok', 'Цепь исправна', 'Терморезистор ДТОЖ в пределах рабочего диапазона', this.barAdcTemp, tempRatio);
      } else if (tempV > 4.80) {
        setBadge(this.healthAdcTemp, this.descAdcTemp, 'danger', 'Обрыв цепи (5В)', 'Опорное напряжение 5.0 В. Обрыв провода датчика', this.barAdcTemp, tempRatio);
      } else {
        setBadge(this.healthAdcTemp, this.descAdcTemp, 'danger', 'КЗ на массу (0В)', 'Замыкание сигнальной цепи ДТОЖ на массу автомобиля', this.barAdcTemp, tempRatio);
      }
    }

    // 5. ДТВ (Температура впускного воздуха)
    const airV = toFinite(adc.airTemp);
    if (airV === null) {
      setBadge(this.healthAdcAirTemp, this.descAdcAirTemp, 'neutral', 'Нет данных', 'Канал ДТВ не передан в ответе ЭБУ', this.barAdcAirTemp, 0);
    } else {
      const airRatio = airV / 5.0;
      if (airV >= 0.20 && airV <= 4.80) {
        setBadge(this.healthAdcAirTemp, this.descAdcAirTemp, 'ok', 'Цепь исправна', 'Терморезистор воздуха в рабочем диапазоне', this.barAdcAirTemp, airRatio);
      } else if (airV > 4.80) {
        setBadge(this.healthAdcAirTemp, this.descAdcAirTemp, 'danger', 'Обрыв цепи (5В)', 'Опорные 5.0 В. Обрыв проводки ДТВ', this.barAdcAirTemp, airRatio);
      } else {
        setBadge(this.healthAdcAirTemp, this.descAdcAirTemp, 'danger', 'КЗ на массу (0В)', 'Замыкание цепи датчика температуры воздуха на массу', this.barAdcAirTemp, airRatio);
      }
    }

    // 6. ДК1 (Управляющий лямбда-зонд с анализом амплитуды скользящего окна)
    const o2V = toFinite(adc.o2);
    const latest2101 = (hasFresh2101 && this.m73) ? this.m73.latestData : null;
    const isColdWarmup = Boolean(
      isRunning && (
        (flags2101 && !flags2101.o2Ready) ||
        (latest2101 && Number.isFinite(Number(latest2101.temp)) && Number(latest2101.temp) < 65)
      )
    );
    if (o2V === null) {
      this._o2OutSince = 0;
      setBadge(this.healthAdcO2, this.descAdcO2, 'neutral', 'Нет данных', 'Канал ДК1 не передан в ответе ЭБУ', this.barAdcO2, 0);
    } else {
      const o2Ratio = o2V / 1.0;
      if (!this._o2AdcWindow) this._o2AdcWindow = [];
      if (!skipWindowPush || this._o2AdcWindow.length === 0) {
        this._o2AdcWindow.push(o2V);
        if (this._o2AdcWindow.length > 15) this._o2AdcWindow.shift();
      }
      let o2Min = o2V;
      let o2Max = o2V;
      for (let i = 0; i < this._o2AdcWindow.length; i++) {
        const v = this._o2AdcWindow[i];
        if (v < o2Min) o2Min = v;
        if (v > o2Max) o2Max = v;
      }
      const isO2Oscillating = this._o2AdcWindow.length >= 4 && (o2Max - o2Min) >= 0.25;
      const isWarmClosedLoop = Boolean(
        latest2101 &&
        latest2101.rpm > 500 &&
        latest2101.temp >= 70 &&
        flags2101 &&
        flags2101.lambda &&
        !flags2101.fuelCut &&
        !flags2101.fullLoad
      );
      const isO2FlatInWindow = this._o2AdcWindow.length >= 15 && (o2Max - o2Min) < 0.15;

      if (!isRunning && o2V >= 0.38 && o2V <= 0.52) {
        this._o2OutSince = 0;
        setBadge(this.healthAdcO2, this.descAdcO2, 'info', 'ДВС заглушен', 'Опорное напряжение ~0.45 В при включённом зажигании — норма', this.barAdcO2, o2Ratio);
      } else if (o2V >= 0.42 && o2V <= 0.48) {
        this._o2OutSince = 0;
        if (isO2Oscillating) {
          setBadge(this.healthAdcO2, this.descAdcO2, 'ok', 'Регулирование', 'Активное переключение лямбда-зонда (0.1–0.9\u00A0В)', this.barAdcO2, o2Ratio);
        } else if (isColdWarmup) {
          setBadge(this.healthAdcO2, this.descAdcO2, 'info', 'Прогрев', 'Двигатель прогревается — опорные ~0.45\u00A0В до готовности ДК1 (норма)', this.barAdcO2, o2Ratio);
        } else {
          setBadge(this.healthAdcO2, this.descAdcO2, 'warn', 'Прогрев / Опорное', 'Опорные ~0.45\u00A0В. Зонд прогревается или петля ОС разомкнута', this.barAdcO2, o2Ratio);
        }
      } else if (o2V >= 0.05 && o2V < 0.42) {
        this._o2OutSince = 0;
        if (isWarmClosedLoop && isO2FlatInWindow) {
          setBadge(this.healthAdcO2, this.descAdcO2, 'warn', 'Завис (бедная)', 'Нет переключений ДК1 в замкнутой петле (>3\u00A0с, размах <0.15\u00A0В)', this.barAdcO2, o2Ratio);
        } else {
          setBadge(this.healthAdcO2, this.descAdcO2, 'ok', 'Бедная зона', 'Сигнал ДК1 в зоне бедной смеси (0.1–0.4\u00A0В)', this.barAdcO2, o2Ratio);
        }
      } else if (o2V > 0.48 && o2V <= 0.95) {
        this._o2OutSince = 0;
        if (isWarmClosedLoop && isO2FlatInWindow) {
          setBadge(this.healthAdcO2, this.descAdcO2, 'warn', 'Завис (богатая)', 'Нет переключений ДК1 в замкнутой петле (>3\u00A0с, размах <0.15\u00A0В)', this.barAdcO2, o2Ratio);
        } else {
          setBadge(this.healthAdcO2, this.descAdcO2, 'ok', 'Богатая зона', 'Сигнал ДК1 в зоне богатой смеси (0.5–0.9\u00A0В)', this.barAdcO2, o2Ratio);
        }
      } else if (flags2101 && flags2101.fuelCut && o2V < 0.05) {
        this._o2OutSince = 0;
        setBadge(this.healthAdcO2, this.descAdcO2, 'info', 'Отсечка (ПХХ)', 'Торможение двигателем: топливоподача отключена (норма)', this.barAdcO2, o2Ratio);
      } else {
        const nowMs = Date.now();
        if (!this._o2OutSince) this._o2OutSince = nowMs;
        if ((nowMs - this._o2OutSince) >= 3500) {
          setBadge(this.healthAdcO2, this.descAdcO2, 'danger', 'Залипание сигнала', 'Сигнал удерживается вне 0.05-0.95 В более 3.5 с', this.barAdcO2, o2Ratio);
        } else {
          setBadge(this.healthAdcO2, this.descAdcO2, 'warn', 'Пик сигнала', 'Кратковременный выход за 0.05-0.95 В (проверка длительности...)', this.barAdcO2, o2Ratio);
        }
      }
    }

    // 7. ДК2 (Диагностический лямбда-зонд)
    const o2_2V = toFinite(adc.o2_2);
    if (this.rowAdcO2_2) {
      this.rowAdcO2_2.classList.toggle('adc-row-muted', this.isEuro2Mode);
      this.rowAdcO2_2.hidden = this.isEuro2Mode;
    }
    if (this.isEuro2Mode) {
      this._o2_2OutSince = 0;
      setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'neutral', 'Откл. (Евро-2)', 'Исключён из оценки (режим Евро-2 без катализатора)', this.barAdcO2_2, 0);
    } else if (o2_2V === null) {
      this._o2_2OutSince = 0;
      setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'neutral', 'Нет данных', 'Канал ДК2 не передан в ответе ЭБУ', this.barAdcO2_2, 0);
    } else {
      const o2_2Ratio = o2_2V / 1.0;
      if (!isRunning && o2_2V >= 0.38 && o2_2V <= 0.52) {
        this._o2_2OutSince = 0;
        setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'info', 'ДВС заглушен', 'Опорное напряжение ~0.45 В при включённом зажигании — норма', this.barAdcO2_2, o2_2Ratio);
      } else if (o2_2V >= 0.55 && o2_2V <= 0.78) {
        this._o2_2OutSince = 0;
        setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'ok', 'Сигнал в норме', 'Стабильный уровень ДК2 после нейтрализатора (0.55–0.78\u00A0В)', this.barAdcO2_2, o2_2Ratio);
      } else if (o2_2V >= 0.42 && o2_2V <= 0.48) {
        this._o2_2OutSince = 0;
        if (isColdWarmup) {
          setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'info', 'Прогрев', 'Двигатель прогревается — опорные ~0.45 В до нагрева ДК2 (норма)', this.barAdcO2_2, o2_2Ratio);
        } else {
          setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'warn', 'Прогрев / Опорное', 'Опорное напряжение ненагретого зонда', this.barAdcO2_2, o2_2Ratio);
        }
      } else if (o2_2V >= 0.05 && o2_2V < 0.55) {
        this._o2_2OutSince = 0;
        setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'warn', 'Бедный отклик', 'Напряжение ниже типового диапазона после нейтрализатора', this.barAdcO2_2, o2_2Ratio);
      } else if (o2_2V > 0.78 && o2_2V <= 0.95) {
        this._o2_2OutSince = 0;
        setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'warn', 'Богатый отклик', 'Повышенный уровень напряжения ДК2', this.barAdcO2_2, o2_2Ratio);
      } else if (flags2101 && flags2101.fuelCut && o2_2V < 0.05) {
        this._o2_2OutSince = 0;
        setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'info', 'Отсечка (ПХХ)', 'Торможение двигателем: отсечка топлива (норма)', this.barAdcO2_2, o2_2Ratio);
      } else {
        const nowMs = Date.now();
        if (!this._o2_2OutSince) this._o2_2OutSince = nowMs;
        if ((nowMs - this._o2_2OutSince) >= 3500) {
          setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'danger', 'Ошибка сигнала', 'Сигнал удерживается вне 0.05-0.95 В более 3.5 с', this.barAdcO2_2, o2_2Ratio);
        } else {
          setBadge(this.healthAdcO2_2, this.descAdcO2_2, 'warn', 'Пик сигнала', 'Кратковременный выход за 0.05-0.95 В (проверка длительности...)', this.barAdcO2_2, o2_2Ratio);
        }
      }
    }

    // 8. ДНД (Датчик неровной дороги)
    const roughV = toFinite(adc.roughRoad);
    if (roughV === null) {
      setBadge(this.healthAdcRoughRoad, this.descAdcRoughRoad, 'neutral', 'Нет данных', 'Канал ДНД не передан в ответе ЭБУ', this.barAdcRoughRoad, 0);
    } else {
      const roughRatio = roughV / 5.0;
      if (roughV >= 2.20 && roughV <= 2.80) {
        setBadge(this.healthAdcRoughRoad, this.descAdcRoughRoad, 'ok', 'Покой (~2.5 В)', 'Опорное напряжение акселерометра в норме (2.5 В)', this.barAdcRoughRoad, roughRatio);
      } else if (roughV >= 0.50 && roughV <= 4.50) {
        setBadge(this.healthAdcRoughRoad, this.descAdcRoughRoad, 'info', 'Динамика дороги', 'Акселерометр фиксирует ускорения и вибрации подвески', this.barAdcRoughRoad, roughRatio);
      } else {
        setBadge(this.healthAdcRoughRoad, this.descAdcRoughRoad, 'danger', 'Ошибка ДНД', 'Выход опорного напряжения за физический предел датчика', this.barAdcRoughRoad, roughRatio);
      }
    }

    // 9–10. Нагреватели ДК1 и ДК2 (Сопротивление спирали, Ом)
    const evalHeaterResist = (rawVal, badgeEl, descEl, barEl, label) => {
      const ohm = toFinite(rawVal);
      if (ohm === null) {
        setBadge(badgeEl, descEl, 'neutral', 'Нет данных', `Канал ${label} не передан в ответе ЭБУ`, barEl, 0);
        return;
      }
      const ratio = Math.min(1, ohm / 60);
      if (ohm >= 4 && ohm <= 30) {
        setBadge(badgeEl, descEl, 'ok', 'Норма', `Сопротивление нагревателя ${label} в норме (4–30\u00A0Ом)`, barEl, ratio);
      } else if (ohm > 30 && ohm <= 60) {
        setBadge(badgeEl, descEl, 'warn', 'Высокое сопр.', `Повышенное сопротивление ${label} (>30 Ом). Проверьте разъём`, barEl, ratio);
      } else if (ohm > 60) {
        setBadge(badgeEl, descEl, 'danger', 'Обрыв цепи', `Сопротивление ${label} >60 Ом — обрыв цепи нагревателя`, barEl, ratio);
      } else if (ohm > 0) {
        setBadge(badgeEl, descEl, 'danger', 'КЗ цепи', `Сопротивление ${label} <4 Ом — короткое замыкание нагревателя`, barEl, ratio);
      } else if (!isRunning) {
        setBadge(badgeEl, descEl, 'info', 'Выкл (ДВС заглушен)', `Подогрев ${label} включается ЭБУ после запуска двигателя`, barEl, 0);
      } else {
        setBadge(badgeEl, descEl, 'warn', '0 Ом / выкл', `Нагреватель ${label} не активен или нет измерения`, barEl, 0);
      }
    };
    evalHeaterResist(adc.o2Resist1, this.healthAdcO2Resist1, this.descAdcO2Resist1, this.barAdcO2Resist1, 'ДК1');
    if (this.rowAdcO2Resist2) {
      this.rowAdcO2Resist2.classList.toggle('adc-row-muted', this.isEuro2Mode);
      this.rowAdcO2Resist2.hidden = this.isEuro2Mode;
    }
    if (this.isEuro2Mode) {
      setBadge(this.healthAdcO2Resist2, this.descAdcO2Resist2, 'neutral', 'Откл. (Евро-2)', 'Исключён из оценки (режим Евро-2 без катализатора)', this.barAdcO2Resist2, 0);
    } else {
      evalHeaterResist(adc.o2Resist2, this.healthAdcO2Resist2, this.descAdcO2Resist2, this.barAdcO2Resist2, 'ДК2');
    }

    // 11. Клапан продувки адсорбера КПА (В)
    const vpV = toFinite(adc.valvePurge);
    if (vpV === null) {
      setBadge(this.healthAdcValvePurge, this.descAdcValvePurge, 'neutral', 'Нет данных', 'Канал КПА не передан в ответе ЭБУ', this.barAdcValvePurge, 0);
    } else {
      const vpRatio = Math.min(1, Math.max(0, vpV / 15.0));
      if (vpV > 14.8) {
        setBadge(this.healthAdcValvePurge, this.descAdcValvePurge, 'danger', 'Перенапряжение', 'Напряжение >14.8 В в цепи клапана продувки адсорбера', this.barAdcValvePurge, vpRatio);
      } else if (vpV < 0.5) {
        setBadge(this.healthAdcValvePurge, this.descAdcValvePurge, 'info', '0 В (выкл / нет)', 'Низкий уровень: клапан открыт, нет +12 В или канал не задействован в прошивке', this.barAdcValvePurge, vpRatio);
      } else {
        setBadge(this.healthAdcValvePurge, this.descAdcValvePurge, 'ok', 'Цепь исправна', 'Напряжение в цепи клапана продувки адсорбера в норме', this.barAdcValvePurge, vpRatio);
      }
    }

    // Обновление счетчиков
    this._updateText(this.adcCountOk, countOk);
    this._updateText(this.adcCountWarn, countWarn);
    this._updateText(this.adcCountDanger, countDanger);

    // Обновление верхнего статусного орба и подзаголовка
    if (this.adcSummaryOrb && this.adcSummaryText) {
      if (countDanger > 0) {
        if (this.adcSummaryOrb.className !== 'adc-status-orb status-orb-danger') {
          this.adcSummaryOrb.className = 'adc-status-orb status-orb-danger';
        }
        this._updateText(this.adcSummaryText, `Обнаружены неисправности цепей: ${countDanger} датч.`);
      } else if (countWarn > 0) {
        if (this.adcSummaryOrb.className !== 'adc-status-orb status-orb-warn') {
          this.adcSummaryOrb.className = 'adc-status-orb status-orb-warn';
        }
        this._updateText(this.adcSummaryText, `Есть предупреждения по датчикам: ${countWarn} откл.`);
      } else if (countOk === 0 && countMissing > 0) {
        if (this.adcSummaryOrb.className !== 'adc-status-orb status-orb-neutral') {
          this.adcSummaryOrb.className = 'adc-status-orb status-orb-neutral';
        }
        this._updateText(this.adcSummaryText, `Нет данных по электрическим цепям (${countMissing} кан.)`);
      } else if (countMissing > 0) {
        if (this.adcSummaryOrb.className !== 'adc-status-orb status-orb-ok') {
          this.adcSummaryOrb.className = 'adc-status-orb status-orb-ok';
        }
        this._updateText(this.adcSummaryText, `Проверенные цепи в норме (${countMissing} кан. без данных)`);
      } else {
        if (this.adcSummaryOrb.className !== 'adc-status-orb status-orb-ok') {
          this.adcSummaryOrb.className = 'adc-status-orb status-orb-ok';
        }
        this._updateText(this.adcSummaryText, 'Все электрические цепи датчиков соответствуют норме М73');
      }
    }
  }

  _resetAdcRowsPending() {
    const rows = [
      [this.adcMaf, this.healthAdcMaf, this.descAdcMaf, this.barAdcMaf, 'Покой: 0.996–1.020\u00A0В (Bosch HFM5 116)'],
      [this.adcThrottle, this.healthAdcThrottle, this.descAdcThrottle, this.barAdcThrottle, 'Закрытая заслонка (0%): 0.35–0.65\u00A0В'],
      [this.adcVolt, this.healthAdcVolt, this.descAdcVolt, this.barAdcVolt, 'Покой: ≥12.4\u00A0В • Генератор: 13.8–14.7\u00A0В'],
      [this.adcTemp, this.healthAdcTemp, this.descAdcTemp, this.barAdcTemp, 'Рабочий диапазон цепи: 0.20–4.80\u00A0В'],
      [this.adcAirTemp, this.healthAdcAirTemp, this.descAdcAirTemp, this.barAdcAirTemp, 'Рабочий диапазон цепи: 0.20–4.80\u00A0В'],
      [this.adcO2, this.healthAdcO2, this.descAdcO2, this.barAdcO2, 'Переключение смеси: 0.1–0.9\u00A0В (опорное ~0.45\u00A0В)'],
      [this.adcO2_2, this.healthAdcO2_2, this.descAdcO2_2, this.barAdcO2_2, 'Контроль катализатора (0.55–0.78\u00A0В)'],
      [this.adcRoughRoad, this.healthAdcRoughRoad, this.descAdcRoughRoad, this.barAdcRoughRoad, 'Опорное в покое: ~2.5\u00A0В'],
      [this.adcO2Resist1, this.healthAdcO2Resist1, this.descAdcO2Resist1, this.barAdcO2Resist1, 'Сопротивление спирали подогрева (норма: 4–30\u00A0Ом)'],
      [this.adcO2Resist2, this.healthAdcO2Resist2, this.descAdcO2Resist2, this.barAdcO2Resist2, 'Сопротивление спирали подогрева (норма: 4–30\u00A0Ом)'],
      [this.adcValvePurge, this.healthAdcValvePurge, this.descAdcValvePurge, this.barAdcValvePurge, 'Контроль цепи клапана продувки адсорбера']
    ];
    for (const [valEl, badgeEl, descEl, barEl, desc] of rows) {
      if (valEl) {
        this._updateText(valEl, '—');
        this._setStyle(valEl, 'color', '');
      }
      if (badgeEl) {
        badgeEl.className = 'badge-health badge-health-neutral';
        const html = '<span class="badge-dot"></span>Ожидание';
        badgeEl._lastHtml = html;
        badgeEl.innerHTML = html;
      }
      if (descEl) this._updateText(descEl, desc);
      if (barEl) {
        this._setStyle(barEl, 'transform', 'scaleX(0.000)');
        barEl.className = 'adc-mini-fill fill-info';
      }
    }
    if (this.adcSummaryOrb) this.adcSummaryOrb.className = 'adc-status-orb status-orb-neutral';
    if (this.adcSummaryText) this._updateText(this.adcSummaryText, 'Ожидание кадра АЦП (Кадр\u00A021\u00A003)...');
  }

  _applyEuro2ModeUI() {
    if (this.rowAdcO2_2) {
      this.rowAdcO2_2.classList.toggle('adc-row-muted', this.isEuro2Mode);
      this.rowAdcO2_2.hidden = this.isEuro2Mode;
    }
    if (this.rowAdcO2Resist2) {
      this.rowAdcO2Resist2.classList.toggle('adc-row-muted', this.isEuro2Mode);
      this.rowAdcO2Resist2.hidden = this.isEuro2Mode;
    }
    if (this.m73 && this.m73.latestData && this.m73._lastFrame2101At > 0) {
      this.updateDashboardUI(this.m73.latestData, { skipOscFeed: true });
    }

    if (this._hasAdcFrame && this.m73 && this.m73.latestData && this.m73.latestData.adc) {
      this.evaluateAdcHealth(this.m73.latestData, { skipWindowPush: true });
      return;
    }

    const setPending = (badgeEl, descEl, barEl, badgeText, descText) => {
      if (badgeEl) {
        badgeEl.className = 'badge-health badge-health-neutral';
        const html = `<span class="badge-dot"></span>${badgeText}`;
        if (badgeEl._lastHtml !== html) {
          badgeEl._lastHtml = html;
          badgeEl.innerHTML = html;
        }
      }
      if (descEl) this._updateText(descEl, descText);
      if (barEl) {
        this._setStyle(barEl, 'transform', 'scaleX(0.000)');
        if (barEl.className !== 'adc-mini-fill fill-info') barEl.className = 'adc-mini-fill fill-info';
      }
    };

    if (this.isEuro2Mode) {
      const msg = 'Исключён из оценки (режим Евро-2 без катализатора)';
      setPending(this.healthAdcO2_2, this.descAdcO2_2, this.barAdcO2_2, 'Откл. (Евро-2)', msg);
      setPending(this.healthAdcO2Resist2, this.descAdcO2Resist2, this.barAdcO2Resist2, 'Откл. (Евро-2)', msg);
    } else {
      setPending(this.healthAdcO2_2, this.descAdcO2_2, this.barAdcO2_2, 'Ожидание', 'Контроль катализатора (0.55–0.78\u00A0В)');
      setPending(this.healthAdcO2Resist2, this.descAdcO2Resist2, this.barAdcO2Resist2, 'Ожидание', 'Сопротивление спирали подогрева (норма: 4–30\u00A0Ом)');
    }
  }

  estimateGear(rpm, speed) {
    if (speed < 5 || rpm < 700) return "нейтраль";
    const ratio = rpm / speed;
    if (ratio > 175 || ratio < 21) return "нейтраль";
    if (ratio > 95) return "1";
    if (ratio > 58) return "2";
    if (ratio > 40) return "3";
    if (ratio > 28.5) return "4";
    return "5";
  }

  updateMisfireBox(el, val) {
    if (!el || val === undefined || val === null) return;
    const str = String(val);
    if (el._lastText !== str) {
      el._lastText = str;
      el.textContent = str;
      this._setClass(el, 'has-misfires', Number(val) > 0);
    }
  }

  setFlag(element, isActive) {
    this._setClass(element, 'active', isActive);
  }

  startLogging() {
    this.peakRpm = 0;
    this._updateText(this.valPeakRpm, "Пик: 0");
    this.logger.start();
    this._logSys('sys', `TRIP_REC_START tripId=${this.logger.currentTripId}`);
    if (this.btnToggleLog) this.btnToggleLog.classList.add('active');
    if (this.recBtnLabel) this.recBtnLabel.textContent = "Стоп";
    if (this.loggerStatsText) {
      this._updateText(
        this.loggerStatsText,
        this.currentTab === 'tab-dashboard'
          ? 'Идёт запись • 0 точек (0.0 Гц)'
          : 'Запись на паузе (откройте «Панель») • 0 точек'
      );
    }
    if (this.btnExportCsv) this.btnExportCsv.disabled = true;
    if (this.btnExportXlsx) this.btnExportXlsx.disabled = true;
    if (this.tripSavedAlert) this.tripSavedAlert.style.display = 'none';
    if (this.isNativeApp) this._syncNativeBgConfig();
  }

  async stopLogging() {
    if (this._stoppingLog) return null;
    this._stoppingLog = true;
    try {
      const saved = await this.logger.stop(this.peakRpm || 0);
      if (this.isNativeApp) this._syncNativeBgConfig();
      this._logSys('sys', `TRIP_REC_STOP points=${this.logger.records.length} saved=${saved ? 1 : 0}`);
      if (this.btnToggleLog) this.btnToggleLog.classList.remove('active');
      if (this.recBtnLabel) this.recBtnLabel.textContent = "Запись";
      if (this.loggerStatsText) this._updateText(this.loggerStatsText, `Запись завершена • ${this.logger.records.length} точек`);
      if (this.btnExportCsv) this.btnExportCsv.disabled = this.logger.records.length === 0;
      if (this.btnExportXlsx) this.btnExportXlsx.disabled = this.logger.records.length === 0;
      if (saved) {
        this.lastAutoSavedTrip = saved;
        this.showTripSavedBanner(saved);
        this.refreshHistoryCount();
      }
      return saved;
    } finally {
      this._stoppingLog = false;
    }
  }

  async toggleLogging() {
    if (this._stoppingLog) return;
    if (!this.logger.isRecording) {
      if (!this.elm.isConnected || this.isReconnecting || this.needsReconnectOnVisible) {
        this.showToast("Сначала подключитесь к адаптеру");
        return;
      }
      if (this.logger.records && this.logger.records.length > 0) {
        const unsavedWarn = this.logger.hasUnsavedTrip
          ? `ВНИМАНИЕ! Предыдущая поездка (${this.logger.records.length} точек) НЕ сохранена в память устройства и хранится только в ОЗУ.\n\nЕсли начать новую запись сейчас, старые данные будут безвозвратно удалены. Продолжить?`
          : `Предыдущая сессия содержит ${this.logger.records.length} точек. Начать новую запись? Предыдущий буфер будет очищен.`;
        if (!(await this.showConfirm(unsavedWarn, {
          title: this.logger.hasUnsavedTrip ? "Несохранённая поездка" : "Новая запись поездки",
          confirmText: this.logger.hasUnsavedTrip ? "Удалить и начать" : "Начать заново",
          danger: true
        }))) {
          return;
        }
        if (this.logger.isRecording || !this.elm.isConnected || this.isReconnecting || this.needsReconnectOnVisible) return;
      }
      this.startLogging();
    } else {
      await this.stopLogging();
    }
  }

  showTripSavedBanner(trip) {
    if (!this.tripSavedAlert) return;
    this.tripSavedAlert.classList.remove('is-unsaved');
    if (this.tripSavedIcon) this.tripSavedIcon.textContent = '✓';
    if (this.tripSavedTitle) this.tripSavedTitle.textContent = 'Поездка сохранена в память';
    if (this.tripSavedDetails) {
      this.tripSavedDetails.textContent = `${trip.pointCount} точек • ${trip.dateStr} (Пик: ${trip.maxRpm || 0} об/мин)`;
    }
    if (this.btnRetrySaveTrip) this.btnRetrySaveTrip.style.display = 'none';
    this.tripSavedAlert.style.display = 'flex';
  }

  showTripUnsavedBanner(count, errMsg = '') {
    if (!this.tripSavedAlert) return;
    this.tripSavedAlert.classList.add('is-unsaved');
    if (this.tripSavedIcon) this.tripSavedIcon.textContent = '!';
    if (this.tripSavedTitle) this.tripSavedTitle.textContent = 'Не сохранено в память (данные в ОЗУ)';
    if (this.tripSavedDetails) {
      const reason = errMsg ? ` • ${errMsg}` : '';
      this.tripSavedDetails.textContent = `${count} точек — скачайте CSV или повторите сохранение${reason}`;
    }
    if (this.btnRetrySaveTrip) this.btnRetrySaveTrip.style.display = 'inline-flex';
    this.tripSavedAlert.style.display = 'flex';
  }

  async retrySaveUnsavedTrip() {
    try {
      const saved = await this.logger.retrySaveUnsaved(this.peakRpm || 0);
      if (saved) {
        this.lastAutoSavedTrip = saved;
        this.showTripSavedBanner(saved);
        this.refreshHistoryCount();
      }
    } catch (e) {
      this.showAlert(
        'Повторное сохранение не удалось: ' + ((e && e.message) || e) + '\n\nВы можете выгрузить поездку из ОЗУ кнопкой CSV.',
        { title: 'Ошибка памяти' }
      );
    }
  }

  async _exportLastAutoSavedTrip(format) {
    try {
      const meta = this.lastAutoSavedTrip;
      if (meta && meta.id && !this.logger.hasUnsavedTrip) {
        const sameLive = this.logger.currentTripId === meta.id &&
          this.logger.records &&
          this.logger.records.length >= (meta.pointCount || 0) &&
          this.logger.records.length > 0;
        if (!sameLive) {
          const trip = await this.logger.storage.getTrip(meta.id);
          if (!trip || !trip.records || trip.records.length === 0) {
            this.showAlert('Поездка не найдена в памяти устройства (возможно, была удалена из истории).', { title: 'Экспорт лога' });
            return;
          }
          if (format === 'xlsx') {
            await this.logger.exportToXlsx(trip.records, trip.fileName, trip.columns, trip.flagRange);
          } else {
            await this.logger.exportToCsv(trip.records, trip.fileName, trip.columns, trip.flagRange);
          }
          return;
        }
      }
      if (format === 'xlsx') {
        await this.logger.exportToXlsx();
      } else {
        await this.logger.exportToCsv();
      }
    } catch (e) {
      this.showAlert('Ошибка экспорта поездки: ' + ((e && e.message) || e), { title: 'Экспорт лога' });
    }
  }

  async refreshHistoryCount() {
    try {
      const trips = await this.logger.storage.getAllTripsMeta();
      if (this.historyCount) this.historyCount.textContent = trips.length;
    } catch (e) {}
  }

  async openHistoryModal() {
    if (this.historyModal) this.historyModal.classList.add('open');
    await this.refreshHistory();
  }

  closeHistoryModal() {
    if (this.historyModal) this.historyModal.classList.remove('open');
  }

  async refreshHistory() {
    try {
      const trips = await this.logger.storage.getAllTripsMeta();
      if (this.historyCount) this.historyCount.textContent = trips.length;

      if (!this.historyList) return;

      this.historyList.innerHTML = '';
      if (trips.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state-card';
        empty.textContent = 'История поездок пуста';
        this.historyList.appendChild(empty);
        if (this.btnClearHistory) this.btnClearHistory.style.display = 'none';
        return;
      }

      if (this.btnClearHistory) this.btnClearHistory.style.display = '';
      const frag = document.createDocumentFragment();
      trips.forEach((t) => {
        const row = document.createElement('div');
        row.className = 'history-item';

        const info = document.createElement('div');
        info.className = 'history-info';

        const dateEl = document.createElement('span');
        dateEl.className = 'history-date';
        dateEl.textContent = t.dateStr || '';

        const metaEl = document.createElement('span');
        metaEl.className = 'history-meta';
        metaEl.textContent = `${t.pointCount || 0} точек • Пик: ${t.maxRpm || 0} об/мин`;

        info.appendChild(dateEl);
        info.appendChild(metaEl);

        const actions = document.createElement('div');
        actions.className = 'history-actions';

        const btnCsv = document.createElement('button');
        btnCsv.type = 'button';
        btnCsv.className = 'glass-btn btn-primary-glass btn-compact';
        btnCsv.setAttribute('data-trip-action', 'csv');
        btnCsv.setAttribute('data-trip-id', String(t.id));
        btnCsv.title = 'Скачать компактный CSV';
        btnCsv.textContent = 'CSV';

        const btnXlsx = document.createElement('button');
        btnXlsx.type = 'button';
        btnXlsx.className = 'glass-btn btn-glass-secondary btn-compact';
        btnXlsx.setAttribute('data-trip-action', 'xlsx');
        btnXlsx.setAttribute('data-trip-id', String(t.id));
        btnXlsx.title = 'Скачать таблицу Excel';
        btnXlsx.textContent = 'XLSX';

        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className = 'glass-btn btn-glass-danger btn-compact';
        btnDel.setAttribute('data-trip-action', 'delete');
        btnDel.setAttribute('data-trip-id', String(t.id));
        btnDel.title = 'Удалить';
        btnDel.textContent = '×';

        actions.appendChild(btnCsv);
        actions.appendChild(btnXlsx);
        actions.appendChild(btnDel);

        row.appendChild(info);
        row.appendChild(actions);
        frag.appendChild(row);
      });
      this.historyList.appendChild(frag);
    } catch (e) {
      if (this.historyList) {
        const errDiv = document.createElement('div');
        errDiv.className = 'empty-state-card';
        errDiv.style.color = 'var(--apple-rose)';
        errDiv.textContent = 'Ошибка: ' + (e && e.message ? e.message : e);
        this.historyList.innerHTML = '';
        this.historyList.appendChild(errDiv);
      }
    }
  }

  async exportHistoryTrip(id, format = 'csv') {
    try {
      const trip = await this.logger.storage.getTrip(id);
      if (trip && trip.records) {
        if (format === 'xlsx') {
          await this.logger.exportToXlsx(trip.records, trip.fileName, trip.columns, trip.flagRange);
        } else {
          await this.logger.exportToCsv(trip.records, trip.fileName, trip.columns, trip.flagRange);
        }
      }
    } catch (e) {
      this.showAlert("Ошибка экспорта: " + e.message, { title: "Ошибка экспорта" });
    }
  }

  async deleteHistoryTrip(id) {
    if (await this.showConfirm("Удалить эту поездку из памяти?", {
      title: "Удаление поездки",
      confirmText: "Удалить",
      danger: true
    })) {
      try {
        // Сбрасываем курсор чанков ДО deleteTrip(), чтобы параллельный чекпоинт не потерял чанки 0..N-1
        if (this.logger && this.logger.currentTripId === id) {
          this.logger._lastSavedRecordCount = 0;
          this.logger.lastSavedTrip = null;
          if (typeof this.logger.bumpStorageEpoch === 'function') this.logger.bumpStorageEpoch();
        }
        await this.logger.storage.deleteTrip(id);
        await this.refreshHistory();
      } catch (err) {
        this.showAlert('Ошибка удаления поездки: ' + ((err && err.message) || err), { title: 'История поездок' });
      }
    }
  }

  async readDtc() {
    if (!this.elm.isConnected) {
      this.showToast("Сначала подключитесь к адаптеру");
      return;
    }
    if (!this._isEcuChannelReady()) {
      this.showToast("Идёт инициализация или переподключение ЭБУ, подождите");
      return;
    }
    if (this.isActuatorBusy) {
      this.showToast("Шина K-Line занята завершением предыдущей команды, подождите");
      return;
    }

    this.isActuatorBusy = true;
    if (this.isNativeApp) this._syncNativeBgConfig();
    this._logSys('sys', 'ACTION readDtc()');
    this.dtcList.innerHTML = '<div class="empty-state-card">Опрос памяти ошибок ЭБУ...</div>';
    
    const prevPolling = this.isPolling || this.shouldBeConnected;
    await this.stopPolling();

    try {
      const errors = await this.m73.readDtcCodes();
      this.updateDockDtcBadge(errors.length);
      this._setDtcClearButtonMuted(errors.length === 0);
      if (errors.length === 0) {
        const hrs = this.m73.latestData && this.m73.latestData.timeSinceResetHours !== undefined
          ? `Время наработки после сброса: ${Number(this.m73.latestData.timeSinceResetHours).toFixed(1)} ч`
          : 'Память неисправностей чиста, все цепи исправны';
        this.dtcList.innerHTML = `
          <div class="dtc-clean-card">
            <div class="dtc-clean-shield" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
            </div>
            <div class="dtc-clean-body">
              <strong>Ошибок в ЭБУ не обнаружено</strong>
              <span>${hrs}</span>
            </div>
          </div>
        `;
      } else {
        this.dtcList.innerHTML = errors.map(e => {
          const badgeClass = e.isActive ? 'badge-health-danger' : 'badge-health-warn';
          const itemClass = e.isActive ? 'dtc-item dtc-item-active' : 'dtc-item dtc-item-stored';
          const statusLabel = e.statusText || 'Сохранённая';
          const hexByte = typeof e.statusByte === 'number'
            ? `0x${e.statusByte.toString(16).toUpperCase().padStart(2, '0')}`
            : '';
          const milBadge = (typeof e.statusByte === 'number' && (e.statusByte & 0x80) !== 0)
            ? '<span class="badge-health badge-health-danger" title="Запрос лампы Check Engine (бит 0x80)">MIL</span>'
            : '';
          return `
          <div class="${itemClass}">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; flex-wrap: wrap;">
              <div class="dtc-code" style="margin-bottom: 0;">${e.code}</div>
              <div style="display: flex; align-items: center; gap: 6px;">
                ${milBadge}
                <span class="badge-health ${badgeClass}"${hexByte ? ` title="statusOfDTC: ${hexByte}"` : ''}>${statusLabel}${hexByte ? ` (${hexByte})` : ''}</span>
              </div>
            </div>
            <div class="dtc-desc">${e.desc}</div>
          </div>
        `;
        }).join('');
      }
    } catch (err) {
      const errDiv = document.createElement('div');
      errDiv.className = 'empty-state-card';
      errDiv.style.color = 'var(--apple-rose)';
      errDiv.textContent = 'Ошибка чтения: ' + (err && err.message ? err.message : err);
      this.dtcList.innerHTML = '';
      this.dtcList.appendChild(errDiv);
    } finally {
      await this._finishBusy(prevPolling);
    }
  }

  async clearDtc() {
    if (!this.elm.isConnected) {
      this.showToast("Сначала подключитесь к адаптеру");
      return;
    }
    if (!this._isEcuChannelReady()) {
      this.showToast("Идёт инициализация или переподключение ЭБУ, подождите");
      return;
    }
    if (this.isActuatorBusy) {
      this.showToast("Шина K-Line занята завершением предыдущей команды, подождите");
      return;
    }
    if (!(await this.showConfirm("Вы действительно хотите сбросить ошибки в контроллере?", {
      title: "Сброс ошибок ЭБУ",
      confirmText: "Сбросить",
      danger: true
    }))) return;
    if (!this._isEcuChannelReady() || this.isActuatorBusy) return;
    
    this.isActuatorBusy = true;
    if (this.isNativeApp) this._syncNativeBgConfig();
    this._logSys('sys', 'ACTION clearDtc()');
    const prevPolling = this.isPolling || this.shouldBeConnected;
    await this.stopPolling();

    let clearedOk = false;
    let pendingAlert = null;
    try {
      const ok = await this.m73.clearDtcCodes();
      if (ok) {
        clearedOk = true;
        this.updateDockDtcBadge(0);
        this._setDtcClearButtonMuted(true);
      } else {
        pendingAlert = "Контроллер отклонил команду сброса";
      }
    } catch (err) {
      pendingAlert = "Ошибка сброса: " + err.message;
    } finally {
      await this._finishBusy(prevPolling && !clearedOk);
    }

    if (pendingAlert) {
      this.showAlert(pendingAlert, { title: "Сброс ошибок ЭБУ" });
    } else if (clearedOk && this._isEcuChannelReady()) {
      await this.readDtc();
      const titleEl = this.dtcList ? this.dtcList.querySelector('.dtc-clean-body strong') : null;
      if (titleEl) {
        titleEl.textContent = "Ошибки ЭБУ успешно сброшены";
        this.elm.log('info', 'Ошибки ЭБУ успешно сброшены');
      } else {
        this.elm.log('warn', 'Команда сброса принята ЭБУ, но после повторного чтения остались активные ошибки');
      }
    }
  }
  adjustRegulator(key, delta) {
    const limits = {
      idleRpm: { min: 600, max: 1800, unit: 'об/мин', elId: 'regValIdleRpm', toRaw: (v) => Math.round(v / 10) },
      rxx:     { min: 10,  max: 200,  unit: 'шагов',  elId: 'regValRxx',     toRaw: (v) => Math.round(v) },
      purge:   { min: 0,   max: 100,  unit: '%',      elId: 'regValPurge',   toRaw: (v) => Math.round(v) }
    };
    const cfg = limits[key];
    if (!cfg) return;

    this.regulatorValues[key] = Math.max(cfg.min, Math.min(cfg.max, this.regulatorValues[key] + delta));
    const el = document.getElementById(cfg.elId);
    if (el) {
      el.textContent = cfg.unit === '%' ? `${this.regulatorValues[key]}%` : `${this.regulatorValues[key]} ${cfg.unit}`;
    }

    // Если этот регулятор уже удерживается — сразу обновляем целевой байт и взводим флаг мгновенной отправки в _pollLoop
    // без блокировки isActuatorBusy, чтобы кнопка «Штатно (ЭБУ)» срабатывала мгновенно в любую долю секунды!
    if (this.activeRegulator && this.activeRegulator.key === key) {
      this.activeRegulator.rawByte = cfg.toRaw(this.regulatorValues[key]);
      this._forceRegulatorSend = true;
    }
  }

  async applyRegulator(key) {
    if (!this.elm.isConnected) {
      this.showToast("Адаптер не подключен к ЭБУ");
      return;
    }
    if (!this._isEcuChannelReady()) {
      this.showToast("Идёт инициализация или переподключение ЭБУ, подождите");
      return;
    }
    if (this.isActuatorBusy) return;

    const map = {
      idleRpm: { idHex: '42', toRaw: (v) => Math.round(v / 10), statusId: 'regStatusIdleRpm', cardId: 'regCardIdleRpm' },
      rxx:     { idHex: '41', toRaw: (v) => Math.round(v),      statusId: 'regStatusRxx',     cardId: 'regCardRxx' },
      purge:   { idHex: '43', toRaw: (v) => Math.round(v),      statusId: 'regStatusPurge',   cardId: 'regCardPurge' }
    };
    const cfg = map[key];
    if (!cfg) return;

    // 1. Запрашиваем неблокирующее подтверждение ДО остановки опроса и блокировки канала,
    // чтобы цикл _pollLoop() продолжал поддерживать K-Line сессию запросами 3E
    if (!(await this.showConfirm("Внимание! Ручное управление уставками разрешено выполнять только на стоянке автомобиля. Применить выбранное значение?", {
      title: "Управление уставкой",
      confirmText: "Установить"
    }))) {
      return;
    }
    if (!this._isEcuChannelReady() || this.isActuatorBusy || document.visibilityState === 'hidden') return;

    const startTab = this.currentTab;
    this.isActuatorBusy = true;
    if (this.isNativeApp) this._syncNativeBgConfig();
    this._cancelRegulatorRequested = false;
    this._logSys('sys', `ACTION applyRegulator(${key}, val=${this.regulatorValues[key]})`);
    const prevPolling = this.isPolling || this.shouldBeConnected;
    await this.stopPolling();

    const isRegAborted = () => Boolean(
      this._cancelRegulatorRequested ||
      !this.elm.isConnected ||
      document.visibilityState === 'hidden' ||
      this.currentTab !== startTab
    );

    let pendingAlert = null;
    try {
      // 2. Если уже удерживается регулятор — сначала возвращаем управление ЭБУ (30 <ID> 00),
      // чтобы запрос безопасности 21 01 не накладывался на активный подрежим IOControl в М73
      if (this.activeRegulator) {
        const prevKey = this.activeRegulator.key;
        const prevIdHex = this.activeRegulator.idHex;
        this._regHoldFailCount = 0;
        this.activeRegulator = null;
        this._updateRegulatorUI(prevKey, false);
        try {
          const prevOk = await this.m73.releaseActuatorControl(prevIdHex);
          if (prevOk === false) {
            this.elm.log('warn', 'Возврат управления регулятором не подтверждён ЭБУ (М73 снимет удержание автоматически по таймауту ~2–3 с).');
          }
        } catch (e) {}
      }

      if (isRegAborted()) {
        this._updateRegulatorUI(key, false);
        return;
      }

      // 3. Опрашиваем свежий кадр 21 01 и убеждаемся, что автомобиль стоит на месте
      const freshData = await this._readFresh2101ForSafety({ checkRegCancel: true });

      if (!freshData) {
        if (isRegAborted()) {
          this._updateRegulatorUI(key, false);
          return;
        }
        pendingAlert = "Не удалось проверить текущую скорость автомобиля (ЭБУ не ответил на запрос 21 01). Проверьте зажигание.";
        return;
      }
      if (freshData.speed > 0) {
        pendingAlert = "Внимание! Ручное управление уставками разрешено только на стоянке (скорость 0 км/ч). При движении автомобиля управление блокируется в целях безопасности.";
        return;
      }

      // Если во время проверки пользователь переключил вкладку, свернул приложение или нажал «Штатно (ЭБУ)» — выходим
      if (isRegAborted()) {
        this._updateRegulatorUI(key, false);
        return;
      }

      const rawByte = cfg.toRaw(this.regulatorValues[key]);
      const sent = await this.m73.setActuatorSetpoint(cfg.idHex, rawByte, {
        keepBusConfig: true,
        isCancelled: () => isRegAborted()
      });

      // Если отмена пришла до отправки 30.. — просто восстанавливаем шину без лишнего releaseActuatorControl
      if (sent === false) {
        this.activeRegulator = null;
        this._updateRegulatorUI(key, false);
        await this.m73.restoreRegulatorBusConfig();
      } else if (this._cancelRegulatorRequested) {
        // Если во время ожидания ответа пользователь нажал «Штатно (ЭБУ)» или сменил вкладку — немедленно возвращаем управление ЭБУ
        this._pendingReleases.add(cfg.idHex); // уставка уже ушла — вернуть управление в _finishBusy()
        this.activeRegulator = null;
        this._updateRegulatorUI(key, false);
      } else {
        const latestByte = cfg.toRaw(this.regulatorValues[key]);
        this._regHoldFailCount = 0;
        this.activeRegulator = { key, idHex: cfg.idHex, rawByte: latestByte };
        this._updateRegulatorUI(key, true);
        if (this.isNativeApp) this._syncNativeBgConfig();
      }
    } catch (err) {
      await this.m73.restoreRegulatorBusConfig();
      pendingAlert = "Ошибка установки параметра: " + err.message;
    } finally {
      if (!this.activeRegulator && this._pendingReleases.size === 0) {
        await this.m73.restoreRegulatorBusConfig();
      }
      await this._finishBusy(prevPolling);
      if (pendingAlert) {
        this._saveRawLogSnapshot('regulator_error', { minIntervalMs: 15000 });
        this.showAlert(pendingAlert, { title: "Управление уставкой" });
      }
    }
  }

  // Отправляет отложенные «30 <ID> 00» (отмена пришла, пока канал был занят) и освобождает канал
  async _finishBusy(prevPolling, options = null) {
    const forceRestartPolling = Boolean(options && options.forceRestartPolling);
    let runDeferredReinit = false;
    let runDeferredRestore = false;
    const canTouchBus = () => Boolean(
      this.elm.isConnected &&
      !this._disconnecting &&
      !this.userExplicitDisconnect &&
      !this.isReconnecting &&
      !this.connecting
    );
    try {
      const ids = [...this._pendingReleases];
      this._pendingReleases.clear();
      if (canTouchBus() && this.m73 && this.m73.isInitialized) {
        for (const id of ids) {
          if (!canTouchBus()) break;
          try {
            const ok = await this.m73.releaseActuatorControl(id);
            if (ok === false) {
              this.elm.log('warn', 'Возврат управления регулятором не подтверждён ЭБУ (М73 снимет удержание автоматически по таймауту ~2–3 с).');
            }
          } catch (e) {}
        }
      }
      if (this._deferredTerminalReinit && canTouchBus()) {
        this._deferredTerminalReinit = false;
        this._deferredTerminalRestore = false;
        this._terminalDirtySession = false;
        this._terminalNeedsFullReinit = false;
        this._lastTerminalHeaderCmd = null;
        runDeferredReinit = true;
      } else if (this._deferredTerminalRestore && canTouchBus()) {
        this._deferredTerminalRestore = false;
        this._terminalDirtySession = false;
        this._lastTerminalHeaderCmd = null;
        runDeferredRestore = true;
      }
      if (runDeferredRestore && canTouchBus()) {
        try {
          for (const cmd of [...ItelmaM73Protocol.CORE_ELM_CMDS, "AT H0", "AT SH 81 10 F1"]) {
            if (!canTouchBus()) break;
            await this.elm.send(cmd, 500);
          }
        } catch (e) {
          if (this.m73) this.m73._busConfigDirty = true;
        }
      }
    } finally {
      this.isActuatorBusy = false;
      if (this.isNativeApp) this._syncNativeBgConfig();
      if (runDeferredReinit && canTouchBus()) {
        this._reinitAfterTerminal();
      } else {
        if (prevPolling && canTouchBus() && (forceRestartPolling || (this.m73 && this.m73.isInitialized))) {
          this.startContinuousPolling();
        }
      }
    }
  }

  async releaseRegulator(key) {
    const idMap = { idleRpm: '42', rxx: '41', purge: '43' };
    const idHex = idMap[key];
    if (!idHex) return;
    this._logSys('sys', `ACTION releaseRegulator(${key}, busy=${this.isActuatorBusy ? 1 : 0})`);

    // Взводим флаг отмены ТОЛЬКО если отменяется текущий активный регулятор (или активного ещё нет — отменяем applyRegulator),
    // чтобы нажатие «Штатно (ЭБУ)» на неактивной карточке не парализовало удержание другого активного регулятора
    const wasActive = Boolean(this.activeRegulator && this.activeRegulator.key === key);
    const otherRegulatorActive = Boolean(this.activeRegulator && this.activeRegulator.key !== key);
    if (!otherRegulatorActive) {
      this._cancelRegulatorRequested = true;
      this._forceRegulatorSend = false;
      this._regHoldFailCount = 0;
    }
    if (wasActive) {
      this.activeRegulator = null;
      if (this.isNativeApp) this._syncNativeBgConfig();
    }
    this._updateRegulatorUI(key, false);

    // Канал занят: добавляем в очередь возврата только если уставка реально активна
    // (если applyRegulator ещё на этапе 21 01, он отменится по _cancelRegulatorRequested без лишнего 30 <ID> 00;
    // если уже отправил 30 <ID> 07 — сам поставит idHex в _pendingReleases)
    if (this.isActuatorBusy) {
      if (wasActive) {
        this._pendingReleases.add(idHex);
      }
      return;
    }
    if (!this._isEcuChannelReady()) {
      return;
    }
    this.isActuatorBusy = true;

    const prevPolling = this.isPolling || this.shouldBeConnected;
    await this.stopPolling();

    try {
      if (this.elm.isConnected) {
        const ok = await this.m73.releaseActuatorControl(idHex);
        if (ok === false) {
          this.elm.log('warn', 'Возврат управления регулятором не подтверждён ЭБУ (М73 снимет удержание автоматически по таймауту ~2–3 с).');
        }
      }
    } catch (e) {} finally {
      if (!this.activeRegulator) {
        this._cancelRegulatorRequested = false;
      }
      await this._finishBusy(prevPolling);
    }
  }

  _updateRegulatorUI(key, isActive) {
    const uiMap = {
      idleRpm: { statusId: 'regStatusIdleRpm', cardId: 'regCardIdleRpm' },
      rxx:     { statusId: 'regStatusRxx',     cardId: 'regCardRxx' },
      purge:   { statusId: 'regStatusPurge',   cardId: 'regCardPurge' }
    };
    const cfg = uiMap[key];
    if (!cfg) return;
    const statusEl = document.getElementById(cfg.statusId);
    const cardEl = document.getElementById(cfg.cardId);
    if (statusEl) {
      statusEl.innerHTML = isActive ? '<span class="badge-dot"></span>Удерживается' : '<span class="badge-dot"></span>Штатно (ЭБУ)';
      statusEl.className = `badge-health ${isActive ? 'badge-health-ok' : 'badge-health-neutral'}`;
    }
    if (cardEl) {
      cardEl.classList.toggle('regulator-active', isActive);
    }
  }

  async testActuator(testType, btnEl = null) {
    if (!this.elm.isConnected) {
      this.showToast("Адаптер не подключен к ЭБУ");
      return;
    }
    if (!this._isEcuChannelReady()) {
      this.showToast("Идёт инициализация или переподключение ЭБУ, подождите");
      return;
    }
    if (this.isActuatorBusy) {
      this.showToast("Идёт тест механизма, подождите");
      return;
    }

    // Вентиляторы 1 и 2 скорости и лампа Check Engine безопасны и разрешены в том числе на заведённом двигателе (на стоянке)
    const ALLOWED_ON_RUNNING_ENGINE = new Set(['fan1_on', 'fan2_on', 'mil_test']);
    const allowRunning = ALLOWED_ON_RUNNING_ENGINE.has(testType);

    // 1. Запрашиваем неблокирующее подтверждение ДО остановки опроса и блокировки шины
    let confirmMsg;
    if (testType === 'starter_on') {
      confirmMsg = "ВНИМАНИЕ! Тест реле блокировки стартера (ID 0E).\n\nПеред запуском убедитесь, что КПП находится на НЕЙТРАЛИ, стояночный тормоз затянут, двигатель заглушен (0 об/мин), а зажигание включено. Продолжить?";
    } else if (allowRunning) {
      confirmMsg = "Внимание! Тест механизма разрешено выполнять на стоянке автомобиля (скорость 0 км/ч). Запустить проверку?";
    } else {
      confirmMsg = "Внимание! Тест этого механизма разрешено выполнять только на стоянке при заглушенном двигателе (0 об/мин) и включенном зажигании. Запустить тест?";
    }
    if (!(await this.showConfirm(confirmMsg, {
      title: testType === 'starter_on' ? "Тест реле стартера" : "Тест механизма",
      confirmText: "Запустить",
      danger: testType === 'starter_on'
    }))) {
      return;
    }
    if (!this._isEcuChannelReady() || this.isActuatorBusy || document.visibilityState === 'hidden') return;

    const startTab = this.currentTab;
    this.isActuatorBusy = true;
    if (this.isNativeApp) this._syncNativeBgConfig();
    this._cancelRegulatorRequested = false;
    if (this.m73) this.m73._abortActuatorTest = false;
    this._logSys('sys', `ACTION testActuator(${testType})`);
    const prevPolling = this.isPolling || this.shouldBeConnected;
    await this.stopPolling();

    const isAbortedBeforeRun = () => Boolean(
      this._cancelRegulatorRequested ||
      (this.m73 && this.m73._abortActuatorTest) ||
      !this.elm.isConnected ||
      document.visibilityState === 'hidden' ||
      this.currentTab !== startTab
    );

    let pendingAlert = null;
    try {
      // Если был активен плавный регулятор — сначала отпускаем его
      if (this.activeRegulator) {
        const prevKey = this.activeRegulator.key;
        const prevIdHex = this.activeRegulator.idHex;
        this._regHoldFailCount = 0;
        this.activeRegulator = null;
        this._updateRegulatorUI(prevKey, false);
        try {
          const prevOk = await this.m73.releaseActuatorControl(prevIdHex);
          if (prevOk === false) {
            this.elm.log('warn', 'Возврат управления регулятором не подтверждён ЭБУ (М73 снимет удержание автоматически по таймауту ~2–3 с).');
          }
        } catch (e) {}
      }

      if (isAbortedBeforeRun()) return;

      // 2. Сразу после подтверждения опрашиваем свежий кадр 21 01 (обязательная проверка реальных оборотов и скорости)
      const freshData = await this._readFresh2101ForSafety({ checkRegCancel: true });

      if (isAbortedBeforeRun()) return;

      if (!freshData) {
        pendingAlert = "Не удалось считать текущее состояние двигателя (ЭБУ не ответил на запрос 21 01). Проверьте, включено ли зажигание.";
        return;
      }

      // 3. Проверка условий безопасности:
      // - Для всех тестов обязательна стоянка автомобиля (speed === 0)
      // - Для форсунок, катушек, бензонасоса, кондиционера и стартера двигатель должен быть заглушен (rpm === 0)
      if (freshData.speed > 0) {
        pendingAlert = "Внимание! Любые тесты исполнительных механизмов разрешены только на СТОЯНКЕ автомобиля (скорость 0 км/ч)!";
        return;
      }
      if (!allowRunning && freshData.rpm > 0) {
        pendingAlert = "Внимание! Тесты форсунок, катушек зажигания, бензонасоса, кондиционера и стартера разрешены только при ЗАГЛУШЕННОМ двигателе (0 об/мин) и включенном зажигании!\n\nНа заведённом моторе разрешены тесты Вентиляторов 1/2 и Лампы Check Engine.";
        return;
      }

      // 4. Даем шине 150 мс тишины для исключения коллизий пакетов
      await this.delay(150);
      if (isAbortedBeforeRun()) return;

      const origBtnHtml = btnEl ? btnEl.innerHTML : '';
      const itemCard = btnEl ? btnEl.closest('.actuator-item-glass, .actuator-card-compact') : null;
      if (btnEl) {
        btnEl.disabled = true;
        const isCompact = btnEl.classList.contains('btn-sm');
        btnEl.innerHTML = isCompact ? '<span class="act-spinner" style="margin: 0;"></span>' : '<span class="act-spinner"></span>Активно...';
        btnEl.classList.add('actuator-btn-running');
      }
      if (itemCard) itemCard.classList.add('actuator-item-running');

      try {
        this._setConnectionStatus("Выполняется тест исполнительного механизма...", 'info');
        await this.m73.runActuatorTest(testType);
      } catch (err) {
        pendingAlert = "Ошибка выполнения теста: " + err.message;
      } finally {
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.innerHTML = origBtnHtml;
          btnEl.classList.remove('actuator-btn-running');
        }
        if (itemCard) itemCard.classList.remove('actuator-item-running');
        if (this.elm.isConnected && !this._disconnecting && !this.isReconnecting && !this.connecting) {
          this._setConnectionStatus("Подключено к ЭБУ", 'normal');
        }
      }
    } finally {
      await this._finishBusy(prevPolling);
      if (pendingAlert) {
        this._saveRawLogSnapshot('actuator_error', { minIntervalMs: 15000 });
        this.showAlert(pendingAlert, { title: "Тест механизма" });
      }
    }
  }


  async resetWithInit() {
    if (!this.elm.isConnected) {
      this.showToast("Адаптер не подключен");
      return;
    }
    if (!this._isEcuChannelReady()) {
      this.showToast("Идёт инициализация или переподключение ЭБУ, подождите");
      return;
    }
    if (this.isActuatorBusy) {
      this.showToast("Идёт тест механизма, подождите");
      return;
    }

    // 1. Запрашиваем неблокирующее подтверждение ДО остановки шины и блокировки канала
    if (!(await this.showConfirm("Внимание! Будут сброшены таблицы самообучения топлива и угла зажигания М73 к заводским значениям. Двигатель должен быть заглушен, зажигание включено. Продолжить?", {
      title: "Сброс с инициализацией",
      confirmText: "Сбросить ЭБУ",
      danger: true
    }))) {
      return;
    }
    if (!this._isEcuChannelReady() || this.isActuatorBusy || document.visibilityState === 'hidden') return;

    const startTab = this.currentTab;
    this.isActuatorBusy = true;
    if (this.isNativeApp) this._syncNativeBgConfig();
    this._cancelRegulatorRequested = false;
    if (this.m73) this.m73._abortActuatorTest = false;
    this._logSys('sys', 'ACTION resetWithInit()');
    const prevPolling = this.isPolling || this.shouldBeConnected;
    await this.stopPolling();

    const isAbortedBeforeReset = () => Boolean(
      this._cancelRegulatorRequested ||
      (this.m73 && this.m73._abortActuatorTest) ||
      !this.elm.isConnected ||
      document.visibilityState === 'hidden' ||
      this.currentTab !== startTab
    );

    let sessionEnded = false;
    let pendingAlert = null;
    try {
      // Если был активен плавный регулятор — сначала возвращаем управление ЭБУ до чтения 21 01 и сброса
      if (this.activeRegulator) {
        const prevKey = this.activeRegulator.key;
        const prevIdHex = this.activeRegulator.idHex;
        this._regHoldFailCount = 0;
        this.activeRegulator = null;
        this._updateRegulatorUI(prevKey, false);
        try {
          const prevOk = await this.m73.releaseActuatorControl(prevIdHex);
          if (prevOk === false) {
            this.elm.log('warn', 'Возврат управления регулятором не подтверждён ЭБУ (М73 снимет удержание автоматически по таймауту ~2–3 с).');
          }
        } catch (e) {}
      }

      if (isAbortedBeforeReset()) return;

      // 2. Опрашиваем актуальный статус перед сбросом (проверка заглушен ли мотор и стоит ли машина)
      const freshData = await this._readFresh2101ForSafety({ checkRegCancel: true });

      if (isAbortedBeforeReset()) return;

      if (!freshData) {
        pendingAlert = "Не удалось проверить состояние двигателя (нет ответа от ЭБУ). Проверьте, включено ли зажигание.";
        return;
      }

      // 3. Проверка условий безопасности: сброс ЭБУ разрешен ТОЛЬКО при RPM == 0 и SPEED == 0
      if (freshData.rpm > 0 || freshData.speed > 0) {
        pendingAlert = "Внимание! Сброс ЭБУ с инициализацией разрешен только на СТОЯНКЕ (скорость 0 км/ч) при ЗАГЛУШЕННОМ двигателе (обороты 0) и включенном зажигании!\n\nПерезапуск контроллера при заведённом двигателе или во время движения строго запрещен.";
        return;
      }

      if (isAbortedBeforeReset()) return;

      this._resettingEcu = true;
      const resetStatus = await this.m73.resetWithInit();
      if (resetStatus === 'ok') {
        // После сброса ЭБУ закрывает диагностическую сессию — опрос продолжать бессмысленно
        sessionEnded = true;
        this._connectSeq++;
        this.userExplicitDisconnect = true;
        this.shouldBeConnected = false;
        pendingAlert = "Сброс с инициализацией подтверждён ЭБУ (51 01)! Выключите зажигание на 10 секунд, затем включите и подключитесь заново.";
        if (this.btnConnect) this.btnConnect.disabled = true;
        try {
          await this.elm.disconnect();
          await this.handleDisconnectedState();
        } finally {
          if (this.btnConnect) this.btnConnect.disabled = false;
        }
      } else if (resetStatus === 'uncertain') {
        sessionEnded = true;
        this._connectSeq++;
        this.userExplicitDisconnect = true;
        this.shouldBeConnected = false;
        pendingAlert = "Команда сброса (11 01) отправлена, но ЭБУ перезагрузился без ответного кадра (или не ответил). Выключите зажигание на 10 секунд, затем включите, подключитесь заново и проверьте счётчик времени после сброса.";
        if (this.btnConnect) this.btnConnect.disabled = true;
        try {
          await this.elm.disconnect();
          await this.handleDisconnectedState();
        } finally {
          if (this.btnConnect) this.btnConnect.disabled = false;
        }
      } else {
        this._saveRawLogSnapshot('ecu_reset_failed', { minIntervalMs: 10000 });
        pendingAlert = "ЭБУ отклонил команду сброса или произошла ошибка обмена (подробности во вкладке «Терминал»).";
      }
    } catch (err) {
      pendingAlert = "Ошибка сброса: " + err.message;
    } finally {
      this._resettingEcu = false;
      if (sessionEnded) {
        this._pendingReleases.clear();
        this.isActuatorBusy = false;
        if (this.isNativeApp) this._syncNativeBgConfig();
      } else {
        await this._finishBusy(prevPolling);
      }
      if (pendingAlert) this.showAlert(pendingAlert, { title: "Сброс с инициализацией" });
    }
  }

  async _reinitAfterTerminal() {
    if (this.isActuatorBusy || this.connecting || this.isReconnecting || this._disconnecting || !this.elm.isConnected) return;
    this.isActuatorBusy = true;
    this._nativeSuffixSynced = false;
    this._lastSyncedNativeSuffix = null;
    if (this.isNativeApp) this._syncNativeBgConfig();
    this._logSys('sys', 'ACTION _reinitAfterTerminal()');
    const prevPolling = this.isPolling || this.shouldBeConnected;
    await this.stopPolling();
    let reinitOk = false;
    try {
      if (this.m73) this.m73.isInitialized = false;
      const ok = await this.m73.initEcu();
      reinitOk = ok !== false && Boolean(this.m73 && this.m73.isInitialized);
      if (!reinitOk && this.elm.isConnected && !this._disconnecting && !this.isReconnecting) {
        this._setConnectionStatus("ЭБУ не отвечает — проверьте зажигание", 'warn');
        this.connIndicator.className = 'status-pulse reconnecting';
      }
    } catch (e) {
      this.elm.log('warn', 'Не удалось переинициализировать ЭБУ после команды терминала: ' + (e && e.message ? e.message : e));
      if (this.elm.isConnected && !this._disconnecting && !this.isReconnecting) {
        this._setConnectionStatus("ЭБУ не отвечает — проверьте зажигание", 'warn');
        this.connIndicator.className = 'status-pulse reconnecting';
      }
    } finally {
      // Даже если ЭБУ не ответил (зажигание выключено) — запускаем _pollLoop для автоматического восстановления при включении
      await this._finishBusy(prevPolling, { forceRestartPolling: !reinitOk });
    }
  }

  async _restoreTerminalBusConfig() {
    if (this.isActuatorBusy || this.connecting || this.isReconnecting || this._disconnecting || !this.elm.isConnected) return;
    this.isActuatorBusy = true;
    if (this.isNativeApp) this._syncNativeBgConfig();
    const prevPolling = this.isPolling || this.shouldBeConnected;
    await this.stopPolling();
    try {
      for (const cmd of [...ItelmaM73Protocol.CORE_ELM_CMDS, "AT H0", "AT SH 81 10 F1"]) {
        if (!this.elm.isConnected || this._disconnecting || this.isReconnecting) break;
        await this.elm.send(cmd, 500);
      }
      if (this.m73) this.m73._busConfigDirty = false;
    } catch (e) {
      if (this.m73) this.m73._busConfigDirty = true;
    } finally {
      await this._finishBusy(prevPolling);
    }
  }

  switchTab(tabId) {
    const prevTab = this.currentTab;
    if (prevTab !== tabId) {
      this._logSys('sys', `TAB_SWITCH ${prevTab} -> ${tabId} conn=${this.elm.isConnected ? 1 : 0} poll=${this.isPolling ? 1 : 0} busy=${this.isActuatorBusy ? 1 : 0} reg=${this.activeRegulator ? this.activeRegulator.key : 'none'}`);
    }
    if (prevTab === 'tab-actuators' && tabId !== 'tab-actuators') {
      if (this.activeRegulator) {
        this.releaseRegulator(this.activeRegulator.key);
      } else if (this.isActuatorBusy) {
        this._cancelRegulatorRequested = true;
        if (this.m73) this.m73._abortActuatorTest = true;
      }
    }
    if (prevTab === 'tab-terminal' && tabId !== 'tab-terminal' && this._terminalDirtySession && this.elm.isConnected) {
      const needsFullReinit = this._terminalNeedsFullReinit;
      if (needsFullReinit) {
        if (this.isActuatorBusy) {
          // Канал занят ручной командой из терминала — переинициализация выполнится в _finishBusy()
          this._deferredTerminalReinit = true;
        } else {
          this._terminalDirtySession = false;
          this._terminalNeedsFullReinit = false;
          this._lastTerminalHeaderCmd = null;
          this._reinitAfterTerminal();
        }
      } else if (this.isActuatorBusy) {
        // Не вбрасываем AT-команды посреди занятой шины — восстановим в _finishBusy()
        this._deferredTerminalRestore = true;
      } else if (!this._disconnecting && !this.isReconnecting && !this.connecting) {
        this._terminalDirtySession = false;
        this._lastTerminalHeaderCmd = null;
        if (this.m73) this.m73._busConfigDirty = true;
        this._restoreTerminalBusConfig();
      }
    }
    this.currentTab = tabId;
    if (prevTab !== tabId) {
      this._wakeNativeStream();
    }
    if (tabId === 'tab-adc') {
      this._o2AdcWindow = [];
      this._o2OutSince = 0;
      this._o2_2OutSince = 0;
    }
    const isTelemetryTab = tabId === 'tab-dashboard' || tabId === 'tab-adc';
    if (prevTab !== tabId && this.logger) {
      if (!isTelemetryTab) {
        this.logger.resetCadence();
        this._updateText(this.hzValue, "0.0");
      } else if (prevTab !== 'tab-dashboard' && prevTab !== 'tab-adc') {
        this.logger.resetCadence();
      }
    }
    if (this.logger && this.logger.isRecording) {
      if (tabId === 'tab-dashboard') {
        this._updateText(this.loggerStatsText, `Идёт запись • ${this.logger.records.length} точек (${this.logger.currentHz} Гц)`);
      } else {
        this._updateText(this.loggerStatsText, `Запись на паузе (откройте «Панель») • ${this.logger.records.length} точек`);
      }
    }
    document.querySelectorAll('.tab-pane').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.dock-item').forEach(el => el.classList.remove('active'));

    const targetContent = document.getElementById(tabId);
    const targetNav = document.querySelector(`[data-tab="${tabId}"]`);
    if (targetContent) targetContent.classList.add('active');
    if (targetNav) targetNav.classList.add('active');

    if (tabId === 'tab-dashboard') {
      if (this.m73 && this.m73.latestData && this.m73._lastFrame2101At > 0) {
        this.updateDashboardUI(this.m73.latestData, { skipOscFeed: true });
      }
      if (this.widgetManager) {
        this.widgetManager.drawOscilloscope();
        this.widgetManager.ensureOscLoop();
      }
    } else if (this.widgetManager) {
      this.widgetManager.stopOscLoop();
    }

    // Обновляем позицию скользящей стеклянной капсулы (Liquid Glider) в нижнем доке
    const dock = document.querySelector('.liquid-dock');
    const tabOrder = ['tab-dashboard', 'tab-dtc', 'tab-adc', 'tab-actuators', 'tab-terminal'];
    const tabIdx = tabOrder.indexOf(tabId);
    if (dock && tabIdx !== -1) {
      dock.style.setProperty('--dock-active-index', String(tabIdx));
    }

    // Гарантированно открываем док при переключении вкладки и перезапускаем таймер
    if (this.resetDockTimer) {
      this.resetDockTimer();
    } else if (dock) {
      dock.classList.remove('dock-hidden');
    }

    // Кнопка настройки виджетов в шапке доступна только на приборной панели
    const btnCustomize = document.getElementById('btnCustomizeDash');
    if (btnCustomize) {
      btnCustomize.style.display = tabId === 'tab-dashboard' ? 'inline-flex' : 'none';
    }
    if (tabId !== 'tab-dashboard' && this.widgetManager && this.widgetManager.isEditMode) {
      this.widgetManager.exitEditMode();
    }

    if (tabId === 'tab-terminal') this.renderTerminal();
    if (this.isNativeApp) this._syncNativeBgConfig();
  }

  /**
   * Интеллектуальное автоскрытие нижнего парящего дока (v54.7):
   * 1) При скролле вниз док мгновенно и мягко прячется, чтобы не перекрывать нижние карточки и кнопки.
   * 2) При скролле вверх, тапе по экрану или нажатии на нижний стеклянный хэндл (#dockPeekHandle) — мгновенно всплывает.
   * 3) Через 4 секунды покоя в режиме HUD плавно уезжает вниз.
   */
  initDockAutoHide() {
    const dock = document.querySelector('.liquid-dock');
    if (!dock) return;

    let hideTimer = null;
    let dockShowRaf = 0;
    let lastScrollTop = 0;
    let isInputFocused = false;
    const INACTIVITY_MS = 4000;

    // Скрываем док только при фокусе в реальных текстовых полях (не на чекбоксах и <select>)
    const isEditableEl = (el) => Boolean(
      el && el.matches && el.matches('textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"])')
    );

    const showDock = () => {
      if (isInputFocused || !dock.classList.contains('dock-hidden') || dockShowRaf) return;
      const run = () => {
        dockShowRaf = 0;
        if (!isInputFocused) dock.classList.remove('dock-hidden');
      };
      if (typeof requestAnimationFrame === 'function') {
        dockShowRaf = requestAnimationFrame(run);
      } else {
        run();
      }
    };

    const hideDock = () => {
      if (this.widgetManager && this.widgetManager.isEditMode) return;
      const modalOpen = document.querySelector('.modal-backdrop.open');
      if (modalOpen && !isInputFocused) return;
      if (dockShowRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(dockShowRaf);
        dockShowRaf = 0;
      }

      dock.classList.add('dock-hidden');
    };

    const resetTimer = (ev) => {
      if (isInputFocused || (ev && isEditableEl(ev.target))) return;
      showDock();
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(hideDock, INACTIVITY_MS);
    };

    // Прячем док и peek-handle при фокусе в поле ввода (например #terminalInput), чтобы они не перекрывали клавиатуру iOS
    document.addEventListener('focusin', (e) => {
      if (isEditableEl(e.target)) {
        isInputFocused = true;
        if (hideTimer) clearTimeout(hideTimer);
        dock.classList.add('dock-hidden');
        if (document.body) document.body.classList.add('keyboard-open');
      }
    });
    document.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!isEditableEl(document.activeElement)) {
          isInputFocused = false;
          if (document.body) document.body.classList.remove('keyboard-open');
          resetTimer();
        }
      }, 80);
    });

    // Слушаем касания/клики и клавиши вне полей ввода (без дублирования touchstart + pointerdown + click)
    ['pointerdown', 'keydown'].forEach(ev => {
      window.addEventListener(ev, resetTimer, { passive: true, capture: true });
    });

    const scrollView = document.querySelector('.app-scroll-view');
    if (scrollView) {
      scrollView.addEventListener('scroll', () => {
        const st = scrollView.scrollTop || 0;
        if (st > lastScrollTop + 12 && st > 48) {
          // Скролл вниз — сразу прячем док, чтобы не загораживал нижние карточки
          if (hideTimer) clearTimeout(hideTimer);
          hideDock();
        } else if (st < lastScrollTop - 8 || st <= 20) {
          // Скролл вверх или возврат к началу — показываем док
          resetTimer();
        }
        lastScrollTop = Math.max(0, st);
      }, { passive: true });
    }

    if (this.dockPeekHandle) {
      this.dockPeekHandle.addEventListener('click', (e) => {
        e.stopPropagation();
        resetTimer();
      });
    }

    dock.addEventListener('mouseenter', () => {
      if (hideTimer) clearTimeout(hideTimer);
      showDock();
    });
    dock.addEventListener('mouseleave', () => {
      resetTimer();
    });

    resetTimer();

    this.resetDockTimer = resetTimer;
    this.showDock = showDock;
    this.hideDock = hideDock;
  }

  /**
   * Flight Recorder терминала (v57.2):
   * Записывает все сырые события в кольцевой буфер O(1) на 45 000 записей без форматирования
   * и без DOM-мутаций, пока вкладка «Терминал» не открыта (нулевое влияние на Гц опроса).
   */
  _logSys(type, msg, meta = null) {
    this.appendTerminal(type, msg, meta);
  }

  _getRawLogContext() {
    const devName = (this.elm && this.elm.device && this.elm.device.name) ? this.elm.device.name : '—';
    const regStr = this.activeRegulator ? `${this.activeRegulator.key}(${this.activeRegulator.idHex}=${this.activeRegulator.rawByte})` : 'none';
    const rawTripStart = (this.logger && this.logger.startWallTime) ? this.logger.startWallTime : null;
    const tripStartedAt = (rawTripStart && this.rawLogger && rawTripStart >= this.rawLogger.startedAt) ? rawTripStart : null;
    return {
      deviceName: devName,
      suffixSupported: this.m73 ? this.m73.singleFrameSuffixSupported : null,
      activeTab: this.currentTab,
      connectedAt: this._connectedAt || null,
      tripStartedAt,
      stateSummary: `conn=${this.elm && this.elm.isConnected ? 1 : 0} init=${this.m73 && this.m73.isInitialized ? 1 : 0} poll=${this.isPolling ? 1 : 0} busy=${this.isActuatorBusy ? 1 : 0} reconn=${this.isReconnecting ? 1 : 0} rec=${this.logger && this.logger.isRecording ? 1 : 0} reg=${regStr} vis=${document.visibilityState}`
    };
  }

  async _saveRawLogSnapshot(reason = 'auto', options = {}) {
    if (!this.rawLogger) return null;
    try {
      const saved = await this.rawLogger.persistSnapshot(this._getRawLogContext(), reason, options);
      if (saved) {
        this.refreshRawLogHistoryCount();
      }
      return saved;
    } catch (e) {
      return null;
    }
  }

  _updateTerminalStatsUI() {
    if (!this.terminalStatsText || !this.rawLogger) return;
    const st = this.rawLogger.stats;
    const total = this.rawLogger.count;
    const droppedPart = this.rawLogger.dropped > 0 ? ` (кольцо +${this.rawLogger.dropped})` : '';
    const errPart = st.err > 0 ? ` • Ошибок: ${st.err}` : '';
    this._updateText(this.terminalStatsText, `В буфере: ${total}${droppedPart} • TX:${st.tx} RX:${st.rx}${errPart}`);
  }

  appendTerminal(type, msg, meta = null) {
    const entry = this.rawLogger
      ? this.rawLogger.record(type, msg, this.currentTab, meta)
      : { type, msg, ts: Date.now(), dt: 0, rtt: null, text: null };

    if (this.currentTab !== 'tab-terminal' || !this.terminalLog) return;
    this._appendTerminalNode(entry);
    while (this.terminalLog.childElementCount > this.TERM_LIMIT) {
      this.terminalLog.removeChild(this.terminalLog.firstElementChild);
    }
    this.terminalLog.scrollTop = this.terminalLog.scrollHeight;
    this._updateTerminalStatsUI();
  }

  _appendTerminalNode(entry, parent = null) {
    const div = document.createElement('div');
    div.className = `log-entry ${entry.type || 'info'}`;
    div.textContent = RawCommandLogger.formatTerminalLine(entry);
    (parent || this.terminalLog).appendChild(div);
  }

  renderTerminal() {
    if (!this.terminalLog) return;
    this.terminalLog.innerHTML = "";
    const entries = this.rawLogger ? this.rawLogger.getTail(this.TERM_LIMIT) : [];
    const frag = document.createDocumentFragment();
    for (let i = 0; i < entries.length; i++) {
      this._appendTerminalNode(entries[i], frag);
    }
    this.terminalLog.appendChild(frag);
    this.terminalLog.scrollTop = this.terminalLog.scrollHeight;
    this._updateTerminalStatsUI();
  }

  clearTerminal() {
    this._hadConnectedSession = false;
    this._connectedAt = 0;
    if (this.rawLogger) {
      this.rawLogger.clear();
    }
    if (this.terminalLog) {
      this.terminalLog.innerHTML = "";
    }
    this._updateTerminalStatsUI();
  }

  async exportRawLog() {
    if (!this.rawLogger) return;
    try {
      await this.rawLogger.exportCurrentLog(this._getRawLogContext());
    } catch (e) {
      this.showAlert('Ошибка экспорта сырого лога: ' + ((e && e.message) || e), { title: 'Экспорт сырого лога' });
    }
  }

  async refreshRawLogHistoryCount() {
    if (!this.rawLogger || !this.rawLogger.storage) return;
    try {
      const list = await this.rawLogger.storage.getAllMeta();
      if (this.rawLogHistoryCount) this.rawLogHistoryCount.textContent = list.length;
    } catch (e) {}
  }

  async openRawLogHistoryModal() {
    if (this.rawLogHistoryModal) this.rawLogHistoryModal.classList.add('open');
    await this.refreshRawLogHistory();
  }

  closeRawLogHistoryModal() {
    if (this.rawLogHistoryModal) this.rawLogHistoryModal.classList.remove('open');
  }

  async refreshRawLogHistory() {
    if (!this.rawLogger || !this.rawLogger.storage) return;
    try {
      const list = await this.rawLogger.storage.getAllMeta();
      if (this.rawLogHistoryCount) this.rawLogHistoryCount.textContent = list.length;
      if (!this.rawLogHistoryList) return;

      this.rawLogHistoryList.innerHTML = '';
      if (list.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state-card';
        empty.textContent = 'Автосохранённых сырых логов пока нет';
        this.rawLogHistoryList.appendChild(empty);
        if (this.btnClearRawLogHistory) this.btnClearRawLogHistory.style.display = 'none';
        return;
      }

      if (this.btnClearRawLogHistory) this.btnClearRawLogHistory.style.display = '';
      const reasonLabels = {
        disconnect: 'Отключение',
        connection_lost: 'Обрыв связи',
        ble_disconnect: 'Обрыв BLE',
        zombie_ble: 'Зависший BLE',
        ecu_no_response: 'Нет ответа ЭБУ',
        reg_hold_fail: 'Сбой регулятора',
        regulator_error: 'Ошибка уставки',
        actuator_error: 'Ошибка теста ИМ',
        ecu_reset_failed: 'Сбой сброса ЭБУ',
        background_hidden: 'Уход в фон',
        pagehide: 'Закрытие',
        js_error: 'JS ошибка',
        js_rejection: 'JS сбой'
      };

      const frag = document.createDocumentFragment();
      list.forEach((item) => {
        const row = document.createElement('div');
        row.className = 'history-item';

        const info = document.createElement('div');
        info.className = 'history-info';

        const dateEl = document.createElement('span');
        dateEl.className = 'history-date';
        const reasonTxt = reasonLabels[item.reason] || item.reason || 'Сессия';
        dateEl.textContent = `${item.dateStr} • ${reasonTxt}`;

        const metaEl = document.createElement('span');
        metaEl.className = 'history-meta';
        const parts = [`${item.entryCount} зап.`];
        if (item.errorCount > 0) parts.push(`ERR:${item.errorCount}`);
        if (item.timeoutCount > 0) parts.push(`TO:${item.timeoutCount}`);
        if (item.nak7fCount > 0) parts.push(`7F:${item.nak7fCount}`);
        if (item.deviceName && item.deviceName !== '—') parts.push(item.deviceName);
        metaEl.textContent = parts.join(' • ');

        info.appendChild(dateEl);
        info.appendChild(metaEl);

        const actions = document.createElement('div');
        actions.className = 'history-actions';

        const btnExport = document.createElement('button');
        btnExport.type = 'button';
        btnExport.className = 'glass-btn btn-primary-glass btn-compact';
        btnExport.setAttribute('data-rawlog-action', 'export');
        btnExport.setAttribute('data-rawlog-id', String(item.id));
        btnExport.title = 'Скачать или отправить сырой лог (.txt)';
        btnExport.textContent = '.txt';

        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className = 'glass-btn btn-glass-danger btn-compact';
        btnDel.setAttribute('data-rawlog-action', 'delete');
        btnDel.setAttribute('data-rawlog-id', String(item.id));
        btnDel.title = 'Удалить';
        btnDel.textContent = '×';

        actions.appendChild(btnExport);
        actions.appendChild(btnDel);

        row.appendChild(info);
        row.appendChild(actions);
        frag.appendChild(row);
      });
      this.rawLogHistoryList.appendChild(frag);
    } catch (e) {
      if (this.rawLogHistoryList) {
        this.rawLogHistoryList.innerHTML = '';
        const errDiv = document.createElement('div');
        errDiv.className = 'empty-state-card';
        errDiv.style.color = 'var(--apple-rose)';
        errDiv.textContent = 'Ошибка: ' + ((e && e.message) || e);
        this.rawLogHistoryList.appendChild(errDiv);
      }
    }
  }

  async exportSavedRawLog(id) {
    try {
      await this.rawLogger.exportSavedSession(id);
    } catch (e) {
      this.showAlert('Ошибка экспорта лога: ' + ((e && e.message) || e), { title: 'Архив логов' });
    }
  }

  async deleteSavedRawLog(id) {
    if (await this.showConfirm('Удалить этот сырой лог из архива?', {
      title: 'Удаление лога',
      confirmText: 'Удалить',
      danger: true
    })) {
      try {
        await this.rawLogger.storage.deleteSession(id);
        await this.refreshRawLogHistory();
      } catch (err) {
        this.showAlert('Ошибка удаления лога: ' + ((err && err.message) || err), { title: 'Архив логов' });
      }
    }
  }

  async sendManualCommand() {
    const cmd = this.terminalInput.value.trim();
    if (!cmd) return;
    if (!this.elm.isConnected) {
      this.appendTerminal('warn', 'Адаптер не подключен. Сначала подключитесь к ELM327.');
      return;
    }
    if (this.connecting || this.isReconnecting || this._disconnecting || this.isActuatorBusy) {
      this.appendTerminal('warn', 'Шина K-Line занята инициализацией или тестом, подождите...');
      return;
    }

    // Защита от отправки опасных KWP2000-сервисов смены сессии, сброса, записи, процедур или управления ИМ
    // с обязательным подтверждением и чтением СВЕЖЕЙ скорости/оборотов из 21 01
    const compactHex = cmd.replace(/\s+/g, '').toUpperCase();
    const isDangerousKwp = /^(10|11|14|27|2E|2F|30|31|32|33|34|35|36|37|38|3B|3D|82)[0-9A-F]*$/.test(compactHex);
    // Управление выходами (2F/30) требует заглушенного двигателя по умолчанию, кроме безопасных на ХХ:
    // вентиляторы 1/2 (0A/0D), MIL (0C), плавные регуляторы ХХ/РХХ/КПА (41/42/43: 00/07) и снятие удержания (30 <ID> 00[00])
    const isIdleAllowed30 = /^30((0A|0C|0D)[0-9A-F]*|(41|42|43)(00|07)[0-9A-F]*|[0-9A-F]{2}00(00)?)$/.test(compactHex);
    const requiresEngineOff = /^(10|11|14|2E|2F|31|34|35|36|37|38|3B|3D|82)[0-9A-F]*$/.test(compactHex) ||
      (/^30[0-9A-F]*$/.test(compactHex) && !isIdleAllowed30);
    const needsReinitAfter = /^AT\s*(Z|D|WS|SP|PC|TP|IIA|SW|IB|BRD|PP|BI|SI|FI|WM|KW)/i.test(cmd) || /^(10|11|82)[0-9A-F]*$/.test(compactHex);
    const isSlowAtReset = /^AT\s*(Z|D|WS)\b/i.test(cmd);

    if (isDangerousKwp) {
      const safetyHint = requiresEngineOff
        ? 'Перед отправкой приложение проверит по кадру 21 01, что автомобиль стоит на месте и двигатель заглушен (0 км/ч, 0 об/мин).'
        : 'Перед отправкой приложение проверит текущую скорость по кадру 21 01 (должно быть 0 км/ч).';
      const ok = await this.showConfirm(
        `Команда «${cmd}» относится к сервисным командам смены сессии, управления, сброса или записи ЭБУ (KWP2000).\n\n${safetyHint} Подтвердить отправку?`,
        { title: 'Опасная команда KWP2000', confirmText: 'Проверить и отправить', danger: true }
      );
      if (!ok) return;
      if (!this.elm.isConnected || this.connecting || this.isReconnecting || this._disconnecting || this.isActuatorBusy || document.visibilityState === 'hidden' || this.currentTab !== 'tab-terminal') return;

      this.isActuatorBusy = true;
      if (this.isNativeApp) this._syncNativeBgConfig();
      this._cancelRegulatorRequested = false;
      if (this.m73) this.m73._abortActuatorTest = false;
      const prevPolling = this.isPolling || this.shouldBeConnected;
      await this.stopPolling();

      const isManualAborted = () => Boolean(
        !this.elm.isConnected ||
        this._disconnecting ||
        this.userExplicitDisconnect ||
        this.isReconnecting ||
        document.visibilityState === 'hidden' ||
        this.currentTab !== 'tab-terminal' ||
        this._cancelRegulatorRequested ||
        (this.m73 && this.m73._abortActuatorTest)
      );

      let pendingAlert = null;
      try {
        if (isManualAborted()) return;
        if (!this.m73 || !this.m73.isInitialized) {
          this.appendTerminal('warn', `Команда "${cmd}" заблокирована: ЭБУ не инициализирован, невозможно проверить скорость и обороты`);
          pendingAlert = `ЭБУ не инициализирован — невозможно проверить текущую скорость и обороты двигателя. В целях безопасности отправка команды «${cmd}» заблокирована.`;
          return;
        }
        // Если в терминале ранее меняли AT E1/H1/L1/S1/SH/ST — временно возвращаем штатный формат для надёжного чтения 21 01
        if (this._terminalDirtySession) {
          for (const restoreCmd of ["AT E0", "AT L0", "AT S0", "AT AL", "AT ST 10", "AT H0", "AT SH 81 10 F1"]) {
            await this.elm.send(restoreCmd, 500).catch(() => {});
          }
        }
        const freshData = await this._readFresh2101ForSafety({ checkRegCancel: true });
        if (isManualAborted()) return;
        if (!freshData) {
          this.appendTerminal('warn', `Команда "${cmd}" заблокирована: не удалось подтвердить остановку по кадру 21 01`);
          pendingAlert = `Не удалось считать актуальную скорость автомобиля (ЭБУ не ответил на 21 01). В целях безопасности отправка команды «${cmd}» заблокирована.`;
          return;
        }
        if (freshData.speed > 0) {
          this.appendTerminal('warn', `Команда "${cmd}" заблокирована в движении (${freshData.speed} км/ч)`);
          pendingAlert = `Команда «${cmd}» относится к опасным сервисным командам KWP2000 и заблокирована во время движения (${freshData.speed} км/ч).`;
          return;
        }
        if (requiresEngineOff && freshData.rpm > 0) {
          this.appendTerminal('warn', `Команда "${cmd}" заблокирована при работающем двигателе (${freshData.rpm} об/мин)`);
          pendingAlert = `Команда «${cmd}» запрещена при работающем двигателе (${freshData.rpm} об/мин). Заглушите двигатель, включите зажигание и повторите.`;
          return;
        }
        if (isManualAborted()) return;

        this.terminalInput.value = "";
        this._lastManualTerminalAt = Date.now();
        this._terminalDirtySession = true;
        if (needsReinitAfter) this._terminalNeedsFullReinit = true;
        // Если перед проверкой 21 01 мы сбрасывали пользовательский AT SH — возвращаем его перед отправкой команды
        if (this._lastTerminalHeaderCmd) {
          await this.elm.send(this._lastTerminalHeaderCmd, 500).catch(() => {});
        }
        await this.elm.send(cmd, 2500);
      } catch (err) {
        this.appendTerminal('err', 'Ошибка отправки: ' + err.message);
      } finally {
        await this._finishBusy(prevPolling);
        if (pendingAlert) {
          this.showAlert(pendingAlert, { title: 'Безопасность терминала' });
        }
      }
      return;
    }

    this.terminalInput.value = "";
    this._lastManualTerminalAt = Date.now();
    this._terminalDirtySession = true;
    if (needsReinitAfter) {
      this._terminalNeedsFullReinit = true;
      this._lastTerminalHeaderCmd = null;
    } else if (/^AT\s*SH\s+[0-9A-F\s]+$/i.test(cmd)) {
      this._lastTerminalHeaderCmd = cmd.toUpperCase();
    }
    this.isActuatorBusy = true;
    if (this.isNativeApp) this._syncNativeBgConfig();
    const prevPolling = this.isPolling || this.shouldBeConnected;
    try {
      await this.elm.send(cmd, isSlowAtReset ? 2000 : 1200);
      // Ответ автоматически отобразится через callback this.elm.onLog
    } catch (err) {
      this.appendTerminal('err', 'Ошибка отправки: ' + err.message);
    } finally {
      await this._finishBusy(prevPolling);
    }
  }

  delay(ms) {
    return new Promise(res => setTimeout(res, ms));
  }

  // ================== НАТИВНАЯ ИНТЕГРАЦИЯ (CAPACITOR iOS / ANDROID) ==================

  _shouldArmNativeBg() {
    return Boolean(
      this.isNativeApp &&
      window.M73Native &&
      this.elm &&
      this.elm.isConnected &&
      this.m73 &&
      this.m73.isInitialized &&
      !this.userExplicitDisconnect &&
      !this._disconnecting &&
      !this._resettingEcu &&
      !this.isReconnecting &&
      !this.isActuatorBusy &&
      !this._terminalDirtySession &&
      ((this.logger && this.logger.isRecording) || this.currentTab === 'tab-dashboard')
    );
  }

  _syncNativeBgConfig() {
    if (!this.isNativeApp || !window.M73Native) return;
    const armed = this._shouldArmNativeBg();
    const pollCmd = (this.m73 && this.m73.singleFrameSuffixSupported === false) ? '2101' : '21011';
    window.M73Native.configureBackgroundPolling({
      armed,
      pollCmd,
      activeRegulatorId: (this.activeRegulator && this.activeRegulator.idHex) ? this.activeRegulator.idHex : '',
      tripId: (this.logger && this.logger.isRecording && this.logger.currentTripId) ? this.logger.currentTripId : 0,
      tripStartedAt: (this.logger && this.logger.isRecording && this.logger.startWallTime) ? this.logger.startWallTime : 0,
      audioKeepAlive: Boolean(this._nativeBgAudioEnabled)
    });
  }

  pickNativeBleDevice() {
    if (!this.bleDeviceModal || !window.M73Native) {
      return Promise.reject(new Error('Диалог выбора BLE недоступен'));
    }
    if (this._nativePickerResolve) {
      this._closeNativeBlePicker(null);
    }
    this._nativeScannedDevices.clear();
    this._nativeScanShowAll = Boolean(this.chkBleShowAll && this.chkBleShowAll.checked);
    this._renderNativeBleList();
    if (this.bleScanStatus) {
      this.bleScanStatus.textContent = 'Поиск OBD BLE адаптеров...';
    }
    if (this.bleScanSpinner) {
      this.bleScanSpinner.classList.remove('is-hidden');
    }
    this.bleDeviceModal.classList.add('open');

    return new Promise((resolve, reject) => {
      this._nativePickerResolve = { resolve, reject };
      window.M73Native.startScan(this._nativeScanShowAll).catch((err) => {
        if (this.bleScanSpinner) {
          this.bleScanSpinner.classList.add('is-hidden');
        }
        if (this.bleScanStatus) {
          this.bleScanStatus.textContent = (err && err.message) ? err.message : 'Ошибка сканирования BLE';
        }
        if (this.bleDeviceList) {
          this.bleDeviceList.innerHTML = '';
          const empty = document.createElement('div');
          empty.className = 'empty-state-card';
          empty.textContent = (err && err.message) || 'Не удалось запустить поиск Bluetooth';
          this.bleDeviceList.appendChild(empty);
        }
      });
    });
  }

  async _restartNativeScan() {
    if (!this.isNativeApp || !window.M73Native || !this._nativePickerResolve) return;
    this._nativeScanShowAll = Boolean(this.chkBleShowAll && this.chkBleShowAll.checked);
    this._nativeScannedDevices.clear();
    this._renderNativeBleList();
    if (this.bleScanStatus) {
      this.bleScanStatus.textContent = this._nativeScanShowAll ? 'Поиск всех устройств BLE...' : 'Поиск OBD BLE адаптеров...';
    }
    if (this.bleScanSpinner) {
      this.bleScanSpinner.classList.remove('is-hidden');
    }
    await window.M73Native.stopScan();
    window.M73Native.startScan(this._nativeScanShowAll).catch((err) => {
      if (this.bleScanSpinner) {
        this.bleScanSpinner.classList.add('is-hidden');
      }
      if (this.bleScanStatus) {
        this.bleScanStatus.textContent = (err && err.message) ? err.message : 'Ошибка сканирования BLE';
      }
    });
  }

  _handleNativeScanResult(dev) {
    if (!this._nativePickerResolve || !dev || !dev.id) return;
    this._nativeScannedDevices.set(dev.id, {
      id: dev.id,
      name: dev.name || 'ELM327 BLE',
      rssi: typeof dev.rssi === 'number' ? dev.rssi : -99,
      matchedService: Boolean(dev.matchedService)
    });
    this._renderNativeBleList();
  }

  _renderNativeBleList() {
    if (!this.bleDeviceList || !window.M73Native) return;
    const lastDev = window.M73Native.getLastSavedDevice();
    const lastId = lastDev ? lastDev.id : null;
    const items = Array.from(this._nativeScannedDevices.values()).sort((a, b) => {
      if (lastId && a.id === lastId) return -1;
      if (lastId && b.id === lastId) return 1;
      if (a.matchedService !== b.matchedService) return a.matchedService ? -1 : 1;
      return b.rssi - a.rssi;
    });

    this.bleDeviceList.innerHTML = '';
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state-card';
      empty.textContent = this._nativeScanShowAll
        ? 'Устройства BLE пока не обнаружены...'
        : 'OBD адаптеры пока не найдены. Включите «Все BLE» при нестандартном имени.';
      this.bleDeviceList.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of items) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'ble-device-row';
      row.setAttribute('data-ble-id', item.id);
      row.setAttribute('data-ble-name', item.name);

      const main = document.createElement('div');
      main.className = 'ble-device-main';
      const title = document.createElement('div');
      title.className = 'ble-device-name';
      title.textContent = item.name;
      const sub = document.createElement('div');
      sub.className = 'ble-device-sub';
      sub.textContent = item.id;
      main.appendChild(title);
      main.appendChild(sub);

      const badges = document.createElement('div');
      badges.className = 'ble-device-badges';
      if (lastId && item.id === lastId) {
        const lastBadge = document.createElement('span');
        lastBadge.className = 'ble-last-badge';
        lastBadge.textContent = 'Последний';
        badges.appendChild(lastBadge);
      }
      const rssiBadge = document.createElement('span');
      rssiBadge.className = 'ble-rssi-badge';
      rssiBadge.textContent = `${item.rssi} dBm`;
      badges.appendChild(rssiBadge);

      row.appendChild(main);
      row.appendChild(badges);
      frag.appendChild(row);
    }
    this.bleDeviceList.appendChild(frag);
  }

  _closeNativeBlePicker(selectedDevice) {
    if (this.bleScanSpinner) {
      this.bleScanSpinner.classList.add('is-hidden');
    }
    if (this.bleDeviceModal) {
      this.bleDeviceModal.classList.remove('open');
    }
    if (window.M73Native) {
      window.M73Native.stopScan();
    }
    const pending = this._nativePickerResolve;
    this._nativePickerResolve = null;
    if (!pending) return;
    if (selectedDevice && selectedDevice.id) {
      pending.resolve(selectedDevice);
    } else {
      const cancelErr = new Error('Поиск устройства отменен пользователем');
      cancelErr.isCancelled = true;
      pending.reject(cancelErr);
    }
  }

  _triggerNativeForegroundResume() {
    if (!this.isNativeApp || !window.M73Native) return Promise.resolve();
    if (this._nativeResumePromise) return this._nativeResumePromise;

    const p = this._resumeFromNativeBackground().finally(() => {
      if (this._nativeResumePromise === p) {
        this._nativeResumePromise = null;
      }
    });
    this._nativeResumePromise = p;
    return p;
  }

  async _resumeFromNativeBackground() {
    if (!window.M73Native) return;
    let res = null;
    let shouldTriggerReconnect = false;
    this._nativeBgPendingResume = false;
    try {
      res = await window.M73Native.stopBackgroundPolling();
      if (!res) return;

      const events = Array.isArray(res.events) ? res.events : [];
      for (const ev of events) {
        if (ev && ev.msg) {
          const evMeta = (ev.timestampMs && Number.isFinite(Number(ev.timestampMs))) ? { ts: Number(ev.timestampMs) } : null;
          this._logSys(ev.level || 'info', `[BG] ${ev.msg}`, evMeta);
        }
      }

      if (res.releasedRegulatorId && this.activeRegulator && this.activeRegulator.idHex === res.releasedRegulatorId) {
        this._clearActiveRegulatorLocal();
      }
      if (res.busDirty && this.m73) {
        this.m73._busConfigDirty = true;
      }

      const frames = Array.isArray(res.frames) ? res.frames : [];
      let importedCount = 0;
      let lastParsed = null;
      let lastImportedTs = 0;
      let checkpointSavedOk = true;
      let hasUnimportedTripFrames = false;
      const maxTripRecords = (typeof TripLogger !== 'undefined' && TripLogger.MAX_RECORDS) ? TripLogger.MAX_RECORDS : 45000;
      const tripIdMatches = !(
        this.logger &&
        this.logger.isRecording &&
        Number(res.tripId) > 0 &&
        this.logger.currentTripId &&
        Number(res.tripId) !== Number(this.logger.currentTripId)
      );

      if (frames.length > 0 && this.m73) {
        if (tripIdMatches && this.logger && this.logger.isRecording && !this.logger.startWallTime && res.tripStartedAt > 0) {
          this.logger.startWallTime = res.tripStartedAt;
        }
        let lastExistingSec = (tripIdMatches && this.logger && this.logger.isRecording && this.logger.records.length > 0)
          ? Number(this.logger.records[this.logger.records.length - 1][0])
          : -1;
        if (!Number.isFinite(lastExistingSec)) lastExistingSec = -1;

        for (let fi = 0; fi < frames.length; fi++) {
          const fr = frames[fi];
          if (!fr || !fr.hex) continue;
          const parsed = this.m73.parseFrame2101(fr.hex);
          if (!parsed) continue;
          lastParsed = parsed;
          if (fr.timestampMs) {
            this.m73._lastFrame2101At = Math.max(this.m73._lastFrame2101At || 0, fr.timestampMs);
          }
          if (parsed.rpm > (this.peakRpm || 0)) {
            this.peakRpm = parsed.rpm;
          }
          if (tripIdMatches && this.logger && this.logger.isRecording) {
            if (this.logger.records.length >= maxTripRecords) continue;
            const startMs = this.logger.startWallTime || fr.timestampMs || Date.now();
            const ts = fr.timestampMs || startMs;
            const relSec = Math.max(0, ts - startMs) / 1000;
            if (relSec <= lastExistingSec + 0.0005) continue;
            lastExistingSec = relSec;
            lastImportedTs = Math.max(lastImportedTs, ts);
            const prevLen = this.logger.records.length;
            this.logger.addPoint(parsed, {
              timestampMs: ts,
              intervalMs: fr.rttMs,
              skipCadence: true,
              skipCheckpoint: true
            });
            if (this.logger.records.length > prevLen) {
              importedCount++;
            }
          } else if (Number(res.tripId) > 0) {
            hasUnimportedTripFrames = true;
          }
          // Не блокируем Main Thread на >16 мс при возврате после многочасовой фоновой записи
          if (frames.length > 500 && ((fi + 1) % 400 === 0)) {
            await this.delay(0);
          }
        }
        if (lastParsed) {
          try {
            this.updateDashboardUI(lastParsed);
          } catch (e) {}
        }
        if (importedCount > 0 && this.logger && this.logger.isRecording) {
          if (lastImportedTs > 0 && (Date.now() - lastImportedTs) < 2500) {
            this.logger.lastFrameTime = performance.now() - Math.max(0, Date.now() - lastImportedTs);
          }
          checkpointSavedOk = false;
          try {
            const saved = await this.logger.saveCheckpoint(this.peakRpm || 0);
            if (saved) {
              checkpointSavedOk = true;
              this.lastAutoSavedTrip = saved;
              this.refreshHistoryCount();
            }
          } catch (e) {}
        }
      }

      if (hasUnimportedTripFrames) {
        checkpointSavedOk = false;
        this._logSys('warn', `NATIVE_BG_PRESERVED_FILE file=${res.sessionFile || ''} frames=${frames.length} rec=${this.logger && this.logger.isRecording ? 1 : 0}`);
      }

      if (res.sessionFile && checkpointSavedOk) {
        await window.M73Native.clearPendingBackgroundLog(res.sessionFile);
      }

      if (importedCount > 0) {
        this._logSys('sys', `NATIVE_BG_IMPORTED frames=${importedCount} peakRpm=${this.peakRpm}`);
      }

      if (res.bleConnected === false && this.shouldBeConnected) {
        this.elm.isConnected = false;
        if (this.elm.device && this.elm.device.gatt) {
          this.elm.device.gatt.connected = false;
        }
        if (document.visibilityState === 'visible' && !this.isReconnecting && !this.connecting && !this.userExplicitDisconnect) {
          shouldTriggerReconnect = true;
        } else {
          this.needsReconnectOnVisible = true;
        }
      } else if (this.m73 && this.m73._busConfigDirty && this.elm.isConnected && !this.activeRegulator) {
        await this.m73.restoreBusConfig().catch(() => {});
      }
      this._syncNativeBgConfig();
    } catch (e) {
    } finally {
      this._nativeBgActive = false;
      this._wakeBgPause();
    }
    if (shouldTriggerReconnect && this.shouldBeConnected && !this.isReconnecting && !this.userExplicitDisconnect) {
      this.performSilentReconnect().catch(() => {});
    }
  }

  async _checkPendingNativeBackgroundLogs() {
    if (!this.isNativeApp || !window.M73Native || !this.m73 || !this.logger) return;
    let pending = null;
    try {
      pending = await window.M73Native.getPendingBackgroundLog();
    } catch (e) {
      return;
    }
    if (!pending || !pending.hasPending || !Array.isArray(pending.frames) || pending.frames.length === 0) {
      return;
    }

    const decision = await this.showConfirm(
      `Найдена незакрытая фоновая запись (${pending.frames.length} кадров после выгрузки приложения).\n\nДобавить эти данные в историю поездок?`,
      {
        title: 'Восстановление поездки',
        confirmText: 'Восстановить',
        cancelText: 'Удалить',
        returnDetail: true,
        deferIfAlertOpen: true
      }
    );
    const confirmed = typeof decision === 'object' ? Boolean(decision && decision.confirmed) : Boolean(decision);
    const explicitCancel = typeof decision === 'object' ? Boolean(decision && decision.explicitCancel) : false;
    if (!confirmed) {
      // Удаляем дисковый бекап ТОЛЬКО по явному нажатию кнопки «Удалить» (не по клику на фон / Escape / реконнекту)
      if (explicitCancel) {
        await window.M73Native.clearPendingBackgroundLog(pending.sessionFile);
      }
      return;
    }

    // Импортируем фоновые события с сохранением их исходных таймстампов
    const pendingEvents = Array.isArray(pending.events) ? pending.events : [];
    for (const ev of pendingEvents) {
      if (ev && ev.msg) {
        const evMeta = (ev.timestampMs && Number.isFinite(Number(ev.timestampMs))) ? { ts: Number(ev.timestampMs) } : null;
        this._logSys(ev.level || 'info', `[BG] ${ev.msg}`, evMeta);
      }
    }

    const baseTripId = Number(pending.tripId) > 0 ? Number(pending.tripId) : (pending.frames[0].timestampMs || Date.now());
    const startMs = Number(pending.tripStartedAt) > 0 ? Number(pending.tripStartedAt) : baseTripId;
    const maxTripRecords = (typeof TripLogger !== 'undefined' && TripLogger.MAX_RECORDS) ? TripLogger.MAX_RECORDS : 45000;
    const newTuples = [];
    let maxRpm = 0;
    let lastSec = -1;

    for (const fr of pending.frames) {
      if (!fr || !fr.hex) continue;
      if (newTuples.length >= maxTripRecords) break;
      // stateless: true гарантирует, что восстановление старого .jsonl не перетрёт живую телеметрию m73.latestData
      const parsed = this.m73.parseFrame2101(fr.hex, null, { stateless: true });
      if (!parsed) continue;
      if (parsed.rpm > maxRpm) maxRpm = parsed.rpm;
      const ts = Number(fr.timestampMs) || startMs;
      let elapsedSec = Math.max(0, ts - startMs) / 1000;
      if (lastSec >= 0 && elapsedSec < lastSec) {
        elapsedSec = lastSec;
      }
      lastSec = elapsedSec;
      const intervalMs = Math.max(0, Math.round(Number(fr.rttMs) || 0));
      newTuples.push(this.logger.buildTuple(parsed, elapsedSec, intervalMs));
    }

    if (newTuples.length === 0) {
      await window.M73Native.clearPendingBackgroundLog(pending.sessionFile);
      return;
    }

    let finalRecords = newTuples;
    let fromIndex = 0;
    let finalMaxRpm = maxRpm;

    try {
      const existing = await this.logger.storage.getTrip(baseTripId);
      if (existing && Array.isArray(existing.records) && existing.records.length > 0) {
        const lastExistingSec = Number(existing.records[existing.records.length - 1][0]) || 0;
        const allowedTail = Math.max(0, maxTripRecords - existing.records.length);
        const tail = newTuples.filter(r => r[0] > lastExistingSec + 0.01).slice(0, allowedTail);
        finalRecords = existing.records.concat(tail);
        fromIndex = existing.records.length;
        finalMaxRpm = Math.max(existing.maxRpm || 0, maxRpm);
      }
    } catch (err) {
      this._logSys('err', `BG_RECOVERY_READ_TRIP_ERR: ${(err && err.message) || err}`);
      this.showAlert('Не удалось прочитать существующую поездку из памяти. Файл резервной копии сохранён, повторите позже.', { title: 'Восстановление поездки' });
      return;
    }

    try {
      const saved = await this.logger.storage.saveTrip(finalRecords, finalMaxRpm, baseTripId, false, fromIndex);
      await window.M73Native.clearPendingBackgroundLog(pending.sessionFile);
      if (saved) {
        this.lastAutoSavedTrip = saved;
        this.refreshHistoryCount();
        this.showAlert(`Поездка восстановлена: ${saved.pointCount} точек (Пик: ${saved.maxRpm} об/мин).`, { title: 'Восстановление поездки' });
      }
    } catch (err) {
      this._logSys('err', `BG_RECOVERY_SAVE_ERR: ${(err && err.message) || err}`);
      this.showAlert('Ошибка сохранения восстановленной поездки: ' + ((err && err.message) || err) + '. Файл резервной копии сохранён.', { title: 'Восстановление поездки' });
    }
  }
}

// Запуск приложения и регистрация оффлайн-кэша
window.addEventListener('DOMContentLoaded', () => {
  const app = new M73Application();
  window.M73App = app;

  // Отложенный прогрев SheetJS только в простое (не мешает подключению BLE и старту опроса)
  const scheduleXlsxWarmup = () => {
    if (app.connecting || app.elm.isConnected || (app.logger && app.logger.isRecording)) return;
    if (app.logger && typeof app.logger.ensureXlsxLoaded === 'function') {
      app.logger.ensureXlsxLoaded().catch(() => {});
    }
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => setTimeout(scheduleXlsxWarmup, 2500), { timeout: 6000 });
  } else {
    setTimeout(scheduleXlsxWarmup, 4000);
  }

  if ('serviceWorker' in navigator && !(window.M73Native && window.M73Native.isNative())) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    const markUpdateReady = () => {
      app._swUpdateReady = true;
      const badgeEl = document.getElementById('appVersionBadge');
      if (badgeEl) {
        badgeEl.classList.add('has-update');
        badgeEl.title = 'Доступно обновление — нажмите для перезагрузки';
      }
    };

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (app._reloadingForSwUpdate) {
        window.location.reload();
      } else if (hadController) {
        markUpdateReady();
      }
    });

    navigator.serviceWorker.register('./sw.js').then((reg) => {
      if (reg.waiting && hadController) markUpdateReady();
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && (hadController || navigator.serviceWorker.controller)) {
            markUpdateReady();
          }
        });
      });
      // Проверяем свежесть sw.js в фоне без прерывания текущей сессии
      reg.update().catch(() => {});
    }).catch(err => {
      console.log('SW note:', err);
    });
  }
});
