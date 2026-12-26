import AppKit
import SwiftUI
import XCTest

@MainActor
final class TypedDateTests: XCTestCase {
    func testAnUnreadableDateKeepsTheFormAndEscapeDiscardsTheDraft() async {
        _ = NSApplication.shared
        let overlays = Overlays()
        defer { overlays.close() }
        overlays.show("date", at: .zero) { EmptyView() }
        var attempts = 0
        overlays.typedDate(at: 0) {
            attempts += 1
            return false
        }
        let maySave = await overlays.takeTypedDate()
        XCTAssertFalse(maySave)
        XCTAssertTrue(overlays.isShowing("date"))
        overlays.close()
        let afterEscape = await overlays.takeTypedDate()
        XCTAssertTrue(afterEscape)
        XCTAssertEqual(attempts, 1)
    }

    func testAFormTakesItsNestedDateOnceBeforeSaving() async {
        _ = NSApplication.shared
        let overlays = Overlays()
        defer { overlays.close() }
        overlays.show("form", at: .zero) { EmptyView() }
        overlays.push("deadline", from: 0, at: .zero) { EmptyView() }
        var applied: [String] = []
        overlays.typedDate(at: 1) {
            await Task.yield()
            applied.append("2030-04-15")
            overlays.dismiss(from: 0)
            return true
        }
        let maySave = await overlays.takeTypedDate()
        XCTAssertTrue(maySave)
        XCTAssertEqual(applied, ["2030-04-15"])
        XCTAssertTrue(overlays.isShowing("form"))
        XCTAssertFalse(overlays.isShowing("deadline"))
        _ = await overlays.takeTypedDate()
        XCTAssertEqual(applied.count, 1)
    }
}
