import { Deferred, Effect, Exit, FiberSet, Scope } from "effect";
import { Worker, WorkerRunner } from "effect/workers";
import { WorkerError, WorkerReceiveError } from "effect/workers/WorkerError";
import type { WorkerPort } from "@party-stack/expo-worker";

export type ExpoWorkerPort = WorkerPort<unknown, unknown>;

function receivedError(cause: unknown) {
    return new WorkerError({
        reason: new WorkerReceiveError({ message: "Expo ontology worker connection failed.", cause }),
    });
}

const platform = Worker.makePlatform<ExpoWorkerPort>()({
    setup: ({ worker, scope }) =>
        Effect.as(
            Scope.addFinalizer(scope, Effect.try(() => worker.postMessage([1])).pipe(Effect.ignore)),
            worker
        ),
    listen: ({ port, emit, deferred, scope }) =>
        Effect.acquireRelease(
            Effect.sync(() => {
                let ready = false;
                const unsubscribe = port.subscribe(
                    (message) => {
                        if (!Array.isArray(message)) return;
                        if (message[0] === 0) {
                            if (ready) return;
                            ready = true;
                        }
                        emit(message);
                    },
                    (cause) => Deferred.doneUnsafe(deferred, Exit.fail(receivedError(cause)))
                );
                // Either side may finish registering its listener first. Ask the
                // runner to repeat the ready frame if its initial one was missed.
                try {
                    port.postMessage(null);
                } catch (cause) {
                    Deferred.doneUnsafe(deferred, Exit.fail(receivedError(cause)));
                }
                return unsubscribe;
            }),
            (unsubscribe) => Effect.sync(unsubscribe)
        ).pipe(Scope.provide(scope), Effect.asVoid),
});

export function withWorkerPlatform<A, E, R>(effect: Effect.Effect<A, E, R>, endpoint: ExpoWorkerPort) {
    return effect.pipe(
        Effect.provideService(Worker.WorkerPlatform, platform),
        Effect.provideService(Worker.Spawner, () => endpoint)
    );
}

export function workerRunner(endpoint: ExpoWorkerPort): WorkerRunner.WorkerRunnerPlatform["Service"] {
    function startRunner<O, I>(): Effect.Effect<WorkerRunner.WorkerRunner<O, I>, WorkerError> {
        const sendUnsafe = (_id: number, message: O) => endpoint.postMessage([1, message]);
        const run: WorkerRunner.WorkerRunner<O, I>["run"] = <A, E, R>(
            handler: (portId: number, message: I) => Effect.Effect<A, E, R> | void
        ) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const closed = yield* Deferred.make<void, WorkerError>();
                    const fibers = yield* FiberSet.make<A, E>();
                    const start = yield* FiberSet.runtime(fibers)<R>();
                    yield* Effect.acquireRelease(
                        Effect.sync(() =>
                            endpoint.subscribe(
                                (message) => {
                                    if (message === null) {
                                        endpoint.postMessage([0]);
                                    } else if (Array.isArray(message) && message[0] === 0) {
                                        const effect = handler(0, message[1] as I);
                                        if (effect) start(effect);
                                    } else if (Array.isArray(message) && message[0] === 1) {
                                        Deferred.doneUnsafe(closed, Exit.void);
                                    }
                                },
                                (cause) => Deferred.doneUnsafe(closed, Exit.fail(receivedError(cause)))
                            )
                        ),
                        (unsubscribe) => Effect.sync(unsubscribe)
                    );
                    yield* Effect.sync(() => endpoint.postMessage([0]));
                    yield* Effect.raceFirst(
                        Deferred.await(closed),
                        FiberSet.join(fibers).pipe(Effect.mapError(receivedError))
                    );
                })
            );
        return Effect.succeed({
            run,
            sendUnsafe,
            send: (id, message) => Effect.sync(() => sendUnsafe(id, message)),
        });
    }
    return WorkerRunner.WorkerRunnerPlatform.of({ start: startRunner });
}
