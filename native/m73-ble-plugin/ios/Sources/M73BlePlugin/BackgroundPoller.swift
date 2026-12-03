import Foundation
import UIKit

public struct BackgroundConfig {
    public var armed: Bool = false
    public var pollCmd: String = "21011"
    public var activeRegulatorId: String? = nil
    public var tripId: Int64 = 0
    public var tripStartedAt: Int64 = 0
    public var audioKeepAlive: Bool = true
}

public final class BackgroundPoller {

    private let transport: BleTransportManager
    private let logStore: BackgroundLogStore
    private let pollerQueue = DispatchQueue(label: "io.github.weissvv.m73.bgpoller", qos: .userInitiated)
    private let stateLock = NSLock()

    private var config = BackgroundConfig()
    private var running = false
    private var stopRequested = false
    private var releasedRegulatorId: String?
    private var busDirty = false
    private var sessionFileName: String?
    private var lastMonitorFrame: BackgroundFrameRecord?
    private var stopGroup: DispatchGroup?
    private var bgTaskId: UIBackgroundTaskIdentifier = .invalid

    public init(transport: BleTransportManager, logStore: BackgroundLogStore) {
        self.transport = transport
        self.logStore = logStore
    }

    public func configure(_ newConfig: BackgroundConfig) {
        stateLock.lock()
        config = newConfig
        stateLock.unlock()
    }

    public var isRunning: Bool {
        stateLock.lock()
        let v = running
        stateLock.unlock()
        return v
    }

    public func startIfArmed(reason: String) {
        stateLock.lock()
        guard config.armed, !running, transport.isConnected else {
            stateLock.unlock()
            return
        }
        running = true
        stopRequested = false
        releasedRegulatorId = nil
        lastMonitorFrame = nil
        let cfg = config
        let persistTrip = cfg.tripId > 0
        let group = DispatchGroup()
        group.enter()
        stopGroup = group
        stateLock.unlock()

        beginBackgroundTaskIfNeeded()
        transport.interruptForegroundPendingForBackground(needsDrainDelay: true)

        if persistTrip {
            let openedFile = logStore.openOrAppendSession(
                tripId: cfg.tripId,
                tripStartedAt: cfg.tripStartedAt,
                pollCmd: cfg.pollCmd
            )
            stateLock.lock()
            sessionFileName = openedFile
            stateLock.unlock()

            logStore.appendEvent(
                timestampMs: nowMs(),
                level: "sys",
                msg: "NATIVE_BG_POLL_START reason=\(reason) cmd=\(cfg.pollCmd) reg=\(cfg.activeRegulatorId ?? "none")"
            )
        } else {
            stateLock.lock()
            sessionFileName = nil
            stateLock.unlock()
        }

        pollerQueue.async { [weak self] in
            self?.runLoop(initialCfg: cfg)
            group.leave()
        }
    }

    public func stopAndCollect() -> [String: Any] {
        stateLock.lock()
        let wasRunning = running
        stopRequested = true
        let group = stopGroup
        stateLock.unlock()

        if wasRunning, let g = group {
            _ = g.wait(timeout: .now() + .milliseconds(1800))
        }
        transport.setBackgroundSessionActive(false)

        stateLock.lock()
        let fallbackFile = sessionFileName
        let relReg = releasedRegulatorId
        let dirty = busDirty
        let monitorFrame = lastMonitorFrame
        running = false
        stopGroup = nil
        releasedRegulatorId = nil
        busDirty = false
        sessionFileName = nil
        lastMonitorFrame = nil
        stateLock.unlock()

        let closedName = logStore.closeActiveSession() ?? fallbackFile
        var payload: BackgroundSessionPayload?
        if let name = closedName, !name.isEmpty {
            payload = logStore.readSession(fileName: name)
        }

        endBackgroundTaskIfNeeded()

        let framesDicts: [[String: Any]]
        if let p = payload {
            framesDicts = p.frames.map { $0.toDictionary() }
        } else if let mf = monitorFrame {
            framesDicts = [mf.toDictionary()]
        } else {
            framesDicts = []
        }
        let eventsDicts = (payload?.events ?? []).map { $0.toDictionary() }

        return [
            "sessionFile": closedName ?? "",
            "tripId": Double(payload?.tripId ?? 0),
            "tripStartedAt": Double(payload?.tripStartedAt ?? 0),
            "pollCmd": payload?.pollCmd ?? "21011",
            "frames": framesDicts,
            "events": eventsDicts,
            "releasedRegulatorId": relReg ?? "",
            "busDirty": dirty,
            "bleConnected": transport.isConnected
        ]
    }

