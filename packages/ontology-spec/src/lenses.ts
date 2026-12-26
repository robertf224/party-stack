import { capitalCase } from "change-case";
import { cloneDefinition } from "./ir/clone.js";
import { compileRecord, directInputPath, inputPath, recordExpression } from "./records.js";
import { setAtPath } from "./utils/paths.js";
import type { FieldDef, ObjectTypeDef, PropertyDef } from "./ir/index.js";
import type { RecordExpression } from "./records.js";

export interface ApplyObjectTypeLensOptions {
    name: string;
    displayName?: string;
    pluralDisplayName?: string;
}

/** Lenses are ordinary struct expressions whose fields have disjoint path provenance.
 * The inverse writes a patch to a source row. It never reconstructs hidden state. */
export type Lens = RecordExpression;

function mappings(lens: Lens): Map<string, string[]> {
    const paths = new Map<string, string[]>();
    type Node = { children: Map<string, Node>; leaf?: boolean };
    const root: Node = { children: new Map() };
    if (lens.kind !== "struct") throw new Error("A lens must be a record projection.");
    for (const { name, value } of lens.value.fields) {
        const path = directInputPath(value);
        if (!path || path.some((part) => !part))
            throw new Error(`Lens field "${name}" needs a direct input path for write-back.`);
        if (!name || paths.has(name)) throw new Error(`Invalid or duplicate lens field "${name}".`);
        let node = root;
        for (const part of path) {
            if (node.leaf) throw new Error("Overlapping lens paths cannot be written independently.");
            const next: Node = node.children.get(part) ?? { children: new Map() };
            node.children.set(part, next);
            node = next;
        }
        if (node.leaf || node.children.size)
            throw new Error("Overlapping lens paths cannot be written independently.");
        node.leaf = true;
        paths.set(name, path);
    }
    return paths;
}

/** Shorthand for a checked projection, e.g. projectFields("id", { name: ["profile", "name"] }). */
export function projectFields(...fields: (string | Record<string, string | readonly string[]>)[]): Lens {
    const entries = fields.flatMap((field) =>
        typeof field === "string"
            ? [[field, inputPath(field)] as const]
            : Object.entries(field).map(([name, from]) => {
                  const [head, ...tail] = typeof from === "string" ? [from] : from;
                  if (!head) throw new Error("Lens paths must not be empty.");
                  return [name, inputPath(head, ...tail)] as const;
              })
    );
    const lens = recordExpression(Object.fromEntries(entries));
    if (lens.value.fields.length !== entries.length) throw new Error("Duplicate lens field.");
    mappings(lens);
    return lens;
}

export function applyLensToObjectType(
    source: ObjectTypeDef,
    lens: Lens,
    options: ApplyObjectTypeLensOptions
): ObjectTypeDef {
    const target = cloneDefinition(source);
    target.name = options.name;
    target.displayName = options.displayName ?? capitalCase(options.name);
    target.pluralDisplayName = options.pluralDisplayName ?? `${target.displayName}s`;
    const paths = mappings(lens);
    const rename = (name: string | undefined) =>
        [...paths].find(([, path]) => path.length === 1 && path[0] === name)?.[0];
    const primary = rename(source.primaryKey);
    if (!primary) throw new Error(`Lens selection must retain primary key "${source.primaryKey}".`);
    target.primaryKey = primary;
    if (source.title) target.title = rename(source.title);
    target.properties = [...paths].map(([name, path]): PropertyDef => {
        let fields: readonly FieldDef[] = target.properties;
        let field: FieldDef | undefined;
        let optional = false;
        for (const part of path) {
            field = fields.find((candidate) => candidate.name === part);
            if (!field) throw new Error(`Lens source path "${path.join(".")}" does not exist.`);
            optional ||= field.type.kind === "optional";
            const type = field.type.kind === "optional" ? field.type.value.type : field.type;
            fields = type.kind === "struct" ? type.value.fields : [];
        }
        const property: PropertyDef = {
            ...field!,
            name,
            displayName: name === field!.name ? field!.displayName : capitalCase(name),
        };
        if (optional && property.type.kind !== "optional")
            property.type = { kind: "optional", value: { type: property.type } };
        return property;
    });
    return target;
}

/** Check once and reuse the expression and its inverse across a batch. */
export function compileLens(lens: Lens) {
    const paths = mappings(lens);
    const read = compileRecord(lens);
    const path = (target: readonly string[]) => {
        const source = paths.get(target[0]!);
        if (!source) throw new Error(`Lens target path "${target.join(".")}" is not selected.`);
        return [...source, ...target.slice(1)];
    };
    return {
        path,
        read: (source: Record<string, unknown>) => cloneDefinition(read(source)),
        patch: <Source extends Record<string, unknown>>(
            source: Source,
            changes: Record<string, unknown>
        ): Source => {
            let result = source;
            for (const [name, value] of Object.entries(changes))
                result = setAtPath(result, path([name]), value);
            return result;
        },
    };
}

export function applyLensToObject<
    Source extends Record<string, unknown>,
    Target extends Record<string, unknown>,
>(source: Source, lens: Lens): Target {
    return compileLens(lens).read(source) as Target;
}

export function mapTargetPathToSourceWithLens(path: readonly string[], lens: Lens): string[] {
    return compileLens(lens).path(path);
}

export function applyLensPatchToObject<Source extends Record<string, unknown>>(
    source: Source,
    patch: Record<string, unknown>,
    lens: Lens
): Source {
    return compileLens(lens).patch(source, patch);
}
