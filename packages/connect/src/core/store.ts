import { activateModule, openModuleOutput } from "@party-stack/ontology-host/projection";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { buildModule, revisionOf } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { takeLocalSubscription } from "@party-stack/ontology-subscriptions/hosting";
import { Runtime, type RuntimeService } from "@party-stack/runtime";
import { workflowOntology } from "@party-stack/workflows";
import { Clock, Context, Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { connectOntology } from "../spec/index.js";
import { connectError, type ConnectError } from "./errors.js";
import { migrateConnectCredentials } from "./migrate.js";
import { inventory } from "./module.js";
import { renewalDeadline } from "./oauthAuthority.js";
import type {
    OAuthConnectionRecord,
    OAuthApplicationRecord,
    ServiceInstanceRecord,
    OAuthAuthorizationAttemptRecord,
    ApiKeyConnectionRecord,
    ExternalSessionConnectionRecord,
} from "../spec/index.js";
import type {
    DeployOptions,
    OwnedStorageService,
    OwnedReadTransaction,
    OwnedStorageTransaction,
} from "@party-stack/ontology-backend/owned";
import type { OntologyIR, ModuleRelease } from "@party-stack/ontology-spec";
import type { Query } from "@party-stack/ontology-storage";

export type Records = {
    ServiceInstance: ServiceInstanceRecord;
    OAuthApplication: OAuthApplicationRecord & { refreshBeforeMs?: number };
    OAuthConnection: OAuthConnectionRecord & {
        owner?: string;
        renewAt?: OAuthConnectionRecord["accessTokenExpiresAt"];
    };
    OAuthAuthorizationAttempt: OAuthAuthorizationAttemptRecord;
    ApiKeyConnection: ApiKeyConnectionRecord & { owner?: string; shared?: boolean };
    ExternalSessionConnection: ExternalSessionConnectionRecord & {
        owner?: string;
        credential?: import("@party-stack/ontology-spec/values").Encrypted<string>;
    };
};
/** Remote implementations may implement this boundary with trusted ontology actions.
 * transaction must atomically enforce the read/write decisions in its body.
 */
export interface ConnectStore {
    get<N extends keyof Records>(name: N, id: string): Effect.Effect<Records[N] | undefined, ConnectError>;
    put<N extends keyof Records>(name: N, value: Records[N]): Effect.Effect<void, ConnectError>;
    delete<N extends keyof Records>(name: N, id: string): Effect.Effect<void, ConnectError>;
    load<N extends keyof Records>(name: N, query: Query): Effect.Effect<Records[N][], ConnectError>;
    transaction<A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E | ConnectError, R>;
}

const protect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(() => connectError("Storage", "Connect storage operation failed.", true)));

// A resolver and the manager can both open the same installed authority.
// Keep one transaction binding per store, with the lifetime of the owner.
type Storage = Pick<OwnedStorageService, "read" | "transaction">;
const stores = new WeakMap<Storage, ConnectStore>();
export function connectTransaction(tx: OwnedStorageTransaction): ConnectStore {
    return connectStore({ read: (body) => body(tx), transaction: (body) => body(tx) });
}

export function connectStore(storage: Storage): ConnectStore {
    const prior = stores.get(storage);
    if (prior) return prior;
    // Each persistence instance has its own transaction binding. Nested calls compose;
    // concurrent effects and different Connect authorities never share a transaction.
    const CurrentTransaction = Context.Service<OwnedStorageTransaction>(
        `Connect.transaction:${crypto.randomUUID()}`
    );
    const inTransaction = <A, E, R>(body: (tx: OwnedStorageTransaction) => Effect.Effect<A, E, R>) =>
        Effect.serviceOption(CurrentTransaction).pipe(
            Effect.flatMap((current) =>
                current._tag === "Some" ? body(current.value) : storage.transaction(body)
            )
        );
    const read = <A, E, R>(body: (tx: OwnedReadTransaction) => Effect.Effect<A, E, R>) =>
        Effect.serviceOption(CurrentTransaction).pipe(
            Effect.flatMap((current) => (current._tag === "Some" ? body(current.value) : storage.read(body)))
        );
    const store: ConnectStore = {
        get: (name, id) =>
            protect(read((tx) => tx.get(name, id))).pipe(
                Effect.map((value) => value as Records[typeof name] | undefined)
            ),
        put: (name, value) => protect(inTransaction((tx) => tx.put(name, value))),
        delete: (name, id) => protect(inTransaction((tx) => tx.delete(name, id))),
        load: (name, query) =>
            protect(read((tx) => tx.loadSubset(name, query))).pipe(
                Effect.map((rows) => rows.map((row) => row.value as Records[typeof name]))
            ),
        transaction: (body) =>
            inTransaction((tx) => body.pipe(Effect.provideService(CurrentTransaction, tx))).pipe(
                Effect.catchTag("BackendError", () =>
                    Effect.fail(connectError("Storage", "Connect transaction failed.", true))
                )
            ),
    };
    stores.set(storage, store);
    return store;
}

