import Foundation
import CoreBluetooth

public enum M73BleError: LocalizedError {
    case notConnected
    case disconnected
    case timeout(String, Int = 1)
    case bgHandoff
    case busy
    case scanError(String)
    case portDiscoveryFailed(String)

    public var errorDescription: String? {
        switch self {
        case .notConnected:
            return "Адаптер не подключен"
        case .disconnected:
            return "Связь с адаптером потеряна"
        case .timeout(let cmd, _):
            return "Таймаут ответа от ELM327 на команду: \(cmd)"
        case .bgHandoff:
            return "BG_HANDOFF"
        case .busy:
            return "Канал BLE занят"
        case .scanError(let msg):
            return msg
        case .portDiscoveryFailed(let msg):
            return msg
        }
    }

    public var isBgHandoff: Bool {
        if case .bgHandoff = self { return true }
        return false
    }

    public var timeoutZeroRxCount: Int? {
        if case .timeout(_, let zeroRx) = self { return zeroRx }
        return nil
    }
}

public struct M73BleProfile {
    public let name: String
    public let serviceUUID: CBUUID
    public let txUUID: CBUUID
    public let rxUUID: CBUUID
}

public struct PollingStreamConfig {
    public var primaryCmd: String
    public var primaryTarget: String
    public var expectedHeader: String
    public var minHexLen: Int
    public var syncCmd: String?
    public var syncTarget: String?
    public var syncHeader: String?
    public var syncMinHexLen: Int
    public var syncIntervalMs: UInt64
    public var timeoutMs: Int
    public var allowCrRepeat: Bool

    public init(
        primaryCmd: String,
        primaryTarget: String = "2101",
        expectedHeader: String = "6101",
        minHexLen: Int = 148,
        syncCmd: String? = nil,
        syncTarget: String? = nil,
        syncHeader: String? = nil,
        syncMinHexLen: Int = 148,
        syncIntervalMs: UInt64 = 0,
        timeoutMs: Int = 1200,
        allowCrRepeat: Bool = true
    ) {
        self.primaryCmd = primaryCmd
        self.primaryTarget = primaryTarget
        self.expectedHeader = expectedHeader
        self.minHexLen = minHexLen
        self.syncCmd = syncCmd
        self.syncTarget = syncTarget
        self.syncHeader = syncHeader
        self.syncMinHexLen = syncMinHexLen
        self.syncIntervalMs = syncIntervalMs
        self.timeoutMs = timeoutMs
        self.allowCrRepeat = allowCrRepeat
    }
}

public final class BleTransportManager: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {

    public static let candidateProfiles: [M73BleProfile] = [
        M73BleProfile(
            name: "FFF0 (Стандартный SPP BLE)",
            serviceUUID: CBUUID(string: "0000FFF0-0000-1000-8000-00805F9B34FB"),
            txUUID: CBUUID(string: "0000FFF2-0000-1000-8000-00805F9B34FB"),
            rxUUID: CBUUID(string: "0000FFF1-0000-1000-8000-00805F9B34FB")
        ),
        M73BleProfile(
            name: "FFE0 (HM-10 / CC2541)",
            serviceUUID: CBUUID(string: "0000FFE0-0000-1000-8000-00805F9B34FB"),
            txUUID: CBUUID(string: "0000FFE1-0000-1000-8000-00805F9B34FB"),
            rxUUID: CBUUID(string: "0000FFE1-0000-1000-8000-00805F9B34FB")
        ),
        M73BleProfile(
            name: "Nordic UART",
            serviceUUID: CBUUID(string: "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"),
            txUUID: CBUUID(string: "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"),
            rxUUID: CBUUID(string: "6E400003-B5A3-F393-E0A9-E50E24DCCA9E")
        ),
        M73BleProfile(
            name: "18F0 (OBDLink)",
            serviceUUID: CBUUID(string: "000018F0-0000-1000-8000-00805F9B34FB"),
            txUUID: CBUUID(string: "00002AF0-0000-1000-8000-00805F9B34FB"),
            rxUUID: CBUUID(string: "00002AF1-0000-1000-8000-00805F9B34FB")
        )
    ]

    private static let diagnosticNamePrefixes = [
        "OBD", "OBDII", "IOS", "VIECAR", "V-LINK", "VLINKER", "VEEPEAK",
        "VGATE", "ELM", "ICAR", "KONNWEI", "CARISTA", "ANDROID", "K-LINE",
        "BT05", "MLT-BT05", "JDY-", "AT-09", "CARSCANNER", "BLE", "V1.5", "M73"
    ]

    private static let ignoredServicePrefixes = ["1800", "1801", "180A", "180F"]

    private final class QueuedCommand {
        let command: String
        let timeoutMs: Int
        let fromBackground: Bool
        let gen: Int
        let isStream: Bool
        let streamTarget: String
        let expectedHeader: String
        let minHexLen: Int
        let isCrProbe: Bool
        let completion: ((Result<(response: String, rttMs: Int, zeroRxTimeouts: Int), Error>) -> Void)?
        var timer: DispatchSourceTimer?
        var startMonoMs: UInt64 = 0
        var settled = false

        init(
            command: String,
            timeoutMs: Int,
            fromBackground: Bool,
            gen: Int,
            isStream: Bool = false,
            streamTarget: String = "",
            expectedHeader: String = "",
            minHexLen: Int = 0,
            isCrProbe: Bool = false,
            completion: ((Result<(response: String, rttMs: Int, zeroRxTimeouts: Int), Error>) -> Void)?
        ) {
            self.command = command
            self.timeoutMs = timeoutMs
            self.fromBackground = fromBackground
            self.gen = gen
            self.isStream = isStream
            self.streamTarget = streamTarget
            self.expectedHeader = expectedHeader
            self.minHexLen = minHexLen
            self.isCrProbe = isCrProbe
            self.completion = completion
        }
    }

    private enum CrRepeatState {
        case disabled
        case untested
        case supported
    }

    private let bleQueue = DispatchQueue(label: "io.github.weissvv.m73.ble", qos: .userInteractive)
    private let stateSnapshotLock = NSLock()
    private var centralManager: CBCentralManager!

    private var discoveredPeripherals: [UUID: CBPeripheral] = [:]
    private var scanShowAll = false
    private var isScanning = false
    private var pendingPowerOnAction: (action: () -> Void, onCancel: () -> Void)?
    private var pendingRestoredPeripheral: CBPeripheral?

    private var connGen = 0
    private var activePeripheral: CBPeripheral?
    private var txCharacteristic: CBCharacteristic?
    private var rxCharacteristic: CBCharacteristic?

    private var forceWriteWithResponse = false
    private var cachedMaxWriteNoResp = 20
    private var cachedMaxWriteWithResp = 20
    private var encodedCmdCache: [String: Data] = [:]

