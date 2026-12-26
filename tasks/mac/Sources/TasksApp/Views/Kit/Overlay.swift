import AppKit
import SwiftUI
import TasksKit

/// The main window's own popups. Menus, selects, the date panel, confirmations and the details drawer are drawn by
/// the app on one layer over the window (OverlayLayer), never as AppKit menus, popovers, sheets or alerts. A popup is
/// placed beside an anchor rect in the layer's coordinates: a control's frame (`KitAnchor`) or the mouse.
@MainActor @Observable
final class Overlays {
    static let shared = Overlays()

    struct Popup: Identifiable {
        let id = UUID()
        var key: String
        var anchor: CGRect
        var edge: Edge
        var content: AnyView
        var takeDate: (() async -> Bool)?
    }

    struct Dialog: Identifiable {
        let id = UUID()
        var title: String
        var message: String
        var confirm: String
        var destructive: Bool
        var action: () -> Void
        var other: (title: String, action: () -> Void)?
    }

    struct Sheet: Identifiable {
        let id = UUID()
        var key: String
        var content: AnyView
    }

    private(set) var popups: [Popup] = []
    private(set) var dialog: Dialog?
    /// A dialog with its own fields (the web's Dialog): a centred glass panel over the window. Its selects and pickers
    /// open as popups above it.
    private(set) var sheet: Sheet?
    /// While the dialog's save runs only its answer closes it: ✕, Escape and a click beside it do nothing.
    var sheetBusy = false
    /// The window whose layer draws the popups and the dialog: each window (the main one, Settings, the menu bar
    /// window) has its own layer, and popups open in the window the user works in.
    private(set) var window: ObjectIdentifier?
    @ObservationIgnored private var roots: [ObjectIdentifier: WeakView] = [:]
    @ObservationIgnored private var primary: ObjectIdentifier?
    /// The window of the last anchor asked for: the next popup opens there.
    @ObservationIgnored private var anchorWindow: ObjectIdentifier?
    @ObservationIgnored private var keyMonitor: Any?

    private final class WeakView {
        weak var view: NSView?
        init(_ view: NSView) { self.view = view }
    }

    /// The current window's layer view: its coordinates are the popups' (top-left origin).
    var root: NSView? {
        guard let current else { return nil }
        return roots[current]?.view
    }

    /// The key window when it has a layer, otherwise the main window.
    private var current: ObjectIdentifier? {
        if let key = NSApp.keyWindow.map({ ObjectIdentifier($0) }), roots[key]?.view != nil { return key }
        return primary
    }

    /// A layer view joins its window (the main window's layer is the fallback when no layer's window is key).
    func register(_ view: NSView, in window: NSWindow, primary isPrimary: Bool) {
        let id = ObjectIdentifier(window)
        roots[id] = WeakView(view)
        if isPrimary || primary == nil { primary = id }
    }

    var isOpen: Bool { !popups.isEmpty || dialog != nil || sheet != nil }

    func isShowing(_ key: String) -> Bool { popups.contains { $0.key == key } }

    /// Opens a popup, closing any other; asking again for the open key closes it, so a button toggles its popup.
    func show(_ key: String, at anchor: CGRect, edge: Edge = .bottom, @ViewBuilder content: () -> some View) {
        if popups.first?.key == key {
            close()
            return
        }
        window = anchorWindow ?? current
        anchorWindow = nil
        popups = [Popup(key: key, anchor: anchor, edge: edge, content: AnyView(content()))]
        watchKeys()
    }

    /// A popup opened from popup `level` (a submenu beside its row); deeper ones close.
    func push(_ key: String, from level: Int, at anchor: CGRect, edge: Edge = .trailing, @ViewBuilder content: () -> some View) {
        guard level < popups.count else { return }
        if popups.count > level + 1, popups[level + 1].key == key {
            closeAbove(level)
            return
        }
        popups = Array(popups.prefix(level + 1)) + [Popup(key: key, anchor: anchor, edge: edge, content: AnyView(content()))]
    }

    /// Opens a popup from a control: a new popup from the window, or one level deeper from inside a popup.
    func open(_ key: String, from level: Int?, at anchor: CGRect, edge: Edge = .bottom, @ViewBuilder content: () -> some View) {
        if let level { push(key, from: level, at: anchor, edge: edge, content: content) } else { show(key, at: anchor, edge: edge, content: content) }
    }

