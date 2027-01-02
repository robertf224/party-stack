import { pascalCase } from "change-case";
import type { ActionTypeDef, FunctionDef, OntologyIR } from "../../ir/index.js";

type Call = ActionTypeDef | FunctionDef;
const identifier = /^[$A-Z_][0-9A-Z_$]*$/i;
const keywords = new Set(
    (
        "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new return super switch this throw true try typeof var while with " +
        "implements interface let package private protected public static yield await eval arguments"
    ).split(" ")
);

const reserved = new Set([
    ...keywords,
    ..."Array Blob Record v any unknown never undefined null void number string boolean symbol bigint object".split(
        " "
    ),
]);

export function renderPropertyName(name: string): string {
    return identifier.test(name) ? name : JSON.stringify(name);
}

export function checkBinding(name: string) {
    if (keywords.has(name)) throw new TypeError("Reserved export name " + name);
    return checkTypeName(name);
}

export function checkTypeName(name: string) {
    if (!identifier.test(name))
        throw new Error("Cannot generate an invalid TypeScript type name " + JSON.stringify(name) + ".");
    return name;
}

/** Provider names belong to several namespaces. Model aliases, along with their
 * corresponding runtime codecs, share one TypeScript scope. Leave the original
 * names on the registry keys and qualified queries. */
export function modelNames(ir: Pick<OntologyIR, "types"> & Partial<OntologyIR>, output?: string) {
    const used = new Set(reserved);
    if (output) {
        if (used.has(output)) throw new TypeError("Reserved aggregate name " + output);
        used.add(checkTypeName(output));
        used.add(output + "Context");
    }
    const reserve = (base: string) => {
        let name = base;
        for (let n = 2; used.has(name); n++) name = base + n;
        used.add(name);
        return name;
    };
    const types = new Map(ir.types.map(({ name }) => [name, reserve(checkTypeName(name))]));
    const objects = new Map(
        ir.objectTypes?.map(({ name }) => [
            name,
            reserve(identifier.test(name) ? name : "Object" + pascalCase(name).replace(/[^\w$]/g, "")),
        ])
    );
    const calls = new Map<Call, { parameters: string; result: string; prefix: string }>();
    for (const call of [...(ir.actionTypes ?? []), ...(ir.functions ?? [])]) {
        const clean = pascalCase(call.name).replace(/[^\w$]/g, "");
        const prefix = identifier.test(clean) ? clean : "Call" + clean;
        calls.set(call, {
            prefix,
            parameters: reserve(prefix + "Parameters"),
            result: call.returnType ? reserve(prefix + "Return") : "void",
        });
    }
    return { types, objects, calls, reserve };
}

export type ModelNames = ReturnType<typeof modelNames>;
