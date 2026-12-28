import { deploy } from "@party-stack/ontology-backend/owned";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { buildModule, revisionOf } from "@party-stack/ontology-storage/module";
import { Runtime, type RuntimeService } from "@party-stack/runtime";
import { Context, Effect } from "effect";
import { connectOntology } from "../spec/index.js";
import { connectError, type ConnectError } from "./errors.js";
import { migrateConnectCredentials } from "./migrate.js";
import { inventory } from "./module.js";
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

type Records = {
    ServiceInstance: ServiceInstanceRecord;
    OAuthApplication: OAuthApplicationRecord & { refreshBeforeMs?: number };
    OAuthConnection: OAuthConnectionRecord & {
        owner?: string;
        renewAt?: OAuthConnectionRecord["accessTokenExpiresAt"];
    };
    OAuthAuthorizationAttempt: OAuthAuthorizationAttemptRecord;
    ApiKeyConnection: ApiKeyConnectionRecord & { owner?: string };
    ExternalSessionConnection: ExternalSessionConnectionRecord & { owner?: string };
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
        bindings: Pick<DeployOptions, "externalActions" | "externalFunctions" | "mutators">;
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
    const release =
        implementation?.release ??
        (yield* Effect.try({
            try: () => buildModule({ ...inventory, ontology: ir }),
            catch: () => connectError("Configuration", "Invalid Connect inventory implementation."),
        }));
    // Adopt unversioned version-4 stores in place. The credential encryption
    // namespace does not depend on the release or the physical generation.
    const installation = yield* deploy(release, {
        ...implementation?.bindings,
        maintenance: options.maintenance,
        namespace: JSON.stringify([options.namespace, "connect", 4]),
        adopt: [revisionOf(ir).revision],
    }).pipe(Effect.provideService(Runtime, options.runtime));
    const backend = yield* installation.open;
    const store = connectStore(backend.storage);
    yield* protect(
        migrateConnectCredentials({ tables: options.runtime.tables, namespace: options.namespace, ir, store })
    );
    return { store, backend };
});

export const makeConnectStore = Effect.fn("Connect.store")(function* (
    options: Parameters<typeof makeConnectPersistence>[0]
) {
    return (yield* makeConnectPersistence(options)).store;
});
