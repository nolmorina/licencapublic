// swift-tools-version: 6.0
// LicencaKit: the verification core of the Licenca iOS app.
// Foundation and CryptoKit only; no third-party packages.
import PackageDescription

let package = Package(
    name: "LicencaKit",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [
        .library(name: "LicencaKit", targets: ["LicencaKit"]),
    ],
    targets: [
        .target(
            name: "LicencaKit",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "LicencaKitTests",
            dependencies: ["LicencaKit"],
            resources: [.copy("Fixtures")],
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
    ]
)