    private var connectTimeoutTimer: DispatchSourceTimer?
    private var connectCompletion: ((Result<(id: String, name: String), Error>) -> Void)?
    private var connectTargetPeripheral: CBPeripheral?
    private var pendingReconnectDisconnectId: UUID?
    private var pendingPrioritizedServiceUUIDs: Set<CBUUID> = []
    private var pendingDiscoveryServiceUUIDs: Set<CBUUID> = []
    private var portBoundForDiscovery = false
    private var isUserDisconnecting = false

    private var pendingCommands: [QueuedCommand] = []
    private var activeCommand: QueuedCommand?
    private var rxData = Data(capacity: 256)
    private var needsResync = false
    private var resyncTimer: DispatchSourceTimer?
    private var backgroundSessionActive = false
    private var drainingBgTransition = false
    private var bgDrainTimer: DispatchSourceTimer?
    private var lastUnsolicitedRxMonoMs: UInt64 = 0

    // 0-hop нативный потоковый опрос (dispatch прямо на bleQueue в didUpdateValueFor)
    private var streamActive = false
    private var streamConfig: PollingStreamConfig?
    private var streamGen: UInt64 = 0
    private var streamLastSyncMonoMs: UInt64 = 0
    private var streamStopWaiters: [() -> Void] = []
    private var crRepeatState: CrRepeatState = .disabled
    private var lastSentWireCmd: String?

    private var _consecutiveZeroRxTimeouts = 0
    private var _isConnectedSnapshot = false
    private var _connectedInfoSnapshot: (id: String, name: String)? = nil
    private var _zeroRxSnapshot = 0

    public var consecutiveZeroRxTimeouts: Int {
        stateSnapshotLock.lock()
        let v = _zeroRxSnapshot
        stateSnapshotLock.unlock()
        return v
    }

    public var isConnected: Bool {
        stateSnapshotLock.lock()
        let v = _isConnectedSnapshot
        stateSnapshotLock.unlock()
        return v
    }

    public var connectedDeviceInfo: (id: String, name: String)? {
        stateSnapshotLock.lock()
        let v = _connectedInfoSnapshot
        stateSnapshotLock.unlock()
        return v
    }

    public var onDeviceFound: ((_ id: String, _ name: String, _ rssi: Int, _ matchedService: Bool) -> Void)?
    public var onLog: ((_ level: String, _ message: String) -> Void)?
    public var onDisconnect: ((_ explicit: Bool) -> Void)?
    public var onStreamFrame: ((_ target: String, _ response: String, _ rttMs: Int, _ timestampMs: Int64) -> Void)?
    public var onStreamError: ((_ target: String, _ message: String, _ code: String, _ rawResponse: String, _ rttMs: Int, _ zeroRxTimeouts: Int) -> Void)?

    private func monotonicNowMs() -> UInt64 {
        return DispatchTime.now().uptimeNanoseconds / 1_000_000
    }

    private func syncSnapshotsLocked() {
        let connected = activePeripheral != nil &&
            activePeripheral?.state == .connected &&
            txCharacteristic != nil &&
            rxCharacteristic != nil
        let info: (id: String, name: String)? = (activePeripheral != nil && activePeripheral?.state == .connected)
            ? (activePeripheral!.identifier.uuidString, activePeripheral!.name ?? "ELM327 BLE")
            : nil
        let zeroRx = _consecutiveZeroRxTimeouts
        stateSnapshotLock.lock()
        _isConnectedSnapshot = connected
        _connectedInfoSnapshot = info
        _zeroRxSnapshot = zeroRx
        stateSnapshotLock.unlock()
    }

    public override init() {
        super.init()
        let options: [String: Any] = [
            CBCentralManagerOptionRestoreIdentifierKey: "io.github.weissvv.prioradiagm73.ble.central",
            CBCentralManagerOptionShowPowerAlertKey: true
        ]
        centralManager = CBCentralManager(delegate: self, queue: bleQueue, options: options)
    }

    private func emitLog(_ level: String, _ message: String) {
        let cb = onLog
        DispatchQueue.main.async {
            cb?(level, message)
        }
    }

    private func isPowerStateError(_ state: CBManagerState) -> String? {
        switch state {
        case .poweredOn:
            return nil
        case .unauthorized:
            return "Нет разрешения Bluetooth. Разрешите доступ в Настройках iOS."
        case .unsupported:
            return "Bluetooth LE не поддерживается на этом устройстве."
        case .poweredOff:
            return "Bluetooth выключен. Включите Bluetooth в Пункте управления."
        default:
            return "Bluetooth не готов (состояние \(state.rawValue))."
        }
    }

    // MARK: - Scan

    public func startScan(showAll: Bool, completion: @escaping (Result<Void, Error>) -> Void) {
        bleQueue.async {
            self.scanShowAll = showAll
            self.discoveredPeripherals.removeAll()

            let beginScan = {
                if let errMsg = self.isPowerStateError(self.centralManager.state) {
                    completion(.failure(M73BleError.scanError(errMsg)))
                    return
                }
                self.isScanning = true
                // Всегда сканируем без жёсткого фильтра сервисов на уровне CoreBluetooth,
                // т.к. многие OBD BLE адаптеры не кладут FFF0 в advertisement packet (only in GATT table)
                self.centralManager.scanForPeripherals(
                    withServices: nil,
                    options: [CBCentralManagerScanOptionAllowDuplicatesKey: false]
                )
                completion(.success(()))
            }

            if self.centralManager.state == .unknown || self.centralManager.state == .resetting {
                self.replacePendingPowerOnAction(action: beginScan) {
                    completion(.failure(M73BleError.scanError("Сканирование отменено")))
                }
            } else {
                beginScan()
            }
        }
    }

    public func stopScan() {
        bleQueue.async {
            self.isScanning = false
            self.clearPendingPowerOnAction()
            if self.centralManager.state == .poweredOn {
                self.centralManager.stopScan()
            }
        }
    }

    private func replacePendingPowerOnAction(action: @escaping () -> Void, onCancel: @escaping () -> Void) {
        if let prev = pendingPowerOnAction {
            pendingPowerOnAction = nil
            DispatchQueue.global(qos: .userInitiated).async {
                prev.onCancel()
            }
        }
        pendingPowerOnAction = (action: action, onCancel: onCancel)
    }

    private func clearPendingPowerOnAction() {
        if let prev = pendingPowerOnAction {
            pendingPowerOnAction = nil
            DispatchQueue.global(qos: .userInitiated).async {
                prev.onCancel()
            }
        }
    }

    // MARK: - Connect / Disconnect

