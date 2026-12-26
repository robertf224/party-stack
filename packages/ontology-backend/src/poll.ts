import { Clock, Effect, Option, Stream } from "effect";
import { BackendError } from "./errors.js";

/** One authorized source of invalidation hints. Reuse the same check for
 * documents covered by one dataset version. A token is opaque, scoped to
 * this binding and never a replay position. Undefined means "read again". */
export interface QueryCheck {
    readonly intervalMs: number;
    readonly version: Effect.Effect<string | undefined, BackendError>;
}

/** Construct once when opening a binding. Coalesce concurrent observations
 * and reuse a successful sample for one interval. There is no background
 * worker or persisted token. Sharing a check never shares a reader's baseline. */
export const makeQueryCheck = Effect.fnUntraced(function* (options: QueryCheck) {
    const { intervalMs } = options;
    if (!Number.isFinite(intervalMs) || intervalMs < 100) return yield* invalidInterval();
    const [sample, discard] = yield* Effect.cachedInvalidateWithTTL(options.version, intervalMs);
    return { intervalMs, version: sample.pipe(Effect.onError(() => discard)) } satisfies QueryCheck;
});

const invalidInterval = () =>
    new BackendError({
        operation: "check",
        kind: "InvalidConfiguration",
        retryable: false,
        message: "A query poll requires an interval of at least 100ms.",
    });

export function acquirePoll(intervalMs: number, maxAgeMs: number, check?: QueryCheck) {
    return Effect.gen(function* () {
        if (!Number.isFinite(intervalMs) || intervalMs < 100) return yield* invalidInterval();
        if (!check) return Stream.fromEffectRepeat(Effect.sleep(intervalMs));

        // Sample before the read. An observation taken after it could swallow
        // a write between the two. On restart the new reader has no baseline.
        const sample = check.version.pipe(
            Effect.timeoutOption(intervalMs),
            Effect.map(Option.getOrUndefined),
            Effect.catch((error) =>
                error.kind === "Unauthenticated" || error.kind === "Forbidden"
                    ? Effect.fail(error)
                    : Effect.succeed(undefined)
            )
        );
        let refreshed = yield* Clock.currentTimeMillis;
        let previous = yield* sample;
        return Stream.fromEffectRepeat(
            Effect.gen(function* () {
                const remaining = refreshed + maxAgeMs - (yield* Clock.currentTimeMillis);
                yield* Effect.sleep(maxAgeMs > 0 ? Math.max(0, Math.min(intervalMs, remaining)) : intervalMs);
                const now = yield* Clock.currentTimeMillis;
                const token = yield* sample;
                const due =
                    token === undefined ||
                    token !== previous ||
                    now < refreshed ||
                    now - refreshed >= maxAgeMs;
                previous = token;
                if (due) refreshed = now;
                return due;
            })
        ).pipe(Stream.filter(Boolean), Stream.as(undefined));
    });
}
