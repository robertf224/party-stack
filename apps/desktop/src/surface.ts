import { Schema } from "effect";
import type { Document } from "./model";

// The preview slot accepts a small, closed subset of an Ontology UI view tree.
// The host binds one visible document. The view cannot select a different object.
const element = Schema.Union([
    Schema.Struct({ type: Schema.Literal("divider") }),
    Schema.Struct({ type: Schema.Literal("stack"), children: Schema.Array(Schema.String) }),
    Schema.Struct({
        type: Schema.Literal("text"),
        props: Schema.Struct({
            field: Schema.Literals(["title", "body"]),
            style: Schema.Literals(["heading", "paragraph"]),
        }),
    }),
]);
export const ViewTree = Schema.Struct({
    root: Schema.String,
    elements: Schema.Record(Schema.String, element),
});
export type ViewTree = typeof ViewTree.Type;
export const article: ViewTree = {
    root: "article",
    elements: {
        article: { type: "stack", children: ["title", "summary"] },
        title: { type: "text", props: { field: "title", style: "heading" } },
        summary: { type: "text", props: { field: "body", style: "paragraph" } },
    },
};

export const reading: ViewTree = {
    ...article,
    elements: {
        ...article.elements,
        article: { type: "stack", children: ["title", "line", "summary"] },
        line: { type: "divider" },
    },
};

// Rendering is a fold. No DOM, React, or SDK objects cross this boundary.
export interface Catalog<A> {
    divider: (id: string) => A;
    stack: (id: string, children: readonly A[]) => A;
    text: (id: string, value: string, style: "heading" | "paragraph") => A;
}
export function renderView<A>(tree: ViewTree, row: Pick<Document, "title" | "body">, catalog: Catalog<A>): A {
    const visited = new Set<string>();
    const render = (id: string): A => {
        const node = tree.elements[id];
        if (!Object.hasOwn(tree.elements, id) || !node || visited.has(id) || visited.size >= 32)
            throw new Error("Expected a bounded, acyclic preview tree.");
        visited.add(id);
        switch (node.type) {
            case "divider":
                return catalog.divider(id);
            case "stack":
                return catalog.stack(id, node.children.map(render));
            case "text":
                return catalog.text(id, row[node.props.field], node.props.style);
        }
    };
    return render(tree.root);
}
export const plainText: Catalog<string> = {
    divider: () => "———",
    stack: (_, children) => children.join("\n\n"),
    text: (_, value) => value,
};
