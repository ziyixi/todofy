import SwiftUI
import TasksKit

// feature: mail.review
/// Mail (MailPage): Todofy's mail entries, read first; a summary opens under its row; a category files it as an Inbox
/// task with that label and priority (ConvertMailItem), or plain Create task; Delete removes the mail and summary.
struct MailPage: View {
    @Environment(AppModel.self) private var app
    @State private var items: [MailApi.MailItem] = []
    @State private var nextPage = ""
    @State private var categories = TasksApi.MailCategories()
    @State private var summaries: [String: String] = [:]
    @State private var expanded = ""
    @State private var loading = false
    @State private var busy = ""
    @State private var error = ""
    @State private var status = ""
    @State private var deletion: [String]?
    @State private var settings = false
    @State private var fileRequests: [String: TasksApi.ConvertMailItemRequest] = [:]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    PageTitle(title: "Mail", subtitle: "Read first. Create an Inbox task when you need one.")
                    Spacer()
                    Button { settings = true } label: { Image(systemName: "gearshape") }
                        .help("Mail categories").disabled(!busy.isEmpty)
                    Button { Task { await read() } } label: { Image(systemName: "arrow.clockwise") }
                        .help("Refresh mail").disabled(loading || !busy.isEmpty)
                    Button("Delete shown") { deletion = items.prefix(200).map(\.id) }.disabled(items.isEmpty || !busy.isEmpty)
                }
                if !status.isEmpty { Text(status).foregroundStyle(Palette.muted).font(.callout) }
                if !error.isEmpty {
                    HStack {
                        Text(error).foregroundStyle(Palette.danger)
                        Button("Refresh") { Task { await read() } }.buttonStyle(.link)
                    }
                }
                if items.isEmpty, loading { Text("Loading mail…").foregroundStyle(Palette.muted) }
                if items.isEmpty, !loading, error.isEmpty {
                    VStack(spacing: 6) {
                        Image(systemName: "tray").font(.system(size: 26)).foregroundStyle(Palette.muted)
                        Text("No mail to review").font(.headline)
                        Text("Incoming email stays here until you decide what to do.").foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 40)
                }
                ForEach(items, id: \.id) { item in row(item) }
                if !nextPage.isEmpty {
                    Button(loading ? "Loading…" : "Load more") { Task { await read(page: nextPage) } }.disabled(loading || !busy.isEmpty)
                }
            }
            .padding(28)
            .frame(maxWidth: 900, alignment: .leading)
        }
        .background(Palette.bg)
        .task { await read() }
        .sheet(isPresented: $settings) {
            MailCategoriesSheet(categories: categories) { saved in
                categories = saved
                status = "Mail categories saved."
            }
            .environment(app)
        }
        .confirmationDialog(deletion?.count == 1 ? "Delete email?" : "Delete \(deletion?.count ?? 0) emails?",
                            isPresented: Binding(get: { deletion != nil }, set: { if !$0 { deletion = nil } })) {
            Button("Delete", role: .destructive) { Task { await remove() } }
        } message: {
            Text("This removes the mail and its summary. Existing tasks stay.")
        }
    }

    private func row(_ item: MailApi.MailItem) -> some View {
        let choices = categories.categories.compactMap { category -> (TasksApi.MailCategory, TaskLabel)? in
            guard let label = app.catalog.labels.first(where: { $0.id == category.labelId }) else { return nil }
            return (category, label)
        }
        let pending = fileRequests[item.id]?.categoryId
        return VStack(alignment: .leading, spacing: 8) {
            Button {
                Task { await toggle(item) }
            } label: {
                HStack(alignment: .top) {
                    Image(systemName: expanded == item.id ? "chevron.down" : "chevron.right").font(.system(size: 10)).padding(.top, 3)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.title.isEmpty ? "(No subject)" : item.title).font(.system(size: 13, weight: .semibold))
                        if !item.brief.isEmpty { Text(item.brief).font(.system(size: 12)).foregroundStyle(Palette.muted).lineLimit(2) }
                    }
                    Spacer()
                    if let time = item.receiveTime {
                        Text(time.formatted(date: .abbreviated, time: .shortened)).font(.caption).foregroundStyle(Palette.muted)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded == item.id {
                Text(summaries[item.id] ?? "Loading summary…")
                    .font(.system(size: 13))
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 8).fill(Palette.surface2))
            }
            HStack(spacing: 6) {
                ForEach(choices, id: \.0.id) { category, label in
                    Button("\(label.title) · P\(category.priority)") { Task { await file(item, category) } }
                        .disabled(!busy.isEmpty || loading || (pending != nil && pending != category.id))
                        .help("Create task with \(label.title) · P\(category.priority)")
                }
                Button {
                    Task { await file(item, nil) }
                } label: {
                    Label(busy == item.id ? "Saving…" : (pending != nil ? "Retry" : (item.taskId.isEmpty ? "Create task" : "Move to Inbox")),
                          systemImage: "tray.and.arrow.down")
                }
                .disabled(!busy.isEmpty || loading)
                Spacer()
                Button { deletion = [item.id] } label: { Image(systemName: "trash") }
                    .buttonStyle(.borderless)
                    .disabled(!busy.isEmpty)
                    .accessibilityLabel("Delete mail \(item.title)")
            }
            .controlSize(.small)
        }
        .padding(12)
        .card()
    }

    private func read(page: String = "") async {
        loading = true
        error = ""
        defer { loading = false }
        do {
            async let mail = TasksConnection.mail.listMailItems(.with { $0.pageSize = 50; $0.pageToken = page })
            if page.isEmpty { categories = try await app.api.getMailCategories(.with { $0.name = "mailCategories" }) }
            let result = try await mail
            items = page.isEmpty ? result.mailItems : items + result.mailItems.filter { item in !items.contains { $0.id == item.id } }
            nextPage = result.nextPageToken
        } catch {
            self.error = describeError(error)
        }
    }

    private func toggle(_ item: MailApi.MailItem) async {
        if expanded == item.id {
            expanded = ""
            return
        }
        expanded = item.id
        guard summaries[item.id] == nil else { return }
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
        error = ""
        defer { busy = "" }
        do {
            let task = try await app.api.convertMailItem(request)
            guard !task.id.isEmpty else { throw NSError(domain: "Tasks", code: 2, userInfo: [NSLocalizedDescriptionKey: "Unconfirmed task creation"]) }
            items.removeAll { $0.id == item.id }
            fileRequests[item.id] = nil
            summaries[item.id] = nil
            status = item.taskId.isEmpty ? "Task created in Inbox." : "Task moved to Inbox."
            app.taskChanged()
        } catch {
            if let failure = error as? RpcStatusError, [400, 409].contains(failure.httpStatus) { fileRequests[item.id] = nil }
            self.error = describeError(error)
        }
    }

    // feature: mail.delete
    private func remove() async {
        guard let ids = deletion else { return }
        busy = "delete"
        defer { busy = "" }
        do {
            let result = try await TasksConnection.mail.deleteMailSummaries(.with { $0.eventIds = ids })
            let deleted = Set(result.deletedEventIds)
            items.removeAll { deleted.contains($0.id) }
            deletion = nil
            status = result.keptEventIds.isEmpty ? "Mail deleted. Existing tasks were kept." : "Some emails changed. Refresh before deleting them."
        } catch {
            self.error = describeError(error)
        }
    }
}

