import { immutableDefinition } from "./module.js";
import { resolveType } from "./utils/types.js";
import type { ModuleExports } from "./composition.js";
import type { OntologyIR } from "./ir/index.js";

type Names<T> = NonNullable<T> extends readonly (infer K extends string)[] ? K : never;
export type HttpEndpoint<IR extends OntologyIR = OntologyIR> =
    | {
          readonly actionType: Names<ModuleExports<IR>["actionTypes"]>;
          readonly callback?: { readonly url: string };
          readonly function?: never;
      }
    | {
          readonly function: Names<ModuleExports<IR>["functions"]>;
          readonly actionType?: never;
          readonly callback?: never;
      };

export interface HttpRouter {
    readonly ontology: string;
    readonly routes: Readonly<Record<string, HttpEndpoint>>;
}

/** Return a portable description. HTTP is reachable only after an explicit
 * mount. The installation supplies a session and the exact authority. */
export function router<const IR extends OntologyIR>(
    ontology: IR,
    routes: Readonly<Record<string, HttpEndpoint<NoInfer<IR>>>>
): HttpRouter {
    if (!ontology.id) throw new TypeError("A router requires an ontology ID.");
    for (const [path, endpoint] of Object.entries(routes)) {
        if (!/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)?$/u.test(path))
            throw new TypeError("Expected an exact route path.");
        if (endpoint.actionType !== undefined) {
            const action = ontology.actionTypes.find((a) => a.name === endpoint.actionType);
            if (!action || endpoint.function !== undefined) throw new TypeError("Invalid endpoint action.");
            if (endpoint.callback) {
                const input = action.parameters.find((p) => p.name === endpoint.callback!.url);
                if (!input || resolveType(ontology, input.type).kind !== "string")
                    throw new TypeError("A callback URL requires a string parameter.");
            }
        } else {
            const fn = ontology.functions.find((f) => f.name === endpoint.function);
            if (
                !fn ||
                resolveType(ontology, fn.returnType).kind === "stream" ||
                endpoint.callback !== undefined
            )
                throw new TypeError("Expected a single-result function.");
        }
    }
    return immutableDefinition({ ontology: ontology.id, routes });
}
