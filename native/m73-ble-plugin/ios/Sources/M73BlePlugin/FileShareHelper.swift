import Foundation
import UIKit

public enum FileShareHelper {

    public static func saveAndShare(
        fileName: String,
        base64Data: String,
        from viewController: UIViewController?,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        guard let rawData = Data(base64Encoded: base64Data, options: [.ignoreUnknownCharacters]) else {
            completion(.failure(NSError(
                domain: "M73FileShare",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Некорректные данные файла (base64)"]
            )))
            return
        }

        guard let docsDir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else {
            completion(.failure(NSError(
                domain: "M73FileShare",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Недоступна папка Documents"]
            )))
            return
        }

        let exportDir = docsDir.appendingPathComponent("M73_Exports", isDirectory: true)
        do {
            if !FileManager.default.fileExists(atPath: exportDir.path) {
                try FileManager.default.createDirectory(at: exportDir, withIntermediateDirectories: true)
            }
            let safeName = URL(fileURLWithPath: fileName).lastPathComponent
            let targetName = safeName.isEmpty ? "M73_Export_\(Int(Date().timeIntervalSince1970)).txt" : safeName
            let fileURL = exportDir.appendingPathComponent(targetName)
            try rawData.write(to: fileURL, options: .atomic)

            DispatchQueue.main.async {
                guard let hostVC = Self.topViewController(startingFrom: viewController),
                      hostVC.presentedViewController == nil,
                      !hostVC.isBeingDismissed,
                      !hostVC.isBeingPresented else {
                    completion(.success(fileURL.path))
                    return
                }
                var finished = false
                let finishOnce = {
                    guard !finished else { return }
                    finished = true
                    completion(.success(fileURL.path))
                }
                let activityVC = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
                if let popover = activityVC.popoverPresentationController {
                    popover.sourceView = hostVC.view
                    popover.sourceRect = CGRect(
                        x: hostVC.view.bounds.midX,
                        y: hostVC.view.bounds.midY,
                        width: 0,
                        height: 0
                    )
                    popover.permittedArrowDirections = []
                }
                activityVC.completionWithItemsHandler = { _, _, _, _ in
                    finishOnce()
                }
                hostVC.present(activityVC, animated: true) {
                    if activityVC.presentingViewController == nil {
                        finishOnce()
                    }
                }
            }
        } catch {
            completion(.failure(error))
        }
    }

    private static func topViewController(startingFrom root: UIViewController?) -> UIViewController? {
        var vc = root
        if vc == nil {
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            let keyWindow = scenes.flatMap { $0.windows }.first { $0.isKeyWindow }
            vc = keyWindow?.rootViewController
        }
        while let presented = vc?.presentedViewController {
            vc = presented
        }
        return vc
    }
}
