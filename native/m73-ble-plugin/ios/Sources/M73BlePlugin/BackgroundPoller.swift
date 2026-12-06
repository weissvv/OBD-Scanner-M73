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
    private var sessionToken: UInt64 = 0
    private var releasedRegulatorId: String?
    private var busDirty = false
    private var sessionFileName: String?
    private var lastMonitorFrame: BackgroundFrameRecord?
    private var inMemoryEvents: [BackgroundEventRecord] = []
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
        sessionToken &+= 1
        let myToken = sessionToken
        releasedRegulatorId = nil
        lastMonitorFrame = nil
        inMemoryEvents.removeAll()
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
        } else {
            stateLock.lock()
            sessionFileName = nil
            stateLock.unlock()
        }

        recordEvent(
            level: "sys",
            msg: "NATIVE_BG_POLL_START reason=\(reason) cmd=\(cfg.pollCmd) reg=\(cfg.activeRegulatorId ?? "none")"
        )

        pollerQueue.async { [weak self] in
            self?.runLoop(initialCfg: cfg, token: myToken)
            group.leave()
        }
    }

    public func stopAndCollect() -> [String: Any] {
        stateLock.lock()
        let wasRunning = running
        stopRequested = true
        let group = stopGroup
        stateLock.unlock()

        // Прерываем активные фоновые команды в BleTransportManager ДО ожидания stopGroup,
        // чтобы runLoop вышел за миллисекунды и не пересекался с возобновлённым foreground-опросом.
        transport.interruptBackgroundPendingForForeground()

        if wasRunning, let g = group {
            _ = g.wait(timeout: .now() + .milliseconds(1800))
        }
        transport.setBackgroundSessionActive(false)

        stateLock.lock()
        let fallbackFile = sessionFileName
        let relReg = releasedRegulatorId
        let dirty = busDirty
        let monitorFrame = lastMonitorFrame
        let memEvents = inMemoryEvents
        running = false
        stopGroup = nil
        releasedRegulatorId = nil
        busDirty = false
        sessionFileName = nil
        lastMonitorFrame = nil
        inMemoryEvents.removeAll()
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
        let eventsDicts: [[String: Any]]
        if let p = payload, !p.events.isEmpty {
            eventsDicts = p.events.map { $0.toDictionary() }
        } else {
            eventsDicts = memEvents.map { $0.toDictionary() }
        }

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

    private func runLoop(initialCfg: BackgroundConfig, token: UInt64) {
        defer {
            var isCurrentSession = false
            stateLock.lock()
            if token == sessionToken {
                running = false
                isCurrentSession = true
            }
            stateLock.unlock()
            if isCurrentSession {
                endBackgroundTaskIfNeeded()
            }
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
                if let cleanFrame = extractCleanFrameHex(value.response, expectedHeader: "6101", minHexLen: 148) {
                    if failures > 0 {
                        recordEvent(level: "sys", msg: "NATIVE_BG_RECOVERED after=\(failures)")
                    }
                    failures = 0
                    recoveryAttempts = 0
                    nextRecoveryAt = Date.distantPast
                    let ts = nowMs()
                    if initialCfg.tripId > 0 {
                        logStore.appendFrame(timestampMs: ts, rttMs: value.rttMs, hex: cleanFrame)
                    } else {
                        stateLock.lock()
                        lastMonitorFrame = BackgroundFrameRecord(timestampMs: ts, rttMs: value.rttMs, hex: cleanFrame)
                        stateLock.unlock()
                    }
                } else {
                    failures += 1
                    let snippet = sanitizeSnippet(value.response, maxLen: 32)
                    recordEvent(level: "warn", msg: "NATIVE_BG_BAD_FRAME #\(failures) len=\(value.response.count) raw=\(snippet)")
                    handleFailure(&failures, &recoveryAttempts, &nextRecoveryAt, backoffSchedule, persistTrip: initialCfg.tripId > 0)
                }
            case .failure(let err):
                if let bleErr = err as? M73BleError, bleErr.isBgHandoff {
                    return
                }
                failures += 1
                recordEvent(level: "warn", msg: "NATIVE_BG_POLL_FAIL #\(failures) err=\(err.localizedDescription)")
                if !transport.isConnected {
                    recordEvent(level: "err", msg: "NATIVE_BG_BLE_DISCONNECTED")
                    return
                }
                handleFailure(&failures, &recoveryAttempts, &nextRecoveryAt, backoffSchedule, persistTrip: initialCfg.tripId > 0)
            }
        }
    }

    private func handleFailure(
        _ failures: inout Int,
        _ recoveryAttempts: inout Int,
        _ nextRecoveryAt: inout Date,
        _ backoffSchedule: [TimeInterval],
        persistTrip: Bool
    ) {
        if failures >= 3 && Date() >= nextRecoveryAt && !shouldStop() && transport.isConnected {
            let backoffSec = backoffSchedule[min(recoveryAttempts, backoffSchedule.count - 1)]
            let recovered = tryFastKlineReinit(attemptNumber: recoveryAttempts + 1, persistTrip: persistTrip)
            if recovered {
                recordEvent(level: "sys", msg: "NATIVE_BG_KLINE_REINIT_OK attempt=\(recoveryAttempts + 1)")
                failures = 0
                recoveryAttempts = 0
                nextRecoveryAt = Date.distantPast
                return
            } else {
                recoveryAttempts += 1
                nextRecoveryAt = Date().addingTimeInterval(backoffSec)
            }
        }

        let sleepMs: Int = failures < 3 ? 120 : 500
        sleepInterruptible(sleepMs)
    }

    private func releaseRegulatorInBackground(_ idHex: String) {
        stateLock.lock()
        busDirty = true
        stateLock.unlock()

        guard !shouldStop(), transport.isConnected else { return }
        _ = transport.sendSync(command: "AT AT 0", timeoutMs: 500, fromBackground: true)
        guard !shouldStop(), transport.isConnected else { return }
        _ = transport.sendSync(command: "AT ST 40", timeoutMs: 500, fromBackground: true)
        guard !shouldStop(), transport.isConnected else { return }
        _ = transport.sendSync(command: "AT SH 83 10 F1", timeoutMs: 800, fromBackground: true)
        guard !shouldStop(), transport.isConnected else { return }

        let idUpper = idHex.uppercased()
        var confirmedReleased = false
        let res3 = transport.sendSync(command: "30\(idUpper)00", timeoutMs: 1200, fromBackground: true)
        if case .success(let val) = res3 {
            let stripped = stripPending78(cleanHex(val.response), serviceHex: "30")
            if stripped.hasPrefix("70") || stripped.contains("70\(idUpper)") {
                confirmedReleased = true
            } else if stripped.hasPrefix("7F") || stripped.contains("7F30") {
                if !shouldStop(), transport.isConnected {
                    _ = transport.sendSync(command: "AT SH 84 10 F1", timeoutMs: 800, fromBackground: true)
                    if !shouldStop(), transport.isConnected {
                        let res4 = transport.sendSync(command: "30\(idUpper)0000", timeoutMs: 1200, fromBackground: true)
                        if case .success(let val4) = res4 {
                            let stripped4 = stripPending78(cleanHex(val4.response), serviceHex: "30")
                            if stripped4.hasPrefix("70") || stripped4.contains("70\(idUpper)") {
                                confirmedReleased = true
                            }
                        }
                    }
                }
            }
        }

        if confirmedReleased {
            stateLock.lock()
            releasedRegulatorId = idUpper
            stateLock.unlock()
            recordEvent(level: "info", msg: "NATIVE_BG_REG_RELEASED id=\(idUpper)")
        } else {
            recordEvent(level: "warn", msg: "NATIVE_BG_REG_RELEASE_UNCONFIRMED id=\(idUpper)")
        }
        restoreStandardBus()
    }

    private func restoreStandardBus() {
        guard !shouldStop(), transport.isConnected else { return }
        let sh = transport.sendSync(command: "AT SH 81 10 F1", timeoutMs: 800, fromBackground: true)
        guard !shouldStop(), transport.isConnected else { return }
        let at2 = transport.sendSync(command: "AT AT 2", timeoutMs: 500, fromBackground: true)
        guard !shouldStop(), transport.isConnected else { return }
        let st = transport.sendSync(command: "AT ST 10", timeoutMs: 500, fromBackground: true)
        if isAtOk(sh) && isAtOk(at2) && isAtOk(st) {
            stateLock.lock()
            busDirty = false
            stateLock.unlock()
        }
    }

    private func tryFastKlineReinit(attemptNumber: Int, persistTrip: Bool) -> Bool {
        stateLock.lock()
        busDirty = true
        stateLock.unlock()

        recordEvent(level: "info", msg: "NATIVE_BG_ATFI attempt=\(attemptNumber)")

        guard !shouldStop(), transport.isConnected else { return false }
        _ = transport.sendSync(command: "AT AT 0", timeoutMs: 500, fromBackground: true)
        guard !shouldStop(), transport.isConnected else { return false }
        _ = transport.sendSync(command: "AT ST 40", timeoutMs: 500, fromBackground: true)
        guard !shouldStop(), transport.isConnected else { return false }
        _ = transport.sendSync(command: "AT SH 81 10 F1", timeoutMs: 500, fromBackground: true)
        sleepInterruptible(220)

        var fiOk = false
        for fiTry in 1...2 {
            if shouldStop() || !transport.isConnected { break }
            let resp = transport.sendSync(command: "ATFI", timeoutMs: 2200, fromBackground: true)
            if case .success(let val) = resp, isFastInitOk(val.response) {
                fiOk = true
                break
            }
            if fiTry == 1 && !shouldStop() && transport.isConnected {
                _ = transport.sendSync(command: "AT SP 5", timeoutMs: 500, fromBackground: true)
                if shouldStop() || !transport.isConnected { break }
                _ = transport.sendSync(command: "AT IIA 10", timeoutMs: 500, fromBackground: true)
                if shouldStop() || !transport.isConnected { break }
                _ = transport.sendSync(command: "AT SH 81 10 F1", timeoutMs: 500, fromBackground: true)
                sleepInterruptible(300)
            }
        }

        guard fiOk else {
            restoreStandardBus()
            return false
        }

        let coreCmds = ["AT E0", "AT L0", "AT AL", "AT AT 2", "AT S0", "AT SW 00", "AT ST 10", "AT H0", "AT SH 81 10 F1"]
        var allOk = true
        for cmd in coreCmds {
            if shouldStop() || !transport.isConnected { return false }
            let r = transport.sendSync(command: cmd, timeoutMs: 800, fromBackground: true)
            if !isAtOk(r) {
                allOk = false
            }
        }
        if allOk {
            stateLock.lock()
            busDirty = false
            stateLock.unlock()
        }
        guard allOk, !shouldStop(), transport.isConnected else {
            return false
        }

        // Контрольный кадр 21011/2101: подтверждаем живой ответ ЭБУ до сброса backoff (как в JS _tryFastKlineReinit)
        let verifyCmd = currentPollCmd()
        let verifyRes = transport.sendSync(command: verifyCmd, timeoutMs: 1200, fromBackground: true)
        switch verifyRes {
        case .success(let val):
            if let cleanFrame = extractCleanFrameHex(val.response, expectedHeader: "6101", minHexLen: 148) {
                let ts = nowMs()
                if persistTrip {
                    logStore.appendFrame(timestampMs: ts, rttMs: val.rttMs, hex: cleanFrame)
                } else {
                    stateLock.lock()
                    lastMonitorFrame = BackgroundFrameRecord(timestampMs: ts, rttMs: val.rttMs, hex: cleanFrame)
                    stateLock.unlock()
                }
                return true
            } else {
                let snippet = sanitizeSnippet(val.response, maxLen: 32)
                recordEvent(level: "warn", msg: "NATIVE_BG_REINIT_VERIFY_FAIL attempt=\(attemptNumber) len=\(val.response.count) raw=\(snippet)")
                return false
            }
        case .failure(let err):
            if let bleErr = err as? M73BleError, bleErr.isBgHandoff {
                return false
            }
            recordEvent(level: "warn", msg: "NATIVE_BG_REINIT_VERIFY_FAIL attempt=\(attemptNumber) err=\(err.localizedDescription)")
            return false
        }
    }

    private func sanitizeSnippet(_ raw: String, maxLen: Int = 32) -> String {
        let compact = raw
            .replacingOccurrences(of: "[\\r\\n]+", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if compact.isEmpty { return "<empty>" }
        if compact.count <= maxLen { return compact }
        return String(compact.prefix(maxLen)) + "..."
    }

    private func recordEvent(level: String, msg: String) {
        let ts = nowMs()
        stateLock.lock()
        let hasFile = (sessionFileName != nil)
        if !hasFile {
            inMemoryEvents.append(BackgroundEventRecord(timestampMs: ts, level: level, message: msg))
            if inMemoryEvents.count > 200 {
                inMemoryEvents.removeFirst(inMemoryEvents.count - 200)
            }
        }
        stateLock.unlock()
        if hasFile {
            logStore.appendEvent(timestampMs: ts, level: level, msg: msg)
        }
    }

    private func sleepInterruptible(_ totalMs: Int) {
        var remaining = totalMs
        while remaining > 0 && !shouldStop() && transport.isConnected {
            let step = min(25, remaining)
            usleep(useconds_t(step * 1000))
            remaining -= step
        }
    }

    private func stripPending78(_ hex: String, serviceHex: String) -> String {
        let prefix = "7F\(serviceHex.uppercased())78"
        var out = hex
        while out.hasPrefix(prefix) {
            out = String(out.dropFirst(prefix.count))
        }
        return out
    }

    /// Извлекает строго непрерывный hex-кадр начиная с expectedHeader (6101), останавливаясь на первом не-hex символе,
    /// чтобы буквы A-F из текстовых ошибок адаптера (DATA ERROR / STOPPED / SEARCHING...) не вклеивались в полезную нагрузку.
    /// Однопроходный UTF-8 разбор без аллокации NSRegularExpression на каждом кадре.
    private func extractCleanFrameHex(_ raw: String, expectedHeader: String, minHexLen: Int) -> String? {
        let headerBytes = Array(expectedHeader.utf8)
        guard !headerBytes.isEmpty else { return nil }
        var clean: [UInt8] = []
        clean.reserveCapacity(raw.utf8.count)
        for b in raw.utf8 {
            if b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D || b == 0x3E {
                continue
            }
            if b >= 0x61 && b <= 0x66 {
                clean.append(b - 32)
            } else {
                clean.append(b)
            }
        }
        guard clean.count >= minHexLen else { return nil }
        let hLen = headerBytes.count
        let maxStart = clean.count - minHexLen
        var startIdx = -1
        var i = 0
        while i <= maxStart {
            var match = true
            for j in 0..<hLen {
                if clean[i + j] != headerBytes[j] {
                    match = false
                    break
                }
            }
            if match {
                startIdx = i
                break
            }
            i += 1
        }
        guard startIdx != -1 else { return nil }
        var outBytes: [UInt8] = []
        outBytes.reserveCapacity(minHexLen + 16)
        var k = startIdx
        while k < clean.count {
            let b = clean[k]
            if (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) {
                outBytes.append(b)
                k += 1
            } else {
                break
            }
        }
        guard outBytes.count >= minHexLen else { return nil }
        return String(decoding: outBytes, as: UTF8.self)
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
                self?.endBackgroundTaskOnMainSync()
            }
        }
    }

    private func endBackgroundTaskOnMainSync() {
        if Thread.isMainThread {
            if self.bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(self.bgTaskId)
                self.bgTaskId = .invalid
            }
        } else {
            DispatchQueue.main.sync {
                if self.bgTaskId != .invalid {
                    UIApplication.shared.endBackgroundTask(self.bgTaskId)
                    self.bgTaskId = .invalid
                }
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
