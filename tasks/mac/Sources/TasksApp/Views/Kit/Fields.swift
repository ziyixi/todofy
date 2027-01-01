import AppKit
import SwiftUI
import TasksKit

/// The kit's text field: the system text engine (typing, IME, undo) inside the kit's own chrome: paper, a hairline,
/// 8 pt corners and an accent focus ring. `bare` drops the chrome for inline title fields. Return submits; in a
/// vertical field without `onSubmit`, a text area, it starts a new line (KitReturnKey).
struct KitTextField: View {
    let prompt: String
    @Binding var text: String
    var icon = ""
    var axis: Axis = .horizontal
    var lines: ClosedRange<Int> = 1...1
    var font: Font = .type(.kitS)
    var bare = false
    var height: CGFloat = 32
    var autofocus = false
    /// Hides what is typed (a secret).
    var secure = false
    var onSubmit: (() -> Void)?
    @FocusState private var focused: Bool
    @State private var returnKey = KitReturnKey()

    var body: some View {
        HStack(alignment: axis == .vertical ? .top : .center, spacing: 8) {
            if !icon.isEmpty {
                Image(systemName: icon).font(.system(size: 12)).foregroundStyle(Palette.subtle)
                    .padding(.top, axis == .vertical ? 2 : 0)
            }
            Group {
                if secure {
                    SecureField("", text: $text, prompt: Text(prompt).foregroundStyle(Palette.tick))
                } else {
                    TextField("", text: $text, prompt: Text(prompt).foregroundStyle(Palette.tick), axis: axis)
                        .lineLimit(lines)
                }
            }
            .textFieldStyle(.plain)
            .font(font)
            // A text area's lines as the web's (line-height 1.4).
            .lineSpacing(axis == .vertical ? 2.5 : 0)
            .foregroundStyle(Palette.fg)
            .focused($focused)
            .onSubmit { onSubmit?() }
            if !text.isEmpty, !bare, axis == .horizontal, icon == "magnifyingglass" {
                Button {
                    text = ""
                } label: {
                    Image(systemName: "xmark.circle.fill").font(.system(size: 12)).foregroundStyle(Palette.tick)
                }
                .buttonStyle(.kitBare)
                .accessibilityLabel("Clear")
            }
        }
        .padding(.horizontal, bare ? 0 : 11)
        .padding(.vertical, axis == .vertical && !bare ? 9 : 0)
        .frame(minHeight: bare ? 0 : height)
        .background {
            if !bare { RoundedRectangle(cornerRadius: 8).fill(Palette.surface) }
        }
        .overlay {
            if !bare {
                RoundedRectangle(cornerRadius: 8).strokeBorder(focused ? Palette.accent : Palette.border, lineWidth: 1)
            }
        }
        .background {
            if !bare, focused { RoundedRectangle(cornerRadius: 11).fill(Palette.accent.opacity(0.16)).padding(-3) }
        }
        .contentShape(Rectangle())
        .onTapGesture { focused = true }
        .auditControl("text", label: prompt)
        .animation(.easeOut(duration: 0.12), value: focused)
        .onAppear {
            if autofocus { DispatchQueue.main.async { focused = true } }
        }
        .onChange(of: focused) { _, focused in
            if focused, axis == .vertical, onSubmit == nil { returnKey.startLines() } else { returnKey.stop() }
        }
        .onDisappear { returnKey.stop() }
    }
}

/// Return in a text area. SwiftUI's vertical field submits on Return and adds nothing, so Return looked dead there;
/// the web's textarea starts a new line. This adds the line itself, as Option-Return does, while the area has the
/// focus. Return with Command, Control or Option keeps its meaning, and one that ends a composition is the input
/// method's.
final class KitReturnKey {
    private var monitor: Any?

    func startLines() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            MainActor.assumeIsolated { Self.addsLine(event) } ? nil : event
        }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }

    deinit { stop() }

    @MainActor
    private static func addsLine(_ event: NSEvent) -> Bool {
        let returns: [UInt16] = [36, 76] // Return, and Enter on a number pad
        guard returns.contains(event.keyCode), event.modifierFlags.isDisjoint(with: [.command, .control, .option]),
              let editor = event.window?.firstResponder as? NSTextView, editor.isFieldEditor, !editor.hasMarkedText()
        else { return false }
        editor.insertNewlineIgnoringFieldEditor(nil)
        return true
    }
}

