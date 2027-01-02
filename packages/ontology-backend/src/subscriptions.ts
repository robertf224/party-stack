import { usesSubscriptions } from "@party-stack/ontology-spec/utils";
import { Runtime } from "@party-stack/runtime";
import { Effect, Predicate } from "effect";
import { BackendError } from "./errors.js";
import { handleFields, type ChangeTarget } from "./handleFields.js";
import { CurrentUser, CurrentActionAuthorization } from "./policy.js";
import type { Projection } from "./ivm/authorized.js";
import type { OwnedReadTransaction } from "./owned.js";
import type { OntologyIR, Subscription } from "@party-stack/ontology-spec";
import type { Key, OntologyStorageError } from "@party-stack/ontology-storage";
import type { TablesService } from "@party-stack/ontology-storage/tables";
import type { Scope } from "effect";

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

// A private writer may already own a scoped grant for a single operation.
// It must validate both the definition and the final handle in its commit.
// This authority cannot issue ordinary user subscriptions.
type Issue = (definition: unknown) => Effect.Effect<Subscription, BackendError>;
interface ScopedWriter {
    readonly issue: (operation: string, definition: unknown) => ReturnType<Issue>;
    readonly commit: SubscriptionWriter["commit"];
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
export function subscriptionDrafts(creator?: SubscriptionCreator | Issue) {
    const drafts = new Map<string, Draft>();
    const subscribe = (definition: unknown): Effect.Effect<Subscription, BackendError> =>
        Effect.gen(function* () {
            if (!creator)
                return yield* invalid("A subscription needs an authenticated creator.", "Forbidden");
            if (typeof creator === "function") return yield* creator(definition);
            const subscriptionId = crypto.randomUUID();
            drafts.set(subscriptionId, { definition, ...creator });
            return { subscriptionId };
        });
    return { drafts, subscribe };
}

/** Compile the typed handle paths once. The ordinary writer and schema
 * upgrade check use the same traversal, including nested records and lists. */
export function subscriptionFields(ir: OntologyIR) {
    const fields = new Map<
        string,
        (value?: Record<string, unknown>) => Effect.Effect<ReadonlyMap<string, string>, BackendError>
    >();
    for (const [name, read] of handleFields(ir, "subscription")) {
        fields.set(name, (value) =>
            Effect.gen(function* () {
                const slots = new Map<string, string>();
                for (const { item, path } of read(value)) {
                    const id =
                        Predicate.isObject(item) && "subscriptionId" in item
                            ? item.subscriptionId
                            : undefined;
                    if (typeof id !== "string" || !id || slots.has(id))
                        return yield* invalid("A subscription belongs to exactly one property.");
                    slots.set(id, JSON.stringify(path));
                }
                return slots;
            })
        );
    }
    return fields;
}

export function subscriptionOwner(ir: OntologyIR, tables: TablesService) {
    const fields = subscriptionFields(ir);
    if (!fields.size) return;
    const actions = new Set(ir.actionTypes.filter(usesSubscriptions).map((a) => a.name));
    let write: SubscriptionWriter | ScopedWriter | undefined;
    const creator = Effect.fnUntraced(function* ({ name, id }: { name: string; id: string }) {
        if (!write || !actions.has(name)) return;
        if ("issue" in write) {
            const { issue } = write;
            return (definition: unknown) => issue(id, definition);
        }
        const user = yield* CurrentUser;
        const request = (yield* CurrentActionAuthorization)?.projection;
        if (user === undefined || !request) return;
        return { user, request: request.visible, projection: yield* write.project(user, request) };
    });
    const attach = (
        writer: SubscriptionWriter | ScopedWriter
    ): Effect.Effect<void, BackendError, Scope.Scope | Runtime> =>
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
        changes: ReadonlyMap<string, ChangeTarget>,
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