    public func connect(deviceId: String, timeoutMs: Int = 12000, completion: @escaping (Result<(id: String, name: String), Error>) -> Void) {
        bleQueue.async {
            guard let uuid = UUID(uuidString: deviceId) else {
                completion(.failure(M73BleError.scanError("Некорректный идентификатор устройства")))
                return
            }

            let startConnect = {
                if let errMsg = self.isPowerStateError(self.centralManager.state) {
                    completion(.failure(M73BleError.scanError(errMsg)))
                    return
                }

                if self.isScanning {
                    self.isScanning = false
                    self.centralManager.stopScan()
                }

                self.isUserDisconnecting = false
                let prevId = self.activePeripheral?.identifier
                let hadConnectedPeripheral = (self.activePeripheral != nil &&
                    (self.activePeripheral?.state == .connected || self.activePeripheral?.state == .connecting))
                if hadConnectedPeripheral && prevId == uuid {
                    self.pendingReconnectDisconnectId = prevId
                } else {
                    self.pendingReconnectDisconnectId = nil
                }
                self.resetInternalState(rejectMessage: "Переподключение", clearPeripheral: true, disconnectExisting: true)
                self.connGen += 1
                let myGen = self.connGen

                let proceedConnect = {
                    guard myGen == self.connGen else { return }

                    var peripheral = self.discoveredPeripherals[uuid]
                    if peripheral == nil {
                        let retrieved = self.centralManager.retrievePeripherals(withIdentifiers: [uuid])
                        peripheral = retrieved.first
                    }
                    if peripheral == nil {
                        let serviceUUIDs = Self.candidateProfiles.map { $0.serviceUUID }
                        let connected = self.centralManager.retrieveConnectedPeripherals(withServices: serviceUUIDs)
                        peripheral = connected.first(where: { $0.identifier == uuid })
                    }

                    guard let target = peripheral else {
                        self.pendingReconnectDisconnectId = nil
                        completion(.failure(M73BleError.scanError("Адаптер не найден по UUID. Выберите устройство из списка заново.")))
                        return
                    }

                    self.discoveredPeripherals[uuid] = target
                    self.connectTargetPeripheral = target
                    self.connectCompletion = completion
                    self.pendingPrioritizedServiceUUIDs.removeAll()
                    self.pendingDiscoveryServiceUUIDs.removeAll()
                    self.portBoundForDiscovery = false
                    target.delegate = self

                    let timer = DispatchSource.makeTimerSource(queue: self.bleQueue)
                    timer.schedule(deadline: .now() + .milliseconds(max(4000, timeoutMs)))
                    timer.setEventHandler { [weak self] in
                        guard let self = self, myGen == self.connGen, let pending = self.connectCompletion else { return }
                        self.connectTimeoutTimer = nil
                        self.connectCompletion = nil
                        self.connectTargetPeripheral = nil
                        self.pendingReconnectDisconnectId = nil
                        self.activePeripheral = nil
                        self.txCharacteristic = nil
                        self.rxCharacteristic = nil
                        self.syncSnapshotsLocked()
                        self.pendingPrioritizedServiceUUIDs.removeAll()
                        self.pendingDiscoveryServiceUUIDs.removeAll()
                        self.portBoundForDiscovery = false
                        self.centralManager.cancelPeripheralConnection(target)
                        pending(.failure(M73BleError.timeout("подключение GATT", 0)))
                    }
                    self.connectTimeoutTimer = timer
                    timer.resume()

                    self.centralManager.connect(target, options: [
                        CBConnectPeripheralOptionNotifyOnDisconnectionKey: true
                    ])
                }

                if hadConnectedPeripheral {
                    self.bleQueue.asyncAfter(deadline: .now() + .milliseconds(250)) {
                        proceedConnect()
                    }
                } else {
                    proceedConnect()
                }
            }

            if self.centralManager.state == .unknown || self.centralManager.state == .resetting {
                self.replacePendingPowerOnAction(action: startConnect) {
                    completion(.failure(M73BleError.scanError("Подключение отменено")))
                }
            } else {
                startConnect()
            }
        }
    }

    public func disconnect(completion: (() -> Void)? = nil) {
        bleQueue.async {
            self.isUserDisconnecting = true
            self.connGen += 1
            self.resetInternalState(rejectMessage: "Отключено пользователем", clearPeripheral: true, disconnectExisting: true)
            completion?()
        }
    }

    // MARK: - Command Queue

    public func send(
        command: String,
        timeoutMs: Int = 1200,
        fromBackground: Bool = false,
        completion: @escaping (Result<(response: String, rttMs: Int, zeroRxTimeouts: Int), Error>) -> Void
    ) {
        bleQueue.async {
            if !fromBackground && self.backgroundSessionActive {
                completion(.failure(M73BleError.bgHandoff))
                return
            }
            if fromBackground && !self.backgroundSessionActive {
                completion(.failure(M73BleError.bgHandoff))
                return
            }

            guard self.activePeripheral != nil,
                  self.activePeripheral?.state == .connected,
                  self.txCharacteristic != nil,
                  self.rxCharacteristic != nil else {
                completion(.failure(M73BleError.notConnected))
                return
            }

            let item = QueuedCommand(
                command: command,
                timeoutMs: max(150, timeoutMs),
                fromBackground: fromBackground,
                gen: self.connGen,
                completion: completion
            )
            self.pendingCommands.append(item)
            self.processQueueIfNeeded()
        }
    }

    // MARK: - 0-Hop Native Polling Stream

    public func startPollingStream(config: PollingStreamConfig) {
        bleQueue.async {
            guard !self.backgroundSessionActive,
                  self.activePeripheral != nil,
                  self.activePeripheral?.state == .connected,
                  self.txCharacteristic != nil,
                  self.rxCharacteristic != nil else {
                return
            }
            self.streamGen &+= 1
            self.streamConfig = config
            self.streamActive = true
            self.streamLastSyncMonoMs = self.monotonicNowMs()
            self.crRepeatState = config.allowCrRepeat ? .untested : .disabled
            self.lastSentWireCmd = nil
            self.processQueueIfNeeded()
        }
    }

    public func stopPollingStream(completion: (() -> Void)? = nil) {
        bleQueue.async {
            self.streamActive = false
            self.streamConfig = nil
            self.lastSentWireCmd = nil
            if let active = self.activeCommand, active.isStream, !active.settled {
                if let completion = completion {
                    self.streamStopWaiters.append(completion)
                }
                return
            }
            if let completion = completion {
                DispatchQueue.global(qos: .userInitiated).async {
                    completion()
                }
            }
        }
    }

    private func flushStreamStopWaitersLocked() {
        guard !streamStopWaiters.isEmpty else { return }
        let waiters = streamStopWaiters
        streamStopWaiters.removeAll()
        DispatchQueue.global(qos: .userInitiated).async {
            for cb in waiters { cb() }
        }
    }

    public func setBackgroundSessionActive(_ active: Bool) {
        bleQueue.sync {
            let wasActive = self.backgroundSessionActive
            self.backgroundSessionActive = active
            if !active && wasActive {
                self.drainingBgTransition = false
                self.bgDrainTimer?.cancel()
                self.bgDrainTimer = nil
                self.rxData.removeAll(keepingCapacity: true)
                self.processQueueIfNeeded()
            }
        }
    }

    private func startTransitionDrainLocked(timeoutMs: Int) {
        bgDrainTimer?.cancel()
        bgDrainTimer = nil
        drainingBgTransition = true
        rxData.removeAll(keepingCapacity: true)
        let drainTimer = DispatchSource.makeTimerSource(queue: bleQueue)
        drainTimer.schedule(deadline: .now() + .milliseconds(max(150, timeoutMs)))
        drainTimer.setEventHandler { [weak self] in
            guard let self = self, self.drainingBgTransition else { return }
            self.drainingBgTransition = false
            self.bgDrainTimer = nil
            self.rxData.removeAll(keepingCapacity: true)
            self.processQueueIfNeeded()
        }
        bgDrainTimer = drainTimer
        drainTimer.resume()
    }

