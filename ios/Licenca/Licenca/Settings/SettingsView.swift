import SwiftUI
import LicencaKit

struct SettingsView: View {
    @Environment(Localizer.self) private var loc
    private let environment = AppConfig.environment

    var body: some View {
        @Bindable var loc = loc
        NavigationStack {
            List {
                Section {
                    Picker(selection: $loc.language) {
                        Text(loc.t("settings.language.system")).tag(AppLanguage.system)
                        Text(verbatim: "English").tag(AppLanguage.en)
                        Text(verbatim: "Shqip").tag(AppLanguage.sq)
                    } label: {
                        Text(loc.t("settings.language"))
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                } header: {
                    header(loc.t("settings.language"))
                }

                Section {
                    BrandMark()
                        .padding(.vertical, Space.label)
                    Text(loc.t("brand.demoNotice"))
                        .font(.bodyText)
                        .foregroundStyle(Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(loc.t("brand.chambers"))
                        .font(.secondary)
                        .foregroundStyle(Palette.ink2)
                    row(loc.t("settings.version"), value: Self.version)
                } header: {
                    header(loc.t("settings.about"))
                }

                Section {
                    row(loc.t("proof.chain"), value: loc.t("proof.chainValue", ["name": loc.t(AppConfig.networkNameKey(environment)), "id": "\(environment.chainId)"]))
                    row(loc.t("settings.network.status"), value: loc.t(environment.isConfigured ? "settings.network.ready" : "settings.network.notReady"))
                    monoRow(loc.t("settings.network.register"), environment.baseURL.absoluteString)
                    monoRow(loc.t("settings.network.rpc"), environment.effectiveRPCURL.absoluteString)
                    ForEach(IssuerID.allCases, id: \.self) { id in
                        if let wallet = environment.pinnedIssuers[id] {
                            monoRow("\(loc.t("settings.network.wallets")) · \(loc.issuer(id))", wallet)
                        }
                    }
                } header: {
                    header(loc.t("settings.network"))
                } footer: {
                    Text(loc.t("settings.network.note")).font(.caption).foregroundStyle(Palette.ink3)
                }

                #if DEBUG
                DeveloperSection()
                #endif

                Section {
                    NavigationLink {
                        FontLicencesView()
                    } label: {
                        Text(loc.t("settings.fonts")).font(.bodyText)
                    }
                }
            }
            .font(.bodyText)
            .navigationTitle(loc.t("settings.title"))
        }
    }

    static var version: String {
        let info = Bundle.main.infoDictionary
        let v = info?["CFBundleShortVersionString"] as? String ?? "?"
        let b = info?["CFBundleVersion"] as? String ?? "?"
        return "\(v) (\(b))"
    }

    private func header(_ text: String) -> some View {
        Text(text).font(.secondaryStrong).foregroundStyle(Palette.ink2).textCase(nil)
    }

    private func row(_ label: String, value: String) -> some View {
        DetailRow(label, text: value)
    }

    private func monoRow(_ label: String, _ value: String) -> some View {
        DetailRow(label: label) {
            Text(verbatim: value).font(.monoValue).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
    }
}

#if DEBUG
/// Debug builds only: the web app's address of the local environment, so a real iPhone can reach the
/// Mac on the LAN. Only the address changes (through `LicencaEnvironment.with(baseURL:)`); the chain id
/// and the Chambers' wallets stay pinned. Applies at the next launch.
private struct DeveloperSection: View {
    @Environment(Localizer.self) private var loc
    @State private var text = UserDefaults.standard.string(forKey: AppConfig.localBaseURLKey) ?? ""
    @State private var outcome: String?

    var body: some View {
        Section {
            TextField(LicencaEnvironment.local.baseURL.absoluteString, text: $text)
                .font(.monoValue)
                .keyboardType(.URL)
                .textContentType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.done)
                .onSubmit(save)
                .accessibilityLabel(loc.t("settings.dev.baseURL"))
            Button(loc.t("settings.dev.save"), action: save)
            Button(loc.t("settings.dev.reset")) {
                text = ""
                save()
            }
            if let outcome {
                Text(loc.t(outcome)).font(.secondary).foregroundStyle(Palette.ink2)
            }
        } header: {
            Text(loc.t("settings.dev.title")).font(.secondaryStrong).foregroundStyle(Palette.ink2).textCase(nil)
        } footer: {
            Text(loc.t("settings.dev.note")).font(.caption).foregroundStyle(Palette.ink3)
        }
    }

    private func save() {
        if AppConfig.setLocalBaseURL(text) {
            text = UserDefaults.standard.string(forKey: AppConfig.localBaseURLKey) ?? ""
            outcome = "settings.dev.saved"
        } else {
            outcome = "settings.dev.invalid"
        }
    }
}
#endif

/// The SIL Open Font License texts of the bundled typefaces.
struct FontLicencesView: View {
    @Environment(Localizer.self) private var loc

    private static let fonts: [(name: String, file: String)] = [
        ("Source Sans 3", "OFL-SourceSans3"),
        ("Merriweather", "OFL-Merriweather"),
        ("Geist Mono", "OFL-GeistMono"),
    ]

    var body: some View {
        List {
            Section {
                Text(loc.t("settings.fonts.note")).font(.secondary).foregroundStyle(Palette.ink2)
            }
            ForEach(Self.fonts, id: \.file) { font in
                NavigationLink {
                    ScrollView {
                        Text(verbatim: Self.text(font.file))
                            .font(.monoValue)
                            .foregroundStyle(Palette.ink)
                            .textSelection(.enabled)
                            .padding(Space.gutter)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .navigationTitle(font.name)
                    .navigationBarTitleDisplayMode(.inline)
                } label: {
                    Text(verbatim: font.name).font(.bodyText)
                }
            }
        }
        .navigationTitle(loc.t("settings.fonts"))
        .navigationBarTitleDisplayMode(.inline)
    }

    static func text(_ file: String) -> String {
        guard let url = Bundle.main.url(forResource: file, withExtension: "txt"),
              let s = try? String(contentsOf: url, encoding: .utf8) else { return "" }
        return s
    }
}
