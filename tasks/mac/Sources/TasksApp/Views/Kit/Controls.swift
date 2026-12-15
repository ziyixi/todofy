import SwiftUI
import TasksKit

// The app's own controls, drawn to the design (the round-3 design canvas, "R3Kit"): no AppKit bezels anywhere.
// scripts/check_native_controls.py keeps stock pickers, menus, toggles, date pickers, forms, alerts and sheets out of
// the rest of the app; this folder is the one place that wraps a system text field in its own chrome.

/// A project or label colour from its hex code ("#db4035"), grey when it cannot be read (Theme.color(hex:)). Here
/// so that the kit needs nothing from the rest of the app (the view tests compile it on its own).
enum KitSwatch {
    static func color(_ hex: String) -> Color {
        let digits = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        guard digits.count == 6, let value = UInt32(digits, radix: 16) else { return Palette.tasksGrey }
        return Color(
            .sRGB,
            red: Double((value >> 16) & 0xff) / 255,
            green: Double((value >> 8) & 0xff) / 255,
            blue: Double(value & 0xff) / 255
        )
    }
}

extension Font {
    /// A text role both clients draw at one size (TasksKit TypeRole, ui.json `type`; the web's --type-* and kit tokens).
    static func type(_ role: TypeRole, weight: Font.Weight = .regular) -> Font {
        .system(size: CGFloat(role.size), weight: weight)
    }
}

/// The kit's buttons: primary (accent fill), secondary (paper with a hairline), tint (soft accent), quiet (no fill
/// until hover), danger and quiet danger. 30 pt high, 26 pt when small.
struct KitButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary, tint, quiet, danger, dangerQuiet }
    var kind: Kind = .secondary
    var small = false

    func makeBody(configuration: Configuration) -> some View {
        KitButtonBody(configuration: configuration, kind: kind, small: small)
    }
}

extension ButtonStyle where Self == KitButtonStyle {
    static func kit(_ kind: KitButtonStyle.Kind = .secondary, small: Bool = false) -> KitButtonStyle {
        KitButtonStyle(kind: kind, small: small)
    }
}

private struct KitButtonBody: View {
    let configuration: ButtonStyle.Configuration
    let kind: KitButtonStyle.Kind
    let small: Bool
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        let radius: CGFloat = small ? 7 : 8
        configuration.label
            .font(.type(small ? .kitXs : .kitS, weight: kind == .primary || kind == .tint || kind == .danger ? .semibold : .regular))
            .lineLimit(1)
            .foregroundStyle(foreground)
            .padding(.horizontal, small ? 9 : 12)
            // The web's buttons: 34 high (min-height 32 and 7 px padding), 26 when small.
            .frame(minHeight: small ? 26 : 34)
            .background(RoundedRectangle(cornerRadius: radius).fill(fill))
            .overlay {
                if kind == .secondary { RoundedRectangle(cornerRadius: radius).strokeBorder(Palette.border) }
            }
            .contentShape(RoundedRectangle(cornerRadius: radius))
            .opacity(enabled ? 1 : 0.45)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
            .onHover { hover = $0 && enabled }
            .auditControl(audit)
    }

    /// The button's kind in the surface spec's words (the web's button classes).
    private var audit: String {
        switch kind {
        case .primary: return "button.primary"
        case .secondary: return "button.secondary"
        case .tint: return "button.tint"
        case .quiet: return "button.quiet"
        case .danger: return "button.danger"
        case .dangerQuiet: return "button.danger-quiet"
        }
    }

    private var foreground: Color {
        switch kind {
        case .primary: return Palette.onAccent
        case .secondary: return Palette.fg2
        case .tint: return Palette.accentFg
        case .quiet: return hover ? Palette.fg : Palette.muted
        case .danger: return Palette.onAccent
        case .dangerQuiet: return Palette.danger
        }
    }

    private var fill: Color {
        let pressed = configuration.isPressed
        switch kind {
        case .primary: return Palette.accent.opacity(pressed ? 0.82 : (hover ? 0.92 : 1))
        case .secondary: return hover || pressed ? Palette.hover : Palette.surface
        case .tint: return Palette.accentBg.opacity(pressed ? 0.7 : 1)
        case .quiet: return hover || pressed ? Palette.hover : .clear
        case .danger: return Palette.tasksRed.opacity(pressed ? 0.82 : (hover ? 0.92 : 1))
        case .dangerQuiet: return hover || pressed ? Palette.dangerBg : .clear
        }
    }
}