    /// Симметричное прерывание фоновых команд при возврате на передний план:
    /// мгновенно снимает backgroundSessionActive, разблокирует sendSync в BackgroundPoller
    /// и тихо дренирует хвост прерванного фонового ответа до '>' (или 450 мс).
    public func interruptBackgroundPendingForForeground() {
        bleQueue.sync {
            self.backgroundSessionActive = false
            self.lastSentWireCmd = nil

            var interruptedBg = false
            if let active = self.activeCommand, active.fromBackground, !active.settled {
                interruptedBg = true
                active.settled = true
                active.timer?.cancel()
                active.timer = nil
                self.activeCommand = nil
                self.rxData.removeAll(keepingCapacity: true)
                if let comp = active.completion {
                    DispatchQueue.global(qos: .userInitiated).async {
                        comp(.failure(M73BleError.bgHandoff))
                    }
                }
            }

            if !self.pendingCommands.isEmpty {
                var remaining: [QueuedCommand] = []
                for cmd in self.pendingCommands {
                    if cmd.fromBackground && !cmd.settled {
                        cmd.settled = true
                        if let comp = cmd.completion {
                            DispatchQueue.global(qos: .userInitiated).async {
                                comp(.failure(M73BleError.bgHandoff))
                            }
                        }
                    } else {
                        remaining.append(cmd)
                    }
                }
                self.pendingCommands = remaining
            }

            if interruptedBg {
                self.needsResync = false
                self.resyncTimer?.cancel()
                self.resyncTimer = nil
                self.startTransitionDrainLocked(timeoutMs: 450)
            } else if !self.drainingBgTransition {
                self.processQueueIfNeeded()
            }
        }
    }

    public func sendSync(
        command: String,
        timeoutMs: Int = 1200,
        fromBackground: Bool = true
    ) -> Result<(response: String, rttMs: Int, zeroRxTimeouts: Int), Error> {
        let sem = DispatchSemaphore(value: 0)
        var out: Result<(response: String, rttMs: Int, zeroRxTimeouts: Int), Error> = .failure(M73BleError.notConnected)
        send(command: command, timeoutMs: timeoutMs, fromBackground: fromBackground) { res in
            out = res
            sem.signal()
        }
        let waitResult = sem.wait(timeout: .now() + .milliseconds(max(2000, timeoutMs + 2500)))
        if waitResult == .timedOut {
            return .failure(M73BleError.timeout(command))
        }
        return out
    }

    /// Аккуратная передача управления из JS-конвейера (_pollLoop / 0-hop stream) в нативный BackgroundPoller:
    /// блокирует новые foreground-вызовы с BG_HANDOFF, останавливает стрим, отменяет ожидающие и тихо дренирует '>' от текущего ответа.
    public func interruptForegroundPendingForBackground(needsDrainDelay: Bool = true) {
        bleQueue.sync {
            self.backgroundSessionActive = true
            self.streamActive = false
            self.streamConfig = nil
            self.lastSentWireCmd = nil
            var interruptedInFlight = false
            if let active = self.activeCommand, !active.fromBackground, !active.settled {
                interruptedInFlight = true
                active.settled = true
                active.timer?.cancel()
                active.timer = nil
                self.activeCommand = nil
                self.rxData.removeAll(keepingCapacity: true)
                if let comp = active.completion {
                    DispatchQueue.global(qos: .userInitiated).async {
                        comp(.failure(M73BleError.bgHandoff))
                    }
                }
            }

            if !self.pendingCommands.isEmpty {
                var remaining: [QueuedCommand] = []
                for cmd in self.pendingCommands {
                    if !cmd.fromBackground && !cmd.settled {
                        cmd.settled = true
                        if let comp = cmd.completion {
                            DispatchQueue.global(qos: .userInitiated).async {
                                comp(.failure(M73BleError.bgHandoff))
                            }
                        }
                    } else {
                        remaining.append(cmd)
                    }
                }
                self.pendingCommands = remaining
            }

            self.flushStreamStopWaitersLocked()

            if interruptedInFlight && needsDrainDelay {
                self.startTransitionDrainLocked(timeoutMs: 450)
            }
        }
    }

    private func scheduleAdaptiveResyncLocked(startedAtMonoMs: UInt64, delayMs: Int) {
        resyncTimer?.cancel()
        let delayTimer = DispatchSource.makeTimerSource(queue: bleQueue)
        delayTimer.schedule(deadline: .now() + .milliseconds(delayMs))
        delayTimer.setEventHandler { [weak self] in
            guard let self = self else { return }
            let nowMono = self.monotonicNowMs()
            let lastRx = self.lastUnsolicitedRxMonoMs
            if lastRx > startedAtMonoMs,
               nowMono >= lastRx,
               (nowMono - lastRx) < 100,
               nowMono >= startedAtMonoMs,
               (nowMono - startedAtMonoMs) < 450 {
                self.scheduleAdaptiveResyncLocked(startedAtMonoMs: startedAtMonoMs, delayMs: 60)
                return
            }
            self.resyncTimer = nil
            self.rxData.removeAll(keepingCapacity: true)
            self.processQueueIfNeeded()
        }
        resyncTimer = delayTimer
        delayTimer.resume()
    }

    private func dispatchNextStreamCommandLocked() {
        guard streamActive,
              !backgroundSessionActive,
              !drainingBgTransition,
              activeCommand == nil,
              resyncTimer == nil,
              pendingCommands.isEmpty,
              let cfg = streamConfig,
              let peripheral = activePeripheral,
              peripheral.state == .connected,
              let txChar = txCharacteristic else {
            return
        }

        if needsResync {
            needsResync = false
            rxData.removeAll(keepingCapacity: true)
            scheduleAdaptiveResyncLocked(startedAtMonoMs: monotonicNowMs(), delayMs: 220)
            return
        }

        let nowMono = monotonicNowMs()
        let wantSync = (cfg.syncCmd != nil && cfg.syncTarget != nil && cfg.syncIntervalMs > 0 && nowMono >= streamLastSyncMonoMs && (nowMono - streamLastSyncMonoMs) >= cfg.syncIntervalMs)

        let fullCmd = wantSync ? (cfg.syncCmd ?? cfg.primaryCmd) : cfg.primaryCmd
        let target = wantSync ? (cfg.syncTarget ?? cfg.primaryTarget) : cfg.primaryTarget
        let expectedHeader = wantSync ? (cfg.syncHeader ?? cfg.expectedHeader) : cfg.expectedHeader
        let minHexLen = wantSync ? cfg.syncMinHexLen : cfg.minHexLen

        var wireCmd = fullCmd
        var isCrProbe = false
        if cfg.allowCrRepeat && lastSentWireCmd == fullCmd {
            if crRepeatState == .supported {
                wireCmd = ""
            } else if crRepeatState == .untested {
                wireCmd = ""
                isCrProbe = true
            }
        }

        let item = QueuedCommand(
            command: wireCmd,
            timeoutMs: max(150, cfg.timeoutMs),
            fromBackground: false,
            gen: connGen,
            isStream: true,
            streamTarget: target,
            expectedHeader: expectedHeader,
            minHexLen: minHexLen,
            isCrProbe: isCrProbe,
            completion: nil
        )
        if !wireCmd.isEmpty {
            lastSentWireCmd = fullCmd
        }
        startCommandLocked(item, peripheral: peripheral, txChar: txChar)
    }

