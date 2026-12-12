import SwiftUI

/// The identity (the register seal): the fixed rosette on a navy square,
/// the name drawn from Merriweather Bold (an outlined image, the same in every language), and the
/// descriptor as live text in the app's language. The artwork is in the asset catalog
/// (BrandEmblem, BrandWordmark); it is never coloured by status and never animated.
struct BrandMark: View {
    @Environment(Localizer.self) private var loc
    @Environment(\.dynamicTypeSize) private var typeSize
    var showsTagline = true

    var body: some View {
        HStack(alignment: .center, spacing: Space.tight) {
            Symbol()
                .frame(width: 44, height: 44)
            VStack(alignment: .leading, spacing: 2) {
                // The drawn name is 267.93 x 80.1; a fixed size, as a logo does not follow text size.
                Image("BrandWordmark")
                    .resizable()
                    .scaledToFit()
                    .frame(height: 26)
                if showsTagline && !typeSize.isAccessibilitySize {
                    Text(loc.t("brand.tagline"))
                        .font(.custom(Typeface.sans, size: 13, relativeTo: .caption))
                        .foregroundStyle(Palette.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Licenca. \(loc.t("brand.tagline"))")
    }

    /// The emblem alone: the small grade of the rosette (24 to 95 pt).
    struct Symbol: View {
        var body: some View {
            Image("BrandEmblem")
                .resizable()
                .scaledToFit()
                .accessibilityHidden(true)
        }
    }
}
