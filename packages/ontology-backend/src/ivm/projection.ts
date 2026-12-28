import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { field } from "@party-stack/ontology-storage";
import { readField } from "@party-stack/ontology-storage/query";
import type { Expression, QuerySelection } from "@party-stack/ontology-spec";
type Value = Record<string, unknown>;

type Read = (row: Value, previous?: unknown) => unknown;
/** Compile a struct once. Reuse unchanged subtrees when, for instance, a
 * card's title changes and its menu only reads the id and permissions. */
function struct(fields: readonly { name: string; get: Read }[]) {
    return (row: Value, previous?: unknown): Value => {
        const prior = previous as Value | undefined;
        let output: Value | undefined;
        for (const { name, get } of fields) {
            const before = prior?.[name];
            const next = get(row, before);
            if (prior && equalValues(before, next)) continue;
            output ??= Object.assign(Object.create(null), prior) as Value;
            output[name] = next;
        }
        return output ?? prior ?? Object.create(null);
    };
}
function projection(e: Expression, binding: string): Read | undefined {
    if (e.kind === "literal") return () => e.value.value;
    if (e.kind === "localReference" && e.value.name === binding) return (row) => row;
    if (
        e.kind === "getAt" &&
        e.value.source.kind === "localReference" &&
        e.value.source.value.name === binding
    ) {
        const path = field(...e.value.path);
        return (row) => readField(row, path);
    }
    if (e.kind === "struct") {
        const children: { name: string; get: Read }[] = [];
        for (const { name, value } of e.value.fields) {
            const get = projection(value, binding);
            if (!get) return;
            children.push({ name, get });
        }
        return struct(children);
    }
    return;
}

export function projectFields(select: readonly QuerySelection[], binding: string) {
    const fields: { name: string; get: Read }[] = [];
    for (const part of select) {
        if (part.kind !== "field") return;
        const get = projection(part.value.expression, binding);
        if (!get) return;
        fields.push({ name: part.value.name, get });
    }
    return struct(fields);
}
