import { RuntimeError, type Alarm } from "@party-stack/runtime";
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

export function makeNativeAlarm(storage: object): Alarm {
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
    return {
        guarantee: "at-least-once",
        get,
        set: (deadline) => {
            if (deadline !== null && (!Number.isSafeInteger(deadline) || deadline < 0))
                return Effect.fail(
                    new RuntimeError({
                        operation: "alarm.set",
                        cause: new Error("An alarm deadline must be a non-negative safe integer or null."),
                    })
                );
            // Zero means already due to the scheduler. workerd accepts only
            // positive epochs. Normalize before comparing the physical slot.
            const at = deadline === 0 ? 1 : deadline;
            return Effect.flatMap(get, (current) =>
                current === at
                    ? Effect.void
                    : call("alarm.set", (tx) => (at === null ? tx.deleteAlarm() : tx.setAlarm(at)))
            );
        },
    };
}
