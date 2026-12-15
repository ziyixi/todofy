import SwiftUI
import TasksKit

/// One property of the task details: an icon and muted label on the left, the value (a kit control) on the right.
struct PropertyRow<Value: View>: View {
    let icon: String
    let label: String
    /// A property that does not apply now: its label is greyed out like its disabled value.
    var off = false
    @ViewBuilder var value: () -> Value

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            HStack(spacing: 9) {
                Image(systemName: icon).font(.system(size: 12)).frame(width: 15)
                Text(label).lineLimit(1)
            }
            .font(.system(size: 13))
            .foregroundStyle(Palette.subtle)
            .opacity(off ? 0.5 : 1)
            .frame(width: 112, alignment: .leading)
            value()
                .padding(.leading, -8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .auditLabel(label)
        }
        .frame(minHeight: 34)
    }
}

// ui: task.details/estimate
/// An estimate, picked from the shared list (UiSpec.estimateOptions: None, 15m … 4h) as the web's Estimate select,
/// never typed.
struct EstimateField: View {
    @Binding var minutes: Int

    var body: some View {
        KitSelect(selection: $minutes,
                  options: UiSpec.estimateOptions(minutes).map { KitOption(value: $0, title: $0 == 0 ? "None" : TaskDates.minutes($0)) },
                  plain: true, width: 160)
    }
}

/// A property in the details dialog's right column (the web's .task-properties): a small heading over its value,
/// the value a full-width trigger whose box lines up with the heading, as the web's `.task-property`.
struct SideProperty<Value: View>: View {
    let label: String
    @ViewBuilder var value: () -> Value

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(.system(size: 13)).foregroundStyle(Palette.muted)
            value()
                .frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
                .auditLabel(label)
                .environment(\.propertyColumn, true)
        }
    }
}

private struct PropertyColumnKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// A value in the details' right column (SideProperty): a full-width trigger with its icon, the value in 15 pt and
    /// a chevron at the far end, as the web's `.task-detail-dialog .property-trigger`.
    var propertyColumn: Bool {
        get { self[PropertyColumnKey.self] }
        set { self[PropertyColumnKey.self] = newValue }
    }
}

/// The chevron at the far end of a right-column trigger (the web's `.property-chevron`).
struct PropertyChevron: View {
    var body: some View {
        Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Palette.muted)
    }
}

/// The hairline between groups of the right column (.task-property-group + .task-property-group).
struct SideDivider: View {
    var body: some View {
        Rectangle().fill(Palette.line).frame(height: 1).padding(.vertical, 18)
    }
}

/// Project and section (ProjectPicker): Inbox first, then open projects with their sections, as a kit select.
struct ProjectSectionPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.propertyColumn) private var column
    @Binding var projectId: String
    @Binding var sectionId: String
    /// The borderless value of a property row; otherwise a field.
    var plain = false

    var body: some View {
        var choices = ProjectChoices.list(model.catalog, current: projectId)
        if !choices.contains(where: { $0.projectId == projectId && $0.sectionId == sectionId }) {
            choices.append(ProjectChoice(projectId: projectId, sectionId: sectionId, title: "Current project", icon: "folder"))
        }
        return KitSelect(selection: Binding(
            get: { "\(projectId)|\(sectionId)" },
            set: { value in
                let parts = value.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
                projectId = parts.first ?? ""
                sectionId = parts.count > 1 ? parts[1] : ""
            }
        ), options: choices.map { choice in
            KitOption(value: choice.id, title: choice.title, icon: choice.icon,
                      iconColor: choice.iconColor, swatch: choice.swatch,
                      indent: choice.indent, detail: "")
        }, plain: plain, width: 260, column: column)
    }
}

/// Priority as four flags, each in its own colour as the web's PriorityPicker lists them (red, orange, blue, grey);
/// the chosen one is filled, bold and tinted.
struct PriorityChips: View {
    @Binding var priority: Int

    var body: some View {
        HStack(spacing: 2) {
            ForEach(1...4, id: \.self) { value in
                let selected = (priority == 0 ? 4 : priority) == value
                Button {
                    priority = value
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: selected && value < 4 ? "flag.fill" : "flag").font(.system(size: 11))
                            .foregroundStyle(Theme.priority(value))
                        Text("P\(value)").font(.system(size: 12, weight: selected ? .semibold : .regular))
                            .foregroundStyle(selected ? Theme.priority(value) : Palette.muted)
                    }
                    .padding(.horizontal, 7)
                    .frame(height: 26)
                    .background(RoundedRectangle(cornerRadius: 7).fill(selected ? Theme.priority(value).opacity(0.12) : Color.clear))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .help("Priority \(value)")
                .accessibilityLabel("Priority \(value)")
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .auditControl("segmented", label: "Priority")
    }
}

/// Labels (LabelPicker): the chosen labels as chips with ✕, and Add opening a searchable checklist. In the details'
/// right column it is the web's LabelPicker: the chosen labels as quiet chips, then an Edit labels trigger.
struct LabelsField: View {
    @Environment(AppModel.self) private var model
    @Environment(\.overlayLevel) private var level
    @Environment(\.propertyColumn) private var column
    @Binding var labelIds: [String]
    @State private var anchor = KitAnchorBox()
    @State private var key = UUID().uuidString

