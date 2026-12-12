import SwiftUI
import AVFoundation
import UIKit

/// Full-screen QR scanner (AVFoundation). Calls `onCode` once with the first QR code read.
struct ScannerSheet: View {
    @Environment(Localizer.self) private var loc
    @Environment(\.dismiss) private var dismiss
    /// What the scan is for: it decides what the screen offers instead when there is no camera.
    enum Purpose { case licence, letter }
    var purpose: Purpose = .licence
    let onCode: (String) -> Void

    private enum Access { case unknown, granted, denied, unavailable }
    @State private var access: Access = .unknown

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                switch access {
                case .unknown:
                    ProgressView().tint(.white)
                case .granted:
                    CameraPreview(onCode: onCode)
                        .ignoresSafeArea()
                        .accessibilityLabel(loc.t("check.scanner.hint"))
                    viewfinder
                case .denied:
                    message(loc.t(purpose == .letter ? "letter.scanner.denied" : "check.scanner.denied"), settings: true)
                case .unavailable:
                    message(loc.t(purpose == .letter ? "letter.scanner.noCamera" : "check.scanner.noCamera"), settings: false)
                }
            }
            .navigationTitle(loc.t("check.scanner.title"))
            .navigationBarTitleDisplayMode(.inline)
            // The camera screen is black in either appearance: a dark bar keeps the title and "Close"
            // readable on it (in light mode they were black and dark blue on black and grey).
            .toolbarBackground(Color.black, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(loc.t("action.close")) { dismiss() }
                        .tint(.white)
                }
            }
        }
        .task { access = await Self.requestAccess() }
    }

    private var viewfinder: some View {
        VStack(spacing: Space.block) {
            Spacer()
            RoundedRectangle(cornerRadius: Radius.pass)
                .strokeBorder(.white, lineWidth: 3)
                .frame(width: 250, height: 250)
                .accessibilityHidden(true)
            Text(loc.t("check.scanner.hint"))
                .font(.bodyStrong)
                .foregroundStyle(.white)
                .multilineTextAlignment(.center)
                .padding(Space.tight)
                .background(RoundedRectangle(cornerRadius: Radius.control).fill(.black.opacity(0.6)))
                .padding(.horizontal, Space.block)
            Spacer()
        }
    }

    private func message(_ text: String, settings: Bool) -> some View {
        VStack(spacing: Space.group) {
            Image(systemName: "camera.fill")
                .font(.system(size: 40))
                .foregroundStyle(.white.opacity(0.8))
                .accessibilityHidden(true)
            Text(text)
                .font(.bodyText)
                .foregroundStyle(.white)
                .multilineTextAlignment(.center)
            if settings {
                Button(loc.t("check.scanner.openSettings")) {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }
                .buttonStyle(SecondaryButtonStyle())
                .frame(maxWidth: 280)
            }
        }
        .padding(Space.block)
    }

    private static func requestAccess() async -> Access {
        guard AVCaptureDevice.default(for: .video) != nil else { return .unavailable }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: return .granted
        case .notDetermined: return await AVCaptureDevice.requestAccess(for: .video) ? .granted : .denied
        default: return .denied
        }
    }
}

private struct CameraPreview: UIViewControllerRepresentable {
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> ScannerViewController {
        let vc = ScannerViewController()
        vc.onCode = onCode
        return vc
    }

    func updateUIViewController(_ vc: ScannerViewController, context: Context) {
        vc.onCode = onCode
    }
}

/// Holds the capture session so it can be started and stopped off the main thread.
private final class SessionBox: @unchecked Sendable {
    let session = AVCaptureSession()
    let queue = DispatchQueue(label: "org.example.licenca.capture")

    func start() { queue.async { [self] in if !session.isRunning { session.startRunning() } } }
    func stop() { queue.async { [self] in if session.isRunning { session.stopRunning() } } }
}

final class ScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Void)?
    private let box = SessionBox()
    private var preview: AVCaptureVideoPreviewLayer?
    private var delivered = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              box.session.canAddInput(input) else { return }
        box.session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard box.session.canAddOutput(output) else { return }
        box.session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]
        let layer = AVCaptureVideoPreviewLayer(session: box.session)
        layer.videoGravity = .resizeAspectFill
        view.layer.addSublayer(layer)
        preview = layer
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        box.start()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        box.stop()
    }

    nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        let value = metadataObjects.compactMap { ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }.first
        guard let value else { return }
        MainActor.assumeIsolated {
            guard !delivered else { return }
            delivered = true
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            box.stop()
            onCode?(value)
        }
    }
}