// feature: mail.categories
/// Mail categories (MailCategoriesDialog): at most four, each one existing label and a priority.
struct MailCategoriesSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let categories: TasksApi.MailCategories
    let saved: (TasksApi.MailCategories) -> Void
    @State private var drafts: [(key: Int, labelId: String, priority: Int)] = []
    @State private var error = ""
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Mail categories").font(.headline)
            Text("Each category files a mail as an Inbox task with one label and a priority.").font(.caption).foregroundStyle(Palette.muted)
            if !error.isEmpty { Text(error).foregroundStyle(Palette.danger).font(.callout) }
            ForEach(Array(drafts.enumerated()), id: \.element.key) { index, draft in
                HStack {
                    Picker("Label", selection: Binding(get: { draft.labelId }, set: { drafts[index].labelId = $0 })) {
                        Text("Choose a label").tag("")
                        ForEach(app.catalog.labels, id: \.id) { Text($0.title).tag($0.id) }
                    }
                    Picker("Priority \(index + 1)", selection: Binding(get: { draft.priority }, set: { drafts[index].priority = $0 })) {
                        ForEach(1...4, id: \.self) { Text("P\($0)").tag($0) }
                    }
                    .frame(width: 140)
                    Button { drafts.remove(at: index) } label: { Image(systemName: "minus.circle") }.buttonStyle(.borderless)
                }
            }
            if drafts.count < 4 {
                Button("Add category") { drafts.append(((drafts.map(\.key).max() ?? 0) + 1, "", 4)) }.buttonStyle(.link)
            }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                Button("Save") { Task { await save() } }.buttonStyle(.borderedProminent).disabled(busy)
            }
        }
        .padding(20)
        .frame(width: 460)
        .onAppear { drafts = categories.categories.enumerated().map { ($0.offset, $0.element.labelId, $0.element.priority) } }
    }

    private func save() async {
        if drafts.contains(where: { $0.labelId.isEmpty }) { error = "Choose a label for each category."; return }
        if Set(drafts.map { "\($0.labelId):\($0.priority)" }).count != drafts.count { error = "Each category must be different."; return }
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
            dismiss()
        } catch {
            self.error = describeError(error)
        }
    }
}
