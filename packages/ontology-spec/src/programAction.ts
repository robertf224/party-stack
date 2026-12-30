import * as s from "./author.js";
import { compileSubscriptions, type SubscriptionBindings } from "./delivery.js";
import { buildProgram, type ProgramScope } from "./deliveryProgram.js";
import { checkArguments } from "./invocations.js";
import { handleTypes, resolveType, usesSubscriptions } from "./utils/types.js";
import type { ModuleExports } from "./composition.js";
import type { OntologyIR } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";
import type { OntologyImplementation } from "./module.js";

/** Private state is an ordinary, independently versioned ontology. Only the
 * selected contract is addressable. A callback can edit its own state
 * through portable actions. No callback receives the parent's transaction. */
export interface ProgramActivity {
    readonly name: string;
    readonly state?: Pick<OntologyImplementation, "ontology" | "version" | "indexes" | "migrations">;
    readonly exports?: Pick<ModuleExports, "objectTypes" | "actionTypes">;
    /** Action parameters select fields of the delivery event by name.
     * The private `resumeToken` parameter is a single-use token for
     * subscribe(). It is absent on completion. Clearing the subscription
     * property or deleting its owner retires the continuation. */
    readonly receive?: {
        readonly accepted?: string;
        readonly changed?: string;
        /** A successful final projection can be saved in the owner transaction.
         * Its private action declares the exact result struct it accepts. */
        readonly completed?: string;
        readonly batch?: string;
    };
}

/** Submission is a public action. The private receiver observes only
 * deliveries started through the action types using this activity. */
export interface ProgramSource {
    readonly activity: ProgramActivity;
    readonly program: SubscriptionBindings;
    /** Optional property containing the stable id in the acceptance receipt. */
    readonly receipt?: string;
}

export type ActionBody<O extends OntologyDefinition, P, Targets = {}> = (
    scope: ProgramScope<O, P, Targets>
) => Record<string, unknown> | void;

declare const signature: unique symbol;
/** Authoring only. implementation() supplies the declared action parameters
 * and lowers the body once. Only the verified program travels with a release. */
export interface ProgramImplementation<O extends OntologyDefinition, P, R, Targets = {}> {
    readonly compile: (ir: OntologyIR, action: OntologyIR["actionTypes"][number]) => ProgramSource;
    readonly [signature]?: { ontology: O; parameters: P; result: R; targets: Targets };
}

export function programAction<const K extends string = never>(
    activity: ProgramActivity,
    options?: { readonly receipt?: K }
) {
    return <O extends OntologyDefinition, P, Targets = {}>(
        body: ActionBody<NoInfer<O>, NoInfer<P>, NoInfer<Targets>>
    ): ProgramImplementation<O, P, [K] extends [never] ? void : Record<K, string>, Targets> => ({
        compile(ir, action) {
            const fields = action.parameters.map(({ name, displayName, type }) => ({
                name,
                displayName,
                type,
            }));
            return {
                activity,
                program: compileSubscriptions(ir, buildProgram(ir, fields, body)),
                ...(options?.receipt && { receipt: options.receipt }),
            };
        },
    });
}

/** The complete, closed set of fields a private action may receive. */
export const deliveryFields = {
    id: s.string(),
    action: s.string(),
    requestedBy: s.optional(s.string()),
    status: s.oneOf([
        "pending",
        "running",
        "waiting",
        "sleeping",
        "retrying",
        "completed",
        "failed",
        "uncertain",
    ]),
    step: s.integer(),
    steps: s.integer(),
    attempts: s.integer(),
    createdAt: s.timestamp(),
    updatedAt: s.timestamp(),
    wakeAt: s.optional(s.timestamp()),
    finishedAt: s.optional(s.timestamp()),
    failure: s.optional(s.string()),
};

// Validate the closed event shape at package time. A release cannot add a
// parameter for private continuation data by naming it on a receiver.
export const deliveryBatchFields = {
    id: s.string(),
    batchId: s.string(),
    requestedBy: s.optional(s.string()),
    step: s.integer(),
    offset: s.integer(),
};
export function validateActivityReceiver(
    ir: OntologyIR,
    handler: string,
    kind: keyof NonNullable<ProgramActivity["receive"]>
) {
    const action = ir.actionTypes.find((t) => t.name === handler);
    if (!action?.program?.edits.length) throw new TypeError("Missing portable receiver " + handler + ".");
    const items = action.parameters.find((p) => p.name === "items")?.type;
    if (kind === "batch" && items?.kind !== "list")
        throw new TypeError("A batch receiver must accept a list of items.");
    const result = action.parameters.find((p) => p.name === "result")?.type;
    if (kind === "completed" && (!result || resolveType(ir, result).kind !== "struct"))
        throw new TypeError("A completion receiver must accept a result struct.");
    const available: Readonly<Record<string, { ir: import("./ir/index.js").TypeDef }>> =
        kind === "batch"
            ? { ...deliveryBatchFields, items: { ir: items! } }
            : kind === "completed"
              ? { ...deliveryFields, result: { ir: result! } }
              : { ...deliveryFields, resumeToken: s.optional(s.string()) };
    const fields = new Map(
        action.parameters.map(({ name }) => {
            if (!Object.hasOwn(available, name)) throw new TypeError("Unknown event parameter " + name + ".");
            return [name, available[name]!.ir] as const;
        })
    );
    checkArguments(ir, action.parameters, fields);
}

/** A private activity can store the next subscription on its own record.
 * Its only handle is the queue's owner. Infer the slot from the schema,
 * just as for ordinary subscription properties. */
export function activityOwner({ state, receive }: ProgramActivity) {
    if (!state) return;
    const ir = state.ontology;
    const named = new Map(ir.types.map((t) => [t.name, t.type]));
    let owner: { objectType: string; property: string } | undefined;
    for (const object of ir.objectTypes) {
        for (const field of object.properties) {
            if (!Array.from(handleTypes(field.type, named)).some((t) => t.kind === "subscription")) continue;
            const type = resolveType(ir, field.type);
            const pk = object.properties.find((p) => p.name === object.primaryKey);
            if (
                owner ||
                !pk ||
                resolveType(ir, pk.type).kind !== "string" ||
                type.kind !== "optional" ||
                resolveType(ir, type.value.type).kind !== "subscription"
            )
                throw new TypeError(
                    "A delivery needs a single optional subscription on a string-keyed owner."
                );
            owner = { objectType: object.name, property: field.name };
        }
    }
    if (receive?.completed && !owner)
        throw new TypeError("A completion receiver requires a subscription owner.");
    for (const handler of [receive?.accepted, receive?.changed]) {
        const action = ir.actionTypes.find((a) => a.name === handler);
        const token = action?.parameters.some((p) => p.name === "resumeToken");
        if (!!owner !== !!token || (owner && (!action || !usesSubscriptions(action))))
            throw new TypeError("Both lifecycle actions must subscribe to the continuation on its owner.");
    }
    return owner;
}
