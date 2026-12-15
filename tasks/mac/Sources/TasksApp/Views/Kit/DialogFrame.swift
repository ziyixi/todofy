import SwiftUI
import TasksKit

/// A dialog with its own form, as the web's host Dialog draws one (tasks/web/src/components/Dialog.tsx): the dialog's
/// name in small type and ✕ in a header over a hairline, then the body. Opened over the window with
/// `Overlays.present`; a body taller than the window scrolls, header and all, as the web's dialog does.
struct KitDialogFrame<Content: View>: View {
    let title: String
    var width: CGFloat = 430
    let close: () -> Void
    @ViewBuilder var content: () -> Content

    var body: some View {
        ViewThatFits(in: .vertical) {
            frame
            ScrollView(.vertical, showsIndicators: false) { frame }.frame(width: width)
        }
    }

    private var frame: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(title).font(.system(size: 12, weight: .medium)).foregroundStyle(Palette.subtle).lineLimit(1)
                Spacer(minLength: 8)
                Button(action: close) {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.kitIcon(size: 29))
                .accessibilityLabel("Close")
            }
            .padding(.horizontal, 18)
            .frame(height: 53)
            Rectangle().fill(Palette.line).frame(height: 1)
            content()
        }
        .frame(width: width, alignment: .leading)
    }
}

/// A dialog's row of buttons over a hairline (the web's `.dialog-footer`).
struct KitDialogFooter<Content: View>: View {
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(spacing: 0) {
            Rectangle().fill(Palette.line).frame(height: 1)
            HStack(spacing: 8) { content() }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
        }
    }
}

/// A form field under its label (the web's `<label>Name <input></label>`): 12 pt muted words 5 pt above the field,
/// which names the controls inside in surface reports.
struct KitFormField<Content: View>: View {
    let label: String
    var weight: Font.Weight = .medium
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(.system(size: 12, weight: weight)).foregroundStyle(Palette.muted)
            content().auditLabel(label)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
