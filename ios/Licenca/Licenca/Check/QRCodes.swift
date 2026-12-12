import Foundation
import CoreImage
import CoreImage.CIFilterBuiltins
import Vision

/// Reads the first QR code in a photo: Vision barcode detection, and CoreImage's QR detector when
/// Vision cannot run (its barcode detector cannot be created in the iOS Simulator).
enum QRReader {
    static func firstQRCode(in imageData: Data) async -> String? {
        var request = DetectBarcodesRequest()
        request.symbologies = [.qr]
        do {
            let observations = try await request.perform(on: imageData)
            return observations.compactMap(\.payloadString).first
        } catch {
            return coreImageQRCode(in: imageData)
        }
    }

    static func coreImageQRCode(in imageData: Data) -> String? {
        guard let image = CIImage(data: imageData, options: [.applyOrientationProperty: true]),
              let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: nil, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])
        else { return nil }
        return detector.features(in: image).compactMap { ($0 as? CIQRCodeFeature)?.messageString }.first
    }
}

/// Draws a QR code with CoreImage, error correction M.
enum QRGenerator {
    static func image(for text: String, scale: CGFloat = 12) -> CGImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: scale, y: scale)) else { return nil }
        return CIContext(options: [.useSoftwareRenderer: false]).createCGImage(output, from: output.extent)
    }
}
