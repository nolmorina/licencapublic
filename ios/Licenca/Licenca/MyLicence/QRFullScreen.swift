import SwiftUI
import UIKit
import LicencaKit

/// The licence as a full-screen QR code: the verification link, so whoever scans it sees today's
/// status. For a bound licence ("My licence") the code is a presentation signed by this phone's key,
/// made anew every 30 seconds by the phone's clock (shown under it), so the checker also sees that
/// the code comes from the holder's phone. The screen is brightened and kept from locking while shown,
/// and both are restored afterwards and whenever the app is not active.
struct QRFullScreen: View {
    @Environment(Localizer.self) private var loc
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    let link: URL
    let name: String
    let number: String
    /// For a bound licence: the presentation link made at a time. Nil: show `link`.
    var presentation: ((Date) -> URL?)? = nil

    @State private var savedBrightness: CGFloat?
    /// The auto-lock setting before this screen turned it off; nil while it is not turned off.
    @State private var savedIdleTimer: Bool?

    var body: some View {
        ZStack {
            Color.white.ignoresSafeArea()
            ScrollView {
                VStack(spacing: Space.block) {
                    Text(loc.t(presentation == nil ? "my.qr.title" : "my.qr.titleBound"))
                        .font(.h1)
                        .foregroundStyle(Color(light: 0x1B1B1B, dark: 0x1B1B1B))
                        .multilineTextAlignment(.center)
                        .accessibilityAddTraits(.isHeader)
                    TimelineView(.periodic(from: .now, by: Double(Presentations.refreshSeconds))) { context in
                        VStack(spacing: Space.tight) {
                            let shown = presentation?(context.date) ?? link
                            if let image = QRGenerator.image(for: shown.absoluteString) {
                                Image(decorative: image, scale: 1)
                                    .interpolation(.none)
                                    .resizable()
                                    .scaledToFit()
                                    .frame(maxWidth: 320)
                                    .padding(Space.group)
                                    .background(Color.white)
                                    .accessibilityElement()
                                    .accessibilityLabel(loc.t("my.qr.a11y", ["name": name]))
                                    .accessibilityAddTraits(.isImage)
                            }
                            if presentation != nil {
                                Text(loc.t("my.qr.madeAt", ["time": context.date.formatted(Date.FormatStyle(date: .omitted, time: .standard).locale(loc.locale))]))
                                    .font(.secondary)
                                    .foregroundStyle(Color(light: 0x3D4551, dark: 0x3D4551))
                                    .multilineTextAlignment(.center)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    VStack(spacing: Space.label) {
                        Text(name)
                            .font(.display)
                            .multilineTextAlignment(.center)
                        Text(verbatim: number)
                            .font(.monoLarge)
                    }
                    .foregroundStyle(Color(light: 0x1B1B1B, dark: 0x1B1B1B))
                    Text(loc.t(presentation == nil ? "my.qr.hint" : "my.qr.hintBound"))
                        .font(.secondary)
                        .foregroundStyle(Color(light: 0x3D4551, dark: 0x3D4551))
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                    Button(loc.t("action.close")) { dismiss() }
                        .buttonStyle(PrimaryButtonStyle())
                        .frame(maxWidth: 320)
                }
                .padding(Space.block)
                .frame(maxWidth: .infinity)
            }
        }
        .environment(\.colorScheme, .light)
        .onAppear(perform: brighten)
        .onDisappear(perform: restore)
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { brighten() } else { restore() }
        }
    }

    private var screen: UIScreen? {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first?.screen
    }

    private func brighten() {
        if savedIdleTimer == nil {
            savedIdleTimer = UIApplication.shared.isIdleTimerDisabled
            UIApplication.shared.isIdleTimerDisabled = true
        }
        guard let screen, savedBrightness == nil else { return }
        savedBrightness = screen.brightness
        screen.brightness = 1
    }

    private func restore() {
        if let saved = savedIdleTimer {
            UIApplication.shared.isIdleTimerDisabled = saved
            savedIdleTimer = nil
        }
        guard let screen, let saved = savedBrightness else { return }
        screen.brightness = saved
        savedBrightness = nil
    }
}
