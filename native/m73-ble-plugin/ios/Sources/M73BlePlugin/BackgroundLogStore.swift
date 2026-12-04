import Foundation

public struct BackgroundFrameRecord {
    public let timestampMs: Int64
    public let rttMs: Int
    public let hex: String

    public func toDictionary() -> [String: Any] {
        return [
            "timestampMs": Double(timestampMs),
            "rttMs": rttMs,
            "hex": hex
        ]
    }
}

public struct BackgroundEventRecord {
    public let timestampMs: Int64
    public let level: String
    public let message: String

    public func toDictionary() -> [String: Any] {
        return [
            "timestampMs": Double(timestampMs),
            "level": level,
            "msg": message
        ]
    }
}

public struct BackgroundSessionPayload {
    public let sessionFile: String
    public let tripId: Int64
    public let tripStartedAt: Int64
    public let pollCmd: String
    public let frames: [BackgroundFrameRecord]
    public let events: [BackgroundEventRecord]
}

public final class BackgroundLogStore {

    private let ioQueue = DispatchQueue(label: "io.github.weissvv.m73.bgstore", qos: .utility)
    private var activeHandle: FileHandle?
    private var activeFileName: String?
    private var framesSinceSync = 0

    private var sessionsDirectory: URL? {
        guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else {
            return nil
        }
        let dir = docs.appendingPathComponent("M73_BgSessions", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    public func openOrAppendSession(tripId: Int64, tripStartedAt: Int64, pollCmd: String) -> String? {
        return ioQueue.sync {
            guard let dir = sessionsDirectory else { return nil }
            let fileName = "bg_\(tripId > 0 ? tripId : Int64(Date().timeIntervalSince1970 * 1000)).jsonl"
            let url = dir.appendingPathComponent(fileName)

            if activeFileName == fileName, activeHandle != nil {
                return fileName
            }

            closeActiveHandleInternal()

            let isNew = !FileManager.default.fileExists(atPath: url.path)
            if isNew {
                let header: [String: Any] = [
                    "type": "header",
                    "tripId": tripId,
                    "tripStartedAt": tripStartedAt,
                    "pollCmd": pollCmd,
                    "startedAt": Int64(Date().timeIntervalSince1970 * 1000)
                ]
                if let data = encodeLine(header) {
                    FileManager.default.createFile(atPath: url.path, contents: data)
                } else {
                    FileManager.default.createFile(atPath: url.path, contents: Data())
                }
            }

            guard let handle = try? FileHandle(forUpdating: url) else {
                return nil
            }
            _ = try? handle.seekToEnd()
            activeHandle = handle
            activeFileName = fileName
            framesSinceSync = 0
            return fileName
        }
    }

    public func appendFrame(timestampMs: Int64, rttMs: Int, hex: String) {
        ioQueue.async {
            guard let handle = self.activeHandle else { return }
            let obj: [String: Any] = [
                "type": "frame",
                "t": timestampMs,
                "rtt": rttMs,
                "hex": hex
            ]
            if let data = self.encodeLine(obj) {
                try? handle.write(contentsOf: data)
                self.framesSinceSync += 1
                if self.framesSinceSync >= 10 {
                    self.framesSinceSync = 0
                    try? handle.synchronize()
                }
            }
        }
    }

    public func appendEvent(timestampMs: Int64, level: String, msg: String) {
        ioQueue.async {
            guard let handle = self.activeHandle else { return }
            let obj: [String: Any] = [
                "type": "event",
                "t": timestampMs,
                "lvl": level,
                "msg": msg
            ]
            if let data = self.encodeLine(obj) {
                try? handle.write(contentsOf: data)
                try? handle.synchronize()
            }
        }
    }

    public func closeActiveSession() -> String? {
        return ioQueue.sync {
            let name = activeFileName
            closeActiveHandleInternal()
            return name
        }
    }

    public func readSession(fileName: String) -> BackgroundSessionPayload? {
        return ioQueue.sync {
            guard let dir = sessionsDirectory else { return nil }
            let safeName = URL(fileURLWithPath: fileName).lastPathComponent
            let url = dir.appendingPathComponent(safeName)
            guard FileManager.default.fileExists(atPath: url.path),
                  let content = try? String(contentsOf: url, encoding: .utf8) else {
                return nil
            }

            var tripId: Int64 = 0
            var tripStartedAt: Int64 = 0
            var pollCmd = "21011"
            var frames: [BackgroundFrameRecord] = []
            var events: [BackgroundEventRecord] = []

            let lines = content.split(separator: "\n", omittingEmptySubsequences: true)
            for lineSub in lines {
                guard let data = lineSub.data(using: .utf8),
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let type = json["type"] as? String else {
                    continue
                }
                if type == "header" {
                    tripId = (json["tripId"] as? NSNumber)?.int64Value ?? 0
                    tripStartedAt = (json["tripStartedAt"] as? NSNumber)?.int64Value ?? 0
                    if let cmd = json["pollCmd"] as? String, !cmd.isEmpty {
                        pollCmd = cmd
                    }
                } else if type == "frame" {
                    let t = (json["t"] as? NSNumber)?.int64Value ?? 0
                    let rtt = (json["rtt"] as? NSNumber)?.intValue ?? 0
                    let hex = (json["hex"] as? String) ?? ""
                    if t > 0 && !hex.isEmpty {
                        frames.append(BackgroundFrameRecord(timestampMs: t, rttMs: rtt, hex: hex))
                    }
                } else if type == "event" {
                    let t = (json["t"] as? NSNumber)?.int64Value ?? 0
                    let lvl = (json["lvl"] as? String) ?? "info"
                    let msg = (json["msg"] as? String) ?? ""
                    if !msg.isEmpty {
                        events.append(BackgroundEventRecord(timestampMs: t, level: lvl, message: msg))
                    }
                }
            }

            return BackgroundSessionPayload(
                sessionFile: safeName,
                tripId: tripId,
                tripStartedAt: tripStartedAt,
                pollCmd: pollCmd,
                frames: frames,
                events: events
            )
        }
    }

    public func findPendingSession() -> BackgroundSessionPayload? {
        let candidates: [(name: String, isActive: Bool)] = ioQueue.sync {
            guard let dir = sessionsDirectory,
                  let files = try? FileManager.default.contentsOfDirectory(
                    at: dir,
                    includingPropertiesForKeys: [.contentModificationDateKey],
                    options: [.skipsHiddenFiles]
                  ) else {
                return []
            }
            let jsonlFiles = files.filter { $0.lastPathComponent.hasPrefix("bg_") && $0.pathExtension == "jsonl" }
            let sorted = jsonlFiles.sorted { a, b in
                let da = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                let db = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                return da > db
            }
            return sorted.map { ($0.lastPathComponent, $0.lastPathComponent == self.activeFileName) }
        }
        for item in candidates {
            if item.isActive { continue }
            guard let payload = readSession(fileName: item.name) else { continue }
            if !payload.frames.isEmpty {
                return payload
            }
            // Удаляем пустые осиротевшие файлы без кадров, чтобы они не скрывали более старую непустую поездку
            deleteSession(fileName: item.name)
        }
        return nil
    }

    public func deleteSession(fileName: String?) {
        ioQueue.sync {
            guard let dir = sessionsDirectory else { return }
            if let fileName = fileName, !fileName.isEmpty {
                let safeName = URL(fileURLWithPath: fileName).lastPathComponent
                if activeFileName == safeName {
                    closeActiveHandleInternal()
                }
                let url = dir.appendingPathComponent(safeName)
                try? FileManager.default.removeItem(at: url)
            } else {
                closeActiveHandleInternal()
                if let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
                    for f in files where f.pathExtension == "jsonl" {
                        try? FileManager.default.removeItem(at: f)
                    }
                }
            }
        }
    }

    private func closeActiveHandleInternal() {
        if let handle = activeHandle {
            try? handle.synchronize()
            try? handle.close()
        }
        activeHandle = nil
        activeFileName = nil
        framesSinceSync = 0
    }

    private func encodeLine(_ dict: [String: Any]) -> Data? {
        guard let jsonData = try? JSONSerialization.data(withJSONObject: dict),
              var line = String(data: jsonData, encoding: .utf8) else {
            return nil
        }
        line.append("\n")
        return line.data(using: .utf8)
    }
}