/// A square icon button (close, more, refresh): muted until hover.
struct KitIconButtonStyle: ButtonStyle {
    var size: CGFloat = 28
    var on = false

    func makeBody(configuration: Configuration) -> some View {
        KitIconBody(configuration: configuration, size: size, on: on)
    }
}

extension ButtonStyle where Self == KitIconButtonStyle {
    static var kitIcon: KitIconButtonStyle { KitIconButtonStyle() }
    static func kitIcon(size: CGFloat = 28, on: Bool = false) -> KitIconButtonStyle { KitIconButtonStyle(size: size, on: on) }
}

private struct KitIconBody: View {
    let configuration: ButtonStyle.Configuration
    let size: CGFloat
    let on: Bool
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        configuration.label
            .font(.type(.kitS, weight: .medium))
            .labelStyle(.iconOnly)
            .foregroundStyle(on ? Palette.accentFg : (hover ? Palette.fg : Palette.muted))
            .frame(width: size, height: size)
            .background(RoundedRectangle(cornerRadius: size > 26 ? 8 : 7).fill(on ? Palette.accentBg : (hover || configuration.isPressed ? Palette.hover : .clear)))
            .contentShape(Rectangle())
            .opacity(enabled ? 1 : 0.4)
            .onHover { hover = $0 && enabled }
            .auditControl("button.icon")
    }
}

/// A plain row-like button with a soft hover fill (property values, menu-like rows inside panels).
struct KitPlainStyle: ButtonStyle {
    var radius: CGFloat = 7
    var horizontal: CGFloat = 8
    var height: CGFloat = 28

    func makeBody(configuration: Configuration) -> some View {
        KitPlainBody(configuration: configuration, radius: radius, horizontal: horizontal, height: height)
    }
}

extension ButtonStyle where Self == KitPlainStyle {
    static var kitPlain: KitPlainStyle { KitPlainStyle() }
}

private struct KitPlainBody: View {
    let configuration: ButtonStyle.Configuration
    let radius: CGFloat
    let horizontal: CGFloat
    let height: CGFloat
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        configuration.label
            .padding(.horizontal, horizontal)
            .frame(minHeight: height)
            .background(RoundedRectangle(cornerRadius: radius).fill(hover || configuration.isPressed ? Palette.hover : .clear))
            .contentShape(RoundedRectangle(cornerRadius: radius))
            .opacity(enabled ? 1 : 0.5)
            .onHover { hover = $0 && enabled }
    }
}

/// A button with no chrome of its own whose whole label, padding and spacers included, takes the click: the kit's
/// replacement for `.plain`, which answers only on drawn pixels (rule MAC-HIT-AREA).
struct KitBareStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        KitBareBody(configuration: configuration)
    }
}

extension ButtonStyle where Self == KitBareStyle {
    static var kitBare: KitBareStyle { KitBareStyle() }
}

private struct KitBareBody: View {
    let configuration: ButtonStyle.Configuration
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        configuration.label
            .contentShape(Rectangle())
            .opacity(enabled ? (configuration.isPressed ? 0.7 : 1) : 0.45)
    }
}

/// A link-like text button in the accent colour ("Add step", "Retry").
struct KitLinkStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        KitLinkBody(configuration: configuration)
    }
}

extension ButtonStyle where Self == KitLinkStyle {
    static var kitLink: KitLinkStyle { KitLinkStyle() }
}

private struct KitLinkBody: View {
    let configuration: ButtonStyle.Configuration
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        configuration.label
            .font(.system(size: 12.5))
            .foregroundStyle(enabled ? (hover ? Palette.accentFg : Palette.accent) : Palette.subtle)
            .underline(hover)
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.7 : 1)
            .onHover { hover = $0 && enabled }
            .auditControl("button.link")
    }
}