/// A whole number in a small kit field (minutes, days). The box's text starts from the value as the view is made,
/// not in onAppear: a child's onAppear can run before its parent's, so a value the parent settles there arrived too
/// late and the box kept the old number (rule MAC-APPEAR-STATE). While the box is not focused it follows the value.
struct KitNumberField: View {
    @Binding var value: Int
    var width: CGFloat = 52
    var range: ClosedRange<Int> = 0...100_000
    var suffix = ""
    /// Called with the value when Return or leaving the field ends an edit (a time record saves then, as on the web).
    var onCommit: ((Int) -> Void)?
    @State private var text: String
    @FocusState private var focused: Bool

    init(value: Binding<Int>, width: CGFloat = 52, range: ClosedRange<Int> = 0...100_000, suffix: String = "",
         onCommit: ((Int) -> Void)? = nil) {
        _value = value
        self.width = width
        self.range = range
        self.suffix = suffix
        self.onCommit = onCommit
        _text = State(initialValue: Self.shown(value.wrappedValue))
    }

    private static func shown(_ value: Int) -> String { value == 0 ? "" : "\(value)" }

    var body: some View {
        HStack(spacing: 6) {
            TextField("", text: $text)
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .monospacedDigit()
                .multilineTextAlignment(.trailing)
                .focused($focused)
                .padding(.horizontal, 8)
                .frame(width: width, height: 28)
                .background(RoundedRectangle(cornerRadius: 7).fill(Palette.surface))
                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(focused ? Palette.accent : Palette.border))
                .onSubmit { commit() }
                .onChange(of: focused) { _, now in if !now { commit() } }
            if !suffix.isEmpty { Text(suffix).font(.system(size: 13)).foregroundStyle(Palette.muted) }
        }
        .auditControl("number")
        .onChange(of: value) { _, now in if !focused { text = Self.shown(now) } }
        .onChange(of: text) { _, now in
            let digits = now.filter(\.isNumber)
            if digits != now { text = digits }
            if let number = Int(digits) { value = min(range.upperBound, max(range.lowerBound, number)) } else if digits.isEmpty { value = range.lowerBound }
        }
    }

    private func commit() {
        text = Self.shown(value)
        onCommit?(value)
    }
}

/// One choice of a select or menu list.
struct KitOption<Value: Hashable>: Identifiable {
    var value: Value
    var title: String
    var icon = ""
    var iconColor: Color?
    /// A project's colour dot instead of an icon.
    var swatch = ""
    var indent = 0
    var detail = ""

    var id: Value { value }
}

/// A select: shows the chosen option's title and opens a glass list of the options below itself, with search when
/// the list is long. `plain` is the borderless value of a property row; otherwise a 30 pt field.
struct KitSelect<Value: Hashable>: View {
    @Binding var selection: Value
    let options: [KitOption<Value>]
    var plain = false
    var placeholder = "Choose"
    var width: CGFloat = 248
    /// A taller field where the web's form draws one (its catalog editor's Color: 36).
    var height: CGFloat?
    var valueColor: Color?
    /// A trigger of the details' right column: full width, 15 pt, its chevron at the far end.
    var column = false
    /// The web Select's size s: 26 tall, 12 pt, a 7 pt corner.
    var small = false
    @Environment(\.overlayLevel) private var level
    @State private var anchor = KitAnchorBox()
    @State private var key = UUID().uuidString

    var body: some View {
        let current = options.first { $0.value == selection }
        Button {
            open()
        } label: {
            HStack(spacing: column ? 9 : 7) {
                if let current { KitOptionMark(option: current, size: column ? 15 : 12) }
                Text(current?.title ?? placeholder)
                    .foregroundStyle(current == nil ? Palette.tick : (valueColor ?? (column ? Palette.fg2 : Palette.fg)))
                    .lineLimit(1)
                if !plain || column { Spacer(minLength: 4) }
                if column {
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Palette.muted)
                } else {
                    Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .bold)).foregroundStyle(Palette.tick)
                }
            }
            .font(.type(column ? .detailsText : (small ? .kitXs : .kitS)))
            .padding(.leading, column ? 7 : (plain ? 8 : (small ? 9 : 10)))
            .padding(.trailing, column ? 7 : (plain ? 8 : (small ? 7 : 10)))
            .frame(minHeight: height ?? (column ? 34 : (plain ? 28 : (small ? 26 : 30))))
            .background {
                if !plain {
                    RoundedRectangle(cornerRadius: small ? 7 : 8).fill(Palette.surface)
                    RoundedRectangle(cornerRadius: small ? 7 : 8).strokeBorder(Palette.border)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(KitHoverFill(radius: plain ? 7 : 8, active: plain))
        .kitAnchor(anchor)
        .auditControl("select")
    }

    private func open() {
        let overlays = Overlays.shared
        let binding = $selection
        let options = options
        let level = level
        overlays.open(key, from: level, at: overlays.rect(of: anchor.view)) {
            KitOptionList(options: options, selected: binding.wrappedValue, width: width) { value in
                binding.wrappedValue = value
                overlays.dismiss(from: level)
            }
        }
    }
}

