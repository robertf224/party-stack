import { inferredKey, analyzeFields, analyzeRows, actionParameters } from "./invocations.js";
import { compileQuery, type TypedQuery } from "./query/typed.js";
import { resolveType } from "./utils/types.js";
import type { TypedOntology } from "./author.js";
import type { OntologyIR, QueryDocument } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";

/** Each row of the selected relation is one invocation. The selected field
 * names are the action parameters. Only the identity can be extra. */
export interface AutomationDefinition {
    readonly kind: "onEnter";
    readonly query: QueryDocument;
    readonly key: string;
    readonly action: string;
    /** Maximum simultaneous invocations of independent entries. Defaults to one. */
    readonly concurrency?: number;
}
/** A module can delegate to a query over approved rule objects. Those
 * objects may only contain leaf definitions, never further delegations. */
export interface AutomationCatalog {
    readonly kind: "catalog";
    readonly query: QueryDocument;
}
export interface StoredAutomation {
    readonly id: string;
    readonly definition: unknown;
    /** Distinguish recreating the same rule between two snapshots. */
    readonly revision?: string;
}
export type ModuleAutomations = Readonly<Record<string, AutomationDefinition | AutomationCatalog>>;

type Keys<R> = { [K in keyof R & string]: R[K] extends string | number ? K : never }[keyof R & string];
interface AutomationScope<O extends OntologyDefinition> {
    /** All selected entries run as the installation principal. */
    fromCatalog<R extends StoredAutomation>(
        this: void,
        query: Exclude<keyof R, keyof StoredAutomation> extends never ? TypedQuery<R[]> : never
    ): AutomationCatalog;
    onEnter<R, A extends keyof O["actionTypes"] & string, K extends Keys<R>>(
        this: void,
        query: TypedQuery<R[]>,
        effect: {
            readonly key?: K;
            readonly action: A;
            readonly concurrency?: number;
        } & (R extends O["actionTypes"][A]["parameters"]
            ? Exclude<keyof R, K | keyof O["actionTypes"][A]["parameters"]> extends never
                ? unknown
                : never
            : never)
    ): AutomationDefinition;
}
export type AutomationFactory<IR> =
    IR extends TypedOntology<infer O extends OntologyDefinition>
        ? (scope: AutomationScope<O>) => ModuleAutomations
        : never;

/** Build the same serializable rule for a module or an ordinary saved object. */
export function automationBuilder<O extends OntologyDefinition>(ir: TypedOntology<O>): AutomationScope<O>;
export function automationBuilder(ir: OntologyIR): AutomationScope<OntologyDefinition>;
export function automationBuilder(ir: OntologyIR): AutomationScope<OntologyDefinition> {
    return {
        fromCatalog(query) {
            return { kind: "catalog", query: compileQuery(query, { ir }).document };
        },
        onEnter(query, { key, action, concurrency }) {
            const document = compileQuery(query, { ir }).document;
            const identity = key ?? inferredKey(ir, document);
            if (!identity) throw new TypeError("Select a unique key for the automation.");
            return {
                kind: "onEnter",
                query: document,
                key: identity,
                action,
                ...(concurrency !== undefined && { concurrency }),
            };
        },
    };
}

/** Validate authored and decoded definitions alike. No code runs while planning a trigger. */
export function analyzeAutomation(ir: OntologyIR, rule: AutomationDefinition) {
    if (rule.kind !== "onEnter" || rule.query.inputs?.length)
        throw new TypeError("An entry trigger needs one many-row query without inputs.");
    if (
        rule.concurrency !== undefined &&
        (!Number.isSafeInteger(rule.concurrency) || rule.concurrency < 1 || rule.concurrency > 32)
    )
        throw new TypeError("Choose automation concurrency between 1 and 32.");
    const action = actionParameters(ir, rule.action);
    return { ...analyzeRows(ir, rule.query, rule.key, action.parameters), action };
}

/** A disappearing row retires its rule. A page is not a complete catalog. */
export function analyzeAutomationCatalog(ir: OntologyIR, catalog: AutomationCatalog) {
    const { root, fields } = analyzeFields(ir, catalog.query);
    const typed = (name: string) => {
        const type = fields.get(name);
        return type && resolveType(ir, type).kind;
    };
    if (
        catalog.kind !== "catalog" ||
        catalog.query.inputs?.length ||
        root.query.page ||
        typed("id") !== "string" ||
        !["struct", "unknown"].includes(typed("definition") ?? "") ||
        (fields.has("revision") && typed("revision") !== "string") ||
        Array.from(fields.keys()).some((key) => !["id", "definition", "revision"].includes(key))
    )
        throw new TypeError(
            "Select an unpaged automation catalog with id, definition and optional revision."
        );
    return root;
}
