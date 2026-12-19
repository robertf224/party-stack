import { Clock, Effect, Stream } from "effect";
import { BackendError } from "./errors.js";

/** Acquire once per authorized dataset. Return this policy from refresh for
 * each affected query. A token can suppress a poll, never grant coverage or
 * advance a replay cursor. Every demand owns its own volatile baseline. */
export const makeVersionPoll = Effect.fnUntraced(function* (options: {
    intervalMs: number;
    observe: Effect.Effect<string | undefined, BackendError>;
}) {
    const { intervalMs, observe } = options;
    if (!Number.isFinite(intervalMs) || intervalMs < 100)
        return yield* new BackendError({
            operation: "refresh",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "A version poll requires an interval of at least 100ms.",
        });
    const ticks = yield* Stream.share(
        Stream.fromEffectRepeat(
            Effect.sleep(intervalMs).pipe(
                Effect.andThen(observe.pipe(Effect.catch(() => Effect.succeed(undefined))))
            )
        ),
        { capacity: 1 }
    );
    return {
        pollIntervalMs: intervalMs,
        poll: (maxAgeMs: number) =>
            Stream.suspend(() => {
                let previous: string | undefined;
                let refreshed: number | undefined;
                return ticks.pipe(
                    Stream.mapEffect((token) =>
                        Effect.map(Clock.currentTimeMillis, (now) => {
                            const due =
                                token === undefined ||
                                token !== previous ||
                                refreshed === undefined ||
                                now < refreshed ||
                                now - refreshed >= maxAgeMs;
                            previous = token;
                            if (due) refreshed = now;
                            return due;
                        })
                    ),
                    Stream.filter(Boolean),
                    Stream.as(undefined)
                );
            }),
    };
});
