import { RuntimeError, type MakeAlarm } from "@party-stack/runtime";
import { Context, Effect } from "effect";

export interface DurableObjectAlarmStorage {
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number): Promise<void>;
    deleteAlarm(): Promise<void>;
}

// Only the DO driver and alarm adapter know about the native transaction.
// Never fall back to a separate storage write when the binding is absent.
export const NativeAlarm = Context.Reference<
    | {
          storage: object;
          txn: DurableObjectAlarmStorage;
      }
    | undefined
>("@party-stack/durable-object-runtime/NativeAlarm", { defaultValue: () => undefined });

export function makeNativeAlarm(storage: object) {
    let handler: Parameters<MakeAlarm>[0] | undefined;
    const call = <A>(operation: string, run: (txn: DurableObjectAlarmStorage) => Promise<A>) =>
        Effect.flatMap(NativeAlarm, (active) =>
            active?.storage === storage
                ? Effect.tryPromise({
                      try: () => run(active.txn),
                      catch: (cause) => new RuntimeError({ operation, cause }),
                  })
                : Effect.fail(
                      new RuntimeError({
                          operation,
                          cause: new Error("Expected this object's native transaction."),
                      })
                  )
        );
    const get = call("alarm.get", (tx) => tx.getAlarm());
    const bind: MakeAlarm = (wake) =>
        Effect.acquireRelease(
            Effect.sync(() => {
                handler = wake;
                return {
                    guarantee: "at-least-once" as const,
                    get,
                    set: (at: number | null) =>
                        Effect.flatMap(get, (current) =>
                            current === at
                                ? Effect.void
                                : call("alarm.set", (tx) =>
                                      at === null ? tx.deleteAlarm() : tx.setAlarm(at)
                                  )
                        ),
                };
            }),
            () =>
                Effect.sync(() => {
                    handler = undefined;
                })
        );
    const alarm = Effect.suspend(
        () =>
            handler ??
            Effect.fail(
                new RuntimeError({
                    operation: "alarm.wake",
                    cause: new Error("Start the runtime scheduler before delivering alarms."),
                })
            )
    );
    return { bind, alarm };
}