    private func runLoop(initialCfg: BackgroundConfig) {
        defer {
            endBackgroundTaskIfNeeded()
            stateLock.lock()
            running = false
            stateLock.unlock()
        }

        // 1. Если перед уходом в фон был активен регулятор ИМ — немедленно возвращаем управление ЭБУ
        if let regId = initialCfg.activeRegulatorId, !regId.isEmpty {
            releaseRegulatorInBackground(regId)
        } else if initialCfg.activeRegulatorId == nil {
            stateLock.lock()
            let dirty = busDirty
            stateLock.unlock()
            if dirty {
                restoreStandardBus()
            }
        }

        var failures = 0
        var recoveryAttempts = 0
        var nextRecoveryAt = Date.distantPast
        let backoffSchedule: [TimeInterval] = [2.0, 5.0, 10.0, 15.0]

        while !shouldStop() && transport.isConnected {
            let pollCmd = currentPollCmd()
            let res = transport.sendSync(command: pollCmd, timeoutMs: 1200, fromBackground: true)

            if shouldStop() { break }

            switch res {
            case .success(let value):
                let clean = cleanHex(value.response)
                if clean.contains("6101") && clean.count >= 148 {
                    if failures > 0 {
                        logStore.appendEvent(
                            timestampMs: nowMs(),
                            level: "sys",
                            msg: "NATIVE_BG_RECOVERED after=\(failures)"
                        )
                    }
                    failures = 0
                    recoveryAttempts = 0
                    nextRecoveryAt = Date.distantPast
                    let ts = nowMs()
                    if initialCfg.tripId > 0 {
                        logStore.appendFrame(timestampMs: ts, rttMs: value.rttMs, hex: clean)
                    } else {
                        stateLock.lock()
                        lastMonitorFrame = BackgroundFrameRecord(timestampMs: ts, rttMs: value.rttMs, hex: clean)
                        stateLock.unlock()
                    }
                } else {
                    failures += 1
                    logStore.appendEvent(
                        timestampMs: nowMs(),
                        level: "warn",
                        msg: "NATIVE_BG_BAD_FRAME #\(failures) len=\(clean.count)"
                    )
                    handleFailure(&failures, &recoveryAttempts, &nextRecoveryAt, backoffSchedule)
                }
            case .failure(let err):
                failures += 1
                logStore.appendEvent(
                    timestampMs: nowMs(),
                    level: "warn",
                    msg: "NATIVE_BG_POLL_FAIL #\(failures) err=\(err.localizedDescription)"
                )
                if !transport.isConnected {
                    logStore.appendEvent(
                        timestampMs: nowMs(),
                        level: "err",
                        msg: "NATIVE_BG_BLE_DISCONNECTED"
                    )
                    return
                }
                handleFailure(&failures, &recoveryAttempts, &nextRecoveryAt, backoffSchedule)
            }
        }
    }

    private func handleFailure(
        _ failures: inout Int,
        _ recoveryAttempts: inout Int,
        _ nextRecoveryAt: inout Date,
        _ backoffSchedule: [TimeInterval]
    ) {
        if failures >= 3 && Date() >= nextRecoveryAt && !shouldStop() && transport.isConnected {
            let backoffSec = backoffSchedule[min(recoveryAttempts, backoffSchedule.count - 1)]
            let recovered = tryFastKlineReinit(attemptNumber: recoveryAttempts + 1)
            if recovered {
                logStore.appendEvent(
                    timestampMs: nowMs(),
                    level: "sys",
                    msg: "NATIVE_BG_KLINE_REINIT_OK attempt=\(recoveryAttempts + 1)"
                )
                failures = 0
                recoveryAttempts = 0
                nextRecoveryAt = Date.distantPast
                return
            } else {
                recoveryAttempts += 1
                nextRecoveryAt = Date().addingTimeInterval(backoffSec)
            }
        }

        let sleepMs: UInt32 = failures < 3 ? 120 : 500
        usleep(sleepMs * 1000)
    }

    private func releaseRegulatorInBackground(_ idHex: String) {
        stateLock.lock()
        busDirty = true
        stateLock.unlock()

        _ = transport.sendSync(command: "AT AT 0", timeoutMs: 500, fromBackground: true)
        _ = transport.sendSync(command: "AT ST 40", timeoutMs: 500, fromBackground: true)
        _ = transport.sendSync(command: "AT SH 83 10 F1", timeoutMs: 800, fromBackground: true)
        let res3 = transport.sendSync(command: "30\(idHex)00", timeoutMs: 1200, fromBackground: true)
        if case .success(let val) = res3 {
            let clean = cleanHex(val.response)
            if clean.hasPrefix("7F") || clean.contains("7F30") {
                _ = transport.sendSync(command: "AT SH 84 10 F1", timeoutMs: 800, fromBackground: true)
                _ = transport.sendSync(command: "30\(idHex)0000", timeoutMs: 1200, fromBackground: true)
            }
        }
        stateLock.lock()
        releasedRegulatorId = idHex
        stateLock.unlock()
        restoreStandardBus()
        logStore.appendEvent(
            timestampMs: nowMs(),
            level: "info",
            msg: "NATIVE_BG_REG_RELEASED id=\(idHex)"
        )
    }

