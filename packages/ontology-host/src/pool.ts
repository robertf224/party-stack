import { BackendError } from "@party-stack/ontology-backend";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Exit, Option, RcMap, Scope } from "effect";
import { makeAdmission } from "./admission.js";

/** Concurrent acquisitions share their in-flight result. Only successful instances
 * survive idle retention. An eviction waits for an acquisition already in progress
 * at this address, including one whose original waiter was interrupted.
 *
 * The address is a value. A caller can use a string or a structured record
 * such as { user, access, ontology }. Include the complete visibility scope
 * whenever users differ. Never include credentials, open views or closures.
 * The initializer receives a snapshot owned by the activation. */
export const makeInstancePool = Effect.fn("Host.pool")(function* <
    A,
    R,
    Key extends string | object = string,
    E = BackendError,
>(open: (key: Key) => Effect.Effect<A, E, R | Scope.Scope>, options?: { readonly idleRetentionMs?: number }) {
    const ttl = options?.idleRetentionMs ?? 60_000;
    if (!Number.isSafeInteger(ttl) || ttl < 0)
        return yield* new BackendError({
            kind: "InvalidConfiguration",
            operation: "host.open",
            retryable: false,
            message: "Invalid instance retention.",
        });
    // Use the storage codec for stable field order, typed keys and explicit
    // undefined. Decoding keeps the first caller's object out of the instance.
    const addresses = Table.make<Key>({ name: "host.address" });
    const address = (value: Key) =>
        Effect.try({
            try: () => addresses.encode(value),
            catch: () =>
                new BackendError({
                    kind: "InvalidRequest",
                    operation: "host.open",
                    retryable: false,
                    message: "Expected a serializable instance address.",
                }),
        });
    type Entry = { value: A; scope: Scope.Closeable };
    const pool = yield* RcMap.make({
        idleTimeToLive: ttl,
        lookup: (key: string): Effect.Effect<Entry, E, R | Scope.Scope> =>
            Effect.gen(function* () {
                // Own the activation separately from the borrowers. Failed opens
                // must unwind even when their caller catches the error and retries
                // in the same scope. An explicit eviction also closes live owners.
                const scope = yield* Scope.fork(yield* Effect.scope);
                return yield* Scope.provide(
                    Effect.suspend(() => open(addresses.decode(key))),
                    scope
                ).pipe(
                    Effect.map((value) => ({ value, scope })),
                    Effect.onExit((exit) =>
                        Exit.isFailure(exit)
                            ? Scope.close(scope, exit).pipe(
                                  Effect.andThen(
                                      Exit.hasInterrupts(exit) ? Effect.void : RcMap.invalidate(pool, key)
                                  )
                              )
                            : Effect.void
                    )
                );
            }),
    });
    // Keep locks only while an operation is running. A long-lived reader retains
    // the resource, but doesn't prevent an explicit revocation or a local wipe.
    const locks = yield* RcMap.make({ lookup: (_key: string) => makeAdmission() });
    const acquire = (key: string) =>
        Effect.flatMap(Effect.scope, (caller) =>
            Effect.scoped(
                Effect.flatMap(RcMap.get(locks, key), (lock) =>
                    lock
                        .read(Scope.provide(RcMap.get(pool, key), caller))
                        .pipe(Effect.map((entry) => entry.value))
                )
            )
        );
    const evict = (key: string, cleanup?: Effect.Effect<void, BackendError>) =>
        Effect.scoped(
            Effect.flatMap(RcMap.get(locks, key), (lock) =>
                lock.write(
                    Effect.gen(function* () {
                        // A failed lookup never leaves a cached resource to clean up.
                        const entry = yield* RcMap.getOption(pool, key).pipe(
                            Effect.orElseSucceed(() => Option.none())
                        );
                        // Waiting for an open is cancellable. Once retirement begins the
                        // next borrower must wait for both disposal and any local wipe,
                        // even if the requesting port disconnects during deletion.
                        yield* Effect.uninterruptible(
                            Effect.gen(function* () {
                                yield* RcMap.invalidate(pool, key);
                                if (Option.isSome(entry)) yield* Scope.close(entry.value.scope, Exit.void);
                                if (cleanup) yield* cleanup;
                            })
                        );
                    })
                )
            )
        );
    return {
        get: (key: Key) => Effect.flatMap(address(key), acquire),
        invalidate: (key: Key, cleanup?: Effect.Effect<void, BackendError>) =>
            Effect.flatMap(address(key), (encoded) => evict(encoded, cleanup)),
    };
});
