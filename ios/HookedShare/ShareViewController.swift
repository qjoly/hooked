import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Share sheet entry point: hosts ShareView with what the user shared.
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        let view = ShareView(providers: items.flatMap { $0.attachments ?? [] }) { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil)
        }
        let host = UIHostingController(rootView: view)
        addChild(host)
        host.view.frame = self.view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        self.view.addSubview(host.view)
        host.didMove(toParent: self)
    }
}

/// What was shared: a link, text and photos.
struct SharedContent {
    var url: String?
    var texts: [String] = []
    var images: [UIImage] = []

    var isEmpty: Bool { url == nil && texts.isEmpty && images.isEmpty }

    static func load(_ providers: [NSItemProvider]) async -> SharedContent {
        var c = SharedContent()
        for p in providers {
            if p.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                let item = try? await p.loadItem(forTypeIdentifier: UTType.image.identifier)
                if let img = item as? UIImage { c.images.append(img) }
                else if let d = item as? Data, let img = UIImage(data: d) { c.images.append(img) }
                else if let u = item as? URL, let d = try? Data(contentsOf: u), let img = UIImage(data: d) { c.images.append(img) }
            } else if p.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                if let u = try? await p.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL, !u.isFileURL { c.url = u.absoluteString }
            } else if p.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                if let t = try? await p.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String,
                   !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { c.texts.append(t) }
            }
        }
        return c
    }
}

extension UIImage {
    func jpegForUpload(maxSide: CGFloat = 2000) -> Data? {
        let side = max(size.width, size.height)
        guard side > maxSide else { return jpegData(compressionQuality: 0.8) }
        let scale = maxSide / side
        let target = CGSize(width: (size.width * scale).rounded(), height: (size.height * scale).rounded())
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        return UIGraphicsImageRenderer(size: target, format: format).image { _ in draw(in: CGRect(origin: .zero, size: target)) }
            .jpegData(compressionQuality: 0.8)
    }
}
