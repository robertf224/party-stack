import { BackendError } from "@party-stack/ontology-backend";
import { immutableDefinition, type OntologyIR, type StoredAutomation } from "@party-stack/ontology-spec";
import { AutomationDefinitionSchema } from "@party-stack/ontology-spec/effect";
import { Table, type OntologyStorageError } from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Clock, Effect, Exit, Schema, Scope, Semaphore } from "effect";
import { fingerprint } from "./identity.js";
import { observation } from "./observation.js";
import { checkSource, prepareRule, trigger } from "./rule.js";
import { retireRule } from "./runner.js";
import type { AutomationSource } from "./delivery.js";
import type { AutomationHandle, AutomationQuery } from "./types.js";

export interface AutomationCatalogHandle {
    readonly invalidate: AutomationHandle["invalidate"];
    /** Inspect one occurrence of a currently authorized rule. No action inputs. */
    readonly delivery: (id: string, key: string) => ReturnType<AutomationHandle["state"]>;
    readonly status: (
        id: string
    ) => Effect.Effect<"active" | "invalid" | "unavailable" | undefined, OntologyStorageError>;
}

const decode = Schema.decodeUnknownSync(AutomationDefinitionSchema, { onExcessProperty: "error" });
// Keep hashes, never a second copy of a query which can contain private literals.
const versions = Table.make<readonly (readonly [string, string])[]>({
    name: "party-stack:automation:catalogs",
});
const unavailable = () =>
    new BackendError({
        operation: "automation",
        kind: "Unavailable",
        message: "The saved rule is no longer current.",
        retryable: true,
        actionOutcome: "not-committed",
    });
const invalid = () =>
    new BackendError({
        operation: "automation",
        kind: "InvalidConfiguration",
        message: "Expected a named, authorized rule catalog with unique ids.",
        retryable: false,
    });

/** One complete catalog query per execution principal. Only the trusted host
 * supplies that principal and the authority to read and act. A catalog entry
 * can name a query and action, never credentials, code or an execution owner. */
