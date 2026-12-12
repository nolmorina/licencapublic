import SwiftUI
import UIKit

/// The Civic palette, with dark-mode counterparts chosen for AA contrast.
enum Palette {
    static let page = Color(light: 0xFFFFFF, dark: 0x0E141B)
    static let surface = Color(light: 0xFFFFFF, dark: 0x16202B)
    static let sunken = Color(light: 0xF0F0F0, dark: 0x1C2733)
    static let ink = Color(light: 0x1B1B1B, dark: 0xF1F3F5)
    static let ink2 = Color(light: 0x3D4551, dark: 0xC9CFD6)
    static let ink3 = Color(light: 0x5C6470, dark: 0xA3ACB6)
    static let line = Color(light: 0xDFE1E2, dark: 0x33404D)
    static let lineStrong = Color(light: 0xA9AEB1, dark: 0x5A6672)
    static let controlBorder = Color(light: 0x565C65, dark: 0x8D97A2)
    /// Navy: hero, primary buttons, identifier band. Stays navy in dark mode, lifted a little.
    static let navy = Color(light: 0x112F4E, dark: 0x173C63)
    static let brand = Color(light: 0x1A4480, dark: 0x8CB4EA)
    static let accent = Color(light: 0x0081A1, dark: 0x3DB3D1)
    static let accentInk = Color(light: 0x07648D, dark: 0x7CC7DC)
    static let band = Color(light: 0xE1F3F8, dark: 0x12303D)
    static let focus = Color(light: 0x2491FF, dark: 0x6CB4FF)
}

/// The four status tones of the website (src/lib/ui/verdict.ts).
enum Tone: Sendable, Hashable {
    case valid, caution, danger, neutral

    /// Solid fill with white text (strip, glyph disc). White on each is at least 4.5:1.
    var solid: Color {
        switch self {
        case .valid: Color(light: 0x146F3D, dark: 0x146F3D)
        case .caution: Color(light: 0x936F38, dark: 0x8A6531)
        case .danger: Color(light: 0xB50909, dark: 0xB50909)
        case .neutral: Color(light: 0x565C65, dark: 0x565C65)
        }
    }

    /// Tinted surface for notices.
    var surface: Color {
        switch self {
        case .valid: Color(light: 0xECF3EC, dark: 0x13281B)
        case .caution: Color(light: 0xFAF3D1, dark: 0x2E2510)
        case .danger: Color(light: 0xF4E3DB, dark: 0x351614)
        case .neutral: Color(light: 0xF0F0F0, dark: 0x232A32)
        }
    }

    /// The tone as text on the page or on its surface.
    var ink: Color {
        switch self {
        case .valid: Color(light: 0x19512E, dark: 0x7FD3A0)
        case .caution: Color(light: 0x5C410A, dark: 0xF0C878)
        case .danger: Color(light: 0x8B0A03, dark: 0xF39A92)
        case .neutral: Color(light: 0x3D4551, dark: 0xC9CFD6)
        }
    }

    /// Decorative border (2px card border in a tone).
    var border: Color {
        switch self {
        case .valid: Color(light: 0x146F3D, dark: 0x3E9E66)
        case .caution: Color(light: 0x936F38, dark: 0xC79A4E)
        case .danger: Color(light: 0xB50909, dark: 0xD8564F)
        case .neutral: Color(light: 0x71767A, dark: 0x7D8791)
        }
    }
}

extension Color {
    /// A colour that follows light and dark mode.
    init(light: UInt32, dark: UInt32) {
        self.init(uiColor: UIColor { traits in
            UIColor(hex: traits.userInterfaceStyle == .dark ? dark : light)
        })
    }
}

extension UIColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

/// Spacing scale of the website: 24 / 16 / 12 / 8 / 6.
enum Space {
    static let section: CGFloat = 32
    static let block: CGFloat = 24
    static let group: CGFloat = 16
    static let tight: CGFloat = 12
    static let pair: CGFloat = 8
    static let label: CGFloat = 6
    static let gutter: CGFloat = 16
}

/// Radii: 4 for everything, 12 for the hero and the pass.
enum Radius {
    static let control: CGFloat = 4
    static let pass: CGFloat = 12
}