    /// Only a form date panel registers a draft. Escape discards the popup and its callback together.
    func typedDate(at level: Int?, take: (() async -> Bool)?) {
        guard let level, popups.indices.contains(level) else { return }
        popups[level].takeDate = take
    }

    /// A form must wait for the date preview before it can read its fields.
    func takeTypedDate() async -> Bool {
        guard let take = popups.last(where: { $0.takeDate != nil })?.takeDate else { return true }
        return await take()
    }

    func clickOutside() {
        if popups.contains(where: { $0.takeDate != nil }) {
            Task { _ = await takeTypedDate() }
        } else {
            close()
        }
    }

    /// Closes what a control at `level` opened (everything when the control is not in a popup).
    func dismiss(from level: Int?) {
        if let level { closeAbove(level) } else { close() }
    }

    /// Swaps popup `level` for other content at the same anchor (a menu's "More dates…" turning into the date panel).
    func replace(level: Int, key: String, @ViewBuilder content: () -> some View) {
        guard level < popups.count else { return }
        var popup = popups[level]
        popup = Popup(key: key, anchor: popup.anchor, edge: popup.edge, content: AnyView(content()))
        popups = Array(popups.prefix(level)) + [popup]
    }

    func closeAbove(_ level: Int) {
        if popups.count > level + 1 { popups = Array(popups.prefix(level + 1)) }
    }

    func close() {
        popups = []
        if dialog == nil, sheet == nil { stopKeys() }
    }

    /// Opens a dialog over the window (`sheet`), closing any popup.
    func present(_ key: String, @ViewBuilder content: () -> some View) {
        popups = []
        window = anchorWindow ?? current
        anchorWindow = nil
        sheet = Sheet(key: key, content: AnyView(content()))
        watchKeys()
    }

    /// The dialog's ways out: ✕, Escape and a click beside it.
    func closeSheet() {
        if !sheetBusy { dismissSheet() }
    }

    func dismissSheet() {
        sheet = nil
        sheetBusy = false
        if popups.isEmpty, dialog == nil { stopKeys() }
    }

    // ui: task.menu/confirm
    /// A confirmation over the window (the web's confirm dialogs): Cancel and one action, optionally a second one.
    func confirm(_ title: String, message: String = "", action confirm: String, destructive: Bool = true,
                 other: (title: String, action: () -> Void)? = nil, _ action: @escaping () -> Void)
    {
        popups = []
        window = current
        dialog = Dialog(title: title, message: message, confirm: confirm, destructive: destructive, action: action, other: other)
        watchKeys()
    }

    func dismissDialog() {
        dialog = nil
        if popups.isEmpty, sheet == nil { stopKeys() }
    }

    // MARK: Anchors

    /// A view's frame in the layer's coordinates.
    func rect(of view: NSView?) -> CGRect {
        guard let view, let window = view.window, let root = roots[ObjectIdentifier(window)]?.view else { return mouse() }
        anchorWindow = ObjectIdentifier(window)
        return root.convert(view.bounds, from: view)
    }

    /// The mouse, as a zero-size anchor (a right-click's menu opens there).
    func mouse() -> CGRect {
        guard let root, let window = root.window else { return .zero }
        let point = root.convert(window.mouseLocationOutsideOfEventStream, from: nil)
        return CGRect(origin: point, size: .zero)
    }

    // MARK: Escape

    private func watchKeys() {
        guard keyMonitor == nil else { return }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            guard event.keyCode == 53 else { return event }
            let handled = MainActor.assumeIsolated { () -> Bool in
                // Let the input method cancel the current composition before Escape can close an overlay.
                if (event.window?.firstResponder as? NSTextInputClient)?.hasMarkedText() == true { return false }
                let overlays = Overlays.shared
                if overlays.dialog != nil {
                    overlays.dismissDialog()
                    return true
                }
                if overlays.popups.isEmpty {
                    guard overlays.sheet != nil else { return false }
                    overlays.closeSheet()
                    return true
                }
                if overlays.popups.count > 1 { overlays.closeAbove(overlays.popups.count - 2) } else { overlays.close() }
                return true
            }
            return handled ? nil : event
        }
    }

    private func stopKeys() {
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
        keyMonitor = nil
    }
}

private struct OverlayLevelKey: EnvironmentKey {
    static let defaultValue: Int? = nil
}

extension EnvironmentValues {
    /// Which popup a view sits in (0 for the first; nil outside popups), so a control opens its list one level deeper.
    var overlayLevel: Int? {
        get { self[OverlayLevelKey.self] }
        set { self[OverlayLevelKey.self] = newValue }
    }
}

