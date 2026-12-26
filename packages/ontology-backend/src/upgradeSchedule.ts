import { configurationError } from "@party-stack/ontology-storage/driver";
import {
    prepareOnlineUpgrade,
    readUpgradeProgress,
    type OnlineUpgrade,
    type OnlineUpgradeOptions,
    type UpgradeProgress,
    type UpgradeRequest,
} from "@party-stack/ontology-storage/module";
import { transactionMode } from "@party-stack/ontology-storage/tables";
import { Clock, Deferred, Effect, Exit, Scope } from "effect";
import type { SchedulerService } from "@party-stack/runtime";

/** The deployment manifest is the source of approval. Derive wakeups from
 * the upgrade ledger instead of storing a separate queue or another cursor. */
export const openUpgrade = Effect.fnUntraced(function* (
    scheduler: SchedulerService,
    schedule: (UpgradeRequest & { readonly intervalMs?: number }) | undefined,
    options: OnlineUpgradeOptions
) {
    if (!schedule) return yield* prepareOnlineUpgrade(options);
    const { desired = "prepared", limit = 256, intervalMs = 1000 } = schedule;
    if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 1000 ||
        !Number.isSafeInteger(intervalMs) ||
        intervalMs < 1 ||
        !Number.isSafeInteger((yield* Clock.currentTimeMillis) + intervalMs) ||
        !["prepared", "active", "cancelled"].includes(desired)
    )
        return yield* configurationError("upgrade", "Invalid upgrade schedule.");
    const { tables, namespace, operationId } = options;
    if (yield* transactionMode(tables))
        return yield* configurationError("upgrade", "Register the upgrade outside a transaction.");
    const deadline = (row: UpgradeProgress | undefined) => {
        if (!row || row.phase === "active" || row.phase === "cancelled") return null;
        if (row.phase === "ready" && desired === "prepared" && row.managed?.desired !== "active") return null;
        return row.updatedAt + intervalMs;
    };
    // Install the source before reserving the layout so the reservation and
    // the first alarm can commit together. A concurrent wake must wait for
    // identity and generation checks to finish before touching this operation.
    const scope = yield* Scope.fork(yield* Effect.scope);
    const opened = yield* Deferred.make<OnlineUpgrade | undefined>();
    const source = {
        next: Effect.map(readUpgradeProgress(tables, namespace, operationId), deadline),
        runDue: Effect.gen(function* () {
            const controller = yield* Deferred.await(opened);
            if (!controller) return;
            const at = deadline(yield* controller.status);
            if (at === null || at > (yield* Clock.currentTimeMillis)) return;
            yield* controller.advance({ desired, limit });
        }),
    };
    return yield* Effect.gen(function* () {
        yield* scheduler
            .register(JSON.stringify(["backend", namespace, "upgrade", operationId]), source)
            .pipe(Scope.provide(scope));
        return yield* prepareOnlineUpgrade({ ...options, onCheckpoint: scheduler.refresh });
    }).pipe(
        Effect.onExit((exit) =>
            Exit.isSuccess(exit)
                ? Deferred.succeed(opened, exit.value)
                : Effect.andThen(Deferred.succeed(opened, undefined), Scope.close(scope, exit))
        )
    );
});
