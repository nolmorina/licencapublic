import SwiftUI
import PhotosUI
import LicencaKit

/// "Add with a letter": read the code on the Chamber's holder letter by camera, from a photo, or
/// pasted. The text goes to `onLetter` (whose owner asks for the confirmation, once this sheet has
/// gone, before anything is sent) and is not kept here (the field is cleared).
struct LetterSheet: View {
    @Environment(Localizer.self) private var loc
    @Environment(\.dismiss) private var dismiss
    let onLetter: (String) -> Void

    @State private var showScanner = false
    /// A code read by the camera, submitted once the scanner sheet has gone (dismissing this sheet
    /// while the scanner on top of it is still closing could be dropped).
    @State private var scannedCode: String?
    @State private var photoItem: PhotosPickerItem?
    /// A picked photo is being read (an iCloud photo can take seconds).
    @State private var readingPhoto = false
    @State private var pasted = ""
    /// Changed to make the field anew when it is cleared, so what it shows is what `pasted` holds
    /// (clearing the text while input is still arriving left text in the field and "Add" disabled).
    @State private var fieldID = UUID()
    @State private var problem: String?
    @FocusState private var fieldFocused: Bool

    private var canAdd: Bool { !pasted.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !readingPhoto }

    var body: some View {
        // Read here, not inside PhotosPicker's label closure (which is not main-actor isolated).
        let photoLabel = loc.t("check.scanPhoto")
        return NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.block) {
                    Text(loc.t("letter.lead"))
                        .font(.bodyText)
                        .foregroundStyle(Palette.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                    if let problem {
                        Notice(tone: .caution, symbol: "exclamationmark.triangle.fill", title: problem)
                    }
                    Button { showScanner = true } label: {
                        IconLabel(text: loc.t("letter.scan"), symbol: "qrcode.viewfinder")
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(readingPhoto)
                    PhotosPicker(selection: $photoItem, matching: .images, photoLibrary: .shared()) {
                        IconLabel(text: photoLabel, symbol: "photo.on.rectangle")
                    }
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(readingPhoto)
                    if readingPhoto {
                        WorkingLine(text: loc.t("check.photo.reading"))
                    }
                    VStack(alignment: .leading, spacing: Space.label) {
                        Text(loc.t("letter.paste.label"))
                            .font(.secondaryStrong)
                            .foregroundStyle(Palette.ink)
                        TextField("", text: $pasted, axis: .vertical)
                            .font(.monoValue)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .privacySensitive()
                            .lineLimit(3...5)
                            .submitLabel(.done)
                            // Return ends editing in this field; it also adds the code.
                            .onSubmit { if canAdd { submit(pasted) } }
                            .focused($fieldFocused)
                            .id(fieldID)
                            .frame(maxWidth: .infinity, minHeight: 72, alignment: .topLeading)
                            .padding(Space.tight)
                            .contentShape(Rectangle())
                            .onTapGesture { fieldFocused = true }
                            .background(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(fieldFocused ? Palette.focus : Palette.lineStrong, lineWidth: fieldFocused ? 2 : 1))
                            .accessibilityLabel(loc.t("letter.paste.label"))
                            // A code is one line: Return adds it (a multi-line field would add a line).
                            .onChange(of: pasted) { _, text in
                                guard text.contains(where: \.isNewline) else { return }
                                let joined = text.filter { !$0.isNewline }
                                if text.last?.isNewline == true, !joined.trimmingCharacters(in: .whitespaces).isEmpty {
                                    submit(joined)
                                } else {
                                    pasted = joined
                                }
                            }
                        Button(loc.t("letter.paste.submit")) { submit(pasted) }
                            .buttonStyle(SecondaryButtonStyle())
                            .disabled(!canAdd)
                    }
                    Text(loc.t("letter.privacy"))
                        .font(.secondary)
                        .foregroundStyle(Palette.ink3)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(Space.gutter)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Palette.page)
            .navigationTitle(loc.t("letter.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(loc.t("action.close")) { dismiss() }
                }
                // "Add" stays in reach above the keyboard, which covers the button under the field.
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button(loc.t("letter.paste.submit")) { submit(pasted) }
                        .disabled(!canAdd)
                }
            }
        }
        .sheet(isPresented: $showScanner, onDismiss: {
            guard let code = scannedCode else { return }
            scannedCode = nil
            submit(code)
        }) {
            ScannerSheet(purpose: .letter) { code in
                scannedCode = code
                showScanner = false
            }
            .environment(loc)
        }
        // Tied to this sheet: when it goes, the work is cancelled and a photo read after that is
        // dropped (it must not reach the owner, which would ask to confirm it the next time).
        .task(id: photoItem) {
            guard let item = photoItem else { return }
            readingPhoto = true
            problem = nil
            let data = try? await item.loadTransferable(type: Data.self)
            let text: String? = if let data { await QRReader.firstQRCode(in: data) } else { nil }
            guard !Task.isCancelled else { return }
            readingPhoto = false
            photoItem = nil
            guard let text else {
                problem = loc.t("check.photo.noCode")
                return
            }
            submit(text)
        }
        .onChange(of: problem) { _, now in
            if let now { AccessibilityNotification.Announcement(now).post() }
        }
    }

    private func submit(_ text: String) {
        // Focus goes first and the field is made anew, so no input still arriving refills it.
        fieldFocused = false
        pasted = ""
        fieldID = UUID()
        guard HolderLetter.isLetter(text) else {
            problem = loc.t("letter.error.notALetter")
            return
        }
        problem = nil
        onLetter(text)
        dismiss()
    }
}
