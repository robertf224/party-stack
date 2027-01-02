import SwiftUI

@main
struct ReaderShell: App {
    var body: some Scene {
        WindowGroup {
            if let url = Bundle.main.resourceURL, let reading = try? Reading(url) {
                Reader(reading: reading)
            } else {
                ContentUnavailableView("Reader unavailable", systemImage: "doc.badge.ellipsis",
                    description: Text("The document or app failed verification."))
            }
        }
    }
}

private struct Block: Identifiable {
    let id: String
    let view: AnyView
}

private struct Reader: View {
    let reading: Reading
    @State private var native = true
    @Environment(\.colorScheme) private var scheme
    private var paper: Color { scheme == .dark ? Color.black : Color(red: 0.991, green: 0.977, blue: 0.943) }
    private var ink: Color { scheme == .dark ? Color.white : Color(red: 0.14, green: 0.18, blue: 0.28) }

    private func render(_ tree: Reading.Tree) throws -> Block {
        try tree.render(reading.document, stack: { id, children in
            Block(id: id, view: AnyView(VStack(alignment: .leading, spacing: 20) {
                ForEach(children) { $0.view }
            }))
        }, line: { id in
            Block(id: id, view: AnyView(Divider()))
        }, text: { id, value, style in
            let heading = style == .heading
            return Block(id: id, view: AnyView(Text(value)
                .font(heading ? .system(.largeTitle, design: .serif, weight: .semibold) : .system(.body, design: .serif))
                .lineSpacing(heading ? 0 : 5).fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(heading ? .isHeader : [])))
        })
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Image(systemName: "sun.max.fill").foregroundStyle(.orange)
                Text("Daybreak").font(.headline)
                Spacer()
                Label("Offline", systemImage: "checkmark.circle.fill").font(.subheadline).foregroundStyle(.secondary)
            }.padding(20)
            Picker("Reader", selection: $native) {
                Text("iOS").tag(true)
                Text("Portable").tag(false)
            }.pickerStyle(.segmented).padding(.horizontal, 20).padding(.bottom, 16)
            ScrollView {
                if let selected = try? reading.select(native: native),
                   let content = try? render(selected.tree) {
                    VStack(alignment: .leading, spacing: 18) {
                        if let feature = selected.feature {
                            Dawn().frame(height: 152)
                                .clipShape(RoundedRectangle(cornerRadius: 18))
                                .accessibilityHidden(true)
                            Label(feature.label, systemImage: feature.symbol.rawValue)
                                .font(.caption.weight(.bold)).tracking(1.4)
                                .foregroundStyle(scheme == .dark ? .orange : Color(red: 0.59, green: 0.28, blue: 0.14))
                        }
                        content.view
                        HStack {
                            Text("Documents v\(reading.document.version)")
                            Spacer()
                            Text(selected.feature == nil ? "Article" : "SwiftUI")
                        }.font(.footnote).foregroundStyle(.secondary).padding(.top, 6)
                    }.padding(.horizontal, 24).padding(.vertical, 8)
                }
            }
        }
        .foregroundStyle(ink).background(paper)
    }
}

private struct Dawn: View {
    var body: some View {
        Canvas { context, size in
            let w = size.width, h = size.height
            context.fill(Path(CGRect(origin:.zero,size:size)), with: .linearGradient(
                Gradient(colors:[Color(red:0.47,green:0.52,blue:0.82),Color(red:1,green:0.71,blue:0.52),Color(red:1,green:0.91,blue:0.72)]),
                startPoint:.zero,endPoint:CGPoint(x:0,y:h*0.76)))
            context.fill(Path(ellipseIn:CGRect(x:w*0.57,y:h*0.20,width:h*0.59,height:h*0.59)),with:.color(Color(red:1,green:0.92,blue:0.66)))
            func hills(_ points: [(Double, Double)], _ color: Color) {
                var p = Path()
                p.move(to:CGPoint(x:0,y:h))
                for (x,y) in points { p.addLine(to: CGPoint(x:w*x,y:h*y)) }
                p.addLine(to:CGPoint(x:w,y:h))
                p.closeSubpath()
                context.fill(p,with:.color(color))
            }
            hills([(0,0.39),(0.2,0.56),(0.34,0.48),(0.59,0.7),(0.85,0.4),(1,0.54)], Color(red:0.66,green:0.46,blue:0.57))
            hills([(0,0.6),(0.24,0.48),(0.6,0.8),(0.9,0.57),(1,0.69)], Color(red:0.37,green:0.33,blue:0.54))
            hills([(0,0.76),(0.26,0.83),(0.51,0.96),(0.8,0.81),(1,0.65)], Color(red:0.16,green:0.23,blue:0.37))
        }
    }
}
