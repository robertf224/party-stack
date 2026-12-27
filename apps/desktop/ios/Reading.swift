import Foundation
import CryptoKit

// One possible shell. The application bundle contains verified data from
// the catalog, never a compiled plugin or an executable supplied by an app.
struct Reading {
    struct Document: Decodable {
        let version: Int
        let sha256, title, body: String
    }
    struct Release: Decodable {
        let app: String
        let version: Int
        struct Slots: Decodable { let reader: [Entry] }
        let views: Slots
    }

    enum Entry: Decodable {
        case portable(Tree)
        case apple(Feature)
        case unavailable
        enum Keys: CodingKey { case runtime, payload }
        init(from decoder: Decoder) throws {
            let choice = try decoder.container(keyedBy: Keys.self)
            switch try choice.decode(String.self, forKey: .runtime) {
            case "daybreak.article/1":
                self = .portable(try choice.decode(Tree.self, forKey: .payload))
            case "daybreak.ios.reader/1":
                self = .apple(try choice.decode(Feature.self, forKey: .payload))
            default:
                self = .unavailable
            }
        }
    }

    struct Feature: Decodable {
        enum Symbol: String, Decodable { case sun = "sunrise.fill", music = "headphones" }
        let label: String
        let symbol: Symbol
        let article: Tree
    }
    struct Tree: Decodable {
        struct Element: Decodable {
            enum Kind: String, Decodable { case stack, divider, text }
            struct Props: Decodable {
                enum Field: String, Decodable { case title, body }
                enum Style: String, Decodable { case heading, paragraph }
                let field: Field
                let style: Style
            }
            let type: Kind
            let props: Props?
            let children: [String]?
        }
        let root: String
        let elements: [String: Element]
        // Fold into the chosen renderer. A missing node or a shared child
        // would render a different tree from the web shell. Reject both.
        func render<A>(_ row: Document, stack: (String,[A]) -> A, line: (String) -> A,
                       text: (String,String,Element.Props.Style) -> A) throws -> A {
            var visited = Set<String>()
            func walk(_ id: String) throws -> A {
                guard let node = elements[id], visited.count < 32, visited.insert(id).inserted else {
                    throw Problem.invalid
                }
                switch node.type {
                case .divider: return line(id)
                case .stack:
                    guard let ids = node.children else { throw Problem.invalid }
                    return stack(id, try ids.map(walk))
                case .text:
                    guard let props = node.props else { throw Problem.invalid }
                    return text(id, props.field == .title ? row.title : row.body, props.style)
                }
            }
            return try walk(root)
        }
        func plainText(_ row: Document) throws -> String {
            try render(row, stack: { _, children in children.joined(separator:"\n\n") },
                       line: { _ in "———" }, text: { _, value, _ in value })
        }
    }
    enum Problem: Error { case invalid, incompatible }
    let document: Document
    let entries: [Entry]
    init(_ folder: URL) throws {
        let decoder = JSONDecoder()
        let row = try decoder.decode(Document.self, from: Data(contentsOf: folder.appendingPathComponent("Document.json")))
        let data = try Data(contentsOf: folder.appendingPathComponent("Documents.json"))
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        guard data.count <= 262144, digest == row.sha256 else { throw Problem.invalid }
        let release = try decoder.decode(Release.self, from: data)
        guard release.app == "documents", release.version == row.version else { throw Problem.invalid }
        entries = release.views.reader
        document = row
        _ = try select(native: false).tree.plainText(row)
        _ = try select(native: true).tree.plainText(row)
    }

    struct Edit: Encodable {
        let type = "edit"
        let body: String
    }
    struct Frame: Decodable { let title, body: String }
    private init(_ entries: [Entry], _ row: Document) {
        self.entries = entries
        self.document = row
    }
    // The host binds one instance to a single document subscription. An absent
    // row removes the view. No message can select a different app or version.
    func updating(_ data: Data) throws -> Reading {
        let frame = try JSONDecoder().decode(Frame.self, from: data)
        return Reading(entries, Document(version: document.version, sha256: document.sha256,
                                         title: frame.title, body: frame.body))
    }

    func select(native: Bool) throws -> (tree: Tree, feature: Feature?) {
        for entry in entries {
            switch entry {
            case .apple(let feature) where native: return (feature.article, feature)
            case .portable(let tree): return (tree, nil)
            default: continue
            }
        }
        throw Problem.incompatible
    }
}
#if !os(iOS)
// Drive the same Swift model headlessly. The verifier only knows about the
// selected row and the edit intent. It has no replica or backend credentials.
@main enum Verify {
    static func main() throws {
        let reading = try Reading(URL(fileURLWithPath: CommandLine.arguments[1]))
        guard try reading.select(native:true).feature != nil,
              try reading.select(native:false).feature == nil else { throw Reading.Problem.incompatible }
        let input = FileHandle.standardInput.readDataToEndOfFile()
        let item = try reading.updating(input)
        let document = item.document
        switch CommandLine.arguments[2] {
        case "edit":
            guard document.body == reading.document.body, document.title == reading.document.title else {
                throw Reading.Problem.invalid
            }
            let intent = Reading.Edit(body: document.body + "\n\nAdded from Swift.")
            FileHandle.standardOutput.write(try JSONEncoder().encode(intent))
        case "render":
            let rendered = try item.select(native:false).tree.plainText(document)
            FileHandle.standardOutput.write(Data(rendered.utf8))
        default: throw Reading.Problem.invalid
        }
    }
}
#endif
