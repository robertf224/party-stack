import { o } from "../ir/generated/builders.js";
import schema from "../ir/schema.js";
import metadata from "./ontology.js";
import type { TypedOntology } from "../author.js";
import type { FieldDef, OntologyIR, OntologyPatch, TypeDef } from "../ir/index.js";
import type { MetaOntology } from "./generated/types.js";

/** The version is a precondition. The action's invocation ID deduplicates retries. */
export type PatchOntologyParameters = { readonly expectedVersion: string } & OntologyPatch;
export type EditableMetadata = Omit<MetaOntology, "actionTypes" | "objectTypes"> & {
    objectTypes: Omit<MetaOntology["objectTypes"], "Ontology"> & {
        Ontology: MetaOntology["objectTypes"]["Ontology"] & { version: string };
    };
    actionTypes: { patchOntology: { parameters: PatchOntologyParameters; returnType: { version: string } } };
};

const text = (name: string): FieldDef => ({ name, displayName: name, type: o.string() });
const definitions = new Map(schema.types.map((def) => [def.name, def.type]));
const fields = (name: string) => {
    const type = definitions.get(name);
    if (type?.kind !== "struct") throw new TypeError("Expected a metadata struct " + name + ".");
    return type.value.fields;
};
// Editable inputs have the original optional IDs. Read rows always have IDs.
// Inline only the definition nodes lifted to rows and their identified children.
const rows = (type: TypeDef): TypeDef => {
    if (type.kind !== "list" || type.value.elementType.kind !== "ref") return type;
    const name = type.value.elementType.value.name;
    if (
        ![
            "PropertyDef",
            "ActionParameterDef",
            "ObjectTypeDef",
            "LinkTypeDef",
            "ActionTypeDef",
            "FunctionDef",
            "NamedTypeDef",
        ].includes(name)
    )
        return type;
    return o.list(o.struct(fields(name).map((f) => ({ ...f, type: rows(f.type) }))));
};
const parameters = fields("OntologyIR").map((field) => {
    if (field.type.kind !== "list") return field;
    const definitions = rows(field.type);
    return {
        ...field,
        type: o.optional(
            o.struct([
                { name: "create", displayName: "Create", type: o.optional(definitions) },
                { name: "update", displayName: "Update", type: o.optional(definitions) },
                { name: "remove", displayName: "Remove by ID", type: o.optional(o.list(o.string())) },
            ])
        ),
    };
});
const editable: OntologyIR = {
    ...metadata,
    objectTypes: metadata.objectTypes.map((obj) =>
        obj.name === "Ontology" ? { ...obj, properties: [...obj.properties, text("version")] } : obj
    ),
    actionTypes: [
        {
            name: "patchOntology",
            displayName: "Edit ontology definition",
            parameters: [text("expectedVersion"), ...parameters],
            logic: [],
            returnType: o.struct([text("version")]),
        },
    ],
};
export const editableMetadataOntology = editable as TypedOntology<EditableMetadata>;