const timing = Table.make<{ before?: number }>({ name: "party-stack:connect:renewal-settings" });
const deviceStore = Effect.fn("Connect.renewals")(function* (
    runtime: RuntimeService,
    namespace: string,
    base: ConnectStore,
    before?: number
) {
    const { tables } = runtime;
    type Account = Records["OAuthConnection"];
    // Device imports have no login timestamp. Compute the lead once when
    // importing, not on every restart or metadata update.
    const deadline = Effect.fnUntraced(function* (row: Account) {
        if (
            before === undefined ||
            row.status !== "active" ||
            !row.accessTokenExpiresAt ||
            (!row.refreshToken &&
                (yield* base.get("OAuthApplication", row.application))?.flow !== "client-credentials")
        )
            return;
        return Temporal.Instant.fromEpochMilliseconds(
            renewalDeadline(row.accessTokenExpiresAt, before, yield* Clock.currentTimeMillis)
        );
    });
    // A legacy rule scheduled by application + expiry already has a recovery
    // decision. Transfer it atomically. Never wake a terminal exchange just
    // because the owner moved to a new release.
    const upgrade = Effect.gen(function* () {
        const previous = yield* tables.get(timing, namespace, { forUpdate: true });
        if (previous && previous.before === before) return;
        const name = (kind: string) => JSON.stringify(["connect", namespace, kind]);
        const prior = previous ? undefined : yield* takeLocalSubscription(tables, name("refresh"));
        if (!previous) yield* takeLocalSubscription(tables, name("expiry"));
        if (previous?.before !== before || before !== undefined) {
            for (const row of yield* base.load("OAuthConnection", {})) {
                const pending = prior?.get(row.id);
                const same =
                    pending &&
                    row.accessTokenExpiresAt &&
                    pending.revision ===
                        JSON.stringify([row.application, row.accessTokenExpiresAt.toString()]);
                const target = yield* deadline(row);
                const renewAt =
                    !same || !target
                        ? target
                        : pending.status === "pending" || pending.status === "retrying"
                          ? Temporal.Instant.fromEpochMilliseconds(Math.max(pending.at, pending.retryAt ?? 0))
                          : undefined;
                if (row.renewAt?.epochNanoseconds !== renewAt?.epochNanoseconds)
                    yield* base.put("OAuthConnection", { ...row, renewAt });
            }
        }
        yield* tables.put(timing, namespace, { before });
    });
    yield* protect(base.transaction(upgrade));
    const put: ConnectStore["put"] = (name, value) => {
        if (name !== "OAuthConnection") return base.put(name, value);
        const row = value as Account;
        return base.transaction(
            Effect.gen(function* () {
                const previous = yield* base.get("OAuthConnection", row.id);
                const same =
                    previous &&
                    row.status === previous.status &&
                    row.application === previous.application &&
                    row.accessTokenExpiresAt?.epochNanoseconds ===
                        previous.accessTokenExpiresAt?.epochNanoseconds &&
                    row.refreshToken?.ciphertext === previous.refreshToken?.ciphertext;
                const renewAt = same ? previous.renewAt : yield* deadline(row);
                yield* base.put("OAuthConnection", { ...row, renewAt });
            })
        );
    };
    return { ...base, put };
});

/** Additional application properties are validated and preserved by the compiled ontology. */
export const makeConnectPersistence = Effect.fn("Connect.persistence")(function* (
    options: {
        runtime: RuntimeService;
        namespace: string;
        ir?: OntologyIR;
        maintenance?: { readonly intervalMs?: number };
    },
    implementation?: {
        release: ModuleRelease;
        before?: number;
        bindings: Pick<DeployOptions, "externalActions">;
    }
) {
    const ir = options.ir ?? connectOntology;
    // Compile application extensions, then check that every standard property remains compatible.
    yield* Effect.try({
        try: () => {
            for (const base of connectOntology.objectTypes) {
                const definition = ir.objectTypes.find((candidate) => candidate.name === base.name);
                if (!definition || definition.primaryKey !== base.primaryKey) throw new Error();
                for (const property of base.properties) {
                    const actual = definition.properties.find(
                        (candidate) => candidate.name === property.name
                    );
                    if (!actual || JSON.stringify(actual.type) !== JSON.stringify(property.type))
                        throw new Error();
                }
            }
            compileEffectSchemas(ir);
        },
        catch: () =>
            connectError(
                "Configuration",
                "Connect definitions must retain their standard properties and primary keys."
            ),
    });
    // A standalone store exists for importing data from stopped legacy
    // installations. Its original release has neither tasks nor providers.
    const release =
        implementation?.release ??
        (yield* Effect.try({
            try: () => buildModule({ ...inventory, ontology: ir }),
            catch: () => connectError("Configuration", "Invalid Connect inventory implementation."),
        }));
    // Adopt unversioned version-4 stores in place. The credential encryption
    // namespace does not depend on the release or the physical generation.
    const installedBy = options.runtime.owner;
    const namespace = JSON.stringify([options.namespace, "connect", 4]);
    const { backend, outputs } = yield* activateModule(release, {
        ...implementation?.bindings,
        maintenance: options.maintenance,
        namespace,
        installation: { deployment: "connect", node: "inventory", instance: namespace, installedBy },
        adopt: [revisionOf(ir).revision],
    }).pipe(Effect.provideService(Runtime, options.runtime));
    const base = connectStore(backend.storage);
    yield* protect(
        migrateConnectCredentials({
            tables: options.runtime.tables,
            namespace: options.namespace,
            ir,
            store: base,
        })
    );
    const store = implementation
        ? yield* deviceStore(options.runtime, options.namespace, base, implementation.before)
        : base;
    const activity = openModuleOutput(outputs, workflowOntology, installedBy).pipe(
        Effect.map((view) => view.backend)
    );
    return { store, backend, activity };
});

/** For migrations from a stopped, standalone credential store. Use the
 * manager's store for an inventory with installed actions and maintenance. */
export const makeConnectStore = Effect.fn("Connect.store")(function* (
    options: Parameters<typeof makeConnectPersistence>[0]
) {
    return (yield* makeConnectPersistence(options)).store;
});
