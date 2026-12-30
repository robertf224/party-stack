import { handleTypes } from "@party-stack/ontology-spec/utils";
import { collectReferences } from "@party-stack/ontology-storage";
import { Runtime } from "@party-stack/runtime";
import { Effect, Predicate } from "effect";
import { BackendError } from "./errors.js";
import { CurrentUser, CurrentActionAuthorization } from "./policy.js";
import type { Projection } from "./ivm/authorized.js";
import type { OwnedReadTransaction } from "./owned.js";
import type { OntologyIR, Subscription } from "@party-stack/ontology-spec";
import type { Key, OntologyStorageError } from "@party-stack/ontology-storage";
import type { TablesService } from "@party-stack/ontology-storage/tables";
import type { Scope } from "effect";

interface Target {
    readonly objectType: string;
    readonly key: Key;
    readonly kind: "put" | "delete";
    readonly value?: Record<string, unknown>;
}

interface SubscriptionCreator {
    readonly user: import("@party-stack/ontology-spec/utils").UserId;
    /** Bound only for the duration of this action, never stored with the handle. */
    readonly request: OntologyIR;
    readonly projection: Projection;
}
interface Draft extends SubscriptionCreator {
    readonly definition: unknown;
}
/** Only a trusted owner can install this participant. It sees the final
 * object once per transaction, including deletes through retention. */
export interface SubscriptionWriter {
    /** Resolve the creator outside the write transaction. This may need
     * to contact an external identity provider. */
    readonly project: (
        user: SubscriptionCreator["user"],
        request: Projection
    ) => Effect.Effect<Projection, BackendError>;
    readonly commit: (
        owner: { readonly objectType: string; readonly key: Key },
        slots: ReadonlyMap<string, { path: string; draft?: Draft }>,
        tx: OwnedReadTransaction
    ) => Effect.Effect<void, BackendError | OntologyStorageError>;
}

const invalid = (message: string, kind: BackendError["kind"] = "InvalidRequest") =>
    new BackendError({
        operation: "subscribe",
        kind,
        message,
        retryable: false,
        actionOutcome: "not-committed",
    });

/** Issuance is local to an action attempt. The caller cannot supply an id
 * or choose a principal. Retrying a committed invocation returns its receipt. */
export function subscriptionDrafts(creator?: SubscriptionCreator) {
    const drafts = new Map<string, Draft>();
    const subscribe = (definition: unknown): Effect.Effect<Subscription, BackendError> =>
        Effect.gen(function* () {
            if (!creator)
                return yield* invalid("A subscription needs an authenticated creator.", "Forbidden");
            const subscriptionId = crypto.randomUUID();
            drafts.set(subscriptionId, { definition, ...creator });
            return { subscriptionId };
        });
    return { drafts, subscribe };
}

/** Compile the typed handle paths once. The ordinary writer and schema
 * upgrade check use the same traversal, including nested records and lists. */
export function subscriptionFields(ir: OntologyIR) {
    const types = new Map(ir.types.map((t) => [t.name, t.type]));
    const fields = new Map<
        string,
        (value?: Record<string, unknown>) => Effect.Effect<ReadonlyMap<string, string>, BackendError>
    >();
    for (const type of ir.objectTypes) {
        const properties = type.properties.filter((p) =>
            Array.from(handleTypes(p.type, types)).some((h) => h.kind === "subscription")
        );
        if (!properties.length) continue;
        fields.set(type.name, (value) =>
            Effect.gen(function* () {
                const slots = new Map<string, string>();
                if (value)
                    for (const property of properties) {
                        const handles = collectReferences(
                            ir,
                            property.type,
                            value[property.name],
                            (type, item, path) => (type.kind === "subscription" ? { item, path } : undefined),
                            [property.name]
                        );
                        for (const { item, path } of handles) {
                            const id =
                                Predicate.isObject(item) && "subscriptionId" in item
                                    ? item.subscriptionId
                                    : undefined;
                            if (typeof id !== "string" || !id || slots.has(id))
                                return yield* invalid("A subscription belongs to exactly one property.");
                            slots.set(id, JSON.stringify(path));
                        }
                    }

                return slots;
            })
        );
    }
    return fields;
}

// Only an action declaring a subscription expression can issue one.
// Do not resolve execution credentials on unrelated writes or workflow starts.
function subscribes(node: unknown): boolean {
    if (Array.isArray(node)) return node.some(subscribes);
    if (!Predicate.isObject(node)) return false;
    if ("kind" in node && node.kind === "literal") return false;
    if ("kind" in node && node.kind === "subscribe") return true;
    return Object.values(node).some(subscribes);
}
export function subscriptionOwner(ir: OntologyIR, tables: TablesService) {
    const fields = subscriptionFields(ir);
    if (!fields.size) return;
    const actions = new Set(
        ir.actionTypes
            .filter((a) => subscribes(a.program) || a.parameters.some((p) => subscribes(p.defaultValue)))
            .map((a) => a.name)
    );
    let write: SubscriptionWriter | undefined;
    const creator = Effect.fnUntraced(function* (name: string) {
        if (!write || !actions.has(name)) return;
        const user = yield* CurrentUser;
        const request = (yield* CurrentActionAuthorization)?.projection;
        if (user === undefined || !request) return;
        return { user, request: request.visible, projection: yield* write.project(user, request) };
    });
    const attach = (writer: SubscriptionWriter): Effect.Effect<void, BackendError, Scope.Scope | Runtime> =>
        Effect.acquireRelease(
            Effect.gen(function* () {
                if ((yield* Runtime).tables !== tables || write)
                    return yield* invalid(
                        "Subscriptions require one manager on the owning runtime.",
                        "InvalidConfiguration"
                    );
                write = writer;
            }),
            () =>
                Effect.sync(() => {
                    write = undefined;
                })
        );
    const reconcile = Effect.fnUntraced(function* (
        tx: OwnedReadTransaction,
        changes: ReadonlyMap<string, Target>,
        drafts?: ReturnType<typeof subscriptionDrafts>["drafts"]
    ) {
        for (const change of changes.values()) {
            const inspect = fields.get(change.objectType);
            if (!inspect) continue;
            if (!write)
                return yield* invalid("The subscription manager is unavailable.", "InvalidConfiguration");
            const value =
                change.kind === "put"
                    ? (change.value ?? (yield* tx.get(change.objectType, change.key)))
                    : undefined;
            const slots = new Map<string, { path: string; draft?: Draft }>();
            for (const [id, path] of yield* inspect(value)) {
                slots.set(id, { path, draft: drafts?.get(id) });
                drafts?.delete(id);
            }
            yield* write.commit({ objectType: change.objectType, key: change.key }, slots, tx);
        }
        if (drafts?.size) return yield* invalid("Save each new subscription on its owner.");
    });
    return { attach, reconcile, creator };
}