    private func startCommandLocked(_ next: QueuedCommand, peripheral: CBPeripheral, txChar: CBCharacteristic) {
        activeCommand = next
        rxData.removeAll(keepingCapacity: true)
        let rxAtStart = lastUnsolicitedRxMonoMs
        next.startMonoMs = monotonicNowMs()

        let timer = DispatchSource.makeTimerSource(queue: bleQueue)
        timer.schedule(deadline: .now() + .milliseconds(next.timeoutMs))
        timer.setEventHandler { [weak self] in
            guard let self = self, self.activeCommand === next, !next.settled else { return }
            next.settled = true
            next.timer = nil
            self.activeCommand = nil

            let rxDelta = self.rxData.count
            if rxDelta == 0 && self.lastUnsolicitedRxMonoMs == rxAtStart {
                self._consecutiveZeroRxTimeouts += 1
            } else {
                self._consecutiveZeroRxTimeouts = 0
            }
            self.syncSnapshotsLocked()
            self.rxData.removeAll(keepingCapacity: true)
            self.needsResync = true
            self.lastSentWireCmd = nil

            let cmdName = next.command.isEmpty ? (self.streamConfig?.primaryCmd ?? "CR") : next.command
            let zeroRxCount = self._consecutiveZeroRxTimeouts
            let rttMs = Int(self.monotonicNowMs() &- next.startMonoMs)

            if next.isStream {
                if next.isCrProbe {
                    self.crRepeatState = .disabled
                }
                self.streamActive = false
                self.flushStreamStopWaitersLocked()
                let errCb = self.onStreamError
                let target = next.streamTarget
                let msg = "Таймаут ответа от ELM327 на команду: \(cmdName)"
                DispatchQueue.global(qos: .userInitiated).async {
                    errCb?(target, msg, "TIMEOUT_\(zeroRxCount)", "", rttMs, zeroRxCount)
                }
            } else if let comp = next.completion {
                DispatchQueue.global(qos: .userInitiated).async {
                    comp(.failure(M73BleError.timeout(cmdName, zeroRxCount)))
                }
            }
            self.processQueueIfNeeded()
        }
        next.timer = timer
        timer.resume()

        writeCommandPayload(next.command, peripheral: peripheral, txChar: txChar, commandRef: next)
    }

    private func processQueueIfNeeded() {
        if activeCommand != nil || resyncTimer != nil || drainingBgTransition { return }
        if pendingCommands.isEmpty {
            if streamActive && !backgroundSessionActive {
                dispatchNextStreamCommandLocked()
            }
            return
        }

        if needsResync {
            needsResync = false
            rxData.removeAll(keepingCapacity: true)
            scheduleAdaptiveResyncLocked(startedAtMonoMs: monotonicNowMs(), delayMs: 220)
            return
        }

        let next = pendingCommands.removeFirst()
        guard next.gen == connGen,
              let peripheral = activePeripheral,
              peripheral.state == .connected,
              let txChar = txCharacteristic else {
            next.settled = true
            if let comp = next.completion {
                DispatchQueue.global(qos: .userInitiated).async {
                    comp(.failure(M73BleError.notConnected))
                }
            }
            processQueueIfNeeded()
            return
        }

        // Любая сторонняя команда сбрасывает контекст <CR>-повтора
        lastSentWireCmd = nil
        startCommandLocked(next, peripheral: peripheral, txChar: txChar)
    }

    private func encodeCommandPayload(_ command: String) -> Data? {
        if command.isEmpty {
            if let cached = encodedCmdCache["\r"] { return cached }
            let cr = Data([0x0D])
            encodedCmdCache["\r"] = cr
            return cr
        }
        if let cached = encodedCmdCache[command] {
            return cached
        }
        let trimmed = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let payload = (trimmed + "\r").data(using: .utf8) else { return nil }
        if encodedCmdCache.count < 32 {
            encodedCmdCache[command] = payload
        }
        return payload
    }

    private func writeCommandPayload(_ command: String, peripheral: CBPeripheral, txChar: CBCharacteristic, commandRef: QueuedCommand) {
        guard let payload = encodeCommandPayload(command) else { return }

        let supportsNoResp = txChar.properties.contains(.writeWithoutResponse)
        let supportsWithResp = txChar.properties.contains(.write)
        let useWithResponse = (!supportsNoResp || forceWriteWithResponse) && supportsWithResp
        let writeType: CBCharacteristicWriteType = useWithResponse ? .withResponse : .withoutResponse

        let maxLen = useWithResponse ? cachedMaxWriteWithResp : cachedMaxWriteNoResp
        let chunkSize = min(payload.count, maxLen)

        if payload.count <= chunkSize {
            peripheral.writeValue(payload, for: txChar, type: writeType)
            return
        }

        writeChunkedPayload(payload, offset: 0, chunkSize: chunkSize, peripheral: peripheral, txChar: txChar, writeType: writeType, commandRef: commandRef)
    }

    private func writeChunkedPayload(
        _ payload: Data,
        offset: Int,
        chunkSize: Int,
        peripheral: CBPeripheral,
        txChar: CBCharacteristic,
        writeType: CBCharacteristicWriteType,
        commandRef: QueuedCommand
    ) {
        guard self.activeCommand === commandRef, !commandRef.settled, peripheral.state == .connected else { return }
        let end = min(offset + chunkSize, payload.count)
        let chunk = payload.subdata(in: offset..<end)
        peripheral.writeValue(chunk, for: txChar, type: writeType)
        if end < payload.count {
            bleQueue.asyncAfter(deadline: .now() + .milliseconds(15)) { [weak self] in
                self?.writeChunkedPayload(payload, offset: end, chunkSize: chunkSize, peripheral: peripheral, txChar: txChar, writeType: writeType, commandRef: commandRef)
            }
        }
    }

