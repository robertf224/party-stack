import { Effect, Semaphore, TxReentrantLock } from "effect";

/** Queue entrants, never the work itself. Once a writer reaches the gate,
 * later readers wait while earlier readers finish. Dependencies of those
 * readers must still make progress, even in separate fibers (e.g. replica IO).
 */
export const makeAdmission = Effect.fnUntraced(function* () {
    const gate = yield* Semaphore.make(1);
    const lock = yield* TxReentrantLock.make();
    const read = <A, E, R>(work: Effect.Effect<A, E, R>, dependency = false) =>
        dependency
            ? TxReentrantLock.withReadLock(lock, work)
            : Effect.uninterruptibleMask((restore) =>
                  Effect.flatMap(restore(gate.take(1)), () =>
                      TxReentrantLock.withReadLock(lock, gate.release(1).pipe(Effect.andThen(restore(work))))
                  )
              );
    const write = <A, E, R>(work: Effect.Effect<A, E, R>) =>
        gate.withPermit(TxReentrantLock.withWriteLock(lock, work));
    return { read, write };
});

export type Admission = Effect.Success<ReturnType<typeof makeAdmission>>;
