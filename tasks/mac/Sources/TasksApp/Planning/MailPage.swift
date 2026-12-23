import SwiftUI
import TasksKit

// feature: mail.review
/// Mail (MailPage): Todofy's mail entries, read first. A row opens into a raised card with its summary and the ways to
/// make it a task: Create task, or a category that files it as an Inbox task with that label and priority
/// (ConvertMailItem). Delete removes the mail and summary after a confirmation. All drawn with the app's own controls.
struct MailPage: View {
    /// Preview pictures only: open the second mail once it loads.
    @MainActor static var snapshotOpen = false
    @Environment(AppModel.self) private var app
    @State private var items: [MailApi.MailItem] = []
    @State private var nextPage = ""
    @State private var pages = 1
    @State private var moreError = ""
    @State private var categories = TasksApi.MailCategories()
    @State private var summaries: [String: String] = [:]
    @State private var expanded = ""
    @State private var hovered = ""
    @State private var loading = false
    @State private var busy = ""
    @State private var error = ""
    @State private var fileRequests: [String: TasksApi.ConvertMailItemRequest] = [:]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                header
                if !error.isEmpty {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.circle").foregroundStyle(Palette.danger)
                        Text(error).font(.system(size: 13)).foregroundStyle(Palette.danger)
                        Button("Refresh") { Task { await read() } }.buttonStyle(.kitLink)
                    }
                }
                if items.isEmpty, loading { KitLoading(text: "Loading mail…").padding(.vertical, 20) }
                if items.isEmpty, !loading, error.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "tray").font(.system(size: 26, weight: .light)).foregroundStyle(Palette.subtle)
                        Text("No mail to review").font(.system(size: 15, weight: .semibold)).foregroundStyle(Palette.fg)
                        Text("Incoming email stays here until you decide what to do.").font(.system(size: 13)).foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 48)
                }
                VStack(spacing: 6) {
                    ForEach(items, id: \.id) { item in row(item) }
                }
                if !moreError.isEmpty {
                    Text(moreError).font(.system(size: 13)).foregroundStyle(Palette.danger)
                }
                if !nextPage.isEmpty {
                    Button(loading ? "Loading…" : "Load more") { Task { await read(page: nextPage) } }
                        .buttonStyle(.kit(.secondary, small: true))
                        .disabled(loading || !busy.isEmpty)
                        .frame(maxWidth: .infinity)
                }
            }
            .pageColumn()
        }
        .background(Palette.surface)
        .task(id: app.returnRevision) {
            if busy.isEmpty { await read() }
        }
    }

    private var header: some View {
        HStack(alignment: .top, spacing: 12) {
            PageTitle(title: "Mail", subtitle: "Read first. Create an Inbox task when you need one.")
            Spacer(minLength: 8)
            // Mail categories, Refresh, then Delete shown as quiet text, in the web's MailToolbar order.
            HStack(spacing: 7) {
                Button { openCategories() } label: { Image(systemName: "gearshape") }
                    .buttonStyle(.kitIcon())
                    .help("Mail categories")
                    .accessibilityLabel("Mail categories")
                    .opensSurface("mail.categories", openCategories)
                    .opensSurface("confirm.delete-mail") { if let first = items.first { confirmDelete([first.id]) } }
                    .disabled(!busy.isEmpty)
                Button { Task { await read() } } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.kitIcon())
                    .help("Refresh mail")
                    .accessibilityLabel("Refresh mail")
                    .disabled(loading || !busy.isEmpty)
                Button {
                    confirmDelete(items.prefix(200).map(\.id))
                } label: {
                    Text("Delete shown").font(.type(.pageCaption)).padding(.vertical, 5).padding(.horizontal, 7)
                }
                .buttonStyle(.pageLink)
                .disabled(items.isEmpty || !busy.isEmpty)
            }
            .fixedSize()
        }
        // The web keeps a status line under the header (native-mail-status), so its list starts lower.
        .padding(.bottom, 27)
    }

    // MARK: Rows

    // ui: mail/row
    private func row(_ item: MailApi.MailItem) -> some View {
        let open = expanded == item.id
        let hover = hovered == item.id
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 10) {
                Button {
                    Task { await toggle(item) }
                } label: {
                    HStack(alignment: .top, spacing: 12) {
                        tile(item)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.title.isEmpty ? "(No subject)" : item.title)
                                .font(.system(size: 14, weight: .semibold)).foregroundStyle(Palette.fg).lineLimit(open ? 3 : 1)
                            if !item.brief.isEmpty {
                                Text(item.brief).font(.system(size: 13)).foregroundStyle(Palette.muted).lineLimit(open ? 3 : 1)
                            }
                            if !item.taskId.isEmpty, !open {
                                HStack(spacing: 5) {
                                    Image(systemName: "checkmark.circle").font(.system(size: 11.5))
                                    Text("Already a task").font(.system(size: 12.5))
                                }
                                .foregroundStyle(Palette.ok)
                                .padding(.top, 2)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .accessibilityLabel(item.title.isEmpty ? "(No subject)" : item.title)
                .accessibilityHint(open ? "Close the summary" : "Open the summary")
                trailing(item, open: open, hover: hover)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            // The header's padding opens and closes the summary too, as the title does.
            .contentShape(Rectangle())
            .onTapGesture { Task { await toggle(item) } }
            if open { detail(item) }
        }
        .background {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(open ? Palette.surface : (hover ? Palette.hover : Color.clear))
        }
        .overlay {
            if open { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.line) }
        }
        .shadow(color: .black.opacity(open ? 0.07 : 0), radius: 14, y: 6)
        .padding(.vertical, open ? 6 : 0)
        // hit-area: the header row above takes the click on all of its padding; an open summary's text is not a button
        .onHover { inside in
            if inside { hovered = item.id } else if hovered == item.id { hovered = "" }
        }
        .animation(.easeOut(duration: 0.16), value: open)
    }

    /// The row's leading tile: an envelope, or a check when a task already exists for the mail.
    private func tile(_ item: MailApi.MailItem) -> some View {
        let linked = !item.taskId.isEmpty
        return Image(systemName: linked ? "checkmark" : "envelope")
            .font(.system(size: 13, weight: linked ? .semibold : .regular))
            .foregroundStyle(linked ? Palette.ok : Palette.muted)
            .frame(width: 34, height: 34)
            .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(linked ? Palette.okBg : Palette.surface2))
    }

    /// The received time; while the mouse is over a closed row, quick Create task and Delete take its place.
    @ViewBuilder
    private func trailing(_ item: MailApi.MailItem, open: Bool, hover: Bool) -> some View {
        if hover, !open {
            HStack(spacing: 2) {
                Button {
                    Task { await file(item, nil) }
                } label: {
                    Image(systemName: "tray.and.arrow.down")
                }
                .buttonStyle(.kitIcon(size: 26))
                .help(item.taskId.isEmpty ? "Create task" : "Move to Inbox")
                .accessibilityLabel(item.taskId.isEmpty ? "Create task from \(item.title)" : "Move \(item.title) to Inbox")
                .disabled(!busy.isEmpty || loading)
                Button {
                    confirmDelete([item.id])
                } label: {
                    Image(systemName: "trash")
                }
                .buttonStyle(.kitIcon(size: 26))
                .help("Delete mail")
                .accessibilityLabel("Delete mail \(item.title)")
                .disabled(!busy.isEmpty)
            }
            .padding(.top, -3)
        } else if let time = item.receiveTime {
            Text(Self.received(time))
                .font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.subtle)
                .lineLimit(1).fixedSize()
                .padding(.top, 1)
        }
    }

    // ui: mail/open
    private func detail(_ item: MailApi.MailItem) -> some View {
        let choices = categories.categories.compactMap { category -> (TasksApi.MailCategory, TaskLabel)? in
            guard let label = app.catalog.labels.first(where: { $0.id == category.labelId }) else { return nil }
            return (category, label)
        }
        let pending = fileRequests[item.id]?.categoryId
        return VStack(alignment: .leading, spacing: 12) {
            if let summary = summaries[item.id] {
                Text(summary)
                    .font(.system(size: 13.5))
                    .foregroundStyle(Palette.fg2)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                KitLoading(text: "Loading summary…")
            }
            Rectangle().fill(Palette.line).frame(height: 1)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    makeIt(item, pending: pending)
                    categoryButtons(item, choices: choices, pending: pending)
                    Spacer(minLength: 6)
                    deleteButton(item)
                }
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        makeIt(item, pending: pending)
                        Spacer(minLength: 6)
                        deleteButton(item)
                    }
                    HStack(spacing: 6) { categoryButtons(item, choices: choices, pending: pending) }
                }
            }
        }
        .padding(.leading, 60)
        .padding(.trailing, 14)
        .padding(.bottom, 14)
    }

    @ViewBuilder
    private func makeIt(_ item: MailApi.MailItem, pending: String?) -> some View {
        Text("Make it a task").font(.system(size: 12.5)).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
            .padding(.trailing, 4)
        Button {
            Task { await file(item, nil) }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "tray.and.arrow.down").font(.system(size: 11.5))
                Text(busy == item.id ? "Saving…" : (pending != nil ? "Retry" : (item.taskId.isEmpty ? "Create task" : "Move to Inbox")))
            }
        }
        .buttonStyle(.kit(.primary, small: true))
        .fixedSize()
        .disabled(!busy.isEmpty || loading)
    }

    private func categoryButtons(_ item: MailApi.MailItem, choices: [(TasksApi.MailCategory, TaskLabel)], pending: String?) -> some View {
        FlowChoices(choices: choices.map { category, label in
            (id: category.id, title: "\(label.title) · P\(category.priority)", priority: Int(category.priority))
        }, disabled: { id in !busy.isEmpty || loading || (pending != nil && pending != id) }) { id in
            guard let category = categories.categories.first(where: { $0.id == id }) else { return }
            Task { await file(item, category) }
        }
    }

    private func deleteButton(_ item: MailApi.MailItem) -> some View {
        Button {
            confirmDelete([item.id])
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "trash").font(.system(size: 11.5))
                Text("Delete")
            }
        }
        .buttonStyle(.kit(.dangerQuiet, small: true))
        .fixedSize()
        .disabled(!busy.isEmpty)
        .accessibilityLabel("Delete mail \(item.title)")
    }

    static func received(_ time: Date) -> String {
        UiSpec.mailReceived(time, now: Date(), zone: .current)
    }

    // MARK: Actions

    private func openCategories() {
        // surface: mail.categories
        Overlays.shared.present("mail-categories") {
            MailCategoriesPanel(categories: categories) { saved in
                categories = saved
                app.notice = "Mail categories saved."
            }
            .environment(app)
            .auditSurface("mail.categories")
        }
    }

    private func confirmDelete(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        // surface: confirm.delete-mail
        Overlays.shared.confirm(ids.count == 1 ? "Delete email?" : "Delete \(ids.count) emails?",
                                message: "This removes the mail and its summary. Existing tasks stay.",
                                action: "Delete mail") {
            Task { await remove(ids) }
        }
    }

    private func read(page: String = "") async {
        if !app.canUndo { app.notice = "" }
        loading = true
        error = ""
        moreError = ""
        defer { if !Task.isCancelled { loading = false } }
        do {
            let count = page.isEmpty ? pages : 1
            var token = page
            var loaded = page.isEmpty ? [] : items
            var seen = Set(loaded.map(\.id))
            var read = 0
            if page.isEmpty { categories = try await app.api.getMailCategories(.with { $0.name = "mailCategories" }) }
            repeat {
                let result = try await TasksConnection.mail.listMailItems(.with { $0.pageSize = 50; $0.pageToken = token })
                guard !Task.isCancelled else { return }
                loaded += result.mailItems.filter { seen.insert($0.id).inserted }
                token = result.nextPageToken
                read += 1
            } while read < count && !token.isEmpty
            pages = page.isEmpty ? read : pages + 1
            items = loaded
            nextPage = token
            if page.isEmpty, let current = items.first(where: { $0.id == expanded }) { await readSummary(current) }
            if Self.snapshotOpen, expanded.isEmpty, items.count > 1 { await toggle(items[1]) }
        } catch {
            guard !Task.isCancelled else { return }
            if page.isEmpty { self.error = describeError(error) } else { moreError = describeError(error) }
        }
    }

    private func toggle(_ item: MailApi.MailItem) async {
        if expanded == item.id {
            expanded = ""
            return
        }
        expanded = item.id
        guard summaries[item.id] == nil else { return }
        await readSummary(item)
    }

    private func readSummary(_ item: MailApi.MailItem) async {
        do {
            let full = try await TasksConnection.mail.getMailItem(.with { $0.name = "mailItems/\(item.id)" })
            summaries[item.id] = full.summary.isEmpty ? "No summary is available." : full.summary
        } catch {
            summaries[item.id] = describeError(error)
        }
    }

    // feature: mail.convert
    private func file(_ item: MailApi.MailItem, _ category: TasksApi.MailCategory?) async {
        guard busy.isEmpty else { return }
        let request = fileRequests[item.id] ?? .with {
            $0.eventId = item.id
            $0.etag = item.etag
            $0.requestId = TasksConnection.requestId()
            $0.categoryId = category?.id ?? ""
            $0.categoriesEtag = category == nil ? "" : categories.etag
        }
        fileRequests[item.id] = request
        busy = item.id
        app.notice = ""
        error = ""
        defer { busy = "" }
        do {
            let task = try await app.api.convertMailItem(request)
            guard !task.id.isEmpty else { throw NSError(domain: "Tasks", code: 2, userInfo: [NSLocalizedDescriptionKey: "Unconfirmed task creation"]) }
            withAnimation(.easeOut(duration: 0.2)) { items.removeAll { $0.id == item.id } }
            fileRequests[item.id] = nil
            summaries[item.id] = nil
            if expanded == item.id { expanded = "" }
            app.offerOpen(item.taskId.isEmpty ? "Task created in Inbox." : "Task moved to Inbox.", taskId: task.id)
            app.taskChanged()
        } catch {
            if let failure = error as? RpcStatusError, [400, 409].contains(failure.httpStatus) { fileRequests[item.id] = nil }
            app.notice = describeError(error)
        }
    }

    // feature: mail.delete
    private func remove(_ ids: [String]) async {
        busy = "delete"
        app.notice = ""
        error = ""
        defer { busy = "" }
        do {
            let result = try await TasksConnection.mail.deleteMailSummaries(.with { $0.eventIds = ids })
            let deleted = Set(result.deletedEventIds)
            withAnimation(.easeOut(duration: 0.2)) { items.removeAll { deleted.contains($0.id) } }
            app.notice = result.keptEventIds.isEmpty ? "Mail deleted. Existing tasks were kept." : "Some emails changed. Refresh before deleting them."
        } catch {
            app.notice = describeError(error)
        }
    }
}

