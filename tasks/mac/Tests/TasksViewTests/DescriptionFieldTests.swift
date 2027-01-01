import AppKit
import SwiftUI
import TasksKit
import XCTest

/// A task's description: Return in its editor (a vertical KitTextField without onSubmit) starts a new line, as in the
/// web's textarea, and MarkdownBlock keeps every line break it was typed with.
@MainActor
final class DescriptionFieldTests: XCTestCase {
    @MainActor
    @Observable
    final class Draft {
        var text = ""
        var submitted = 0
    }

    private struct Editor: View {
        @Bindable var draft: Draft
        let submits: Bool
        var body: some View {
            KitTextField(prompt: "Description (Markdown)", text: $draft.text, axis: .vertical, lines: 3...14, autofocus: true,
                         onSubmit: submits ? { draft.submitted += 1 } : nil)
                .padding(20)
        }
    }

    /// Runs `type` in the field's editor once the field has the focus.
    private func edit(_ draft: Draft, submits: Bool = false, _ type: (NSTextView) throws -> Void) throws {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 200), styleMask: [.titled],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: Editor(draft: draft, submits: submits))
        window.contentView = host
        window.makeKeyAndOrderFront(nil)
        defer { window.close() }
        settle()
        if !(window.firstResponder is NSTextView) {
            window.makeFirstResponder(try XCTUnwrap(textField(host), "the description field"))
            settle()
        }
        try type(try XCTUnwrap(window.firstResponder as? NSTextView, "the field's editor"))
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

    /// A press of Return as the app gets it, so that the kit's key handling sees it first.
    private func pressReturn(in editor: NSTextView) throws {
        let window = try XCTUnwrap(editor.window)
        let event = try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r",
            isARepeat: false, keyCode: 36))
        NSApp.sendEvent(event)
    }

    func testReturnStartsANewLine() throws {
        let draft = Draft()
        try edit(draft) { editor in
            insert("First line", into: editor)
            try pressReturn(in: editor)
            insert("Second line", into: editor)
        }
        XCTAssertEqual(draft.text, "First line\nSecond line")
    }

    func testReturnInTheMiddleSplitsTheLineThere() throws {
        let draft = Draft()
        try edit(draft) { editor in
            insert("onetwo", into: editor)
            editor.setSelectedRange(NSRange(location: 3, length: 0))
            try pressReturn(in: editor)
        }
        XCTAssertEqual(draft.text, "one\ntwo")
    }

    func testReturnWhileComposingIsTheInputMethods() throws {
        let draft = Draft()
        try edit(draft) { editor in
            editor.setMarkedText("mai", selectedRange: NSRange(location: 3, length: 0),
                                 replacementRange: NSRange(location: NSNotFound, length: 0))
            try pressReturn(in: editor)
            XCTAssertFalse(editor.string.contains("\n"))
        }
    }

    func testReturnStillSubmitsAFieldThatAsksForIt() throws {
        let draft = Draft()
        try edit(draft, submits: true) { editor in
            insert("Buy milk", into: editor)
            try pressReturn(in: editor)
        }
        XCTAssertEqual(draft.submitted, 1)
        XCTAssertEqual(draft.text, "Buy milk")
    }

    func testEveryLineBreakOfADescriptionShows() {
        XCTAssertEqual(MarkdownBlock.parse("First line\nsecond  \nthird\\\nfourth\n\nNext"),
                       [.paragraph("First line\nsecond\nthird\nfourth"), .paragraph("Next")])
        XCTAssertEqual(MarkdownBlock.parse("- item\n  goes on\n> quoted\n> lines"),
                       [.item(.bullet, depth: 0, "item\ngoes on"), .quote("quoted\nlines")])
        XCTAssertEqual(MarkdownBlock.parse("```\none\ntwo\n```"), [.code("one\ntwo")])
    }
}
