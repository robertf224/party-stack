import type { TypeDef } from "../ir/generated/types.js";

/** The attachment definitions reachable from a call input. Encrypted values are opaque. */
export function* inputAttachmentTypes(
    type: TypeDef,
    types: ReadonlyMap<string, TypeDef>,
    seen = new Set<string>()
): Generator<Extract<TypeDef, { kind: "attachment" }>> {
    switch (type.kind) {
        case "attachment":
            yield type;
            return;
        case "reference": {
            const { name } = type.value;
            if (seen.has(name)) return;
            seen.add(name);
            const next = types.get(name);
            if (next) yield* inputAttachmentTypes(next, types, seen);
            return;
        }
        case "optional":
            return yield* inputAttachmentTypes(type.value.type, types, seen);
        case "list":
            return yield* inputAttachmentTypes(type.value.elementType, types, seen);
        case "map":
            return yield* inputAttachmentTypes(type.value.valueType, types, seen);
        case "struct":
            for (const field of type.value.fields) yield* inputAttachmentTypes(field.type, types, seen);
            return;
        case "union":
            for (const variant of type.value.variants) yield* inputAttachmentTypes(variant.type, types, seen);
            return;
        case "result":
            yield* inputAttachmentTypes(type.value.okType, types, seen);
            yield* inputAttachmentTypes(type.value.errType, types, seen);
    }
}
