// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "M73BlePlugin",
    platforms: [.iOS(.v14)],
    products: [
        .library(
            name: "M73BlePlugin",
            targets: ["M73BlePlugin"]
        )
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "7.0.0")
    ],
    targets: [
        .target(
            name: "M73BlePlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "Cordova", package: "capacitor-swift-pm")
            ],
            path: "ios/Sources/M73BlePlugin"
        )
    ]
)
