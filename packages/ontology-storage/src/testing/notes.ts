import { implementOntology, inputPath, Type, Expression, recordExpression } from "@party-stack/ontology-spec";
import type { OntologyIR, OntologyRevision, TypeDef } from "@party-stack/ontology-spec";

const string = Type.string({});
const field = (name: string, type: TypeDef, id?: string) => ({
    name,
    displayName: name,
    type,
    ...(id && { id }),
});
const assign = (property: string, input = property) => ({ property: [property], value: inputPath(input) });
const pin = { property: ["pinned"], value: Expression.literal({ value: false }) };
export function notes(revision: string, body: string, type: TypeDef = string): OntologyRevision {
    const pinned = revision !== "1";
    const data = field(body, type, "text");
    const input = field(body, type, "edit-text");
    const id = field("id", string);
    const ref = field("note", Type.objectReference({ objectType: "Note" }));
    const ontology: OntologyIR = {
        types: [],
        linkTypes: [],
        functions: [],
        objectTypes: [
            {
                name: "Note",
                displayName: "Note",
                pluralDisplayName: "Notes",
                primaryKey: "id",
                properties: [id, data, ...(pinned ? [field("pinned", Type.boolean({}))] : [])],
            },
        ],
        actionTypes: [
            {
                name: "create",
                displayName: "Create",
                parameters: [id, input],
                program: {
                    kind: "atomic" as const,
                    edits: [
                        {
                            kind: "createObject",
                            value: {
                                objectType: "Note",
                                values: [assign("id"), assign(body), ...(pinned ? [pin] : [])],
                            },
                        },
                    ],
                },
            },
            {
                name: "edit",
                displayName: "Edit",
                parameters: [ref, input],
                program: {
                    kind: "atomic" as const,
                    edits: [
                        { kind: "updateObject", value: { object: { name: "note" }, values: [assign(body)] } },
                    ],
                },
            },
            ...(pinned
                ? [
                      {
                          name: "pin",
                          displayName: "Pin",
                          parameters: [ref],
                          program: {
                              kind: "atomic" as const,
                              edits: [
                                  {
                                      kind: "updateObject" as const,
                                      value: {
                                          object: { name: "note" },
                                          values: [
                                              {
                                                  property: ["pinned"],
                                                  value: Expression.literal({ value: true }),
                                              },
                                          ],
                                      },
                                  },
                              ],
                          },
                      },
                  ]
                : []),
        ],
    };
    return { revision, ontology };
}
export const v1 = notes("1", "body");
export const v2 = notes("2", "content");
export const contentAndPins = implementOntology(v2.ontology, {
    ...v2,
    migrations: [
        {
            from: v1,
            id: "content-and-pins",
            objects: {
                Note: recordExpression({
                    id: inputPath("id"),
                    content: inputPath("body"),
                    pinned: pin.value,
                }),
            },
        },
    ],
});
