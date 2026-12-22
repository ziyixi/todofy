import AppKit
import SwiftUI
import TasksKit
import UniformTypeIdentifiers

/// The row the pointer is dragging, as the web's dnd-kit knows its drag source: the dragged row stays in place as a
/// dashed, faded origin while a lifted copy of the whole row follows the pointer, and the rows it may land between
/// draw a line where it will go. The ID is set when the drag begins (the payload is read then) and cleared by the
/// drop or by the first mouse or key event after it (a drag holds the button down, so none comes during one).
@MainActor @Observable
final class KitDrag {
    static let shared = KitDrag()

    private(set) var id: String?
    /// The day whose card the last drag took (Plan's week), empty for a row that is on none. The drop reads it after
    /// `end`; the next drag replaces it.
    @ObservationIgnored private var card = (id: "", day: "")
    @ObservationIgnored private var monitor: Any?

    /// The day the dragged `id` was taken from, or empty.
    func day(of id: String) -> String { card.id == id ? card.day : "" }

    /// The payload of a drag from one of the app's rows: records `id` as dragged (from `day`'s card) and returns it.
    func begin(_ id: String, from day: String = "") -> String {
        self.id = id
        card = (id, day)
        if monitor == nil {
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .mouseMoved, .keyDown, .scrollWheel]) { event in
                MainActor.assumeIsolated { KitDrag.shared.end() }
                return event
            }
        }
        return id
    }

    func end() {
        id = nil
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }
}

enum KitDropSide { case above, below }

extension View {
    /// Drags this row as a lifted copy of `face` drawn at the row's own size, so the point the pointer took stays under
    /// it (SwiftUI centres a preview where the row's centre was: a smaller one would sit off to the side), and leaves
    /// a dashed origin behind (KitDrag). `day` is the day this card is on, for a row that can be on several.
    func kitDraggableRow<Face: View>(_ id: String, day: String = "", radius: CGFloat = 8, enabled: Bool = true,
                                     @ViewBuilder face: () -> Face) -> some View
    {
        modifier(KitDraggableRow(id: id, day: day, radius: radius, enabled: enabled, face: face()))
    }

    /// Takes a dragged sibling before or after this row: while the pointer is over the row's upper or lower half a line
    /// shows where it lands, and the drop hands its ID and side to `perform`. `accepts` says which dragged IDs may
    /// land here (the row itself never does).
    func kitReorderDrop(_ id: String, accepts: @escaping (String) -> Bool,
                        perform: @escaping (_ dragged: String, _ after: Bool) -> Void) -> some View
    {
        modifier(KitReorderDrop(id: id, accepts: accepts, perform: perform))
    }

    /// Takes a dragged sibling in this row's place: a line shows it landing below the row when it comes from above, and
    /// above the row when it comes from below. `after` answers which for a dragged ID, nil when that is no sibling;
    /// anything else dropped here goes to `onto`, if the row takes other drops.
    func kitPlaceDrop(after: @escaping (String) -> Bool?, onto: ((String) -> Void)? = nil,
                      perform: @escaping (String) -> Void) -> some View
    {
        modifier(KitPlaceDrop(after: after, onto: onto, perform: perform))
    }

    /// The line where a dragged row lands, above or below this one.
    fileprivate func dropLine(_ side: KitDropSide?) -> some View {
        overlay(alignment: side == .below ? .bottom : .top) {
            if side != nil {
                Capsule().fill(Palette.accent).frame(height: 3).offset(y: side == .below ? 3 : -3).allowsHitTesting(false)
            }
        }
    }
}

private struct KitDraggableRow<Face: View>: ViewModifier {
    let id: String
    let day: String
    let radius: CGFloat
    let enabled: Bool
    let face: Face
    @State private var size = CGSize(width: 160, height: 32)

