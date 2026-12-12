import SwiftUI
import UIKit

/// The website's three typefaces, bundled (OFL): Source Sans 3 for everything, Merriweather 700 for
/// titles and the verdict word, Geist Mono for ids. The files are the unmodified variable fonts from
/// github.com/google/fonts; the weight is chosen with `.weight(_:)` on the wght axis.
/// Every size scales with Dynamic Type (`relativeTo:`).
enum Typeface {
    static let sans = "Source Sans 3"
    static let serif = "Merriweather"
    static let mono = "Geist Mono"
}

extension Font {
    /// The verdict word: 34 pt, Merriweather 700.
    static let displayXL = Font.custom(Typeface.serif, size: 32, relativeTo: .largeTitle).weight(.bold)
    /// Holder's name on a pass, page titles.
    static let display = Font.custom(Typeface.serif, size: 26, relativeTo: .title).weight(.bold)
    static let h1 = Font.custom(Typeface.serif, size: 24, relativeTo: .title).weight(.bold)
    static let h2 = Font.custom(Typeface.sans, size: 22, relativeTo: .title2).weight(.bold)
    static let h3 = Font.custom(Typeface.sans, size: 18, relativeTo: .headline).weight(.bold)
    static let bodyLarge = Font.custom(Typeface.sans, size: 19, relativeTo: .body)
    static let bodyText = Font.custom(Typeface.sans, size: 17, relativeTo: .body)
    static let bodyStrong = Font.custom(Typeface.sans, size: 17, relativeTo: .body).weight(.semibold)
    static let buttonLabel = Font.custom(Typeface.sans, size: 17, relativeTo: .body).weight(.bold)
    static let secondary = Font.custom(Typeface.sans, size: 15, relativeTo: .subheadline)
    static let secondaryStrong = Font.custom(Typeface.sans, size: 15, relativeTo: .subheadline).weight(.semibold)
    static let caption = Font.custom(Typeface.sans, size: 14, relativeTo: .footnote)
    static let stripLabel = Font.custom(Typeface.sans, size: 14, relativeTo: .footnote).weight(.bold)
    static let monoValue = Font.custom(Typeface.mono, size: 14, relativeTo: .footnote)
    static let monoLarge = Font.custom(Typeface.mono, size: 17, relativeTo: .body).weight(.medium)
}

/// UIKit fonts for the navigation bar and tab bar, built on the same variable fonts with an explicit
/// weight and scaled for Dynamic Type.
enum UIKitFonts {
    static func font(_ family: String, size: CGFloat, weight: CGFloat, style: UIFont.TextStyle) -> UIFont {
        let wght: UInt32 = 0x7767_6874 // 'wght'
        let base = UIFontDescriptor(fontAttributes: [.family: family])
            .addingAttributes([kCTFontVariationAttribute as UIFontDescriptor.AttributeName: [wght: weight]])
        let font = UIFont(descriptor: base, size: size)
        return UIFontMetrics(forTextStyle: style).scaledFont(for: font)
    }

    @MainActor
    static func applyAppearance() {
        let nav = UINavigationBarAppearance()
        nav.configureWithDefaultBackground()
        nav.largeTitleTextAttributes = [.font: font(Typeface.serif, size: 28, weight: 700, style: .largeTitle)]
        nav.titleTextAttributes = [.font: font(Typeface.sans, size: 17, weight: 700, style: .headline)]
        let button = UIBarButtonItemAppearance()
        button.normal.titleTextAttributes = [.font: font(Typeface.sans, size: 17, weight: 600, style: .body)]
        nav.buttonAppearance = button
        UINavigationBar.appearance().standardAppearance = nav
        UINavigationBar.appearance().compactAppearance = nav
        UINavigationBar.appearance().scrollEdgeAppearance = nav
    }
}
