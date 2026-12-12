import SwiftUI
import LicencaKit

@main
struct LicencaApp: App {
    @State private var loc: Localizer
    @State private var check: CheckModel
    @State private var holder: HolderStore
    @State private var router = Router()

    init() {
        let verifier = LicenceVerifier(environment: AppConfig.environment)
        _loc = State(initialValue: Localizer())
        _check = State(initialValue: CheckModel(checker: verifier))
        _holder = State(initialValue: HolderStore(checker: verifier, files: LicenceFileStore.standard(), system: LiveHolderSystem(), keys: KeychainHolderKeys()))
        UIKitFonts.applyAppearance()
    }

    var body: some Scene {
        let holder = self.holder
        WindowGroup {
            RootView()
                .environment(loc)
                .environment(check)
                .environment(holder)
                .environment(router)
                .environment(\.locale, loc.locale)
        }
        .backgroundTask(.appRefresh(AppConfig.refreshTaskID)) {
            await holder.backgroundRefresh()
        }
    }
}

/// The selected tab, shared so a screen can send the user to another tab.
@MainActor
@Observable
final class Router {
    enum TabID: Hashable { case check, myLicence, settings }
    var tab: TabID = .check
    /// A holder letter's code read on another tab, for My licence to activate (then cleared).
    var letterToActivate: String?
}