    private func resetInternalState(rejectMessage: String, clearPeripheral: Bool, disconnectExisting: Bool) {
        connectTimeoutTimer?.cancel()
        connectTimeoutTimer = nil
        if let pendingConnect = connectCompletion {
            connectCompletion = nil
            DispatchQueue.global(qos: .userInitiated).async {
                pendingConnect(.failure(M73BleError.scanError(rejectMessage)))
            }
        }
        if let connectTarget = connectTargetPeripheral, disconnectExisting {
            centralManager.cancelPeripheralConnection(connectTarget)
        }
        connectTargetPeripheral = nil
        pendingPrioritizedServiceUUIDs.removeAll()
        pendingDiscoveryServiceUUIDs.removeAll()
        portBoundForDiscovery = false
        pendingRestoredPeripheral = nil

        resyncTimer?.cancel()
        resyncTimer = nil
        bgDrainTimer?.cancel()
        bgDrainTimer = nil
        backgroundSessionActive = false
        drainingBgTransition = false
        streamActive = false
        streamConfig = nil
        lastSentWireCmd = nil
        crRepeatState = .disabled

        if let active = activeCommand, !active.settled {
            active.settled = true
            active.timer?.cancel()
            active.timer = nil
            activeCommand = nil
            if let comp = active.completion {
                DispatchQueue.global(qos: .userInitiated).async {
                    comp(.failure(M73BleError.scanError(rejectMessage)))
                }
            }
        }
        for pending in pendingCommands where !pending.settled {
            pending.settled = true
            pending.timer?.cancel()
            pending.timer = nil
            if let comp = pending.completion {
                DispatchQueue.global(qos: .userInitiated).async {
                    comp(.failure(M73BleError.scanError(rejectMessage)))
                }
            }
        }
        pendingCommands.removeAll()
        flushStreamStopWaitersLocked()

        rxData.removeAll(keepingCapacity: true)
        needsResync = false
        _consecutiveZeroRxTimeouts = 0
        forceWriteWithResponse = false

        if let prev = activePeripheral, disconnectExisting {
            if prev.state == .connected || prev.state == .connecting {
                centralManager.cancelPeripheralConnection(prev)
            }
        }

        if clearPeripheral {
            activePeripheral = nil
            txCharacteristic = nil
            rxCharacteristic = nil
        }
        syncSnapshotsLocked()
    }

    // MARK: - CBCentralManagerDelegate