/// The layer that draws the popups and the confirmation dialog over the whole window. Each window has one; the main
/// window's is `primary`.
struct OverlayLayer: View {
    var primary = false
    @State private var overlays = Overlays.shared
    @State private var window: ObjectIdentifier?

    var body: some View {
        let mine = window != nil && overlays.window == window
        ZStack(alignment: .topLeading) {
            RootSpace(overlays: overlays, primary: primary) { window = $0 }.allowsHitTesting(false)
            if mine, let sheet = overlays.sheet {
                KitModal(close: { overlays.closeSheet() }) { sheet.content }
            }
            if mine, !overlays.popups.isEmpty {
                // A form with a pending date closes its panel only after the date was accepted.
                Color.black.opacity(0.001)
                    .contentShape(Rectangle())
                    .onTapGesture { overlays.clickOutside() }
                ForEach(Array(overlays.popups.enumerated()), id: \.element.id) { index, popup in
                    PopupPlacement(anchor: popup.anchor, edge: popup.edge).callAsFunction {
                        popup.content
                            .environment(\.overlayLevel, Optional(index))
                            .transition(.asymmetric(insertion: .scale(scale: 0.97, anchor: .top).combined(with: .opacity),
                                                    removal: .opacity))
                    }
                }
            }
            if mine, let dialog = overlays.dialog {
                ConfirmDialogView(dialog: dialog)
                    .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.12), value: overlays.popups.map(\.id))
        .animation(.easeOut(duration: 0.14), value: overlays.dialog?.id)
        .animation(.easeOut(duration: 0.14), value: overlays.sheet?.id)
    }
}

/// Places its one child next to an anchor: below it (or above when there is no room), or beside it for a submenu,
/// always inside the layer with an 8 pt margin.
private struct PopupPlacement: Layout {
    let anchor: CGRect
    let edge: Edge
    var margin: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        proposal.replacingUnspecifiedDimensions()
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let child = subviews.first else { return }
        let room = CGSize(width: max(0, bounds.width - margin * 2), height: max(0, bounds.height - margin * 2))
        let ideal = child.sizeThatFits(ProposedViewSize(width: nil, height: nil))
        let size = CGSize(width: min(ideal.width, room.width), height: min(ideal.height, room.height))
        var x: CGFloat
        var y: CGFloat
        switch edge {
        case .trailing, .leading:
            x = anchor.maxX + 4
            if x + size.width > bounds.width - margin { x = anchor.minX - 4 - size.width }
            y = anchor.minY - 6
        case .top:
            x = anchor.minX
            y = anchor.minY - 6 - size.height
            if y < margin { y = anchor.maxY + 6 }
        case .bottom:
            x = anchor.minX
            y = anchor.maxY + 6
            if y + size.height > bounds.height - margin, anchor.minY - 6 - size.height >= margin {
                y = anchor.minY - 6 - size.height
            }
        }
        x = min(max(x, margin), bounds.width - margin - size.width)
        y = min(max(y, margin), bounds.height - margin - size.height)
        child.place(at: CGPoint(x: bounds.minX + x, y: bounds.minY + y), anchor: .topLeading, proposal: ProposedViewSize(size))
    }
}

/// The layer's own AppKit view, flipped, so frames and the mouse convert into the popups' coordinates.
private struct RootSpace: NSViewRepresentable {
    let overlays: Overlays
    let primary: Bool
    let joined: (ObjectIdentifier) -> Void

    func makeNSView(context: Context) -> LayerView {
        let view = LayerView()
        view.joined = { [weak view] window in
            guard let view else { return }
            overlays.register(view, in: window, primary: primary)
            joined(ObjectIdentifier(window))
        }
        return view
    }

    func updateNSView(_ view: LayerView, context: Context) {}

    final class LayerView: FlippedView {
        var joined: (NSWindow) -> Void = { _ in }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let window { DispatchQueue.main.async { self.joined(window) } }
        }
    }
}

class FlippedView: NSView {
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// Remembers a control's AppKit view, so a click can anchor a popup to the control's frame without tracking
/// geometry on every scroll.
final class KitAnchorBox {
    weak var view: NSView?
}

private struct KitAnchorView: NSViewRepresentable {
    let box: KitAnchorBox

    func makeNSView(context: Context) -> NSView {
        let view = FlippedView()
        box.view = view
        return view
    }

