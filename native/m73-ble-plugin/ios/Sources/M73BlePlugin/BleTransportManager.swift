import Foundation
import CoreBluetooth

public enum M73BleError: LocalizedError {
    case notConnected
    case disconnected
    case timeout(String)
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
        case .timeout(let cmd):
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
}

public struct M73BleProfile {
    public let name: String
    public let serviceUUID: CBUUID
    public let txUUID: CBUUID
    public let rxUUID: CBUUID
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
        let completion: (Result<(response: String, rttMs: Int, zeroRxTimeouts: Int), Error>) -> Void
        var timer: DispatchSourceTimer?
        var startTime: Date?
        var settled = false

        init(
            command: String,
            timeoutMs: Int,
            fromBackground: Bool,
            gen: Int,
            completion: @escaping (Result<(response: String, rttMs: Int, zeroRxTimeouts: Int), Error>) -> Void
        ) {
            self.command = command
            self.timeoutMs = timeoutMs
            self.fromBackground = fromBackground
            self.gen = gen
            self.completion = completion
        }
    }

    private let bleQueue = DispatchQueue(label: "io.github.weissvv.m73.ble", qos: .userInitiated)
    private var centralManager: CBCentralManager!

    private var discoveredPeripherals: [UUID: CBPeripheral] = [:]
    private var scanShowAll = false
    private var isScanning = false
    private var pendingPowerOnAction: (() -> Void)?

    private var connGen = 0
    private var activePeripheral: CBPeripheral?
    private var txCharacteristic: CBCharacteristic?
    private var rxCharacteristic: CBCharacteristic?

    private var forceWriteWithResponse = false
    private var writeNoRespFailures = 0

    private var connectTimeoutTimer: DispatchSourceTimer?
    private var connectCompletion: ((Result<(id: String, name: String), Error>) -> Void)?
    private var connectTargetPeripheral: CBPeripheral?
    private var isUserDisconnecting = false

    private var pendingCommands: [QueuedCommand] = []
    private var activeCommand: QueuedCommand?
    private var rxBuffer = ""
    private var needsResync = false
    private var resyncTimer: DispatchSourceTimer?
    private var backgroundSessionActive = false
    private var drainingBgTransition = false
    private var bgDrainTimer: DispatchSourceTimer?
    private var lastUnsolicitedRxAt: Date?

    private var _consecutiveZeroRxTimeouts = 0

    public var consecutiveZeroRxTimeouts: Int {
        return bleQueue.sync { _consecutiveZeroRxTimeouts }
    }

    public var isConnected: Bool {
        return bleQueue.sync {
            activePeripheral != nil &&
            activePeripheral?.state == .connected &&
            txCharacteristic != nil &&
            rxCharacteristic != nil
        }
    }

    public var connectedDeviceInfo: (id: String, name: String)? {
        return bleQueue.sync {
            guard let p = activePeripheral, p.state == .connected else { return nil }
            return (p.identifier.uuidString, p.name ?? "ELM327 BLE")
        }
    }

    public var onDeviceFound: ((_ id: String, _ name: String, _ rssi: Int, _ matchedService: Bool) -> Void)?
    public var onLog: ((_ level: String, _ message: String) -> Void)?
    public var onDisconnect: ((_ explicit: Bool) -> Void)?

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
                self.pendingPowerOnAction = beginScan
            } else {
                beginScan()
            }
        }
    }

    public func stopScan() {
        bleQueue.async {
            self.isScanning = false
            self.pendingPowerOnAction = nil
            if self.centralManager.state == .poweredOn {
                self.centralManager.stopScan()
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
                let hadConnectedPeripheral = (self.activePeripheral != nil &&
                    (self.activePeripheral?.state == .connected || self.activePeripheral?.state == .connecting))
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
                        completion(.failure(M73BleError.scanError("Адаптер не найден по UUID. Выберите устройство из списка заново.")))
                        return
                    }

                    self.discoveredPeripherals[uuid] = target
                    self.connectTargetPeripheral = target
                    self.connectCompletion = completion
                    target.delegate = self

                    let timer = DispatchSource.makeTimerSource(queue: self.bleQueue)
                    timer.schedule(deadline: .now() + .milliseconds(max(4000, timeoutMs)))
                    timer.setEventHandler { [weak self] in
                        guard let self = self, myGen == self.connGen, let pending = self.connectCompletion else { return }
                        self.connectTimeoutTimer = nil
                        self.connectCompletion = nil
                        self.connectTargetPeripheral = nil
                        self.centralManager.cancelPeripheralConnection(target)
                        pending(.failure(M73BleError.timeout("подключение GATT")))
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
                self.pendingPowerOnAction = startConnect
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

    public func setBackgroundSessionActive(_ active: Bool) {
        bleQueue.sync {
            self.backgroundSessionActive = active
            if !active {
                self.drainingBgTransition = false
                self.bgDrainTimer?.cancel()
                self.bgDrainTimer = nil
                self.rxBuffer = ""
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

    /// Аккуратная передача управления из JS-конвейера (_pollLoop prefetched) в нативный BackgroundPoller:
    /// блокирует новые foreground-вызовы с BG_HANDOFF, отменяет ожидающие и тихо дожидается '>' от текущего ответа.
    public func interruptForegroundPendingForBackground(needsDrainDelay: Bool = true) {
        bleQueue.sync {
            self.backgroundSessionActive = true
            var interruptedInFlight = false
            if let active = self.activeCommand, !active.fromBackground, !active.settled {
                interruptedInFlight = true
                active.settled = true
                active.timer?.cancel()
                active.timer = nil
                self.activeCommand = nil
                self.rxBuffer = ""
                let comp = active.completion
                DispatchQueue.global(qos: .userInitiated).async {
                    comp(.failure(M73BleError.bgHandoff))
                }
            }

            if !self.pendingCommands.isEmpty {
                var remaining: [QueuedCommand] = []
                for cmd in self.pendingCommands {
                    if !cmd.fromBackground && !cmd.settled {
                        cmd.settled = true
                        let comp = cmd.completion
                        DispatchQueue.global(qos: .userInitiated).async {
                            comp(.failure(M73BleError.bgHandoff))
                        }
                    } else {
                        remaining.append(cmd)
                    }
                }
                self.pendingCommands = remaining
            }

            if interruptedInFlight && needsDrainDelay {
                self.bgDrainTimer?.cancel()
                self.drainingBgTransition = true
                self.rxBuffer = ""
                let drainTimer = DispatchSource.makeTimerSource(queue: self.bleQueue)
                drainTimer.schedule(deadline: .now() + .milliseconds(350))
                drainTimer.setEventHandler { [weak self] in
                    guard let self = self, self.drainingBgTransition else { return }
                    self.drainingBgTransition = false
                    self.bgDrainTimer = nil
                    self.rxBuffer = ""
                    self.processQueueIfNeeded()
                }
                self.bgDrainTimer = drainTimer
                drainTimer.resume()
            }
        }
    }

    private func processQueueIfNeeded() {
        if activeCommand != nil || resyncTimer != nil || drainingBgTransition { return }
        guard !pendingCommands.isEmpty else { return }

        if needsResync {
            needsResync = false
            rxBuffer = ""
            let delayTimer = DispatchSource.makeTimerSource(queue: bleQueue)
            delayTimer.schedule(deadline: .now() + .milliseconds(220))
            delayTimer.setEventHandler { [weak self] in
                guard let self = self else { return }
                self.resyncTimer = nil
                self.rxBuffer = ""
                self.processQueueIfNeeded()
            }
            resyncTimer = delayTimer
            delayTimer.resume()
            return
        }

        let next = pendingCommands.removeFirst()
        guard next.gen == connGen,
              let peripheral = activePeripheral,
              peripheral.state == .connected,
              let txChar = txCharacteristic else {
            next.settled = true
            let comp = next.completion
            DispatchQueue.global(qos: .userInitiated).async {
                comp(.failure(M73BleError.notConnected))
            }
            processQueueIfNeeded()
            return
        }

        activeCommand = next
        rxBuffer = ""
        let rxAtStart = lastUnsolicitedRxAt
        next.startTime = Date()

        let timer = DispatchSource.makeTimerSource(queue: bleQueue)
        timer.schedule(deadline: .now() + .milliseconds(next.timeoutMs))
        timer.setEventHandler { [weak self] in
            guard let self = self, self.activeCommand === next, !next.settled else { return }
            next.settled = true
            next.timer = nil
            self.activeCommand = nil

            let rxDelta = self.rxBuffer.count
            if rxDelta == 0 && (self.lastUnsolicitedRxAt == nil || self.lastUnsolicitedRxAt == rxAtStart) {
                self._consecutiveZeroRxTimeouts += 1
            } else {
                self._consecutiveZeroRxTimeouts = 0
            }
            self.rxBuffer = ""
            self.needsResync = true
            let comp = next.completion
            let cmdName = next.command
            DispatchQueue.global(qos: .userInitiated).async {
                comp(.failure(M73BleError.timeout(cmdName)))
            }
            self.processQueueIfNeeded()
        }
        next.timer = timer
        timer.resume()

        writeCommandPayload(next.command, peripheral: peripheral, txChar: txChar)
    }

    private func writeCommandPayload(_ command: String, peripheral: CBPeripheral, txChar: CBCharacteristic) {
        let trimmed = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let payload = (trimmed + "\r").data(using: .utf8) else { return }

        let supportsNoResp = txChar.properties.contains(.writeWithoutResponse)
        let supportsWithResp = txChar.properties.contains(.write)
        let useWithResponse = (!supportsNoResp || forceWriteWithResponse) && supportsWithResp
        let writeType: CBCharacteristicWriteType = useWithResponse ? .withResponse : .withoutResponse

        let maxLen = max(20, min(128, peripheral.maximumWriteValueLength(for: writeType)))
        let chunkSize = payload.count <= 20 ? payload.count : min(20, maxLen)

        if payload.count <= chunkSize {
            peripheral.writeValue(payload, for: txChar, type: writeType)
            return
        }

        var offset = 0
        while offset < payload.count {
            let end = min(offset + chunkSize, payload.count)
            let chunk = payload.subdata(in: offset..<end)
            peripheral.writeValue(chunk, for: txChar, type: writeType)
            offset = end
            if offset < payload.count {
                Thread.sleep(forTimeInterval: 0.015)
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

        resyncTimer?.cancel()
        resyncTimer = nil
        bgDrainTimer?.cancel()
        bgDrainTimer = nil
        backgroundSessionActive = false
        drainingBgTransition = false

        if let active = activeCommand, !active.settled {
            active.settled = true
            active.timer?.cancel()
            active.timer = nil
            activeCommand = nil
            let comp = active.completion
            DispatchQueue.global(qos: .userInitiated).async {
                comp(.failure(M73BleError.scanError(rejectMessage)))
            }
        }
        for pending in pendingCommands where !pending.settled {
            pending.settled = true
            pending.timer?.cancel()
            pending.timer = nil
            let comp = pending.completion
            DispatchQueue.global(qos: .userInitiated).async {
                comp(.failure(M73BleError.scanError(rejectMessage)))
            }
        }
        pendingCommands.removeAll()

        rxBuffer = ""
        needsResync = false
        _consecutiveZeroRxTimeouts = 0
        forceWriteWithResponse = false
        writeNoRespFailures = 0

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
    }

    // MARK: - CBCentralManagerDelegate

    public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        if central.state == .poweredOn, let action = pendingPowerOnAction {
            pendingPowerOnAction = nil
            action()
        } else if central.state != .unknown && central.state != .resetting {
            if let action = pendingPowerOnAction {
                pendingPowerOnAction = nil
                action()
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
                first.discoverServices(nil)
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
        peripheral.delegate = self
        peripheral.discoverServices(nil)
    }

    public func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        guard connectTargetPeripheral?.identifier == peripheral.identifier else { return }
        connectTimeoutTimer?.cancel()
        connectTimeoutTimer = nil
        connectTargetPeripheral = nil
        let pending = connectCompletion
        connectCompletion = nil
        let msg = error?.localizedDescription ?? "Не удалось подключиться к GATT адаптера"
        DispatchQueue.global(qos: .userInitiated).async {
            pending?(.failure(M73BleError.scanError(msg)))
        }
    }

    public func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        let wasActive = (activePeripheral?.identifier == peripheral.identifier) || (connectTargetPeripheral?.identifier == peripheral.identifier)
        guard wasActive else { return }

        let explicit = isUserDisconnecting
        isUserDisconnecting = false

        if let pendingConnect = connectCompletion, connectTargetPeripheral?.identifier == peripheral.identifier {
            connectTimeoutTimer?.cancel()
            connectTimeoutTimer = nil
            connectTargetPeripheral = nil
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

        for svc in ordered {
            peripheral.discoverCharacteristics(nil, for: svc)
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        let isConnecting = (connectTargetPeripheral?.identifier == peripheral.identifier && connectCompletion != nil)
        let isRestoring = isRestoringPeripheral(peripheral)
        guard isConnecting || isRestoring else { return }
        if error != nil { return }

        guard let allServices = peripheral.services else { return }
        // Ищем точное совпадение с CANDIDATE_SERVICES среди уже открытых сервисов
        for profile in Self.candidateProfiles {
            if let svc = allServices.first(where: { $0.uuid == profile.serviceUUID }),
               let chars = svc.characteristics,
               let tx = chars.first(where: { $0.uuid == profile.txUUID }),
               let rx = chars.first(where: { $0.uuid == profile.rxUUID }) {
                bindPortAndFinish(peripheral: peripheral, tx: tx, rx: rx, profileName: profile.name)
                return
            }
        }

        // Fallback: любой несистемный сервис, где есть notify/indicate + write/writeWithoutResponse
        for svc in allServices {
            let upper = svc.uuid.uuidString.uppercased()
            if Self.ignoredServicePrefixes.contains(where: { upper.hasPrefix($0) }) { continue }
            guard let chars = svc.characteristics else { continue }
            let rx = chars.first(where: { $0.properties.contains(.notify) || $0.properties.contains(.indicate) })
            let tx = chars.first(where: { $0.properties.contains(.writeWithoutResponse) || $0.properties.contains(.write) })
            if let tx = tx, let rx = rx {
                bindPortAndFinish(peripheral: peripheral, tx: tx, rx: rx, profileName: "UART \(svc.uuid.uuidString)")
                return
            }
        }
    }

    private func bindPortAndFinish(peripheral: CBPeripheral, tx: CBCharacteristic, rx: CBCharacteristic, profileName: String) {
        let isConnecting = (connectTargetPeripheral?.identifier == peripheral.identifier && connectCompletion != nil)
        let isRestoring = isRestoringPeripheral(peripheral)
        guard isConnecting || isRestoring else { return }

        activePeripheral = peripheral
        txCharacteristic = tx
        rxCharacteristic = rx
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
        activePeripheral = nil
        txCharacteristic = nil
        rxCharacteristic = nil
        guard let pending = connectCompletion else { return }
        connectCompletion = nil
        DispatchQueue.global(qos: .userInitiated).async {
            pending(.failure(M73BleError.portDiscoveryFailed(message)))
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        if let err = error {
            emitLog("warn", "BLE writeWithResponse error: \(err.localizedDescription)")
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        if error != nil { return }
        guard activePeripheral?.identifier == peripheral.identifier,
              rxCharacteristic?.uuid == characteristic.uuid,
              let data = characteristic.value, !data.isEmpty else { return }

        _consecutiveZeroRxTimeouts = 0
        let chunk = String(data: data, encoding: .utf8) ?? String(decoding: data, as: UTF8.self)

        guard let current = activeCommand, !current.settled else {
            if drainingBgTransition {
                rxBuffer += chunk
                if chunk.contains(">") || rxBuffer.contains(">") {
                    drainingBgTransition = false
                    bgDrainTimer?.cancel()
                    bgDrainTimer = nil
                    rxBuffer = ""
                    processQueueIfNeeded()
                }
                return
            }
            lastUnsolicitedRxAt = Date()
            rxBuffer = ""
            let cleaned = chunk.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty {
                emitLog("warn", "UNSOLICITED_RX: \(cleaned)")
            }
            return
        }

        rxBuffer += chunk
        if chunk.contains(">") || rxBuffer.contains(">") {
            current.settled = true
            current.timer?.cancel()
            current.timer = nil
            activeCommand = nil

            let fullResponse = rxBuffer
                .replacingOccurrences(of: ">", with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            rxBuffer = ""

            let rttMs = current.startTime.map { max(0, Int(Date().timeIntervalSince($0) * 1000.0)) } ?? 0
            let comp = current.completion
            DispatchQueue.global(qos: .userInitiated).async {
                comp(.success((response: fullResponse, rttMs: rttMs, zeroRxTimeouts: 0)))
            }
            processQueueIfNeeded()
        }
    }
}
