import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import { makeScheduler, type SchedulerService } from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import { BackendError, classifyBackendFailure } from "./index.js";

export const maintenanceInterval = Effect.fnUntraced(function* (
    policy: false | { readonly intervalMs?: number } | undefined
) {
    if (policy === false) return false as const;
    const interval = policy?.intervalMs ?? 60_000;
    if (!Number.isSafeInteger(interval) || interval < 1)
        return yield* new BackendError({
            operation: "maintenance",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "Maintenance interval must be a positive integer.",
        });
    return interval;
});

// A restart must not postpone the sweep. Keep one anchor per namespace so a
// changed interval takes effect on reopen, including a shorter retention policy.
const progress = Table.make<{ at: number }>({ name: "party-stack:backend:maintenance" });

export const scheduleMaintenance = Effect.fnUntraced(function* (
    options: { tables: TablesService; namespace: string; scheduler?: SchedulerService },
    maintenance: Effect.Effect<void, BackendError>,
    interval: number | false
) {
    if (interval === false) return;
    const { tables, namespace } = options;
    const scheduler = options.scheduler ?? (yield* makeScheduler(tables));
    const next = Effect.map(tables.get(progress, namespace), (row) => (row ? row.at + interval : null));
    const advance = Effect.gen(function* () {
        yield* tables.put(progress, namespace, { at: yield* Clock.currentTimeMillis });
        yield* scheduler.refresh;
    });
    const install = Effect.gen(function* () {
        yield* tables.withTransaction(
            Effect.gen(function* () {
                if (!(yield* tables.get(progress, namespace, { forUpdate: true })))
                    yield* tables.put(progress, namespace, { at: yield* Clock.currentTimeMillis });
            })
        );
        yield* scheduler.register(JSON.stringify(["backend", namespace, "maintenance"]), {
            next,
            runDue: Effect.gen(function* () {
                const at = yield* next;
                if (at === null || at > (yield* Clock.currentTimeMillis)) return;
                // Collection may perform byte IO. Only advance after the pass succeeds.
                yield* maintenance;
                yield* tables.withTransaction(advance);
            }),
        });
        if (!options.scheduler) yield* scheduler.start;
    });
    yield* install.pipe(Effect.mapError((cause) => classifyBackendFailure("maintenance", cause)));
});
