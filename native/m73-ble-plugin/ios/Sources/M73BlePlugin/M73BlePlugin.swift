import Foundation
import UIKit
import Capacitor

@objc(M73BlePlugin)
public class M73BlePlugin: CAPPlugin, CAPBridgedPlugin {

    public let identifier = "M73BlePlugin"
    public let jsName = "M73Ble"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "startScan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopScan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "connect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "disconnect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startPollingStream", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopPollingStream", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isConnected", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setKeepScreenOn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAudioKeepAlive", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configureBackgroundPolling", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startBackgroundPolling", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopBackgroundPolling", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPendingBackgroundLog", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearPendingBackgroundLog", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveAndShareFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getAppInfo", returnType: CAPPluginReturnPromise)
    ]

    private let transport = BleTransportManager()
    private let logStore = BackgroundLogStore()
    private let audioKeeper = SilentAudioKeeper()
    private lazy var bgPoller = BackgroundPoller(transport: transport, logStore: logStore)

    private let audioLock = NSLock()
    private var _audioEnabled = true

    private var audioEnabled: Bool {
        get {
            audioLock.lock()
            let v = _audioEnabled
            audioLock.unlock()
            return v
        }
        set {
            audioLock.lock()
            _audioEnabled = newValue
            audioLock.unlock()
        }
    }

    public override func load() {
        super.load()

        transport.onDeviceFound = { [weak self] id, name, rssi, matchedService in
            self?.notifyListeners("scanResult", data: [
                "id": id,
                "name": name,
                "rssi": rssi,
                "matchedService": matchedService
            ])
        }

        transport.onLog = { [weak self] level, message in
            self?.notifyListeners("log", data: [
                "type": level,
                "msg": message
            ])
        }

        transport.onDisconnect = { [weak self] explicit in
            guard let self = self else { return }
            self.notifyListeners("disconnected", data: [
                "explicit": explicit
            ])
        }

        transport.onStreamFrame = { [weak self] target, response, rttMs, timestampMs in
            self?.notifyListeners("pollFrame", data: [
                "target": target,
                "response": response,
                "rttMs": rttMs,
                "timestampMs": Double(timestampMs)
            ])
        }

        transport.onStreamError = { [weak self] target, message, code, rawResponse, rttMs, zeroRxTimeouts in
            self?.notifyListeners("pollError", data: [
                "target": target,
                "message": message,
                "code": code,
                "rawResponse": rawResponse,
                "rttMs": rttMs,
                "zeroRxTimeouts": zeroRxTimeouts
            ])
        }

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWillEnterForeground),
            name: UIApplication.willEnterForegroundNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func handleDidEnterBackground() {
        bgPoller.startIfArmed(reason: "didEnterBackground")
        notifyListeners("appBackground", data: [
            "bgPollerRunning": bgPoller.isRunning
        ])
    }

    @objc private func handleWillEnterForeground() {
        notifyListeners("appForeground", data: [
            "bgPollerRunning": bgPoller.isRunning,
            "connected": transport.isConnected
        ])
    }

    @objc func startScan(_ call: CAPPluginCall) {
        let showAll = call.getBool("showAll") ?? false
        transport.startScan(showAll: showAll) { result in
            switch result {
            case .success:
                call.resolve()
            case .failure(let err):
                call.reject(err.localizedDescription)
            }
        }
    }

    @objc func stopScan(_ call: CAPPluginCall) {
        transport.stopScan()
        call.resolve()
    }

    @objc func connect(_ call: CAPPluginCall) {
        guard let deviceId = call.getString("deviceId"), !deviceId.isEmpty else {
            call.reject("Не передан deviceId")
            return
        }
        let timeoutMs = call.getInt("timeoutMs") ?? 12000
        transport.connect(deviceId: deviceId, timeoutMs: timeoutMs) { result in
            switch result {
            case .success(let info):
                call.resolve([
                    "id": info.id,
                    "name": info.name
                ])
            case .failure(let err):
                call.reject(err.localizedDescription)
            }
        }
    }

    @objc func disconnect(_ call: CAPPluginCall) {
        let resetConfig = BackgroundConfig()
        bgPoller.configure(resetConfig)
        _ = bgPoller.stopAndCollect()
        audioKeeper.stop()
        transport.stopPollingStream(completion: nil)
        transport.disconnect {
            call.resolve()
        }
    }

    @objc func startPollingStream(_ call: CAPPluginCall) {
        let primaryCmd = call.getString("primaryCmd") ?? "21011"
        let primaryTarget = call.getString("primaryTarget") ?? "2101"
        let expectedHeader = call.getString("expectedHeader") ?? (primaryTarget == "2103" ? "6103" : "6101")
        let minHexLen = call.getInt("minHexLen") ?? (primaryTarget == "2103" ? 34 : 148)
        let syncCmd = call.getString("syncCmd")
        let syncTarget = call.getString("syncTarget")
        let syncHeader = call.getString("syncHeader")
        let syncMinHexLen = call.getInt("syncMinHexLen") ?? 148
        let syncIntervalMs = UInt64(max(0, call.getInt("syncIntervalMs") ?? 0))
        let timeoutMs = call.getInt("timeoutMs") ?? 1200
        let allowCrRepeat = call.getBool("allowCrRepeat") ?? true

        let cfg = PollingStreamConfig(
            primaryCmd: primaryCmd,
            primaryTarget: primaryTarget,
            expectedHeader: expectedHeader,
            minHexLen: minHexLen,
            syncCmd: (syncCmd?.isEmpty == false) ? syncCmd : nil,
            syncTarget: (syncTarget?.isEmpty == false) ? syncTarget : nil,
            syncHeader: (syncHeader?.isEmpty == false) ? syncHeader : nil,
            syncMinHexLen: syncMinHexLen,
            syncIntervalMs: syncIntervalMs,
            timeoutMs: timeoutMs,
            allowCrRepeat: allowCrRepeat
        )
        transport.startPollingStream(config: cfg)
        call.resolve()
    }

    @objc func stopPollingStream(_ call: CAPPluginCall) {
        transport.stopPollingStream {
            call.resolve()
        }
    }

    @objc func send(_ call: CAPPluginCall) {
        guard let cmd = call.getString("cmd") else {
            call.reject("Не передана команда cmd")
            return
        }
        let timeoutMs = call.getInt("timeoutMs") ?? 1200
        transport.send(command: cmd, timeoutMs: timeoutMs, fromBackground: false) { result in
            switch result {
            case .success(let value):
                call.resolve([
                    "response": value.response,
                    "rttMs": value.rttMs,
                    "zeroRxTimeouts": value.zeroRxTimeouts
                ])
            case .failure(let err):
                if let bleErr = err as? M73BleError {
                    if bleErr.isBgHandoff {
                        call.reject("BG_HANDOFF", "BG_HANDOFF")
                    } else if let zeroRx = bleErr.timeoutZeroRxCount {
                        call.reject(err.localizedDescription, "TIMEOUT_\(zeroRx)", err)
                    } else {
                        call.reject(err.localizedDescription, nil, err)
                    }
                } else {
                    call.reject(err.localizedDescription, nil, err)
                }
            }
        }
    }

    @objc func isConnected(_ call: CAPPluginCall) {
        let info = transport.connectedDeviceInfo
        call.resolve([
            "connected": transport.isConnected,
            "id": info?.id ?? "",
            "name": info?.name ?? "",
            "zeroRxTimeouts": transport.consecutiveZeroRxTimeouts
        ])
    }

    @objc func setKeepScreenOn(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = enabled
            call.resolve(["enabled": enabled])
        }
    }

    @objc func setAudioKeepAlive(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        audioEnabled = enabled
        if enabled {
            audioKeeper.start()
        } else {
            audioKeeper.stop()
        }
        call.resolve(["enabled": enabled])
    }

    @objc func configureBackgroundPolling(_ call: CAPPluginCall) {
        var cfg = BackgroundConfig()
        cfg.armed = call.getBool("armed") ?? false
        cfg.pollCmd = call.getString("pollCmd") ?? "21011"
        if let regId = call.getString("activeRegulatorId"), !regId.isEmpty {
            cfg.activeRegulatorId = regId
        }
        if let tid = call.getDouble("tripId") {
            cfg.tripId = Int64(tid)
        }
        if let tStart = call.getDouble("tripStartedAt") {
            cfg.tripStartedAt = Int64(tStart)
        }
        cfg.audioKeepAlive = call.getBool("audioKeepAlive") ?? audioEnabled
        bgPoller.configure(cfg)
        call.resolve()
    }

    @objc func startBackgroundPolling(_ call: CAPPluginCall) {
        bgPoller.startIfArmed(reason: "jsVisibilityHidden")
        call.resolve()
    }

    @objc func stopBackgroundPolling(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            let result = self.bgPoller.stopAndCollect()
            call.resolve(result)
        }
    }

    @objc func getPendingBackgroundLog(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .utility).async {
            guard let payload = self.logStore.findPendingSession(), !payload.frames.isEmpty else {
                call.resolve(["hasPending": false])
                return
            }
            call.resolve([
                "hasPending": true,
                "sessionFile": payload.sessionFile,
                "tripId": Double(payload.tripId),
                "tripStartedAt": Double(payload.tripStartedAt),
                "pollCmd": payload.pollCmd,
                "frames": payload.frames.map { $0.toDictionary() },
                "events": payload.events.map { $0.toDictionary() }
            ])
        }
    }

    @objc func clearPendingBackgroundLog(_ call: CAPPluginCall) {
        let sessionFile = call.getString("sessionFile")
        DispatchQueue.global(qos: .utility).async {
            self.logStore.deleteSession(fileName: sessionFile)
            call.resolve()
        }
    }

    @objc func saveAndShareFile(_ call: CAPPluginCall) {
        guard let fileName = call.getString("fileName"),
              let base64Data = call.getString("base64Data") else {
            call.reject("Не переданы fileName или base64Data")
            return
        }
        FileShareHelper.saveAndShare(
            fileName: fileName,
            base64Data: base64Data,
            from: bridge?.viewController
        ) { result in
            switch result {
            case .success(let path):
                call.resolve(["path": path])
            case .failure(let err):
                call.reject(err.localizedDescription)
            }
        }
    }

    @objc func getAppInfo(_ call: CAPPluginCall) {
        let info = Bundle.main.infoDictionary ?? [:]
        let version = (info["CFBundleShortVersionString"] as? String) ?? "57.6.0"
        let build = (info["CFBundleVersion"] as? String) ?? "1"
        let bundleId = Bundle.main.bundleIdentifier ?? "io.github.weissvv.prioradiagm73"
        call.resolve([
            "platform": "ios",
            "version": version,
            "build": build,
            "bundleId": bundleId,
            "audioKeepAlive": audioEnabled
        ])
    }
}
