import SwiftUI

struct RootView: View {
    @Environment(Localizer.self) private var loc
    @Environment(HolderStore.self) private var holder
    @Environment(CheckModel.self) private var check
    @Environment(Router.self) private var router
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        @Bindable var router = router
        TabView(selection: $router.tab) {
            Tab(loc.t("tab.check"), systemImage: "qrcode.viewfinder", value: Router.TabID.check) {
                CheckView()
            }
            Tab(loc.t(holder.isBound ? "tab.myLicenceBound" : "tab.myLicence"), systemImage: "person.text.rectangle", value: Router.TabID.myLicence) {
                MyLicenceView()
            }
            Tab(loc.t("tab.settings"), systemImage: "gearshape", value: Router.TabID.settings) {
                SettingsView()
            }
        }
        .tint(Palette.brand)
        .onChange(of: scenePhase, initial: true) { _, phase in
            guard phase == .active else { return }
            Task { await holder.checkOnOpenIfNeeded() }
        }
        #if DEBUG
        .task { await DebugLaunch.apply(check: check, holder: holder, router: router) }
        #endif
    }
}

#if DEBUG
/// Debug-only launch arguments for repeatable simulator runs and screenshots (the simulator has no
/// camera and the runs are scripted): `-LicencaTab my|settings|check`, `-LicencaCheck <number or
/// link>`, `-LicencaSave YES` (save the checked licence, then open Saved licence),
/// `-LicencaEvidence YES` (open the evidence), `-LicencaShowQR YES` (open the QR screen),
/// `-LicencaLetter <letter link>` (hand a holder letter to My licence, which asks for the confirmation
/// like any scanned letter; the simulator has no camera). `-LicencaLocalBaseURL <http(s)://host:port>`
/// sets the web app's address of the local environment (see `AppConfig`).
/// The language can be set with `-licenca.language en|sq|system`.
enum DebugLaunch {
    static func flag(_ key: String) -> Bool { UserDefaults.standard.bool(forKey: key) }

    @MainActor
    static func apply(check: CheckModel, holder: HolderStore, router: Router) async {
        let defaults = UserDefaults.standard
        switch defaults.string(forKey: "LicencaTab") {
        case "my": router.tab = .myLicence
        case "settings": router.tab = .settings
        default: break
        }
        if let letter = defaults.string(forKey: "LicencaLetter"), !letter.isEmpty {
            router.letterToActivate = letter
            router.tab = .myLicence
            return
        }
        if let text = defaults.string(forKey: "LicencaCheck"), !text.isEmpty {
            check.input = text
            await check.submit()
            if flag("LicencaSave"), let result = check.result, await holder.save(result) {
                router.tab = .myLicence
            }
        }
    }
}
#endif
