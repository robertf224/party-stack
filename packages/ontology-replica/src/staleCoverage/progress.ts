import { Effect, Scheduler } from "effect";
import { TestClock } from "effect/testing";

/** Track queued work on the test's actual scheduler. Once the replica has
 * nothing runnable, yielding more times at the same instant buys nothing.
 * Two idle turns include microtasks and zero-delay sleeps queued by a wake.
 * Keep the original upper bound so a busy loop cannot stop simulated time. */
export const withProgress = <A, E, R>(simulate: (progress: Effect.Effect<void>) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
        const parent = yield* Scheduler.Scheduler;
        let queued = 0;
        const scheduler: Scheduler.Scheduler = {
            executionMode: parent.executionMode,
            shouldYield: (fiber) => parent.shouldYield(fiber),
            makeDispatcher() {
                const dispatcher = parent.makeDispatcher();
                return {
                    scheduleTask(task, priority) {
                        queued++;
                        dispatcher.scheduleTask(() => {
                            queued--;
                            task();
                        }, priority);
                    },
                    flush: () => dispatcher.flush(),
                };
            },
        };
        const progress = Effect.gen(function* () {
            let idle = false;
            for (let step = 0; step < 40; step++) {
                yield* TestClock.adjust(0);
                yield* Effect.yieldNow;
                if (idle && queued === 0) return;
                idle = queued === 0;
            }
        });
        return yield* simulate(progress).pipe(Effect.provideService(Scheduler.Scheduler, scheduler));
    });
