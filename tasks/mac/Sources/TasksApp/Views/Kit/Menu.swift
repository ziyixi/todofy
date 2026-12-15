import SwiftUI
import TasksKit

/// A menu's frame: frosted glass, 6 pt inside.
struct KitMenuPanel<Content: View>: View {
    var width: CGFloat = 252
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content() }
            .padding(6)
            .frame(width: width)
            .glass()
    }
}

/// One menu row (30 pt): an icon, the title, a detail or a chevron on the right; accent hover, red when destructive.
struct KitMenuRow: View {
    let title: String
    var icon = ""
    var iconColor: Color?
    var swatch = ""
    var detail = ""
    var checked = false
    var indent = 0
    var destructive = false
    var submenu = false
    /// Keeps the row highlighted while its submenu is open.
    var active = false
    var onHover: (Bool) -> Void = { _ in }
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                if !swatch.isEmpty {
                    Circle().fill(KitSwatch.color(swatch)).frame(width: 8, height: 8).frame(width: 16)
                } else if !icon.isEmpty {
                    Image(systemName: icon)
                        .font(.system(size: 13))
                        .foregroundStyle(destructive ? Palette.dangerMark : (iconColor ?? (lit ? Palette.accentFg : Palette.muted)))
                        .frame(width: 16)
                }
                Text(title).lineLimit(1)
                Spacer(minLength: 8)
                if !detail.isEmpty { Text(detail).font(.system(size: 11.5)).foregroundStyle(Palette.subtle).lineLimit(1) }
                if checked { Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.accent) }
                if submenu { Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold)).foregroundStyle(Palette.tick) }
            }
            .font(.system(size: 13))
            .foregroundStyle(destructive ? Palette.danger : (lit ? Palette.accentFg : Palette.fg))
            .padding(.leading, 10 + CGFloat(indent) * 16)
            .padding(.trailing, 10)
            .frame(height: 30)
            .background(RoundedRectangle(cornerRadius: 7).fill(lit ? (destructive ? Palette.dangerBg : Palette.accent.opacity(0.11)) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
        .onHover { inside in
            hover = inside
            onHover(inside)
        }
        .auditControl("item", label: title)
    }

    private var lit: Bool { hover || active }
}

/// A hairline between groups of menu rows.
struct KitMenuDivider: View {
    var body: some View {
        Rectangle().fill(Color.black.opacity(0.09)).frame(height: 1).padding(.horizontal, 4).padding(.vertical, 5)
    }
}

/// A small group caption inside a menu ("Date", "Priority").
struct KitMenuCaption: View {
    let title: String

    var body: some View {
        Text(title)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(Palette.subtle)
            .padding(.horizontal, 10)
            .padding(.top, 6)
            .padding(.bottom, 4)
    }
}

/// A square icon choice in a menu strip (the date shortcuts and the priority flags).
struct KitStripButton: View {
    let icon: String
    let color: Color
    let help: String
    var on = false
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .regular))
                .foregroundStyle(color)
                .frame(width: 36, height: 32)
                .background(RoundedRectangle(cornerRadius: 8).fill(on ? Palette.accent.opacity(0.12) : (hover ? Palette.hover : .clear)))
                .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
        .onHover { hover = $0 }
        .help(help)
        .accessibilityLabel(help)
        .accessibilityAddTraits(on ? .isSelected : [])
        .auditControl("item", label: help.components(separatedBy: " · ").first ?? help)
    }
}