/// A mail's category buttons ("Bills · P2"), each with its priority flag; they keep their own width.
private struct FlowChoices: View {
    let choices: [(id: String, title: String, priority: Int)]
    let disabled: (String) -> Bool
    let pick: (String) -> Void

    var body: some View {
        ForEach(choices, id: \.id) { choice in
            Button {
                pick(choice.id)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: choice.priority < 4 ? "flag.fill" : "flag")
                        .font(.system(size: 10.5))
                        .foregroundStyle(Theme.priority(choice.priority))
                    Text(choice.title).lineLimit(1)
                }
            }
            .buttonStyle(.kit(.secondary, small: true))
            .fixedSize()
            .disabled(disabled(choice.id))
            .help("Create task with \(choice.title)")
        }
    }
}

// feature: mail.categories
// ui: mail/categories
/// Mail categories (MailCategoriesDialog) as the web's dialog over the window: the title and Close, what a category
/// is, at most four rows of one existing label and a priority, Add a category, and Save under a rule.
struct MailCategoriesPanel: View {
    @Environment(AppModel.self) private var app
    let categories: TasksApi.MailCategories
    let saved: (TasksApi.MailCategories) -> Void
    @State private var drafts: [Draft]
    @State private var error = ""
    @State private var busy = false

    struct Draft: Identifiable {
        var id: Int
        var labelId: String
        var priority: Int
    }

