import { TypeDef as Type } from "./generated/builders.js";
import type { FieldDef, NamedTypeDef, TypeDef } from "./generated/types.js";
const field = (name: string, type: TypeDef): FieldDef => ({ name, displayName: name, type });
const ref = (name: string) => Type.reference({ name });
const optional = (type: TypeDef) => Type.optional({ type });
const list = (name: string) => Type.list({ elementType: ref(name) });
const struct = (name: string, description: string, fields: FieldDef[]): NamedTypeDef => ({
    name,
    description,
    type: Type.struct({ fields }),
});
export const policyTypes: NamedTypeDef[] = [
    struct("ContextDef", "Typed trusted execution context and optional stable data-partition paths.", [
        field("type", optional(ref("TypeDef"))),
        field("partition", optional(Type.list({ elementType: Type.list({ elementType: Type.string({}) }) }))),
    ]),
    struct(
        "ActionParameterBinding",
        "A server-bound action parameter, hidden from the public parameter contract.",
        [field("parameter", Type.string({})), field("expression", ref("Expression"))]
    ),
    struct(
        "ActionPolicy",
        "Authorizes one action through a check, with optional bindings and additional mutator reads.",
        [
            field("actionType", Type.string({})),
            field("check", ref("Expression")),
            field("bind", optional(list("ActionParameterBinding"))),
            field("additionalObjects", optional(ref("QueryDocument"))),
        ]
    ),
    struct(
        "FunctionPolicy",
        "Authorizes one function and optional additional trusted implementation reads.",
        [
            field("function", Type.string({})),
            field("check", ref("Expression")),
            field("additionalObjects", optional(ref("QueryDocument"))),
        ]
    ),
    struct(
        "PolicyDef",
        "One effective policy for an ontology view; grants are evaluated under its trusted context.",
        [
            field("objects", ref("QueryDocument")),
            field("actions", optional(list("ActionPolicy"))),
            field("functions", optional(list("FunctionPolicy"))),
        ]
    ),
    struct(
        "OntologyDescriptor",
        "Singleton descriptive and execution-contract metadata for one ontology view.",
        [
            field("id", Type.string({})),
            // The singleton key is always "ontology", including for anonymous definitions.
            field("ontologyId", optional(Type.string({}))),
            field("displayName", optional(Type.string({}))),
            field("description", optional(Type.string({}))),
            field("context", optional(ref("ContextDef"))),
            field("policy", optional(ref("PolicyDef"))),
        ]
    ),
];