    var body: some View {
        if column { columnBody } else { rowBody }
    }

    private var chosen: [TaskLabel] {
        labelIds.compactMap { id in model.catalog.labels.first { $0.id == id } }
    }

    private var columnBody: some View {
        VStack(alignment: .leading, spacing: 5) {
            if !chosen.isEmpty {
                FlowLayout(spacing: 5, lineSpacing: 5) {
                    ForEach(chosen, id: \.id) { label in
                        let color = label.color.isEmpty ? nil : Theme.color(hex: label.color)
                        HStack(spacing: 5) {
                            Image(systemName: "tag").font(.system(size: 11)).foregroundStyle(color ?? Palette.fg2)
                            Text(label.title).lineLimit(1)
                        }
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.fg2)
                        .padding(.horizontal, 7)
                        .frame(height: 22)
                        .background(RoundedRectangle(cornerRadius: 5).fill(color.map { $0.opacity(0.08) } ?? Palette.line))
                    }
                }
            }
            Button {
                open()
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: "tag").font(.system(size: 14))
                    Text(chosen.isEmpty ? "Add labels" : "Edit labels").lineLimit(1)
                    Spacer(minLength: 4)
                    PropertyChevron()
                }
                .font(.system(size: 15))
                .foregroundStyle(Palette.fg2)
                .padding(.horizontal, 7)
                .frame(minHeight: 34)
                .contentShape(Rectangle())
            }
            .buttonStyle(KitHoverFill())
            .kitAnchor(anchor)
            .auditControl("picker", label: chosen.isEmpty ? "Add labels" : "Edit labels")
        }
    }

    private var rowBody: some View {
        let chosen = chosen
        return FlowLayout(spacing: 5, lineSpacing: 5) {
            ForEach(chosen, id: \.id) { label in
                KitChip(title: label.title, icon: "tag", color: label.color.isEmpty ? nil : Theme.color(hex: label.color)) {
                    labelIds.removeAll { $0 == label.id }
                }
            }
            Button {
                open()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "plus").font(.system(size: 9, weight: .bold))
                    Text(chosen.isEmpty ? "Add labels" : "Add")
                }
                .font(.system(size: 11.5))
                .foregroundStyle(Palette.muted)
                .padding(.horizontal, 8)
                .frame(height: 22)
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.border, style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
                .contentShape(Rectangle())
            }
            .buttonStyle(.kitBare)
            .kitAnchor(anchor)
            .auditControl("picker", label: chosen.isEmpty ? "Add labels" : "Add")
        }
        .padding(.leading, 8)
        .padding(.vertical, 4)
    }

    private func open() {
        let overlays = Overlays.shared
        let binding = $labelIds
        // surface: label.picker
        overlays.open(key, from: level, at: overlays.rect(of: anchor.view)) {
            LabelChecklist(labelIds: binding.wrappedValue) { binding.wrappedValue = $0 }
        }
    }
}

/// The label checklist popup: search and a check box per label; changes apply as they are clicked.
private struct LabelChecklist: View {
    @Environment(AppModel.self) private var model
    @State var labelIds: [String]
    let change: ([String]) -> Void
    @State private var search = ""

    var body: some View {
        let labels = model.catalog.labels.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) }
        KitMenuPanel(width: 240) {
            KitTextField(prompt: "Search labels", text: $search, icon: "magnifyingglass", height: 30, autofocus: true)
                .padding(2)
                .padding(.bottom, 4)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(labels, id: \.id) { label in
                        let on = labelIds.contains(label.id)
                        Button {
                            labelIds = on ? labelIds.filter { $0 != label.id } : labelIds + [label.id]
                            change(labelIds)
                        } label: {
                            HStack(spacing: 10) {
                                KitCheckMark(on: on)
                                Image(systemName: "tag").font(.system(size: 11))
                                    .foregroundStyle(label.color.isEmpty ? Palette.muted : Theme.color(hex: label.color))
                                Text(label.title).font(.system(size: 13)).foregroundStyle(Palette.fg).lineLimit(1)
                                Spacer()
                            }
                            .padding(.horizontal, 10)
                            .frame(height: 30)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(KitHoverFill())
                    }
                    if labels.isEmpty { Text("No labels").font(.system(size: 12.5)).foregroundStyle(Palette.muted).padding(10) }
                }
            }
            .frame(height: min(CGFloat(max(labels.count, 1)) * 30, 300))
        }
    }
}

