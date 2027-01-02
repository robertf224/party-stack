import {
    getObject,
    immutableDefinition,
    type ModuleObjects,
    type ObjectAssembly,
    type ObjectOwner,
} from "@party-stack/ontology-spec";

type Rows = Record<string, Record<string, unknown>[]>;
function append(previous: ModuleObjects | undefined, values: Rows): ModuleObjects {
    if (!previous) return values;
    if (Array.isArray(previous)) return [...previous, { values }];
    return [{ values: previous as Rows }, { values }];
}

/** Keep declarations local to this invocation of build. Reusing an immutable
 * implementation in a second build must never inherit the first one's rows. */
export function objectAssembly() {
    const desired = new Map<object, Rows>();
    let closed = false;
    const object = (owner: ObjectOwner, name: string, properties: Record<string, unknown>) => {
        if (closed) throw new TypeError("The module build has finished.");
        if (
            !("ontology" in owner) ||
            "adapter" in owner ||
            "upstream" in owner ||
            "compose" in owner ||
            "lexical" in owner ||
            "release" in owner
        )
            throw new TypeError("Declare objects on their concrete implementation.");
        const schema = owner.ontology.objectTypes.find((type) => type.name === name);
        if (!schema) throw new TypeError("Unknown managed object type " + name + ".");
        const row = immutableDefinition(properties);
        const id = row[schema.primaryKey];
        if (typeof id !== "string" && typeof id !== "number")
            throw new TypeError("Expected managed object key " + schema.primaryKey + ".");
        const fields = getObject(owner, name, id);
        const rows: Rows = desired.get(owner) ?? Object.create(null);
        (rows[name] ??= []).push(row);
        desired.set(owner, rows);
        return fields;
    };
    return {
        scope: Object.freeze({ object: object as ObjectAssembly["object"] }),
        finish<T extends Readonly<Record<string, unknown>>>(outputs: T): T {
            closed = true;
            if (outputs && typeof outputs.then === "function")
                throw new TypeError("Module assembly must be synchronous.");
            if (!desired.size) return outputs;
            // Walk only graph edges. User values, handler code and schema
            // fields cannot smuggle a declaration into another instance.
            const seen = new Map<object, object>();
            const visit = (value: unknown, group = false): unknown => {
                if (!value || typeof value !== "object") return value;
                const hit = seen.get(value);
                if (hit) return hit;
                seen.set(value, value);
                const props = value as Record<string, unknown>;
                const fields = group ? Object.keys(props) : ["bindings", "locals", "provider"];
                let copy: Record<string, unknown> | undefined;
                for (const key of fields) {
                    if (!Object.hasOwn(props, key)) continue;
                    const child = visit(props[key], !group && key !== "provider");
                    if (child !== props[key]) {
                        copy ??= { ...props };
                        Object.defineProperty(copy, key, { value: child, enumerable: true });
                    }
                }
                const rows = desired.get(value);
                if (rows) {
                    desired.delete(value);
                    copy ??= { ...props };
                    copy.objects = append(props.objects as ModuleObjects | undefined, rows);
                }
                if (!copy) return value;
                const result = immutableDefinition(copy);
                seen.set(value, result);
                return result;
            };
            const result = visit(outputs, true);
            if (desired.size)
                throw new TypeError(
                    "Managed object owner must be reachable from an export. Declare on the final implementation."
                );
            return result as T;
        },
    };
}