    func updateNSView(_ view: NSView, context: Context) {
        box.view = view
    }
}

extension View {
    /// Records this view's frame for popups opened from it (see `Overlays.rect(of:)`).
    func kitAnchor(_ box: KitAnchorBox) -> some View {
        background(KitAnchorView(box: box).allowsHitTesting(false))
    }

    /// Calls `action` on a right-click over this view, without AppKit's context menu.
    func onRightClick(_ action: @escaping () -> Void) -> some View {
        overlay(RightClickCatcher(action: action))
    }

    /// Calls `action` on a double-click over this view. Single clicks, drags and selections pass through, so a link or
    /// selectable text inside keeps working.
    func onDoubleClick(_ action: @escaping () -> Void) -> some View {
        overlay(DoubleClickCatcher(action: action))
    }
}

/// A transparent AppKit view that takes only the second press of a double-click; every other event passes through.
private struct DoubleClickCatcher: NSViewRepresentable {
    let action: () -> Void

    func makeNSView(context: Context) -> CatcherView {
        let view = CatcherView()
        view.action = action
        return view
    }

    func updateNSView(_ view: CatcherView, context: Context) {
        view.action = action
    }

    final class CatcherView: NSView {
        var action: () -> Void = {}

        override var isFlipped: Bool { true }

        override func hitTest(_ point: NSPoint) -> NSView? {
            guard let event = NSApp.currentEvent, event.type == .leftMouseDown, event.clickCount == 2,
                  !event.modifierFlags.contains(.control)
            else { return nil }
            return super.hitTest(point)
        }

        override func mouseDown(with event: NSEvent) { action() }
    }
}

/// A transparent AppKit view that takes only right mouse downs; every other event passes through to SwiftUI.
private struct RightClickCatcher: NSViewRepresentable {
    let action: () -> Void

    func makeNSView(context: Context) -> CatcherView {
        let view = CatcherView()
        view.action = action
        return view
    }

    func updateNSView(_ view: CatcherView, context: Context) {
        view.action = action
    }

    final class CatcherView: NSView {
        var action: () -> Void = {}

        override var isFlipped: Bool { true }

        override func hitTest(_ point: NSPoint) -> NSView? {
            guard let event = NSApp.currentEvent, event.type == .rightMouseDown
                || (event.type == .leftMouseDown && event.modifierFlags.contains(.control))
            else { return nil }
            return super.hitTest(point)
        }

        override func rightMouseDown(with event: NSEvent) { action() }

        override func mouseDown(with event: NSEvent) {
            if event.modifierFlags.contains(.control) { action() } else { super.mouseDown(with: event) }
        }

        override func menu(for event: NSEvent) -> NSMenu? { nil }
    }
}

/// The confirmation card in the middle of the window over a soft scrim.
private struct ConfirmDialogView: View {
    let dialog: Overlays.Dialog
    @State private var overlays = Overlays.shared

    var body: some View {
        ZStack {
            Color.black.opacity(0.16)
                .contentShape(Rectangle())
                .onTapGesture { overlays.dismissDialog() }
            VStack(alignment: .leading, spacing: 8) {
                Text(dialog.title).font(.type(.kitM, weight: .semibold)).foregroundStyle(Palette.fg)
                if !dialog.message.isEmpty {
                    Text(dialog.message).font(.type(.kitS)).foregroundStyle(Palette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 8) {
                    Spacer()
                    Button("Cancel") { overlays.dismissDialog() }.buttonStyle(.kit(.secondary))
                    if let other = dialog.other {
                        Button(other.title) {
                            overlays.dismissDialog()
                            other.action()
                        }
                        .buttonStyle(.kit(.secondary))
                    }
                    Button(dialog.confirm) {
                        overlays.dismissDialog()
                        dialog.action()
                    }
                    .buttonStyle(.kit(dialog.destructive ? .danger : .primary))
                }
                .padding(.top, 10)
            }
            .padding(20)
            .frame(width: 340)
            .auditSurface("confirm", title: dialog.title)
            .glass(radius: 14)
        }
    }
}

/// The app's own sheet: a centred glass panel over a soft scrim, inside the view it is placed in. A click outside or
/// Escape closes it. Selects inside it open on the window's overlay layer, above it.
struct KitModal<Content: View>: View {
    let close: () -> Void
    @ViewBuilder var content: () -> Content

    var body: some View {
        ZStack {
            Color.black.opacity(0.16)
                .contentShape(Rectangle())
                .onTapGesture(perform: close)
            content()
                .glass(radius: 14)
                .padding(24)
                .onExitCommand(perform: close)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .transition(.opacity)
    }
}
