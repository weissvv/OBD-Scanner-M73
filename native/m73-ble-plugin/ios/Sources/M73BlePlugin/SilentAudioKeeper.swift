import Foundation
import AVFoundation

public final class SilentAudioKeeper: NSObject, AVAudioPlayerDelegate {

    private var player: AVAudioPlayer?
    private var isActive = false
    private var observersRegistered = false

    public func start() {
        DispatchQueue.main.async {
            self.startOnMain()
        }
    }

    public func stop() {
        DispatchQueue.main.async {
            self.stopOnMain()
        }
    }

    private func startOnMain() {
        guard !isActive else { return }
        registerObserversIfNeeded()

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)
        } catch {
            // Если не удалось активировать AVAudioSession — не падаем, остаётся pure bluetooth-central
            return
        }

        do {
            let wavData = buildSilentWavData()
            let p = try AVAudioPlayer(data: wavData)
            p.delegate = self
            p.numberOfLoops = -1
            p.volume = 0.01
            p.prepareToPlay()
            if p.play() {
                player = p
                isActive = true
            }
        } catch {
            player = nil
            isActive = false
        }
    }

    private func stopOnMain() {
        isActive = false
        player?.stop()
        player = nil
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: [.notifyOthersOnDeactivation])
    }

    private func registerObserversIfNeeded() {
        guard !observersRegistered else { return }
        observersRegistered = true

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance()
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleRouteChange(_:)),
            name: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance()
        )
    }

    @objc private func handleInterruption(_ notification: Notification) {
        let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        DispatchQueue.main.async {
            guard self.isActive,
                  let raw = rawType,
                  let type = AVAudioSession.InterruptionType(rawValue: raw) else {
                return
            }
            if type == .ended {
                let session = AVAudioSession.sharedInstance()
                try? session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
                try? session.setActive(true)
                if let p = self.player, !p.isPlaying {
                    p.play()
                }
            }
        }
    }

    @objc private func handleRouteChange(_ notification: Notification) {
        DispatchQueue.main.async {
            guard self.isActive else { return }
            if let p = self.player, !p.isPlaying {
                p.play()
            }
        }
    }

    private func buildSilentWavData() -> Data {
        let sampleRate: UInt32 = 8000
        let durationSec: UInt32 = 2
        let numSamples: UInt32 = sampleRate * durationSec
        let totalSize = 44 + Int(numSamples)
        var data = Data(count: totalSize)

        data.withUnsafeMutableBytes { rawPtr in
            guard let ptr = rawPtr.baseAddress else { return }

            func writeAscii(_ offset: Int, _ str: String) {
                for (i, b) in str.utf8.enumerated() {
                    ptr.storeBytes(of: b, toByteOffset: offset + i, as: UInt8.self)
                }
            }
            func writeLE32(_ offset: Int, _ value: UInt32) {
                var v = value.littleEndian
                memcpy(ptr.advanced(by: offset), &v, 4)
            }
            func writeLE16(_ offset: Int, _ value: UInt16) {
                var v = value.littleEndian
                memcpy(ptr.advanced(by: offset), &v, 2)
            }

            writeAscii(0, "RIFF")
            writeLE32(4, 36 + numSamples)
            writeAscii(8, "WAVE")
            writeAscii(12, "fmt ")
            writeLE32(16, 16)
            writeLE16(20, 1) // PCM
            writeLE16(22, 1) // Mono
            writeLE32(24, sampleRate)
            writeLE32(28, sampleRate)
            writeLE16(32, 1) // BlockAlign
            writeLE16(34, 8) // 8-bit unsigned
            writeAscii(36, "data")
            writeLE32(40, numSamples)
            memset(ptr.advanced(by: 44), 0x80, Int(numSamples)) // 0x80 = тишина в 8-bit PCM
        }
        return data
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }
}
