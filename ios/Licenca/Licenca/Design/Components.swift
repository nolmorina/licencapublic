import SwiftUI
import UIKit

// MARK: - Buttons (Civic: navy primary, outlined secondary, 4px radius, bold labels)

struct PrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.buttonLabel)
            .foregroundStyle(.white)
            .multilineTextAlignment(.center)
            .padding(.horizontal, Space.group)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(RoundedRectangle(cornerRadius: Radius.control).fill(configuration.isPressed ? Palette.brand : Palette.navy))
            .opacity(isEnabled ? 1 : 0.5)
            .contentShape(Rectangle())
    }
}

struct SecondaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.buttonLabel)
            .foregroundStyle(Palette.brand)
            .multilineTextAlignment(.center)
            .padding(.horizontal, Space.group)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(RoundedRectangle(cornerRadius: Radius.control).fill(configuration.isPressed ? Palette.band : Palette.surface))
            .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Palette.brand, lineWidth: 2))
            .opacity(isEnabled ? 1 : 0.5)
            .contentShape(Rectangle())
    }
}

/// Destructive action shown as an outline in the danger tone (the confirmation is a dialog).
struct DangerTextButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.buttonLabel)
            .foregroundStyle(Tone.danger.ink)
            .padding(.horizontal, Space.group)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(RoundedRectangle(cornerRadius: Radius.control).fill(configuration.isPressed ? Tone.danger.surface : Color.clear))
            .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Tone.danger.border, lineWidth: 2))
            .contentShape(Rectangle())
    }
}

// MARK: - Card

extension View {
    /// The usa.gov card: surface, 2px border (teal, or a status tone on a pass), card shadow.
    func civicCard(border: Color = Palette.accent, radius: CGFloat = Radius.control) -> some View {
        background(RoundedRectangle(cornerRadius: radius).fill(Palette.surface))
            .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(border, lineWidth: 2))
            .clipShape(RoundedRectangle(cornerRadius: radius))
            .shadow(color: .black.opacity(0.18), radius: 4, x: 1, y: 1)
    }

    /// For a full-screen `ScrollView` with no navigation bar: puts the system bar material behind
    /// the status bar, so content scrolled up does not show through under the clock. A zero-height
    /// inset at the top edge whose background extends into the top safe area; it moves no content.
    func statusBarBackground() -> some View {
        safeAreaInset(edge: .top, spacing: 0) {
            Color.clear
                .frame(height: 0)
                .background(.bar, ignoresSafeAreaEdges: .top)
                .accessibilityHidden(true)
        }
    }
}

/// The dotted teal rule under a card's heading.
struct DottedRule: View {
    var body: some View {
        Line()
            .stroke(Palette.accent, style: StrokeStyle(lineWidth: 2, dash: [2, 4]))
            .frame(height: 2)
            .accessibilityHidden(true)
    }

    private struct Line: Shape {
        func path(in rect: CGRect) -> Path {
            var p = Path()
            p.move(to: CGPoint(x: 0, y: rect.midY))
            p.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
            return p
        }
    }
}

/// colorado.gov section title: the heading, then a thin rule to the edge.
struct SectionTitle: View {
    let text: String
    var body: some View {
        HStack(alignment: .center, spacing: Space.tight) {
            Text(text).font(.h2).foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(1)
                .accessibilityAddTraits(.isHeader)
            Rectangle().fill(Palette.lineStrong).frame(minWidth: 24, maxHeight: 1).accessibilityHidden(true)
        }
    }
}

// MARK: - Notice (notification banner, as on the web since 2026-11-26)

/// A notification: a solid strip in the tone holding the symbol and the title, the message below
/// on the card colour, the whole framed by a 2pt line in the same colour. Caution is the warning
/// yellow with dark text, information the brand blue, both the same in light and dark mode so the
/// strip reads as a notification on either background.
struct Notice: View {
    let tone: Tone
    let symbol: String
    let title: String
    var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: Space.tight) {
                Image(systemName: symbol)
                    .font(.system(size: 18, weight: .semibold))
                    .accessibilityHidden(true)
                Text(title)
                    .font(.bodyStrong)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .foregroundStyle(stripInk)
            .padding(.horizontal, Space.group)
            .padding(.vertical, Space.tight)
            .background(stripFill)
            if let message, !message.isEmpty {
                Text(message)
                    .font(.secondary)
                    .foregroundStyle(Palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Space.group)
            }
        }
        .background(Palette.surface)
        .clipShape(RoundedRectangle(cornerRadius: Radius.control))
        .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(stripFill, lineWidth: 2))
        .accessibilityElement(children: .combine)
    }

    private var stripFill: Color {
        switch tone {
        case .valid: Color(light: 0x146F3D, dark: 0x146F3D)
        case .caution: Color(light: 0xFFBE2E, dark: 0xFFBE2E)
        case .danger: Color(light: 0xB50909, dark: 0xB50909)
        case .neutral: Color(light: 0x1A4480, dark: 0x1A4480)
        }
    }

    private var stripInk: Color {
        tone == .caution ? Color(light: 0x1B1B1B, dark: 0x1B1B1B) : .white
    }
}

extension View {
    /// A notice that closes when tapped: a button to VoiceOver, whose default action (double tap)
    /// closes it too, with the hint naming what it does.
    func closesOnTap(hint: String, perform action: @escaping () -> Void) -> some View {
        onTapGesture(perform: action)
            .accessibilityAddTraits(.isButton)
            .accessibilityHint(hint)
            .accessibilityAction(.default) { action() }
    }
}

/// A line with a small spinner, for work that takes a moment (reading a photo).
struct WorkingLine: View {
    let text: String
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.pair) {
            ProgressView().controlSize(.small)
            Text(text)
                .font(.secondary)
                .foregroundStyle(Palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Label / value

struct DetailRow<Value: View>: View {
    let label: String
    @ViewBuilder var value: Value

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption).foregroundStyle(Palette.ink3)
            value.foregroundStyle(Palette.ink)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

extension DetailRow where Value == Text {
    init(_ label: String, text: String) {
        self.label = label
        self.value = Text(text).font(.bodyText)
    }
}

/// An id, hash or address: monospace, selectable, copyable, never translated.
struct MonoValue: View {
    @Environment(Localizer.self) private var loc
    let value: String
    var what: String
    @State private var copied = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.pair) {
            Text(verbatim: value)
                .font(.monoValue)
                .foregroundStyle(Palette.ink)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                UIPasteboard.general.string = value
                copied = true
                AccessibilityNotification.Announcement(loc.t("action.copied")).post()
                Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 15, weight: .medium))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .foregroundStyle(Palette.brand)
            .accessibilityLabel(loc.t("action.copyValue", ["what": what]))
            .padding(.vertical, -12)
        }
    }
}

/// A primary or secondary label with a leading icon.
struct IconLabel: View {
    let text: String
    let symbol: String
    var body: some View {
        HStack(spacing: Space.pair) {
            Image(systemName: symbol).font(.system(size: 17, weight: .semibold)).accessibilityHidden(true)
            Text(text)
        }
    }
}
