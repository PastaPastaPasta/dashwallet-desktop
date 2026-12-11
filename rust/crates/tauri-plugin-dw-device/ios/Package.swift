// swift-tools-version:5.3

import PackageDescription

let package = Package(
  name: "tauri-plugin-dw-device",
  platforms: [
    .iOS(.v15)
  ],
  products: [
    .library(
      name: "tauri-plugin-dw-device",
      type: .static,
      targets: ["tauri-plugin-dw-device"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-dw-device",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources")
  ]
)