    init(categories: TasksApi.MailCategories, saved: @escaping (TasksApi.MailCategories) -> Void) {
        self.categories = categories
        self.saved = saved
        // Set as the panel is made, so its selects open on the saved values (rule MAC-APPEAR-STATE).
        _drafts = State(initialValue: categories.categories.enumerated().map {
            Draft(id: $0.offset, labelId: $0.element.labelId, priority: Int($0.element.priority))
        })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                Text("Mail categories").font(.system(size: 19, weight: .semibold)).foregroundStyle(Palette.fg)
                Spacer(minLength: 8)
                Button { Overlays.shared.dismissSheet() } label: { Image(systemName: "xmark") }
                    .buttonStyle(.kitIcon(size: 26))
                    .help("Close")
                    .accessibilityLabel("Close")
            }
            Text("Each category is one existing Tasks label and a priority. Filing adds them and moves the task to the Tasks Inbox.")
                .font(.system(size: 13)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
                .padding(.top, 10)
            VStack(alignment: .leading, spacing: 10) {
                ForEach($drafts) { $draft in
                    HStack(spacing: 8) {
                        KitSelect(selection: $draft.labelId, options: labelOptions, placeholder: "Choose a label")
                            .frame(maxWidth: .infinity)
                        KitSelect(selection: $draft.priority, options: (1...4).map { value in
                            KitOption(value: value, title: "P\(value)", icon: value < 4 ? "flag.fill" : "flag", iconColor: Theme.priority(value))
                        }, width: 140)
                        .frame(width: 65)
                        Button {
                            drafts.removeAll { $0.id == draft.id }
                        } label: {
                            Image(systemName: "xmark")
                        }
                        .buttonStyle(.kitIcon(size: 25))
                        .help("Remove category")
                        .accessibilityLabel("Remove category")
                    }
                }
            }
            // The web's list keeps its margins when it is empty: 64 pt from the words to Add a category either way.
            .padding(.top, drafts.isEmpty ? 0 : 38)
            Button {
                drafts.append(Draft(id: (drafts.map(\.id).max() ?? 0) + 1, labelId: "", priority: 4))
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "plus").font(.system(size: 10.5, weight: .semibold))
                    Text("Add a category")
                }
                .font(.system(size: 12))
                .padding(.vertical, 5)
            }
            .buttonStyle(.kitLink)
            .disabled(busy || drafts.count >= 4)
            .help(drafts.count >= 4 ? "Up to 4" : "")
            .padding(.top, drafts.isEmpty ? 64 : 22)
            if !error.isEmpty { Text(error).font(.system(size: 12.5)).foregroundStyle(Palette.danger).padding(.top, 10) }
            Rectangle().fill(Palette.line).frame(height: 1).padding(.top, 31)
            HStack {
                Spacer()
                Button(busy ? "Saving…" : "Save") { Task { await save() } }
                    .buttonStyle(.kit(.primary))
                    .disabled(busy)
            }
            .padding(.top, 15)
        }
        .padding(.horizontal, 51)
        .padding(.vertical, 47)
        .frame(width: 520)
    }

    private var labelOptions: [KitOption<String>] {
        app.catalog.labels.map { label in
            KitOption(value: label.id, title: label.title, icon: "tag",
                      iconColor: label.color.isEmpty ? Palette.muted : Theme.color(hex: label.color))
        }
    }

    private func save() async {
        if drafts.contains(where: { $0.labelId.isEmpty }) { error = "Choose a label for each category."; return }
        if Set(drafts.map { "\($0.labelId):\($0.priority)" }).count != drafts.count { error = "That category already exists."; return }
        busy = true
        defer { busy = false }
        do {
            let result = try await app.api.updateMailCategories(.with {
                $0.mailCategories = .with {
                    $0.name = "mailCategories"
                    $0.categories = drafts.map { draft in .with { $0.labelId = draft.labelId; $0.priority = draft.priority } }
                }
                $0.updateMask = ["categories"]
                $0.etag = categories.etag
            })
            saved(result)
            Overlays.shared.dismissSheet()
        } catch {
            self.error = describeError(error)
        }
    }
}