    func body(content: Content) -> some View {
        let origin = KitDrag.shared.id == id
        if enabled {
            content
                .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
                .opacity(origin ? 0.35 : 1)
                .overlay {
                    if origin {
                        RoundedRectangle(cornerRadius: radius).strokeBorder(Palette.border, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                    }
                }
                .draggable(KitDrag.shared.begin(id, from: day)) {
                    face
                        .frame(width: size.width, height: size.height, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: radius).fill(Palette.surface))
                        .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(Palette.border))
                        .shadow(color: .black.opacity(0.16), radius: 12, y: 6)
                }
        } else {
            content
        }
    }
}

private struct KitReorderDrop: ViewModifier {
    let id: String
    let accepts: (String) -> Bool
    let perform: (String, Bool) -> Void
    @State private var side: KitDropSide?
    @State private var height: CGFloat = 0

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            .dropLine(side)
            .onDrop(of: [.plainText], delegate: Delegate(id: id, height: height, accepts: accepts, perform: perform, side: $side))
    }

    private struct Delegate: DropDelegate {
        let id: String
        let height: CGFloat
        let accepts: (String) -> Bool
        let perform: (String, Bool) -> Void
        @Binding var side: KitDropSide?

        /// The dragged row, when it is one of the app's own (else the drop reads it from the item).
        private var dragged: String? { KitDrag.shared.id }

        func validateDrop(info: DropInfo) -> Bool {
            guard let dragged else { return info.hasItemsConforming(to: [.plainText]) }
            return dragged != id && accepts(dragged)
        }

        func dropUpdated(info: DropInfo) -> DropProposal? {
            side = info.location.y < height / 2 ? .above : .below
            return DropProposal(operation: .move)
        }

        func dropExited(info: DropInfo) { side = nil }

        func performDrop(info: DropInfo) -> Bool {
            let after = info.location.y >= height / 2
            side = nil
            if let dragged {
                KitDrag.shared.end()
                guard dragged != id, accepts(dragged) else { return false }
                perform(dragged, after)
                return true
            }
            guard let provider = info.itemProviders(for: [.plainText]).first else { return false }
            let target = id
            let accepts = accepts
            let perform = perform
            _ = provider.loadObject(ofClass: NSString.self) { object, _ in
                guard let value = object as? NSString else { return }
                let dragged = value as String
                DispatchQueue.main.async {
                    guard dragged != target, accepts(dragged) else { return }
                    perform(dragged, after)
                }
            }
            return true
        }
    }
}

private struct KitPlaceDrop: ViewModifier {
    let after: (String) -> Bool?
    let onto: ((String) -> Void)?
    let perform: (String) -> Void
    @State private var side: KitDropSide?

    func body(content: Content) -> some View {
        content
            .dropLine(side)
            .onDrop(of: [.plainText], delegate: Delegate(after: after, onto: onto, perform: perform, side: $side))
    }

    private struct Delegate: DropDelegate {
        let after: (String) -> Bool?
        let onto: ((String) -> Void)?
        let perform: (String) -> Void
        @Binding var side: KitDropSide?

        /// Where the dragged row lands when it is a sibling. A sibling's drag always begins in the app (KitDrag).
        private var landing: Bool? { KitDrag.shared.id.flatMap(after) }

        func validateDrop(info: DropInfo) -> Bool {
            landing != nil || (onto != nil && info.hasItemsConforming(to: [.plainText]))
        }

        func dropUpdated(info: DropInfo) -> DropProposal? {
            side = landing.map { $0 ? .below : .above }
            return DropProposal(operation: .move)
        }

        func dropExited(info: DropInfo) { side = nil }

        func performDrop(info: DropInfo) -> Bool {
            let sibling = landing != nil
            let dragged = KitDrag.shared.id
            KitDrag.shared.end()
            side = nil
            if let dragged {
                if sibling { perform(dragged) } else { onto?(dragged) }
                return true
            }
            guard let onto, let provider = info.itemProviders(for: [.plainText]).first else { return false }
            _ = provider.loadObject(ofClass: NSString.self) { object, _ in
                guard let value = object as? NSString else { return }
                let dragged = value as String
                DispatchQueue.main.async { onto(dragged) }
            }
            return true
        }
    }
}
