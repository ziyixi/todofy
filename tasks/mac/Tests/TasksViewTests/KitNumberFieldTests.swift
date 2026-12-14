import AppKit
import SwiftUI
import TasksKit
import XCTest

/// KitNumberField drawn in a window: the box starts from its value as it is made, before any onAppear, and follows
/// the value while it is not being edited (rule MAC-APPEAR-STATE).
@MainActor
final class KitNumberFieldTests: XCTestCase {
    /// A field shown under an `if`, as the editors hold theirs; `later` replaces the value once the host appeared.
    private struct Host: View {
        @State var value: Int
        var later: Int?
        var body: some View {
            VStack(alignment: .leading) {
                if value >= 0 {
                    KitNumberField(value: $value, width: 60, range: 0...1440, suffix: "min")
                }
            }
            .padding(20)
            .task {
                guard let later else { return }
                try? await Task.sleep(for: .milliseconds(150))
                value = later
            }
        }
    }

    /// The box's text after `settle` seconds of the run loop (none: only the first layout).
    private func box(_ value: Int, later: Int? = nil, settle: TimeInterval) -> String {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 240, height: 80), styleMask: [.titled],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: Host(value: value, later: later))
        window.contentView = host
        window.orderFront(nil)
        defer { window.close() }
        host.layoutSubtreeIfNeeded()
        if settle > 0 { RunLoop.main.run(until: Date().addingTimeInterval(settle)) }
        let boxes = textFields(host).filter(\.isEditable)
        XCTAssertEqual(boxes.count, 1, "one number box")
        return boxes.first?.stringValue ?? ""
    }

    private func textFields(_ view: NSView) -> [NSTextField] {
        ((view as? NSTextField).map { [$0] } ?? []) + view.subviews.flatMap(textFields)
    }

    func testTheFirstDrawShowsTheValue() {
        XCTAssertEqual(box(25, settle: 0), "25")
        XCTAssertEqual(box(25, settle: 0.4), "25")
    }

    func testNoValueShowsAnEmptyBox() {
        XCTAssertEqual(box(0, settle: 0.4), "")
    }

    func testTheBoxFollowsAValueChangedElsewhere() {
        XCTAssertEqual(box(25, later: 40, settle: 0.8), "40")
        XCTAssertEqual(box(25, later: 0, settle: 0.8), "")
    }
}