/// Segmented choice: a sunken track with a raised paper pill on the chosen option, sliding between options.
struct KitSegmented<Value: Hashable>: View {
    @Binding var selection: Value
    let options: [(value: Value, title: String)]
    var small = false
    @Namespace private var pill

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.value) { option in
                let on = option.value == selection
                Button {
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) { selection = option.value }
                } label: {
                    Text(option.title)
                        .font(.system(size: small ? 12 : 12.5, weight: on ? .semibold : .regular))
                        .foregroundStyle(on ? Palette.fg : Palette.muted)
                        .lineLimit(1)
                        .padding(.horizontal, small ? 10 : 14)
                        .frame(minHeight: small ? 22 : 24)
                        .background {
                            if on {
                                RoundedRectangle(cornerRadius: 7)
                                    .fill(Palette.surface)
                                    .shadow(color: .black.opacity(0.10), radius: 1, y: 1)
                                    .matchedGeometryEffect(id: "pill", in: pill)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(3)
        .background(RoundedRectangle(cornerRadius: 9).fill(Palette.line))
        .fixedSize()
        .auditControl("segmented")
    }
}

/// Underlined tabs over a hairline (page sections such as Plan's lanes or Goals' years).
struct KitTabs<Value: Hashable>: View {
    @Binding var selection: Value
    let options: [(value: Value, title: String, count: Int?)]
    @Namespace private var bar

    var body: some View {
        HStack(spacing: 22) {
            ForEach(options, id: \.value) { option in
                let on = option.value == selection
                Button {
                    withAnimation(.easeOut(duration: 0.18)) { selection = option.value }
                } label: {
                    HStack(spacing: 5) {
                        Text(option.title).font(.system(size: 13.5, weight: on ? .semibold : .regular))
                        if let count = option.count { Text("\(count)").font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.subtle) }
                    }
                    .foregroundStyle(on ? Palette.accentFg : Palette.muted)
                    .padding(.top, 8)
                    .padding(.bottom, 9)
                    .overlay(alignment: .bottom) {
                        if on { Rectangle().fill(Palette.accent).frame(height: 2).matchedGeometryEffect(id: "bar", in: bar) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .auditControl("tab", label: option.title)
            }
            Spacer(minLength: 0)
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
    }
}

/// A square check box (17 pt), or a round one.
struct KitCheckbox: View {
    @Binding var isOn: Bool
    var label = ""
    var round = false
    /// The label's size: 13 pt, or a form's 12 pt.
    var fontSize: CGFloat = 13

    var body: some View {
        Button {
            isOn.toggle()
        } label: {
            HStack(spacing: 8) {
                KitCheckMark(on: isOn, round: round)
                if !label.isEmpty { Text(label).font(.system(size: fontSize)).foregroundStyle(Palette.fg) }
            }
            // The web's checkbox row is its label's line (22 px), not only the 17 px box.
            .frame(minHeight: 22)
            .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
        .accessibilityLabel(label)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .auditControl("checkbox", label: label)
    }
}

/// The check box's drawing alone, for rows that handle their own click.
struct KitCheckMark: View {
    let on: Bool
    var round = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: round ? 8.5 : 5)
        ZStack {
            shape.fill(on ? Palette.accent : Palette.surface)
            shape.strokeBorder(on ? Palette.accent : Palette.tick, lineWidth: 1.5)
            if on {
                Image(systemName: "checkmark").font(.system(size: 9, weight: .heavy)).foregroundStyle(Palette.onAccent)
            }
        }
        .frame(width: 17, height: 17)
        .animation(.easeOut(duration: 0.1), value: on)
    }
}

/// An on/off switch (32 × 19): accent when on. `label` is always spoken by VoiceOver; set `showLabel: false` when a
/// surrounding row already draws the visible title.
struct KitSwitch: View {
    @Binding var isOn: Bool
    let label: String
    var showLabel = true

    var body: some View {
        Button {
            withAnimation(.spring(response: 0.22, dampingFraction: 0.8)) { isOn.toggle() }
        } label: {
            HStack(spacing: 8) {
                if showLabel, !label.isEmpty { Text(label).font(.system(size: 13)).foregroundStyle(Palette.fg) }
                ZStack(alignment: isOn ? .trailing : .leading) {
                    Capsule().fill(isOn ? Palette.accent : Palette.borderStrong)
                    Circle().fill(Color.white).shadow(color: .black.opacity(0.2), radius: 1, y: 1).padding(2)
                }
                .frame(width: 32, height: 19)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
        .accessibilityLabel(label)
        .accessibilityValue(isOn ? "On" : "Off")
        .auditControl("switch", label: label)
    }
}

/// A small label chip (22 pt): neutral, accent, outline or a named colour; optionally with an icon and a remove ✕.
struct KitChip: View {
    enum Tone { case neutral, accent, outline, ok, warn }
    let title: String
    var icon = ""
    var tone: Tone = .neutral
    var color: Color?
    var remove: (() -> Void)?

    var body: some View {
        HStack(spacing: 5) {
            if !icon.isEmpty { Image(systemName: icon).font(.system(size: 9.5, weight: .semibold)) }
            Text(title).lineLimit(1)
            if let remove {
                Button(action: remove) {
                    Image(systemName: "xmark").font(.system(size: 7.5, weight: .bold)).frame(width: 12, height: 12).contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .accessibilityLabel("Remove \(title)")
            }
        }
        .font(.type(.kit2xs))
        .foregroundStyle(foreground)
        .padding(.horizontal, 8)
        .frame(height: 22)
        .background(RoundedRectangle(cornerRadius: 6).fill(background))
        .overlay {
            if tone == .outline { RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.border) }
        }
    }

    private var foreground: Color {
        if let color { return color }
        switch tone {
        case .neutral: return Palette.fg2
        case .accent: return Palette.accentFg
        case .outline: return Palette.muted
        case .ok: return Palette.ok
        case .warn: return Palette.warn
        }
    }

    private var background: Color {
        if let color { return color.opacity(0.12) }
        switch tone {
        case .neutral: return Palette.line
        case .accent: return Palette.accentBg
        case .outline: return .clear
        case .ok: return Palette.okBg
        case .warn: return Palette.warnBg
        }
    }
}

/// A thin progress bar (4 pt) in the accent colour.
struct KitProgressBar: View {
    let value: Double
    var color: Color = Palette.accent

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(Palette.track)
                Capsule().fill(color).frame(width: max(0, min(1, value)) * proxy.size.width)
            }
        }
        .frame(height: 4)
    }
}

/// Three dots that pulse while something loads (instead of the system spinner).
struct KitLoading: View {
    var text = ""
    @State private var phase = false

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 4) {
                ForEach(0..<3, id: \.self) { index in
                    Circle().fill(Palette.tick).frame(width: 5, height: 5)
                        .opacity(phase ? 1 : 0.3)
                        .animation(.easeInOut(duration: 0.6).repeatForever().delay(Double(index) * 0.18), value: phase)
                }
            }
            if !text.isEmpty { Text(text).font(.system(size: 12.5)).foregroundStyle(Palette.muted) }
        }
        // appear-state: the pulse starts by changing phase after the first draw; set earlier, nothing would animate.
        .onAppear { phase = true }
    }
}

extension View {
    /// Frosted glass: the blurred window behind, a paper tint, a bright hairline and a soft lift. Menus, selects, the
    /// date panel, dialogs and toasts float on it.
    func glass(radius: CGFloat = 13) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        return clipShape(shape)
            .background {
                ZStack {
                    shape.fill(.ultraThinMaterial)
                    shape.fill(Palette.surface.opacity(0.80))
                }
                .shadow(color: .black.opacity(0.16), radius: 23, y: 18)
                .shadow(color: .black.opacity(0.06), radius: 4, y: 3)
            }
            .overlay(shape.strokeBorder(Palette.surface.opacity(0.85), lineWidth: 1))
            .overlay(shape.stroke(Color.black.opacity(0.14), lineWidth: 0.5))
    }

    /// The paper card: white surface, hairline, 12 pt corners.
    func kitCard(radius: CGFloat = 12) -> some View {
        background(RoundedRectangle(cornerRadius: radius).fill(Palette.surface))
            .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(Palette.track))
    }
}
