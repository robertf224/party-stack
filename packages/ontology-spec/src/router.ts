import { immutableDefinition } from "./module.js";
import { resolveType } from "./utils/types.js";
import type { ModuleExports } from "./composition.js";
import type { OntologyIR } from "./ir/index.js";

type Names<T> = NonNullable<T> extends readonly (infer K extends string)[] ? K : never;
/** A portable projection of a verified request. The mounted principal and
 * the callable are fixed before the projection is evaluated. */
export type HttpInput =
    | "url"
    | { readonly query: string }
    | { readonly header: string }
    | { readonly body: readonly string[] };
export type HttpEndpoint<IR extends OntologyIR = OntologyIR> = {
    readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    /** Default to the JSON body unchanged. Every mapped argument is decoded
     * using the action or function schema of the authenticated view. */
    readonly parameters?: Readonly<Record<string, HttpInput>>;
} & (
    | {
          readonly actionType: Names<ModuleExports<IR>["actionTypes"]>;
          readonly idempotencyKey?: HttpInput;
          readonly function?: never;
      }
    | {
          readonly function: Names<ModuleExports<IR>["functions"]>;
          readonly actionType?: never;
          readonly idempotencyKey?: never;
      }
);

function validateInput(method: string, value: HttpInput) {
    if (value === "url") return;
    if (!value || typeof value !== "object" || Object.keys(value).length !== 1)
        throw new TypeError("Invalid HTTP input.");
    if (
        "body" in value &&
        method !== "GET" &&
        Array.isArray(value.body) &&
        value.body.every((v) => typeof v === "string" && v.length)
    )
        return;
    if ("query" in value && typeof value.query === "string" && value.query.length) return;
    if ("header" in value && typeof value.header === "string" && /^[A-Za-z0-9_-]+$/.test(value.header))
        return;
    throw new TypeError("Invalid HTTP input.");
}

type Routes = Readonly<Record<string, HttpEndpoint>>;
export interface HttpRouter<R extends Routes = Routes> {
    readonly ontology: string;
    readonly routes: R;
}

/** Return a portable description. HTTP is reachable only after an explicit
 * mount. The installation supplies a session and the exact authority. */
export function router<
    const IR extends OntologyIR,
    const R extends Readonly<Record<string, HttpEndpoint<NoInfer<IR>>>>,
>(ontology: IR, routes: R): HttpRouter<R> {
    if (!ontology.id) throw new TypeError("A router requires an ontology ID.");
    for (const [path, endpoint] of Object.entries(routes)) {
        if (!/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)?$/u.test(path))
            throw new TypeError("Expected an exact route path.");
        const method = endpoint.method ?? "POST";
        if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method) || "callback" in endpoint)
            throw new TypeError("Invalid HTTP endpoint.");
        if (method === "GET" && !endpoint.parameters)
            throw new TypeError("Supply GET parameters explicitly.");
        const target =
            endpoint.actionType !== undefined
                ? ontology.actionTypes.find((a) => a.name === endpoint.actionType)
                : ontology.functions.find((f) => f.name === endpoint.function);
        if (endpoint.actionType !== undefined) {
            if (!target || endpoint.function !== undefined) throw new TypeError("Invalid endpoint action.");
            if (method === "GET" && !endpoint.idempotencyKey)
                throw new TypeError("Supply a stable idempotency key for GET actions.");
            if (endpoint.idempotencyKey) validateInput(method, endpoint.idempotencyKey);
        } else if (
            !target?.returnType ||
            resolveType(ontology, target.returnType).kind === "stream" ||
            endpoint.idempotencyKey !== undefined
        )
            throw new TypeError("Expected a single-result function.");
        for (const [name, input] of Object.entries(endpoint.parameters ?? {})) {
            const parameter = target.parameters.find((p) => p.name === name);
            if (!parameter) throw new TypeError("Unknown HTTP parameter " + name + ".");
            if (input === "url" && resolveType(ontology, parameter.type).kind !== "string")
                throw new TypeError("A URL requires a string parameter.");
            validateInput(method, input);
        }
    }
    return immutableDefinition({ ontology: ontology.id, routes });
}