/// The hover fill of a select or value button.
struct KitHoverFill: ButtonStyle {
    var radius: CGFloat = 7
    var active = true

    func makeBody(configuration: Configuration) -> some View {
        KitHoverFillBody(configuration: configuration, radius: radius, active: active)
    }
}

private struct KitHoverFillBody: View {
    let configuration: ButtonStyle.Configuration
    let radius: CGFloat
    let active: Bool
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        configuration.label
            .background(RoundedRectangle(cornerRadius: radius).fill(active && (hover || configuration.isPressed) ? Palette.hover : .clear))
            .overlay {
                if !active, hover { RoundedRectangle(cornerRadius: radius).strokeBorder(Palette.borderStrong) }
            }
            .contentShape(RoundedRectangle(cornerRadius: radius))
            .opacity(enabled ? 1 : 0.5)
            .onHover { hover = $0 && enabled }
    }
}

/// An option's leading mark: an SF Symbol in its colour, or a colour dot.
struct KitOptionMark<Value: Hashable>: View {
    let option: KitOption<Value>
    var size: CGFloat = 12

    var body: some View {
        if !option.swatch.isEmpty {
            Circle().fill(KitSwatch.color(option.swatch)).frame(width: 8, height: 8).frame(width: size + 2)
        } else if !option.icon.isEmpty {
            Image(systemName: option.icon).font(.system(size: size)).foregroundStyle(option.iconColor ?? Palette.muted)
                .frame(width: size + 2)
        }
    }
}

/// The glass list a select opens: a search field when there are more than ten options, then the options with a check
/// on the chosen one.
struct KitOptionList<Value: Hashable>: View {
    let options: [KitOption<Value>]
    let selected: Value
    var width: CGFloat = 248
    let pick: (Value) -> Void
    @State private var search = ""

    var body: some View {
        let shown = search.isEmpty ? options : options.filter { $0.title.localizedCaseInsensitiveContains(search) }
        VStack(alignment: .leading, spacing: 0) {
            if options.count > 10 {
                KitTextField(prompt: "Search", text: $search, icon: "magnifyingglass", height: 30, autofocus: true)
                    .padding(.horizontal, 2)
                    .padding(.top, 2)
                    .padding(.bottom, 6)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(shown) { option in
                        KitMenuRow(title: option.title, icon: option.icon, iconColor: option.iconColor, swatch: option.swatch,
                                   detail: option.detail, checked: option.value == selected, indent: option.indent) {
                            pick(option.value)
                        }
                    }
                    if shown.isEmpty {
                        Text("No matches").font(.system(size: 12.5)).foregroundStyle(Palette.muted).padding(10)
                    }
                }
            }
            .frame(height: min(CGFloat(max(shown.count, 1)) * 30, 330))
            .scrollIndicators(.automatic)
        }
        .padding(6)
        .frame(width: width)
        .glass()
    }
}

extension KitOptionList {
    /// A select's list opened by itself in place of the menu at `level`, where a menu item stands for the select (the
    /// task menu's Move to, as the web opens its ProjectPicker at the row's More button). Choosing closes every popup.
    @MainActor static func replace(_ key: String, level: Int, options: [KitOption<Value>], selected: Value, width: CGFloat = 248,
                        pick: @escaping (Value) -> Void) {
        let overlays = Overlays.shared
        overlays.replace(level: level, key: key) {
            KitOptionList(options: options, selected: selected, width: width) { value in
                overlays.close()
                pick(value)
            }
        }
    }
}