    private func restoreStandardBus() {
        let sh = transport.sendSync(command: "AT SH 81 10 F1", timeoutMs: 800, fromBackground: true)
        _ = transport.sendSync(command: "AT AT 2", timeoutMs: 500, fromBackground: true)
        let st = transport.sendSync(command: "AT ST 10", timeoutMs: 500, fromBackground: true)
        if isAtOk(sh) && isAtOk(st) {
            stateLock.lock()
            busDirty = false
            stateLock.unlock()
        }
    }

    private func tryFastKlineReinit(attemptNumber: Int) -> Bool {
        stateLock.lock()
        busDirty = true
        stateLock.unlock()

        logStore.appendEvent(timestampMs: nowMs(), level: "info", msg: "NATIVE_BG_ATFI attempt=\(attemptNumber)")

        _ = transport.sendSync(command: "AT AT 0", timeoutMs: 500, fromBackground: true)
        _ = transport.sendSync(command: "AT ST 40", timeoutMs: 500, fromBackground: true)
        _ = transport.sendSync(command: "AT SH 81 10 F1", timeoutMs: 500, fromBackground: true)
        usleep(220_000)

        var fiOk = false
        for fiTry in 1...2 {
            if shouldStop() || !transport.isConnected { break }
            let resp = transport.sendSync(command: "ATFI", timeoutMs: 2200, fromBackground: true)
            if case .success(let val) = resp, isFastInitOk(val.response) {
                fiOk = true
                break
            }
            if fiTry == 1 {
                _ = transport.sendSync(command: "AT SP 5", timeoutMs: 500, fromBackground: true)
                _ = transport.sendSync(command: "AT IIA 10", timeoutMs: 500, fromBackground: true)
                _ = transport.sendSync(command: "AT SH 81 10 F1", timeoutMs: 500, fromBackground: true)
                usleep(300_000)
            }
        }

        guard fiOk else {
            restoreStandardBus()
            return false
        }

        let coreCmds = ["AT E0", "AT L0", "AT AL", "AT AT 2", "AT S0", "AT SW 00", "AT ST 10", "AT H0", "AT SH 81 10 F1"]
        for cmd in coreCmds {
            if shouldStop() || !transport.isConnected { return false }
            _ = transport.sendSync(command: cmd, timeoutMs: 800, fromBackground: true)
        }
        stateLock.lock()
        busDirty = false
        stateLock.unlock()
        return true
    }

    private func currentPollCmd() -> String {
        stateLock.lock()
        let cmd = config.pollCmd.isEmpty ? "21011" : config.pollCmd
        stateLock.unlock()
        return cmd
    }

    private func shouldStop() -> Bool {
        stateLock.lock()
        let v = stopRequested
        stateLock.unlock()
        return v
    }

    private func isAtOk(_ res: Result<(response: String, rttMs: Int, zeroRxTimeouts: Int), Error>) -> Bool {
        guard case .success(let val) = res else { return false }
        let clean = val.response.replacingOccurrences(of: "\\s+", with: "", options: .regularExpression).uppercased()
        return clean.contains("OK") && !clean.contains("ERROR") && !clean.contains("?")
    }

    private func isFastInitOk(_ raw: String) -> Bool {
        let clean = raw.replacingOccurrences(of: "\\s+", with: "", options: .regularExpression).uppercased()
        if clean.isEmpty { return false }
        if clean.contains("ERROR") || clean.contains("UNABLE") || clean.contains("FAILED") || clean.contains("?") {
            return false
        }
        return clean.contains("BUSINIT:OK") || clean.contains("BUSINITOK") || clean.contains("C1EA8F") || clean.contains("OK")
    }

    private func cleanHex(_ raw: String) -> String {
        return raw.uppercased().filter { ($0 >= "0" && $0 <= "9") || ($0 >= "A" && $0 <= "F") }
    }

    private func nowMs() -> Int64 {
        return Int64(Date().timeIntervalSince1970 * 1000.0)
    }

    private func beginBackgroundTaskIfNeeded() {
        DispatchQueue.main.async {
            guard self.bgTaskId == .invalid else { return }
            self.bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "M73BleBackgroundHandoff") { [weak self] in
                self?.endBackgroundTaskIfNeeded()
            }
        }
    }

    private func endBackgroundTaskIfNeeded() {
        DispatchQueue.main.async {
            if self.bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(self.bgTaskId)
                self.bgTaskId = .invalid
            }
        }
    }
}
