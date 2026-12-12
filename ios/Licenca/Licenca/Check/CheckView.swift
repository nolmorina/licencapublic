import SwiftUI
import PhotosUI
import LicencaKit

/// The Check tab: scan, pick a photo of a QR code, or type a number or link; then the live verdict.
struct CheckView: View {
    @Environment(Localizer.self) private var loc
    @Environment(CheckModel.self) private var check
    @Environment(HolderStore.self) private var holder
    @Environment(Router.self) private var router
    @Environment(\.dynamicTypeSize) private var typeSize

    @State private var showScanner = false
    @State private var photoItem: PhotosPickerItem?
    /// A holder letter scanned here: said to be a letter, not a certificate; kept only in memory
    /// until the user goes to activation or dismisses it.
    @State private var scannedLetter: String?
    @FocusState private var fieldFocused: Bool

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: Space.block) {
                    BrandMark()
                        .id("top")
                    if !check.isAvailable {
                        UnavailableNotice()
                    } else if let result = check.result {
                        ResultView(
                            result: result,
                            presence: check.presence,
                            onCheckAnother: {
                                check.reset()
                                fieldFocused = true
                            })
                    } else {
                        if scannedLetter != nil { letterFound.id("letter") }
                        hero
                        status.id("status")
                        scanButtons
                    }
                }
                .padding(.horizontal, Space.gutter)
                .padding(.vertical, Space.group)
            }
            .scrollDismissesKeyboard(.interactively)
            .statusBarBackground()
            .background(Palette.page)
            .onChange(of: check.phase) { _, phase in
                // Work and failures are said under the form, which can be below the hero at large
                // text sizes: they are brought into view. A result starts at the top.
                switch phase {
                case .checking, .failed: reveal("status", proxy)
                case .idle where check.isReadingPhoto: reveal("status", proxy)
                case .idle, .result: withAnimation { proxy.scrollTo("top", anchor: .top) }
                }
                if case .failed(let failure) = phase {
                    AccessibilityNotification.Announcement(failureText(failure)).post()
                }
                #if DEBUG
                if DebugLaunch.flag("LicencaEvidence"), check.result != nil {
                    Task {
                        try? await Task.sleep(for: .milliseconds(600))
                        proxy.scrollTo("evidence", anchor: .top)
                    }
                }
                #endif
            }
            .onChange(of: check.isReadingPhoto) { _, reading in
                if reading { reveal("status", proxy) }
            }
            .onChange(of: scannedLetter) { _, letter in
                if letter != nil { reveal("letter", proxy) }
            }
        }
        .sheet(isPresented: $showScanner) {
            ScannerSheet { code in
                showScanner = false
                Task { await route(code) }
            }
            .environment(loc)
        }
        .onChange(of: photoItem) { _, item in
            guard let item else { return }
            Task { await readPhoto(item) }
        }
    }

    // MARK: - Form

    private var hero: some View {
        @Bindable var check = check
        return VStack(alignment: .leading, spacing: Space.group) {
            VStack(alignment: .leading, spacing: Space.tight) {
                Text(loc.t("check.title"))
                    .font(.h1)
                    .foregroundStyle(.white)
                    .accessibilityAddTraits(.isHeader)
                Text(loc.t("check.lead"))
                    .font(.bodyText)
                    .foregroundStyle(.white.opacity(0.92))
                    .fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: Space.label) {
                Text(loc.t("check.number.label"))
                    .font(.secondaryStrong)
                    .foregroundStyle(.white)
                TextField("", text: $check.input, prompt: Text(loc.t("check.number.placeholder")).foregroundStyle(Color(light: 0x71767A, dark: 0x71767A)))
                    .font(.monoLarge)
                    .foregroundStyle(Color(light: 0x1B1B1B, dark: 0x1B1B1B))
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .keyboardType(.asciiCapable)
                    .submitLabel(.go)
                    .focused($fieldFocused)
                    .onSubmit { submit() }
                    .padding(.horizontal, Space.tight)
                    .frame(minHeight: 56)
                    .background(RoundedRectangle(cornerRadius: Radius.control).fill(.white))
                    .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(fieldFocused ? Palette.focus : .clear, lineWidth: 3))
                    .accessibilityLabel(loc.t("check.number.label"))
                    .accessibilityHint(loc.t("check.number.hint"))
                Text(loc.t("check.number.hint"))
                    .font(.secondary)
                    .foregroundStyle(.white.opacity(0.88))
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button(action: submit) {
                Text(loc.t("check.number.submit"))
                    .font(.buttonLabel)
                    .foregroundStyle(Color(light: 0x112F4E, dark: 0x112F4E))
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .background(RoundedRectangle(cornerRadius: Radius.control).fill(.white))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(check.input.trimmingCharacters(in: .whitespaces).isEmpty || check.isChecking)
            .opacity(check.input.trimmingCharacters(in: .whitespaces).isEmpty ? 0.75 : 1)
        }
        .padding(Space.block)
        .background(RoundedRectangle(cornerRadius: Radius.pass).fill(Palette.navy))
    }

    private var scanButtons: some View {
        let photoLabel = loc.t("check.scanPhoto")
        return VStack(alignment: .leading, spacing: Space.tight) {
            SectionTitle(text: loc.t("check.or"))
            Button { showScanner = true } label: {
                IconLabel(text: loc.t("check.scan"), symbol: "qrcode.viewfinder")
            }
            .buttonStyle(PrimaryButtonStyle())
            PhotosPicker(selection: $photoItem, matching: .images, photoLibrary: .shared()) {
                IconLabel(text: photoLabel, symbol: "photo.on.rectangle")
            }
            .buttonStyle(SecondaryButtonStyle())
            .disabled(check.isReadingPhoto)
        }
    }

    /// The least scrolling that shows `id` whole, once it is laid out. At accessibility text sizes a
    /// notice can be taller than the screen: its top is shown then, so it is read from its title.
    private func reveal(_ id: String, _ proxy: ScrollViewProxy) {
        let anchor: UnitPoint? = typeSize.isAccessibilitySize ? .top : nil
        Task { @MainActor in
            withAnimation { proxy.scrollTo(id, anchor: anchor) }
        }
    }

    // MARK: - A holder letter scanned here

    /// "This is a holder's letter, not a certificate", with the choice to go to activation (where the
    /// phone asks again before anything is sent) or to leave the letter alone.
    private var letterFound: some View {
        VStack(alignment: .leading, spacing: Space.tight) {
            Notice(tone: .caution, symbol: "envelope.badge", title: loc.t("check.letter.title"), message: loc.t("check.letter.body"))
            Button {
                guard let text = scannedLetter else { return }
                scannedLetter = nil
                router.letterToActivate = text
                router.tab = .myLicence
            } label: {
                IconLabel(text: loc.t("check.letter.activate"), symbol: "envelope.open")
            }
            .buttonStyle(SecondaryButtonStyle())
            Button(loc.t("check.letter.dismiss")) { scannedLetter = nil }
                .buttonStyle(SecondaryButtonStyle())
        }
        .onAppear { AccessibilityNotification.Announcement(loc.t("check.letter.title")).post() }
    }

    // MARK: - Status under the form

    @ViewBuilder
    private var status: some View {
        if check.isReadingPhoto {
            WorkingLine(text: loc.t("check.photo.reading"))
        }
        switch check.phase {
        case .checking:
            CheckingView()
        case .failed(let failure):
            failureNotice(failure)
        case .idle, .result:
            EmptyView()
        }
    }

    @ViewBuilder
    private func failureNotice(_ failure: CheckModel.Failure) -> some View {
        switch failure {
        case .unrecognised:
            Notice(tone: .caution, symbol: "exclamationmark.triangle.fill", title: loc.t("check.error.unrecognisedTitle"), message: loc.t("check.error.unrecognisedBody"))
        case .numberNotFound(let number):
            let chamber = Issuer.issuer(ofNumber: number).map { loc.issuer($0) } ?? ""
            Notice(tone: .neutral, symbol: Verdict.notFound.symbol, title: loc.t("check.error.notFoundTitle", ["number": number]), message: loc.t("check.error.notFoundBody", ["chamber": chamber]))
        case .lookupFailed:
            Notice(tone: .neutral, symbol: "wifi.exclamationmark", title: loc.t("check.error.lookupTitle"), message: loc.t("check.error.lookupBody"))
        case .notConfigured:
            UnavailableNotice()
        case .noCodeInPhoto:
            Notice(tone: .caution, symbol: "qrcode", title: loc.t("check.photo.noCodeTitle"), message: loc.t("check.photo.noCode"))
        }
    }

    /// What a failure notice says, for VoiceOver.
    private func failureText(_ failure: CheckModel.Failure) -> String {
        let (title, body): (String, String) = switch failure {
        case .unrecognised: (loc.t("check.error.unrecognisedTitle"), loc.t("check.error.unrecognisedBody"))
        case .numberNotFound(let number):
            (loc.t("check.error.notFoundTitle", ["number": number]),
             loc.t("check.error.notFoundBody", ["chamber": Issuer.issuer(ofNumber: number).map { loc.issuer($0) } ?? ""]))
        case .lookupFailed: (loc.t("check.error.lookupTitle"), loc.t("check.error.lookupBody"))
        case .notConfigured: (loc.t("unavailable.title"), loc.t("unavailable.body"))
        case .noCodeInPhoto: (loc.t("check.photo.noCodeTitle"), loc.t("check.photo.noCode"))
        }
        return "\(title). \(body)"
    }

    // MARK: - Actions

    private func submit() {
        fieldFocused = false
        Task { await route(check.input) }
    }

    /// A holder letter's code is said to be one, with an offer to go to activation (the key in it is
    /// never kept in the field, and nothing is activated from here); anything else is checked here.
    private func route(_ text: String) async {
        if HolderLetter.isLetter(text) {
            check.reset()
            scannedLetter = text
            return
        }
        scannedLetter = nil
        await check.check(text)
    }

    /// Reads a picked photo. A check or a reset started meanwhile wins: the photo's result is dropped.
    private func readPhoto(_ item: PhotosPickerItem) async {
        let token = check.beginReadingPhoto()
        defer { photoItem = nil }
        let data = try? await item.loadTransferable(type: Data.self)
        let text: String? = if let data { await QRReader.firstQRCode(in: data) } else { nil }
        guard check.finishReadingPhoto(token) else { return }
        guard let text else {
            check.photoHadNoCode()
            return
        }
        await route(text)
    }

}

/// "Checking the licence" with a spinner.
struct CheckingView: View {
    @Environment(Localizer.self) private var loc
    var body: some View {
        HStack(alignment: .top, spacing: Space.tight) {
            ProgressView().tint(Palette.brand)
            VStack(alignment: .leading, spacing: 2) {
                Text(loc.t("check.checking")).font(.bodyStrong).foregroundStyle(Palette.ink)
                Text(loc.t("check.checkingLead")).font(.secondary).foregroundStyle(Palette.ink2)
            }
        }
        .padding(Space.group)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Radius.control).fill(Palette.sunken))
        .accessibilityElement(children: .combine)
        .onAppear { AccessibilityNotification.Announcement(loc.t("check.checking")).post() }
    }
}

/// Release builds until Etherlink is configured: calm, no answer, no fallback.
struct UnavailableNotice: View {
    @Environment(Localizer.self) private var loc
    var body: some View {
        Notice(tone: .neutral, symbol: "clock", title: loc.t("unavailable.title"), message: loc.t("unavailable.body"))
    }
}
