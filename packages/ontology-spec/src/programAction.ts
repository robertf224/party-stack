import * as s from "./author.js";
import { type DeliveryPlan } from "./delivery.js";
import { checkArguments } from "./invocations.js";
import { handleTypes, resolveType } from "./utils/types.js";
import type { ModuleExports } from "./composition.js";
import type { ProgramScope } from "./deliveryProgram.js";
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
     * Accept `next` in both lifecycle actions to store the continuation on
     * the run object. Deleting it or clearing the property stops delivery. */
    readonly receive?: {
        readonly accepted?: string;
        readonly changed?: string;
        readonly batch?: string;
    };
}

/** Submission is a public action. The private receiver observes only
 * deliveries started through the action types using this activity. */
export interface ProgramSource {
    readonly activity: ProgramActivity;
    readonly program: DeliveryPlan<unknown>;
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
    readonly activity: ProgramActivity;
    readonly body: ActionBody<O, P, Targets>;
    readonly receipt?: string;
    readonly [signature]?: { ontology: O; parameters: P; result: R; targets: Targets };
}

export function programAction<const K extends string = never>(
    activity: ProgramActivity,
    options?: { readonly receipt?: K }
) {
    return <O extends OntologyDefinition, P, Targets = {}>(
        body: ActionBody<NoInfer<O>, NoInfer<P>, NoInfer<Targets>>
    ): ProgramImplementation<O, P, [K] extends [never] ? void : Record<K, string>, Targets> => ({
        activity,
        body,
        ...(options?.receipt && { receipt: options.receipt }),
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
export function validateActivityReceiver(ir: OntologyIR, handler: string, batch = false) {
    const action = ir.actionTypes.find((t) => t.name === handler);
    if (!action?.program?.edits.length) throw new TypeError("Missing portable receiver " + handler + ".");
    const items = action.parameters.find((p) => p.name === "items")?.type;
    if (batch && items?.kind !== "list") throw new TypeError("A batch receiver must accept a list of items.");
    const available: Readonly<Record<string, { ir: import("./ir/index.js").TypeDef }>> = batch
        ? { ...deliveryBatchFields, items: { ir: items! } }
        : { ...deliveryFields, next: s.optional(s.subscription()) };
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
    for (const handler of [receive?.accepted, receive?.changed]) {
        const parameters = ir.actionTypes.find((a) => a.name === handler)?.parameters;
        if (!!owner !== !!parameters?.some((p) => p.name === "next"))
            throw new TypeError("Both lifecycle actions must save the next subscription on its owner.");
    }
    return owner;
}
