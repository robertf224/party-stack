import { inferredKey, analyzeRows, actionParameters } from "./invocations.js";
import { compileQuery, type TypedQuery } from "./query/typed.js";
import type { TypedOntology } from "./author.js";
import type { OntologyIR, QueryDocument } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";

/** Each row of the selected relation is one invocation. The selected field
 * names are the action parameters. Only the identity can be extra. */
export interface ModuleAutomation {
    readonly kind: "onEnter";
    readonly query: QueryDocument;
    readonly key: string;
    readonly action: string;
}
export type ModuleAutomations = Readonly<Record<string, ModuleAutomation>>;

type Keys<R> = { [K in keyof R & string]: R[K] extends string | number ? K : never }[keyof R & string];
interface AutomationScope<O extends OntologyDefinition> {
    onEnter<R, A extends keyof O["actionTypes"] & string, K extends Keys<R>>(
        this: void,
        query: TypedQuery<R[]>,
        effect: { readonly key?: K; readonly action: A } & (R extends O["actionTypes"][A]["parameters"]
            ? Exclude<keyof R, K | keyof O["actionTypes"][A]["parameters"]> extends never
                ? unknown
                : never
            : never)
    ): ModuleAutomation;
}
export type AutomationFactory<IR> =
    IR extends TypedOntology<infer O extends OntologyDefinition>
        ? (scope: AutomationScope<O>) => ModuleAutomations
        : never;

export function automationScope(ir: OntologyIR): AutomationScope<OntologyDefinition> {
    return {
        onEnter(query, { key, action }) {
            const document = compileQuery(query, { ir }).document;
            const identity = key ?? inferredKey(ir, document);
            if (!identity) throw new TypeError("Select a unique key for the automation.");
            return { kind: "onEnter", query: document, key: identity, action };
        },
    };
}

/** Validate authored and decoded releases alike. No code runs while planning a trigger. */
export function analyzeAutomation(ir: OntologyIR, rule: ModuleAutomation) {
    if (rule.kind !== "onEnter" || rule.query.inputs?.length)
        throw new TypeError("An entry trigger needs one many-row query without inputs.");
    const action = actionParameters(ir, rule.action);
    return { ...analyzeRows(ir, rule.query, rule.key, action.parameters), action };
}
