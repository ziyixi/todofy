import SwiftUI
import TasksKit

// feature: task.description.markdown
/// A task description rendered as the web's DescriptionMarkdown renders it (GitHub-flavoured Markdown without HTML):
/// paragraphs, headings, bullet, numbered and task lists, quotes, code blocks, rules, and inline emphasis, code and
/// links. Images show their alt text only.
struct MarkdownText: View {
    let text: String
    var size: CGFloat = 13.5

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(Array(MarkdownBlock.parse(text).enumerated()), id: \.offset) { _, block in
                view(block)
            }
        }
        .tint(Palette.accent)
        .textSelection(.enabled)
    }

    @ViewBuilder
    private func view(_ block: MarkdownBlock) -> some View {
        switch block {
        case let .paragraph(text):
            inline(text).font(.system(size: size)).foregroundStyle(Palette.fg2).lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
        case let .heading(level, text):
            inline(text).font(.system(size: level == 1 ? size + 4 : (level == 2 ? size + 2 : size), weight: .semibold))
                .foregroundStyle(Palette.fg)
                .padding(.top, 2)
        case let .item(marker, depth, text):
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                switch marker {
                case .bullet:
                    Circle().fill(Palette.tick).frame(width: 4.5, height: 4.5).offset(y: -2.5).frame(width: 10)
                case let .number(value):
                    Text("\(value).").font(.system(size: size)).monospacedDigit().foregroundStyle(Palette.subtle).frame(minWidth: 14, alignment: .trailing)
                case let .task(done):
                    Image(systemName: done ? "checkmark.square.fill" : "square").font(.system(size: size - 1))
                        .foregroundStyle(done ? Palette.accent : Palette.tick).frame(width: 14)
                }
                inline(text).font(.system(size: size)).foregroundStyle(Palette.fg2).lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, CGFloat(depth) * 18 + 2)
        case let .quote(text):
            inline(text).font(.system(size: size)).foregroundStyle(Palette.muted).lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Palette.border).frame(width: 3) }
        case let .code(text):
            Text(text).font(.system(size: size - 1.5, design: .monospaced)).foregroundStyle(Palette.fg2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8).fill(Palette.line))
        case .rule:
            Rectangle().fill(Palette.line).frame(height: 1).padding(.vertical, 4)
        }
    }

    /// Inline Markdown through Foundation's parser; code spans get the code font and a soft fill.
    private func inline(_ source: String) -> Text {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace,
                                                              failurePolicy: .returnPartiallyParsedIfPossible)
        guard var value = try? AttributedString(markdown: MarkdownBlock.withoutImages(source), options: options) else {
            return Text(source)
        }
        for run in value.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                value[run.range].swiftUI.font = .system(size: size - 1.5, design: .monospaced)
                value[run.range].swiftUI.backgroundColor = Palette.line
            }
            if run.link != nil {
                value[run.range].swiftUI.foregroundColor = Palette.accent
                value[run.range].swiftUI.underlineStyle = .single
            }
        }
        return Text(value)
    }
}

/// One block of a Markdown description.
enum MarkdownBlock: Equatable {
    enum Marker: Equatable {
        case bullet
        case number(Int)
        case task(Bool)
    }

    case paragraph(String)
    case heading(Int, String)
    case item(Marker, depth: Int, String)
    case quote(String)
    case code(String)
    case rule

    /// Splits the text into blocks. Lines of a paragraph join with a space (Markdown's soft break); a line ending in
    /// two spaces or a backslash keeps its break.
    static func parse(_ text: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var quote: [String] = []
        var code: [String]?

        func flush() {
            if !paragraph.isEmpty { blocks.append(.paragraph(join(paragraph))) }
            if !quote.isEmpty { blocks.append(.quote(join(quote))) }
            paragraph = []
            quote = []
        }

        for raw in text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n") {
            let line = raw.replacingOccurrences(of: "\t", with: "    ")
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if var lines = code {
                if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                    blocks.append(.code(lines.joined(separator: "\n")))
                    code = nil
                } else {
                    lines.append(line)
                    code = lines
                }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flush()
                code = []
                continue
            }
            if trimmed.isEmpty {
                flush()
                continue
            }
            if ["---", "***", "___"].contains(trimmed.replacingOccurrences(of: " ", with: "")), paragraph.isEmpty {
                flush()
                blocks.append(.rule)
                continue
            }
            if let heading = heading(trimmed) {
                flush()
                blocks.append(heading)
                continue
            }
            if trimmed.hasPrefix(">") {
                if !paragraph.isEmpty { flush() }
                quote.append(String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces))
                continue
            }
            if let item = item(line) {
                flush()
                blocks.append(item)
                continue
            }
            if !quote.isEmpty { flush() }
            // A line after a list item, indented, continues the item.
            if paragraph.isEmpty, line.hasPrefix("  "), case let .item(marker, depth, text)? = blocks.last {
                blocks[blocks.count - 1] = .item(marker, depth: depth, text + " " + trimmed)
                continue
            }
            paragraph.append(line)
        }
        if let lines = code { blocks.append(.code(lines.joined(separator: "\n"))) }
        flush()
        return blocks
    }

    private static func join(_ lines: [String]) -> String {
        var out = ""
        for (index, line) in lines.enumerated() {
            let hard = line.hasSuffix("  ") || line.hasSuffix("\\")
            var text = line.trimmingCharacters(in: .whitespaces)
            if text.hasSuffix("\\") { text.removeLast() }
            out += text
            if index < lines.count - 1 { out += hard ? "\n" : " " }
        }
        return out
    }

    private static func heading(_ line: String) -> MarkdownBlock? {
        let hashes = line.prefix { $0 == "#" }.count
        guard (1...6).contains(hashes), line.dropFirst(hashes).first == " " else { return nil }
        return .heading(hashes, line.dropFirst(hashes).trimmingCharacters(in: CharacterSet(charactersIn: " #")))
    }

    private static func item(_ line: String) -> MarkdownBlock? {
        let indent = line.prefix { $0 == " " }.count
        let rest = line.dropFirst(indent)
        let depth = min(indent / 2, 4)
        if let first = rest.first, "-*+".contains(first), rest.dropFirst().first == " " {
            let body = rest.dropFirst(2)
            if body.hasPrefix("[ ] ") || body.hasPrefix("[x] ") || body.hasPrefix("[X] ") {
                return .item(.task(body.hasPrefix("[x]") || body.hasPrefix("[X]")), depth: depth, String(body.dropFirst(4)))
            }
            return .item(.bullet, depth: depth, String(body))
        }
        let digits = rest.prefix { $0.isNumber }
        if !digits.isEmpty, digits.count <= 9, let number = Int(digits) {
            let after = rest.dropFirst(digits.count)
            if let mark = after.first, mark == "." || mark == ")", after.dropFirst().first == " " {
                return .item(.number(number), depth: depth, String(after.dropFirst(2)))
            }
        }
        return nil
    }

    /// `![alt](src)` becomes its alt text (the web shows "Image omitted" when there is none).
    static func withoutImages(_ text: String) -> String {
        guard text.contains("![") else { return text }
        let pattern = #/!\[([^\]]*)\]\([^)]*\)/#
        return text.replacing(pattern) { match in match.1.isEmpty ? "Image omitted" : String(match.1) }
    }
}