/// The year's goals, read once and on Refresh (GoalPicker reads GetGoalCatalog the same way).
@MainActor @Observable
final class GoalStore {
    static let shared = GoalStore()
    var catalog: TasksApi.GoalCatalog?
    var loading = false
    var error = ""

    func load(force: Bool = false) async {
        if catalog != nil, !force { return }
        loading = true
        defer { loading = false }
        do {
            catalog = try await TasksConnection.shared.getGoalCatalog(.with { $0.name = "goalCatalog" })
            error = ""
        } catch {
            self.error = describeError(error)
        }
    }

    func title(_ id: String) -> String {
        catalog?.keyResults.first { $0.id == id }?.title ?? ""
    }
}

/// The associated key result (GoalPicker): a value that opens a searchable list grouped under objectives, with None.
struct GoalField: View {
    var label = ""
    @Binding var keyResultId: String
    var title = ""
    var disabled = false
    /// What an empty field says.
    var placeholder = "None"
    @Environment(\.overlayLevel) private var level
    @State private var store = GoalStore.shared
    @State private var anchor = KitAnchorBox()
    @State private var key = UUID().uuidString

    var body: some View {
        let name = keyResultId.isEmpty ? placeholder : (store.title(keyResultId).isEmpty ? (title.isEmpty ? "Linked goal" : title) : store.title(keyResultId))
        Button {
            open()
        } label: {
            HStack(spacing: 6) {
                if !label.isEmpty { Text(label).foregroundStyle(Palette.subtle) }
                Image(systemName: "target").font(.system(size: 11.5)).foregroundStyle(keyResultId.isEmpty ? Palette.muted : Palette.accent)
                Text(name).foregroundStyle(Palette.fg).lineLimit(1)
                // As the web's GoalPicker trigger: a chevron after the value, like every select.
                Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .bold)).foregroundStyle(Palette.tick)
            }
            .font(.system(size: 13))
            .padding(.horizontal, 8)
            .frame(minHeight: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(KitHoverFill())
        .disabled(disabled)
        .kitAnchor(anchor)
        .auditControl("picker", label: label)
        .task { await store.load() }
    }

    private func open() {
        let overlays = Overlays.shared
        let binding = $keyResultId
        let level = level
        // surface: goal.picker
        overlays.open(key, from: level, at: overlays.rect(of: anchor.view)) {
            GoalList(selected: binding.wrappedValue) { value in
                binding.wrappedValue = value
                overlays.dismiss(from: level)
            }
        }
    }
}

private struct GoalList: View {
    let selected: String
    let pick: (String) -> Void
    @State private var store = GoalStore.shared
    @State private var search = ""

    var body: some View {
        KitMenuPanel(width: 320) {
            HStack(spacing: 4) {
                KitTextField(prompt: "Search goals", text: $search, icon: "magnifyingglass", height: 30, autofocus: true)
                Button {
                    Task { await store.load(force: true) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.kitIcon(size: 30))
                .disabled(store.loading)
                .help("Refresh goals")
            }
            .padding(2)
            .padding(.bottom, 4)
            if !store.error.isEmpty { Text(store.error).font(.system(size: 11.5)).foregroundStyle(Palette.danger).padding(.horizontal, 8) }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    KitMenuRow(title: "None", icon: "circle.slash", checked: selected.isEmpty) { pick("") }
                    ForEach(groups, id: \.objective) { group in
                        KitMenuCaption(title: group.objective)
                        ForEach(group.results, id: \.id) { result in
                            KitMenuRow(title: result.title, icon: "target", checked: result.id == selected) { pick(result.id) }
                        }
                    }
                    if store.loading, store.catalog == nil { KitLoading(text: "Reading goals…").padding(10) }
                }
            }
            .frame(height: min(30 + CGFloat(groups.count) * 27 + CGFloat(groups.reduce(0) { $0 + $1.results.count }) * 30
                + (store.loading && store.catalog == nil ? 36 : 0), 340))
        }
    }

    private struct Group {
        var objective: String
        var results: [TasksApi.KeyResultSummary]
    }

    private var groups: [Group] {
        (store.catalog?.objectives.filter { !$0.archived } ?? []).compactMap { objective in
            let results = (store.catalog?.keyResults ?? []).filter {
                $0.objectiveId == objective.id && !$0.archived
                    && (search.isEmpty || $0.title.localizedCaseInsensitiveContains(search)
                        || objective.title.localizedCaseInsensitiveContains(search))
            }
            return results.isEmpty ? nil : Group(objective: objective.title, results: results)
        }
    }
}
