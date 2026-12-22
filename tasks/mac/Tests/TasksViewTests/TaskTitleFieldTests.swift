import AppKit
import SwiftUI
import TasksKit
import XCTest

/// The task dialog's name field drawn in a window: Enter saves instead of breaking the line, and a paste of several
/// lines into a new task asks what to do with them.
@MainActor
final class TaskTitleFieldTests: XCTestCase {
    @MainActor
    @Observable
    final class Name {
        var text = ""
        var entered: [String] = []
        var lines: [[String]] = []
    }

    private struct Details: View {
        @Bindable var name: Name
        let isNew: Bool
        var body: some View {
            TaskTitleField(text: $name.text, isNew: isNew, onEnter: { name.entered.append(name.text) },
                           onLines: { name.lines.append($0) })
                .padding(20)
        }
    }

    /// Runs `type` in the field's editor once the field has the focus.
    private func edit(_ name: Name, isNew: Bool = true, _ type: (NSTextView) -> Void) throws {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 120), styleMask: [.titled],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: Details(name: name, isNew: isNew))
        window.contentView = host
        window.makeKeyAndOrderFront(nil)
        defer { window.close() }
        settle()
        window.makeFirstResponder(try XCTUnwrap(textField(host), "the name field"))
        settle()
        type(try XCTUnwrap(window.firstResponder as? NSTextView, "the field's editor"))
        settle()
    }

    private func settle() { RunLoop.main.run(until: Date().addingTimeInterval(0.3)) }

    private func textField(_ view: NSView) -> NSTextField? {
        if let field = view as? NSTextField, field.isEditable { return field }
        return view.subviews.lazy.compactMap(textField).first
    }

    private func insert(_ text: String, into editor: NSTextView) {
        editor.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
    }

    func testEnterSavesWithoutALineBreak() throws {
        let name = Name()
        try edit(name) { editor in
            insert("Buy milk", into: editor)
            settle()
            editor.doCommand(by: #selector(NSResponder.insertNewline(_:)))
        }
        XCTAssertEqual(name.entered, ["Buy milk"])
        XCTAssertEqual(name.text, "Buy milk")
    }

    func testEnterWhileComposingIsTheInputMethods() throws {
        let name = Name()
        try edit(name) { editor in
            editor.setMarkedText("mai", selectedRange: NSRange(location: 3, length: 0),
                                 replacementRange: NSRange(location: NSNotFound, length: 0))
            settle()
            XCTAssertTrue(editor.hasMarkedText())
            insert("买", into: editor)
            settle()
        }
        XCTAssertTrue(name.entered.isEmpty)
        XCTAssertEqual(name.text, "买")
    }

    func testPastedLinesAskOnlyInANewTask() throws {
        let new = Name()
        try edit(new) { insert("- Buy milk\n- Buy bread", into: $0) }
        XCTAssertEqual(new.lines, [["Buy milk", "Buy bread"]])
        XCTAssertEqual(new.text, "")
        let saved = Name()
        try edit(saved, isNew: false) { insert("Buy milk\nand bread", into: $0) }
        XCTAssertTrue(saved.lines.isEmpty)
        XCTAssertEqual(saved.text, "Buy milk and bread")
    }
}
