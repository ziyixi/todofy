import AppKit
import SwiftUI
import TasksKit
import XCTest

/// StartAheadField drawn in a window as the details open it: the number box shows the saved days in the unit beside
/// it. Before the fix the box kept the days it read before the unit turned to weeks, so 7 days opened as "7 weeks".
@MainActor
final class StartAheadFieldTests: XCTestCase {
    /// As the details hold it: shown only under a deadline. The `if` matters: inside it SwiftUI ran the number
    /// box's onAppear before the field's, which is how the old field showed 7 days as "7 weeks".
    private struct Details: View {
        @State var days: Int
        var deadline = "2026-12-31"
        var body: some View {
            VStack(alignment: .leading) {
                if !deadline.isEmpty {
                    StartAheadField(days: $days, deadline: deadline, disabled: false)
                }
            }
            .padding(20)
        }
    }

    /// The text of the number box once the field has appeared and settled.
    private func box(_ days: Int) -> String {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 90), styleMask: [.titled],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: Details(days: days))
        window.contentView = host
        window.orderFront(nil)
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
        let boxes = textFields(host).filter(\.isEditable)
        XCTAssertEqual(boxes.count, 1, "one number box")
        return boxes.first?.stringValue ?? ""
    }

    private func textFields(_ view: NSView) -> [NSTextField] {
        ((view as? NSTextField).map { [$0] } ?? []) + view.subviews.flatMap(textFields)
    }

    func testSavedWholeWeeksOpenInWeeks() {
        XCTAssertEqual(box(7), "1", "7 days open as 1 week")
        XCTAssertEqual(box(14), "2", "14 days open as 2 weeks")
        XCTAssertEqual(box(364), "52")
    }

    func testOtherDaysOpenInDays() {
        XCTAssertEqual(box(3), "3")
        XCTAssertEqual(box(30), "30")
        XCTAssertEqual(box(0), "", "no window shows an empty box")
    }
}
