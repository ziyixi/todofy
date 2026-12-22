import XCTest

@testable import TasksKit

/// A downloaded update installs and relaunches the app only while nobody is using it.
final class UpdateTimingTests: XCTestCase {
    func testInstallsInTheBackground() {
        XCTAssertTrue(UpdateTiming.unused(active: false, idleSeconds: 0, holding: false))
    }

    func testWaitsWhileTheAppIsInUse() {
        XCTAssertFalse(UpdateTiming.unused(active: true, idleSeconds: 30, holding: false))
        XCTAssertFalse(UpdateTiming.unused(active: true, idleSeconds: UpdateTiming.awayAfter - 1, holding: false))
    }

    func testInstallsWhenTheMacIsLeftAlone() {
        XCTAssertTrue(UpdateTiming.unused(active: true, idleSeconds: UpdateTiming.awayAfter, holding: false))
    }

    func testNeverDropsOpenTaskDetails() {
        XCTAssertFalse(UpdateTiming.unused(active: false, idleSeconds: 0, holding: true))
        XCTAssertFalse(UpdateTiming.unused(active: true, idleSeconds: 86_400, holding: true))
    }

    /// Quick edit, a weekly bet or new steps hold a relaunch while they have unsaved text, and only as long as they exist.
    @MainActor
    func testUnsavedTextHoldsUntilItIsSavedOrGone() {
        XCTAssertFalse(UnsavedText.any)
        let bet = UnsavedText()
        XCTAssertFalse(UnsavedText.any)
        bet.held = true
        XCTAssertTrue(UnsavedText.any)
        var steps: UnsavedText? = UnsavedText()
        steps?.held = true
        bet.held = false
        XCTAssertTrue(UnsavedText.any)
        steps = nil
        XCTAssertFalse(UnsavedText.any)
    }
}

/// The app reports the version and build in its bundle, and nothing a release would not carry.
final class VersionReportTests: XCTestCase {
    func testReadsTheBundleVersion() {
        let values = VersionReport.values(["CFBundleShortVersionString": "1.0.2923", "CFBundleVersion": "2923"])
        XCTAssertEqual(values?.version, "1.0.2923")
        XCTAssertEqual(values?.build, 2923)
    }

    func testSkipsWhatNoReleaseCarries() {
        XCTAssertNil(VersionReport.values(nil))
        XCTAssertNil(VersionReport.values(["CFBundleShortVersionString": "1.0.2923"]))
        XCTAssertNil(VersionReport.values(["CFBundleShortVersionString": "1.0", "CFBundleVersion": "0"]))
        XCTAssertNil(VersionReport.values(["CFBundleShortVersionString": "1.0", "CFBundleVersion": "1.0"]))
        XCTAssertNil(VersionReport.values(["CFBundleShortVersionString": "1", "CFBundleVersion": "1"]))
        XCTAssertNil(VersionReport.values(["CFBundleShortVersionString": "1.0.0.0.0", "CFBundleVersion": "1"]))
        XCTAssertNil(VersionReport.values(["CFBundleShortVersionString": "1.0-beta", "CFBundleVersion": "1"]))
        XCTAssertNil(VersionReport.values(["CFBundleShortVersionString": "1..0", "CFBundleVersion": "1"]))
    }
}