    public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        if central.state == .poweredOn {
            if let restored = pendingRestoredPeripheral {
                pendingRestoredPeripheral = nil
                if restored.state == .connected && (txCharacteristic == nil || rxCharacteristic == nil) {
                    restored.delegate = self
                    restored.discoverServices(nil)
                }
            }
            if let pending = pendingPowerOnAction {
                pendingPowerOnAction = nil
                pending.action()
            }
        } else if central.state != .unknown && central.state != .resetting {
            pendingRestoredPeripheral = nil
            if let pending = pendingPowerOnAction {
                pendingPowerOnAction = nil
                pending.action()
            }
            if central.state != .poweredOn && (activePeripheral != nil || connectCompletion != nil) {
                let errText = isPowerStateError(central.state) ?? "Bluetooth отключен"
                resetInternalState(rejectMessage: errText, clearPeripheral: true, disconnectExisting: false)
                let cb = onDisconnect
                DispatchQueue.main.async {
                    cb?(false)
                }
            }
        }
    }

    public func centralManager(_ central: CBCentralManager, willRestoreState dict: [String: Any]) {
        if let restored = dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral], let first = restored.first {
            discoveredPeripherals[first.identifier] = first
            if first.state == .connected {
                activePeripheral = first
                first.delegate = self
                if central.state == .poweredOn {
                    first.discoverServices(nil)
                } else {
                    pendingRestoredPeripheral = first
                }
            }
        }
    }

    public func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        discoveredPeripherals[peripheral.identifier] = peripheral
        let rssiVal = RSSI.intValue
        if rssiVal == 127 { return }

        let advName = (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? peripheral.name ?? ""
        let upperName = advName.uppercased()
        let advServices = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID]) ?? []
        let candidateSet = Set(Self.candidateProfiles.map { $0.serviceUUID })
        let hasKnownService = advServices.contains(where: { candidateSet.contains($0) })
        let hasKnownPrefix = Self.diagnosticNamePrefixes.contains(where: { upperName.hasPrefix($0) || upperName.contains($0) })
        let matched = hasKnownService || hasKnownPrefix

        if !scanShowAll && !matched {
            return
        }

        let displayName = advName.isEmpty ? "BLE-устройство" : advName
        let id = peripheral.identifier.uuidString
        let cb = onDeviceFound
        DispatchQueue.main.async {
            cb?(id, displayName, rssiVal, matched)
        }
    }

    public func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard connectTargetPeripheral?.identifier == peripheral.identifier, connectCompletion != nil else {
            // Позднее подключение от старого таймаута
            if activePeripheral?.identifier != peripheral.identifier {
                central.cancelPeripheralConnection(peripheral)
            }
            return
        }

        emitLog("info", "GATT подключен, поиск BLE-порта...")
        pendingReconnectDisconnectId = nil
        peripheral.delegate = self
        peripheral.discoverServices(nil)
    }

    public func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        guard connectTargetPeripheral?.identifier == peripheral.identifier else { return }
        pendingReconnectDisconnectId = nil
        connectTimeoutTimer?.cancel()
        connectTimeoutTimer = nil
        connectTargetPeripheral = nil
        pendingPrioritizedServiceUUIDs.removeAll()
        pendingDiscoveryServiceUUIDs.removeAll()
        portBoundForDiscovery = false
        pendingRestoredPeripheral = nil
        let pending = connectCompletion
        connectCompletion = nil
        let msg = error?.localizedDescription ?? "Не удалось подключиться к GATT адаптера"
        DispatchQueue.global(qos: .userInitiated).async {
            pending?(.failure(M73BleError.scanError(msg)))
        }
    }

    public func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        // Игнорируем поздний didDisconnect от предыдущей сессии при переподключении к тому же адаптеру
        if pendingReconnectDisconnectId == peripheral.identifier {
            pendingReconnectDisconnectId = nil
            if connectTargetPeripheral?.identifier == peripheral.identifier && peripheral.state != .connected {
                return
            }
        }

        let wasActive = (activePeripheral?.identifier == peripheral.identifier) || (connectTargetPeripheral?.identifier == peripheral.identifier)
        guard wasActive else { return }

        let explicit = isUserDisconnecting
        isUserDisconnecting = false

        if let pendingConnect = connectCompletion, connectTargetPeripheral?.identifier == peripheral.identifier {
            connectTimeoutTimer?.cancel()
            connectTimeoutTimer = nil
            connectTargetPeripheral = nil
        pendingPrioritizedServiceUUIDs.removeAll()
        pendingDiscoveryServiceUUIDs.removeAll()
        portBoundForDiscovery = false
        pendingRestoredPeripheral = nil
            connectCompletion = nil
            let errMsg = error?.localizedDescription ?? "Соединение разорвано при подключении"
            DispatchQueue.global(qos: .userInitiated).async {
                pendingConnect(.failure(M73BleError.scanError(errMsg)))
            }
            return
        }

        connGen += 1
        resetInternalState(rejectMessage: "Связь с адаптером потеряна", clearPeripheral: true, disconnectExisting: false)
        if !explicit {
            emitLog("err", "Связь с Bluetooth адаптером разорвана")
        }
        let cb = onDisconnect
        DispatchQueue.main.async {
            cb?(explicit)
        }
    }

    private func isRestoringPeripheral(_ peripheral: CBPeripheral) -> Bool {
        return connectTargetPeripheral == nil &&
            connectCompletion == nil &&
            activePeripheral?.identifier == peripheral.identifier &&
            (txCharacteristic == nil || rxCharacteristic == nil)
    }

    // MARK: - CBPeripheralDelegate

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        let isConnecting = (connectTargetPeripheral?.identifier == peripheral.identifier)
        let isRestoring = isRestoringPeripheral(peripheral)
        guard isConnecting || isRestoring else { return }

        if let err = error {
            if isConnecting {
                failConnect(err.localizedDescription)
            } else {
                emitLog("warn", "Ошибка восстановления GATT сервисов: \(err.localizedDescription)")
            }
            return
        }
        guard let services = peripheral.services, !services.isEmpty else {
            if isConnecting {
                failConnect("На адаптере не найдены GATT-сервисы")
            }
            return
        }

        // Сначала запускаем поиск характеристик у приоритетных профилей, затем у остальных (кроме 1800/1801/180A/180F)
        let candidateUUIDs = Set(Self.candidateProfiles.map { $0.serviceUUID })
        let prioritized = services.filter { candidateUUIDs.contains($0.uuid) }
        let fallback = services.filter { svc in
            if candidateUUIDs.contains(svc.uuid) { return false }
            let upper = svc.uuid.uuidString.uppercased()
            return !Self.ignoredServicePrefixes.contains(where: { upper.hasPrefix($0) })
        }

        let ordered = prioritized + fallback
        if ordered.isEmpty {
            if isConnecting {
                failConnect("На адаптере не найден последовательный порт BLE")
            }
            return
        }

        pendingPrioritizedServiceUUIDs = Set(prioritized.map { $0.uuid })
        pendingDiscoveryServiceUUIDs = Set(ordered.map { $0.uuid })
        portBoundForDiscovery = false

        for svc in ordered {
            peripheral.discoverCharacteristics(nil, for: svc)
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        let isConnecting = (connectTargetPeripheral?.identifier == peripheral.identifier && connectCompletion != nil)
        let isRestoring = isRestoringPeripheral(peripheral)
        guard isConnecting || isRestoring else { return }
        pendingPrioritizedServiceUUIDs.remove(service.uuid)
        pendingDiscoveryServiceUUIDs.remove(service.uuid)
        guard !portBoundForDiscovery else { return }

        if error == nil, let allServices = peripheral.services {
            // 1. Сначала ищем точное совпадение среди приоритетных профилей (FFF0 / FFE0 / Nordic UART / 18F0)
            for profile in Self.candidateProfiles {
                if let svc = allServices.first(where: { $0.uuid == profile.serviceUUID }),
                   let chars = svc.characteristics,
                   let tx = chars.first(where: { $0.uuid == profile.txUUID }),
                   let rx = chars.first(where: { $0.uuid == profile.rxUUID }) {
                    portBoundForDiscovery = true
                    bindPortAndFinish(peripheral: peripheral, tx: tx, rx: rx, profileName: profile.name)
                    return
                }
            }

            // 2. Fallback включаем только после того, как все приоритетные сервисы завершили discovery
            if pendingPrioritizedServiceUUIDs.isEmpty {
                for svc in allServices {
                    let upper = svc.uuid.uuidString.uppercased()
                    if Self.ignoredServicePrefixes.contains(where: { upper.hasPrefix($0) }) { continue }
                    guard let chars = svc.characteristics else { continue }
                    let rx = chars.first(where: { $0.properties.contains(.notify) || $0.properties.contains(.indicate) })
                    let tx = chars.first(where: { $0.properties.contains(.writeWithoutResponse) || $0.properties.contains(.write) })
                    if let tx = tx, let rx = rx {
                        portBoundForDiscovery = true
                        bindPortAndFinish(peripheral: peripheral, tx: tx, rx: rx, profileName: "UART \(svc.uuid.uuidString)")
                        return
                    }
                }
            }
        }

        if pendingDiscoveryServiceUUIDs.isEmpty && !portBoundForDiscovery && isConnecting {
            failConnect("На адаптере не найден совместимый BLE UART порт")
        }
    }

    private func bindPortAndFinish(peripheral: CBPeripheral, tx: CBCharacteristic, rx: CBCharacteristic, profileName: String) {
        let isConnecting = (connectTargetPeripheral?.identifier == peripheral.identifier && connectCompletion != nil)
        let isRestoring = isRestoringPeripheral(peripheral)
        guard isConnecting || isRestoring else { return }

        activePeripheral = peripheral
        txCharacteristic = tx
        rxCharacteristic = rx
        cachedMaxWriteNoResp = max(20, min(185, peripheral.maximumWriteValueLength(for: .withoutResponse)))
        cachedMaxWriteWithResp = max(20, min(185, peripheral.maximumWriteValueLength(for: .withResponse)))
        syncSnapshotsLocked()
        peripheral.setNotifyValue(true, for: rx)

        if isConnecting {
            emitLog("info", "Определен тип порта: \(profileName)")
            if rx.isNotifying {
                completeConnectSuccess(peripheral: peripheral)
            }
        } else {
            emitLog("info", "BLE порт восстановлен системой: \(profileName)")
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        let isConnecting = (connectTargetPeripheral?.identifier == peripheral.identifier && connectCompletion != nil)
        let isRestoring = (activePeripheral?.identifier == peripheral.identifier && connectCompletion == nil)
        guard (isConnecting || isRestoring), rxCharacteristic?.uuid == characteristic.uuid else { return }

        if let err = error {
            if isConnecting {
                failConnect("Ошибка включения уведомлений BLE: \(err.localizedDescription)")
            } else {
                emitLog("warn", "Ошибка восстановления уведомлений BLE: \(err.localizedDescription)")
            }
            return
        }
        if isConnecting {
            completeConnectSuccess(peripheral: peripheral)
        }
    }

    private func completeConnectSuccess(peripheral: CBPeripheral) {
        connectTimeoutTimer?.cancel()
        connectTimeoutTimer = nil
        connectTargetPeripheral = nil
        pendingPrioritizedServiceUUIDs.removeAll()
        pendingDiscoveryServiceUUIDs.removeAll()
        portBoundForDiscovery = false
        pendingRestoredPeripheral = nil
        guard let pending = connectCompletion else { return }
        connectCompletion = nil

        let id = peripheral.identifier.uuidString
        let name = peripheral.name ?? "ELM327 BLE"
        emitLog("info", "Порт BLE успешно открыт и готов к работе!")
        DispatchQueue.global(qos: .userInitiated).async {
            pending(.success((id: id, name: name)))
        }
    }

    private func failConnect(_ message: String) {
        connectTimeoutTimer?.cancel()
        connectTimeoutTimer = nil
        if let target = connectTargetPeripheral {
            centralManager.cancelPeripheralConnection(target)
        }
        connectTargetPeripheral = nil
        pendingPrioritizedServiceUUIDs.removeAll()
        pendingDiscoveryServiceUUIDs.removeAll()
        portBoundForDiscovery = false
        pendingRestoredPeripheral = nil
        activePeripheral = nil
        txCharacteristic = nil
        rxCharacteristic = nil
        syncSnapshotsLocked()
        guard let pending = connectCompletion else { return }
        connectCompletion = nil
        DispatchQueue.global(qos: .userInitiated).async {
            pending(.failure(M73BleError.portDiscoveryFailed(message)))
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        guard let err = error else { return }
        emitLog("warn", "BLE writeWithResponse error: \(err.localizedDescription)")
        if let current = activeCommand, !current.settled {
            current.settled = true
            current.timer?.cancel()
            current.timer = nil
            activeCommand = nil
            rxData.removeAll(keepingCapacity: true)
            needsResync = true
            lastSentWireCmd = nil
            let errMsg = "Ошибка записи BLE: \(err.localizedDescription)"
            if current.isStream {
                streamActive = false
                flushStreamStopWaitersLocked()
                let errCb = onStreamError
                let target = current.streamTarget
                let rttMs = Int(monotonicNowMs() &- current.startMonoMs)
                let zeroRx = _consecutiveZeroRxTimeouts
                DispatchQueue.global(qos: .userInitiated).async {
                    errCb?(target, errMsg, "WRITE_ERR", "", rttMs, zeroRx)
                }
            } else if let comp = current.completion {
                DispatchQueue.global(qos: .userInitiated).async {
                    comp(.failure(M73BleError.scanError(errMsg)))
                }
            }
            processQueueIfNeeded()
        }
    }

    /// Быстрая ASCII-валидация сырого кадра без Regex (<10 мкс на bleQueue)
    private func isValidStreamFrame(_ raw: String, expectedHeader: String, minHexLen: Int) -> Bool {
        let headerBytes = Array(expectedHeader.utf8)
        guard !headerBytes.isEmpty else { return false }
        var cleanBytes: [UInt8] = []
        cleanBytes.reserveCapacity(raw.utf8.count)
        for b in raw.utf8 {
            if b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D || b == 0x3E {
                continue
            }
            if b >= 0x61 && b <= 0x66 {
                cleanBytes.append(b - 32)
            } else {
                cleanBytes.append(b)
            }
        }
        guard cleanBytes.count >= minHexLen else { return false }
        let hLen = headerBytes.count
        var matchStart = -1
        let maxStart = cleanBytes.count - minHexLen
        var i = 0
        while i <= maxStart {
            var ok = true
            for j in 0..<hLen {
                if cleanBytes[i + j] != headerBytes[j] {
                    ok = false
                    break
                }
            }
            if ok {
                matchStart = i
                break
            }
            i += 1
        }
        guard matchStart != -1 else { return false }
        var hexCount = 0
        var k = matchStart
        while k < cleanBytes.count && hexCount < minHexLen {
            let b = cleanBytes[k]
            let isHex = (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46)
            if !isHex { return false }
            hexCount += 1
            k += 1
        }
        return hexCount >= minHexLen
    }

    private func decodeAndCleanRxDataLocked() -> String {
        let raw = String(data: rxData, encoding: .utf8) ?? String(decoding: rxData, as: UTF8.self)
        rxData.removeAll(keepingCapacity: true)
        return raw
            .replacingOccurrences(of: ">", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        if let err = error {
            emitLog("warn", "BLE notify error: \(err.localizedDescription)")
            return
        }
        guard activePeripheral?.identifier == peripheral.identifier,
              rxCharacteristic?.uuid == characteristic.uuid,
              let data = characteristic.value, !data.isEmpty else { return }

        if _consecutiveZeroRxTimeouts != 0 {
            _consecutiveZeroRxTimeouts = 0
            syncSnapshotsLocked()
        }

        let hasPrompt = data.contains(0x3E)

        guard let current = activeCommand, !current.settled else {
            if drainingBgTransition {
                if hasPrompt {
                    drainingBgTransition = false
                    bgDrainTimer?.cancel()
                    bgDrainTimer = nil
                    rxData.removeAll(keepingCapacity: true)
                    processQueueIfNeeded()
                }
                return
            }
            lastUnsolicitedRxMonoMs = monotonicNowMs()
            rxData.removeAll(keepingCapacity: true)
            let chunk = String(data: data, encoding: .utf8) ?? String(decoding: data, as: UTF8.self)
            let cleaned = chunk.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty {
                emitLog("warn", "UNSOLICITED_RX: \(cleaned)")
            }
            return
        }

        rxData.append(data)
        if hasPrompt {
            current.settled = true
            current.timer?.cancel()
            current.timer = nil
            activeCommand = nil

            let fullResponse = decodeAndCleanRxDataLocked()
            let nowMono = monotonicNowMs()
            let rttMs = Int(nowMono &- current.startMonoMs)

            if current.isStream {
                let valid = isValidStreamFrame(fullResponse, expectedHeader: current.expectedHeader, minHexLen: current.minHexLen)
                if current.isCrProbe {
                    if valid {
                        crRepeatState = .supported
                    } else {
                        crRepeatState = .disabled
                        lastSentWireCmd = nil
                        if streamActive && !backgroundSessionActive && pendingCommands.isEmpty && !drainingBgTransition {
                            dispatchNextStreamCommandLocked()
                            return
                        }
                    }
                }

                if valid {
                    if let cfg = streamConfig, cfg.syncTarget == current.streamTarget {
                        streamLastSyncMonoMs = nowMono
                    }
                    let wallMs = Int64(Date().timeIntervalSince1970 * 1000.0)
                    let target = current.streamTarget
                    let frameCb = onStreamFrame

                    // 0-HOP: немедленно ставим следующий BLE TX прямо на bleQueue ДО передачи результата в JS
                    if streamActive && !backgroundSessionActive && pendingCommands.isEmpty && !drainingBgTransition {
                        dispatchNextStreamCommandLocked()
                    } else {
                        flushStreamStopWaitersLocked()
                        processQueueIfNeeded()
                    }

                    DispatchQueue.global(qos: .userInitiated).async {
                        frameCb?(target, fullResponse, rttMs, wallMs)
                    }
                } else {
                    lastSentWireCmd = nil
                    let wasStreamActive = streamActive
                    streamActive = false
                    flushStreamStopWaitersLocked()
                    if wasStreamActive {
                        let errCb = onStreamError
                        let target = current.streamTarget
                        DispatchQueue.global(qos: .userInitiated).async {
                            errCb?(target, "Пустой кадр \(target)", "BAD_FRAME", fullResponse, rttMs, 0)
                        }
                    }
                    processQueueIfNeeded()
                }
                return
            }

            let comp = current.completion
            DispatchQueue.global(qos: .userInitiated).async {
                comp?(.success((response: fullResponse, rttMs: rttMs, zeroRxTimeouts: 0)))
            }
            processQueueIfNeeded()
        }
    }
}
