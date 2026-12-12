import SwiftUI
import LicencaKit

/// The licence kept on this phone: "My licence" once the Chamber's holder letter bound it to this
/// phone's key, otherwise a saved licence (the app cannot know whose it is). The last verified copy,
/// re-checked by the refresh policy. Only `DisplayState.isValid` may present it as valid; stale copies are greyed.
struct MyLicenceView: View {
    @Environment(Localizer.self) private var loc
    @Environment(HolderStore.self) private var holder
    @Environment(Router.self) private var router
    @Environment(\.dynamicTypeSize) private var typeSize

    @State private var showQR = false
    @State private var confirmRemove = false
    @State private var showLetter = false
    /// A letter waiting for the holder's confirmation; nothing is sent before it.
    @State private var letterToConfirm: String?
    /// A letter read in the letter sheet, held until the sheet has fully gone (see `receive`).
    @State private var letterFromSheet: String?
    /// True while this tab is on screen; a letter handed over from the Check tab waits for it.
    @State private var isShown = false
    @State private var confirmCancelPending = false
    /// Announcements asked for while this tab was not on screen, said when it next appears.
    @State private var unannounced: [String] = []
    /// The pending handover already announced (once per handover, not on every return to the tab).
    @State private var announcedPending: PendingHandover?
    @State private var appeared = false

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: Space.block) {
                    Text(loc.t(holder.isBound ? "my.titleBound" : "my.title"))
                        .font(.h1)
                        .foregroundStyle(Palette.ink)
                        .accessibilityAddTraits(.isHeader)
                    if holder.storageError {
                        Notice(tone: .caution, symbol: "externaldrive.badge.exclamationmark", title: loc.t("my.storage.title"), message: loc.t("my.storage.body"))
                            .id(Anchor.storage)
                    }
                    if let key = holder.letterNotice {
                        Notice(tone: .caution, symbol: "exclamationmark.triangle.fill", title: loc.t(key))
                            .closesOnTap(hint: loc.t("action.close")) { holder.dismissLetterNotice() }
                            .id(Anchor.letterNotice)
                    }
                    if !holder.isAvailable {
                        UnavailableNotice()
                    } else {
                        if let pending = holder.pending { pendingNotice(pending).id(Anchor.pending) }
                        if holder.activation != .idle { activationNotice.id(Anchor.activation) }
                        if let stored = holder.stored, let state = holder.displayState {
                            content(stored, state: state)
                        } else if holder.activation != .working {
                            empty
                        }
                    }
                }
                .padding(.horizontal, Space.gutter)
                .padding(.vertical, Space.group)
            }
            .statusBarBackground()
            .background(Palette.page)
            .refreshable {
                holder.clearActivationResult()
                // In a task of its own: SwiftUI cancels the gesture's task when the view updates
                // during the refresh (the check itself updates it), and the cancelled request was
                // then shown as "the register could not be reached" (seen 2026-11-29).
                if holder.stored != nil { await Task { await holder.refresh() }.value }
            }
            // Every answer appears near the top, while the button that asked for it ("Add with a
            // letter", "Check now") may be at the bottom: the answer is brought into view and said.
            .onChange(of: holder.activation) { _, now in
                switch now {
                case .idle: return
                case .working: announce(loc.t("letter.working"))
                case .done: announce(loc.t("letter.done"))
                case .failed(let key, let reason): announce("\(loc.t("letter.error.title")). \(failureMessage(key, reason))")
                }
                reveal(Anchor.activation, proxy)
            }
            .onChange(of: holder.pending) { _, now in
                guard now != nil else { return }
                announcePending()
                reveal(Anchor.pending, proxy)
            }
            .onChange(of: holder.letterNotice) { _, now in
                guard let now else { return }
                announce(loc.t(now))
                reveal(Anchor.letterNotice, proxy)
            }
            .onChange(of: holder.lastFailure) { _, now in
                guard let now else { return }
                announce([loc.t("my.failed.title"), loc.reason(now.reason)].filter { !$0.isEmpty }.joined(separator: ". "))
                reveal(Anchor.failure, proxy)
            }
            .onChange(of: holder.changedTo) { _, now in
                guard let now else { return }
                announce("\(loc.t("my.changed.title")). \(loc.t("my.changed.body", ["verdict": loc.verdict(now)]))")
                reveal(Anchor.changed, proxy)
            }
            .onChange(of: holder.keyReplaced) { _, now in
                guard now else { return }
                announce("\(loc.t("my.keyReplaced.title")) \(loc.t("my.keyReplaced.body"))")
                reveal(Anchor.keyReplaced, proxy)
            }
            .onChange(of: holder.storageError) { _, now in
                guard now else { return }
                announce(loc.t("my.storage.title"))
                reveal(Anchor.storage, proxy)
            }
            .onChange(of: holder.pendingCheckedAt) { _, now in
                guard let now else { return }
                announce(loc.t("pending.stillWaiting", ["dateTime": loc.dateTime(now)]))
            }
            .onChange(of: holder.pendingKeyUnreadable) { _, now in
                guard now else { return }
                announce(loc.t("pending.keyUnreadable"))
            }
        }
        .onAppear {
            isShown = true
            holder.tick()
            if !appeared {
                appeared = true
                // Found at launch, before this view existed.
                if holder.storageError { announce(loc.t("my.storage.title")) }
            }
            if holder.pending != nil { announcePending() }
            if !unannounced.isEmpty {
                AccessibilityNotification.Announcement(unannounced.joined(separator: " ")).post()
                unannounced = []
            }
            takeLetter()
            #if DEBUG
            if DebugLaunch.flag("LicencaShowQR"), holder.stored != nil { showQR = true }
            #endif
        }
        .onDisappear {
            isShown = false
            holder.clearActivationResult()
        }
        .onChange(of: router.letterToActivate) { _, _ in takeLetter() }
        // A letter left over from a sheet that went without handing it over must not be confirmed
        // the next time the sheet closes.
        .onChange(of: showLetter) { _, shown in if shown { letterFromSheet = nil } }
        // The letter is confirmed only once the sheet has gone: an alert asked for while the sheet is
        // still dismissing is dropped by UIKit, and the letter was then lost without a word.
        .sheet(isPresented: $showLetter, onDismiss: {
            guard let text = letterFromSheet else { takeLetter(); return }
            letterFromSheet = nil
            receive(text)
        }) {
            LetterSheet { text in letterFromSheet = text }
                .environment(loc)
        }
        // Alerts, not confirmation dialogs: iOS shows a dialog as a popover that hides its cancel
        // button, and these choices need a visible cancel. Each is asked for only by its own button
        // (or, for the letter, when no other alert or sheet is up), so one shows at a time.
        .alert(loc.t("letter.confirm.title"), isPresented: Binding(get: { letterToConfirm != nil }, set: { if !$0 { letterToConfirm = nil } }), presenting: letterToConfirm) { text in
            Button(loc.t("letter.confirm.activate"), role: replaces(text) ? .destructive : nil) {
                letterToConfirm = nil
                Task { await holder.activate(letter: text) }
            }
            Button(loc.t("letter.confirm.cancel"), role: .cancel) { letterToConfirm = nil }
        } message: { text in
            Text(confirmationText(text))
        }
        .alert(loc.t("pending.cancelTitle"), isPresented: $confirmCancelPending) {
            Button(loc.t("pending.cancel"), role: .destructive) { holder.cancelPending() }
            Button(loc.t("pending.keep"), role: .cancel) {}
        } message: {
            Text(loc.t("pending.cancelBody"))
        }
        .fullScreenCover(isPresented: $showQR, onDismiss: { takeLetter() }) {
            if let stored = holder.stored, let link = holder.verificationLink {
                let holder = self.holder
                QRFullScreen(link: link, name: stored.licence.holderName, number: stored.licence.licenceNumber,
                             presentation: holder.isBound ? { date in holder.presentationLink(at: date) } : nil)
                    .environment(loc)
            }
        }
        .alert(loc.t("my.removeTitle"), isPresented: $confirmRemove) {
            Button(loc.t("my.remove"), role: .destructive) { holder.remove() }
            Button(loc.t("action.cancel"), role: .cancel) {}
        } message: {
            Text(loc.t("my.removeBody"))
        }
    }

    /// Scroll targets for the answers shown near the top.
    private enum Anchor: Hashable {
        case storage, letterNotice, pending, activation, changed, keyReplaced, failure
    }

    /// Brings an answer into view (the least scrolling that shows it whole), only while this tab is shown.
    private func reveal(_ anchor: Anchor, _ proxy: ScrollViewProxy) {
        guard isShown else { return }
        // At accessibility text sizes a notice can be taller than the screen: its top is shown then.
        let edge: UnitPoint? = typeSize.isAccessibilitySize ? .top : nil
        // On the next turn of the run loop, once the notice is laid out.
        Task { @MainActor in
            withAnimation { proxy.scrollTo(anchor, anchor: edge) }
        }
    }

    /// Says `text` to VoiceOver once: now when this tab is on screen, else when it next appears.
    private func announce(_ text: String) {
        guard !text.isEmpty else { return }
        if isShown {
            AccessibilityNotification.Announcement(text).post()
        } else {
            unannounced.append(text)
        }
    }

    /// The pending notice is said once per pending handover, not on every return to the tab.
    private func announcePending() {
        guard let pending = holder.pending, pending != announcedPending else { return }
        announcedPending = pending
        announce(loc.t("pending.title"))
    }

    private func failureMessage(_ key: String, _ reason: String?) -> String {
        [loc.t(key), reason.flatMap { VerdictReason(rawValue: $0) }.map { loc.reason($0) } ?? ""].filter { !$0.isEmpty }.joined(separator: " ")
    }

    // MARK: - Empty

    private var empty: some View {
        VStack(alignment: .leading, spacing: Space.group) {
            Image(systemName: "person.text.rectangle")
                .font(.system(size: 44, weight: .regular))
                .foregroundStyle(Palette.accentInk)
                .accessibilityHidden(true)
            DottedRule()
            Text(loc.t("my.empty.title"))
                .font(.h3)
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            Text(loc.t("my.empty.body"))
                .font(.bodyText)
                .foregroundStyle(Palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
            Button { showLetter = true } label: {
                IconLabel(text: loc.t("my.addLetter"), symbol: "envelope.badge")
            }
            .buttonStyle(PrimaryButtonStyle())
        }
        .padding(Space.block)
        .civicCard()
    }

    // MARK: - The licence

    @ViewBuilder
    private func content(_ stored: StoredLicence, state: RefreshPolicy.DisplayState) -> some View {
        let look = HolderLook(state)
        if let changed = holder.changedTo {
            Notice(tone: changed.tone, symbol: "bell.badge.fill", title: loc.t("my.changed.title"), message: loc.t("my.changed.body", ["verdict": loc.verdict(changed)]))
                .closesOnTap(hint: loc.t("action.close")) { holder.dismissChange() }
                .id(Anchor.changed)
        }
        if holder.keyReplaced {
            Notice(tone: .caution, symbol: "key.slash", title: loc.t("my.keyReplaced.title"), message: loc.t("my.keyReplaced.body"))
                .closesOnTap(hint: loc.t("action.close")) { holder.dismissKeyReplaced() }
                .id(Anchor.keyReplaced)
        }
        if let failure = holder.lastFailure {
            Notice(tone: .neutral, symbol: "exclamationmark.arrow.circlepath", title: loc.t("my.failed.title"),
                   message: [loc.reason(failure.reason), loc.t("my.failed.body", ["dateTime": loc.dateTime(stored.lastChecked)])].filter { !$0.isEmpty }.joined(separator: " "))
                .id(Anchor.failure)
        }
        card(stored, state: state, look: look)
        Text(loc.t(holder.isBound ? "my.identityBound" : "my.identity"))
            .font(.secondary)
            .foregroundStyle(Palette.ink2)
            .fixedSize(horizontal: false, vertical: true)
        actions(stored, state: state)
    }

    private func card(_ stored: StoredLicence, state: RefreshPolicy.DisplayState, look: HolderLook) -> some View {
        let licence = stored.licence
        let headline = look.verdict.map { loc.verdict($0) } ?? loc.t("my.stale.title")
        let detail: String = switch state {
        case .notCheckedRecently: loc.t("my.stale.body")
        case .verified(.withdrawn): loc.t("my.withdrawn.body")
        case .verified(let v): loc.verdictDetail(v, licence: licence)
        case .expired: loc.verdictDetail(.expired, licence: licence)
        }
        let strip: (text: String, symbol: String, fill: Color)? = switch state {
        case .verified(let v): v == .withdrawn ? nil : loc.strip(for: v, licence: licence)
        case .expired: loc.strip(for: .expired, licence: licence)
        case .notCheckedRecently: (loc.t("my.stale.title"), look.symbol, Tone.neutral.solid)
        }
        return VStack(alignment: .leading, spacing: 0) {
            if let strip {
                PassStrip(text: strip.text, symbol: strip.symbol, fill: strip.fill)
            }
            VStack(alignment: .leading, spacing: Space.tight) {
                VerdictHeadline(word: headline, symbol: look.symbol, tone: look.tone)
                Text(detail)
                    .font(.bodyLarge)
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: Space.pair) {
                    if holder.isChecking {
                        ProgressView().controlSize(.small)
                        Text(loc.t("my.checking"))
                    } else {
                        Text(loc.t("my.lastChecked", ["dateTime": loc.dateTime(stored.lastChecked)]))
                    }
                }
                .font(.caption)
                .foregroundStyle(Palette.ink3)
            }
            .padding(Space.group)
            .accessibilityElement(children: .combine)
            VStack(alignment: .leading, spacing: Space.group) {
                DottedRule()
                LicenceFields(licence: licence)
                    .opacity(look.muted ? 0.55 : 1)
                    .saturation(look.muted ? 0 : 1)
            }
            .padding([.horizontal, .bottom], Space.group)
        }
        .civicCard(border: state.isValid ? Palette.accent : look.tone.border, radius: Radius.pass)
    }

    private func actions(_ stored: StoredLicence, state: RefreshPolicy.DisplayState) -> some View {
        VStack(spacing: Space.tight) {
            Button { showQR = true } label: {
                IconLabel(text: loc.t("my.showQR"), symbol: "qrcode")
            }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(holder.verificationLink == nil)
            Button {
                Task { await holder.refresh() }
            } label: {
                IconLabel(text: loc.t("my.checkNow"), symbol: "arrow.clockwise")
            }
            .buttonStyle(SecondaryButtonStyle())
            .disabled(holder.isChecking)
            if !holder.isBound {
                Button { showLetter = true } label: {
                    IconLabel(text: loc.t("my.addLetter"), symbol: "envelope.badge")
                }
                .buttonStyle(SecondaryButtonStyle())
            }
            Button(loc.t("my.remove")) { confirmRemove = true }
                .buttonStyle(DangerTextButtonStyle())
            #if DEBUG
            if let kind = holder.keyKind {
                Text(verbatim: "Debug: phone key in \(kind.rawValue)")
                    .font(.caption)
                    .foregroundStyle(Palette.ink3)
            }
            #endif
        }
    }

    // MARK: - The letter

    /// A letter's code handed over from the Check tab. Taken only while this tab is on screen (its
    /// `onAppear` takes it after the tab switch), so the confirmation is not asked for from a tab
    /// that is not shown yet, nor while a sheet of this view is up or the alert is already showing.
    private func takeLetter() {
        guard isShown, !showLetter, !showQR, letterToConfirm == nil, !confirmRemove, !confirmCancelPending,
              let text = router.letterToActivate else { return }
        router.letterToActivate = nil
        receive(text)
    }

    /// Never activates at once: every letter is confirmed first on this phone (a verifier who scans a
    /// holder's letter by mistake must not bind the licence to their own phone and use the letter up).
    /// Called only when nothing is being presented or dismissed on this view (the letter sheet hands
    /// its letter over in `onDismiss`), so the confirmation alert is not dropped.
    private func receive(_ text: String) {
        guard HolderLetter.isLetter(text) else {
            Task { await holder.activate(letter: text) } // says "not a letter"; sends nothing
            return
        }
        letterToConfirm = text
    }

    /// True when the letter's licence would replace a different licence kept on this phone.
    private func replaces(_ text: String) -> Bool {
        guard let stored = holder.stored, let letter = HolderLetter.parse(text) else { return false }
        return !HolderStore.sameLicence(letter.licenceId, stored.tarId)
    }

    private func confirmationText(_ text: String) -> String {
        var parts = [loc.t("letter.confirm.body", ["licence": holder.letterLabel(text) ?? ""])]
        if replaces(text) { parts.append(loc.t("letter.replaceBody", ["number": holder.stored?.licence.licenceNumber ?? ""])) }
        return parts.joined(separator: "\n\n")
    }

    /// A handover that was sent but not confirmed: this phone finishes it when it can reach the register.
    private func pendingNotice(_ pending: PendingHandover) -> some View {
        VStack(alignment: .leading, spacing: Space.tight) {
            Notice(tone: .caution, symbol: "hourglass", title: loc.t("pending.title"),
                   message: loc.t("pending.body", ["licence": holder.stored.flatMap { HolderStore.sameLicence($0.tarId, pending.tarId) ? $0.licence.licenceNumber : nil } ?? HolderStore.shortId(pending.tarId)]))
            // The answer to "Try again", next to the button that asked for it.
            if holder.pendingKeyUnreadable {
                Notice(tone: .caution, symbol: "key.slash", title: loc.t("pending.keyUnreadable"))
            } else if let checked = holder.pendingCheckedAt, !holder.isResuming {
                Text(loc.t("pending.stillWaiting", ["dateTime": loc.dateTime(checked)]))
                    .font(.secondary)
                    .foregroundStyle(Palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            VStack(spacing: Space.pair) {
                Button {
                    Task { await holder.resumePending() }
                } label: {
                    if holder.isResuming {
                        HStack(spacing: Space.pair) {
                            ProgressView().controlSize(.small)
                            Text(loc.t("my.checking"))
                        }
                    } else {
                        IconLabel(text: loc.t("action.retry"), symbol: "arrow.clockwise")
                    }
                }
                .buttonStyle(SecondaryButtonStyle())
                .disabled(holder.isResuming)
                Button(loc.t("pending.cancel")) { confirmCancelPending = true }
                    .buttonStyle(DangerTextButtonStyle())
                    .disabled(holder.isResuming)
            }
        }
    }

    @ViewBuilder
    private var activationNotice: some View {
        switch holder.activation {
        case .idle:
            EmptyView()
        case .working:
            HStack(alignment: .top, spacing: Space.tight) {
                ProgressView().tint(Palette.brand)
                VStack(alignment: .leading, spacing: 2) {
                    Text(loc.t("letter.working")).font(.bodyStrong).foregroundStyle(Palette.ink)
                    Text(loc.t("letter.workingLead")).font(.secondary).foregroundStyle(Palette.ink2)
                }
            }
            .padding(Space.group)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Radius.control).fill(Palette.sunken))
            .accessibilityElement(children: .combine)
        case .done:
            Notice(tone: .valid, symbol: "checkmark.seal.fill", title: loc.t("letter.done"))
                .closesOnTap(hint: loc.t("action.close")) { holder.dismissActivation() }
        case .failed(let key, let reason):
            Notice(tone: .caution, symbol: "exclamationmark.triangle.fill", title: loc.t("letter.error.title"),
                   message: failureMessage(key, reason))
                .closesOnTap(hint: loc.t("action.close")) { holder.dismissActivation() }
        }
    }
}