export const runStoredAutomations = Effect.fn("Automation.catalog")(function* (
    {
        name,
        ontology,
        query,
    }: {
        readonly name: string;
        readonly ontology: OntologyIR;
        readonly query: AutomationQuery<StoredAutomation>;
    },
    source: AutomationSource
): Effect.fn.Return<
    AutomationCatalogHandle,
    BackendError | RuntimeError | OntologyStorageError,
    Runtime | Scope.Scope
> {
    yield* Effect.try({
        try: () => {
            checkSource(ontology, source);
            if (!name.trim()) throw invalid();
        },
        catch: (error) => (error instanceof BackendError ? error : invalid()),
    });
    const runtime = yield* Runtime;
    const { tables } = runtime;
    const catalog = "catalog:" + fingerprint([source.identity, source.backend.sourceId, ontology.id, name]);
    const slot = (id: string) => "stored:" + fingerprint([catalog, id]);
    const observer = yield* observation(catalog, query, false);
    const lifetime = yield* Scope.fork(yield* Effect.scope);
    const lock = yield* Semaphore.make(1);
    const active = new Map<
        string,
        { scope: Scope.Closeable; configuration: string; read: AutomationHandle["state"] }
    >();
    let rejected = new Set<string>();
    let ready = false;
    const current = Effect.gen(function* () {
        if (!ready) return false;
        const signal = yield* observer.current;
        return (
            !!signal &&
            signal.pending === undefined &&
            signal.claimed === undefined &&
            (signal.at === null || signal.at > (yield* Clock.currentTimeMillis))
        );
    });
    const guard = (id: string, configuration: string) =>
        Effect.gen(function* () {
            // A write can land after the scheduler chose the child, even between
            // two actions of the same batch. Never drain a known stale selection.
            if (
                !(yield* current.pipe(Effect.mapError(unavailable))) ||
                active.get(id)?.configuration !== configuration
            )
                return yield* unavailable();
        });
    const compile = (item: StoredAutomation) => {
        if (item.revision !== undefined && typeof item.revision !== "string") throw invalid();
        const rule = immutableDefinition(decode(item.definition));
        const version = fingerprint([item.revision, trigger(rule)]);
        const key = slot(item.id);
        const configuration = version + "/" + String(rule.concurrency ?? 1);
        const install = prepareRule(ontology, source, key, rule, guard(item.id, configuration));
        return { version, configuration, key, install };
    };
    const reconcile = Effect.gen(function* () {
        if (!(yield* observer.claim())) return;
        ready = false;
        // Leave the recovery deadline armed on loss of access. Treating a
        // failed read as an empty catalog would erase pending receipts.
        const result = yield* Effect.result(query.read);
        if (result._tag === "Failure") return;
        const { rows, next } = result.success;
        if (next !== undefined && (!Number.isSafeInteger(next) || next < 0)) return;
        const desired = new Map<string, ReturnType<typeof compile>>();
        const failures = new Set<string>();
        for (const item of rows) {
            if (
                !item ||
                typeof item.id !== "string" ||
                !item.id ||
                desired.has(item.id) ||
                failures.has(item.id)
            )
                return;
            try {
                desired.set(item.id, compile(item));
            } catch {
                // Bad user input must not take down other rules or expose its contents.
                failures.add(item.id);
            }
        }
        for (const [id, previous] of active) {
            if (desired.get(id)?.configuration === previous.configuration) continue;
            yield* Scope.close(previous.scope, Exit.void);
            active.delete(id);
        }
        // Eviction only closes scopes. An observed edit or removal retires
        // membership *durably*, even when the old rule was never opened here.
        const entries = new Map(Array.from(desired.values(), (entry) => [entry.key, entry.version]));
        const accepted = yield* tables.withTransaction(
            Effect.gen(function* () {
                if ((yield* observer.locked)?.pending !== undefined) return false;
                const previous = (yield* tables.get(versions, catalog, { forUpdate: true })) ?? [];
                let changed = entries.size !== previous.length;
                for (const [key, version] of previous) {
                    if (entries.get(key) === version) continue;
                    changed = true;
                    yield* retireRule(tables, key);
                }
                if (changed) yield* tables.put(versions, catalog, Array.from(entries));
                return true;
            })
        );
        if (!accepted) return;
        for (const [id, { configuration, install }] of desired) {
            if (active.has(id)) continue;
            const scope = yield* Scope.fork(lifetime);
            yield* install.pipe(
                Scope.provide(scope),
                Effect.onExit((exit) =>
                    Exit.isFailure(exit)
                        ? Scope.close(scope, exit)
                        : Effect.sync(() => {
                              active.set(id, { configuration, scope, read: exit.value.state });
                          })
                ),
                // A structurally valid rule can still select duplicate keys or
                // use a query rejected by its backend. Isolate that baseline,
                // but never swallow storage, registration or scheduler failures.
                Effect.catchIf(
                    (error) => error instanceof RuntimeError && error.operation === "automation.baseline",
                    () =>
                        Effect.sync(() => {
                            failures.add(id);
                        })
                )
            );
        }
        rejected = failures;
        yield* tables.withTransaction(
            Effect.gen(function* () {
                const pending = (yield* observer.locked)?.pending;
                yield* observer.checkpoint({
                    pending,
                    at: pending === undefined ? yield* observer.nextWake(next) : 0,
                });
            })
        );
        ready = true;
    });
    const runDue = lock.withPermits(1)(reconcile.pipe(Effect.provideService(Runtime, runtime)));
    yield* Scope.addFinalizer(
        lifetime,
        Effect.sync(() => {
            ready = false;
            active.clear();
        })
    );
    yield* observer.attach(runDue, { initial: runDue }).pipe(
        Scope.provide(lifetime),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(lifetime, exit) : Effect.void))
    );
    return {
        invalidate: observer.invalidate,
        delivery: (id: string, key: string) =>
            Effect.flatMap(current, (ok) => (ok && active.get(id)?.read(key)) || Effect.succeed(undefined)),
        status: (id: string) =>
            Effect.map(current, (ok) =>
                !ok
                    ? ("unavailable" as const)
                    : rejected.has(id)
                      ? ("invalid" as const)
                      : active.has(id)
                        ? ("active" as const)
                        : undefined
            ),
    };
});
