// swift-tools-version:6.0
// The Swift runtime of the wire JSON profile (proto/README.md): the twin of proto/ts/wire-json.ts and http-client.ts for
// native clients. proto/tools/gen_swift.py generates the types and clients that use it; generated code is never committed.
import PackageDescription

let package = Package(
    name: "ZiyixiProto",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [.library(name: "ZiyixiProto", targets: ["ZiyixiProto"])],
    targets: [
        .target(name: "ZiyixiProto"),
        .testTarget(name: "ZiyixiProtoTests", dependencies: ["ZiyixiProto"]),
    ]
)
