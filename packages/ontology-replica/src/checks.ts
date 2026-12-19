import { BackendError, type RefreshCheck } from "@party-stack/ontology-backend";
import { Clock, Effect, Stream } from "effect";

/** One observation per dataset and replica binding, only while someone is
 * interested. Each demand compares its own baseline. Losing it on a restart
 * costs one revalidation and cannot leave a token ahead of the cached rows. */
export const makeRefreshChecks = Effect.fnUntraced(function* (
    checks: Readonly<Record<string, RefreshCheck>> = {}
) {
    const groups = yield* Effect.forEach(Object.values(checks), (check) =>
        Effect.gen(function* () {
            if (!Number.isFinite(check.intervalMs) || check.intervalMs < 100 || !check.objectTypes.length)
                return yield* new BackendError({
                    operation: "checks",
                    kind: "InvalidConfiguration",
                    retryable: false,
                    message: "A dataset check requires object types and an interval of at least 100ms.",
                });
            const ticks = yield* Stream.share(
                Stream.fromEffectRepeat(
                    Effect.sleep(check.intervalMs).pipe(
                        Effect.andThen(
                            // An observation is never evidence of permission or data coverage.
                            // On failure fall back to the normal authorized reload.
                            check.observe.pipe(Effect.catch(() => Effect.succeed(undefined)))
                        )
                    )
                ),
                { capacity: 1 }
            );
            return { ...check, ticks };
        })
    );
    return (type: string, maxAge: number) => {
        const sources = groups.filter((g) => g.objectTypes.includes(type));
        if (!sources.length) return undefined;
        const streams = sources.map(({ ticks }) =>
            Stream.suspend(() => {
                let previous: string | undefined;
                let revalidatedAt: number | undefined;
                return ticks.pipe(
                    Stream.mapEffect((token) =>
                        Effect.map(Clock.currentTimeMillis, (now) => {
                            const refresh =
                                token === undefined ||
                                previous !== token ||
                                revalidatedAt === undefined ||
                                now < revalidatedAt ||
                                now - revalidatedAt >= maxAge;
                            previous = token;
                            if (refresh) revalidatedAt = now;
                            return refresh;
                        })
                    ),
                    Stream.filter(Boolean),
                    Stream.as(undefined)
                );
            })
        );
        return {
            intervalMs: Math.min(...sources.map((g) => g.intervalMs)),
            stream:
                streams.length === 1 ? streams[0]! : Stream.mergeAll(streams, { concurrency: "unbounded" }),
        };
    };
});
