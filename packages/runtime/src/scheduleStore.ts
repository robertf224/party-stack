import { Table } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Schema } from "effect";
import { RuntimeError } from "./RuntimeError.js";
import type { Job, ScheduleOptions, ScheduleState, ScheduleWriter } from "./Job.js";
import type { Transaction } from "@party-stack/ontology-storage/tables";

export const failure = (operation: string) => (cause: unknown) => new RuntimeError({ operation, cause });
const time = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const identity = { name: Schema.NonEmptyString, id: Schema.NonEmptyString };
const fields = {
    ...identity,
    generation: positive,
    payload: Schema.String,
    attempt: time,
};
export const Stored = Schema.Union([
    Schema.Struct({ ...identity, status: Schema.Literal("cancelled"), due: Schema.Null }),
    Schema.Struct({
        ...fields,
        status: Schema.Literal("scheduled"),
        due: time,
        everyMs: Schema.NullOr(positive),
    }),
    Schema.Struct({
        ...fields,
        status: Schema.Literals(["completed", "failed"]),
        due: Schema.Null,
        everyMs: Schema.Null,
    }),
]);
export type Stored = typeof Stored.Type;
export const schedules = Table.make<Stored>({
    name: "party-stack:scheduler",
    codec: { encode: Schema.encodeSync(Stored), decode: Schema.decodeUnknownSync(Stored) },
});
export const keyOf = (name: string, id: string) => JSON.stringify([name, id]);
export const keyFor = (name: string, id: string): Effect.Effect<string, RuntimeError> =>
    name.length && id.length
        ? Effect.succeed(keyOf(name, id))
        : Effect.fail(failure("scheduler.key")(new Error("Job name and schedule ID must be nonempty.")));

export const decode = <A>(job: Job<A>, payload: string) =>
    Schema.decodeUnknownEffect(job.payload)(payload).pipe(
        Effect.mapError(() =>
            failure("scheduler.decode")(new Error("Stored payload does not match the job schema."))
        )
    );

export const describeSchedule = Effect.fnUntraced(function* <A>(
    job: Job<A>,
    row: Stored | undefined
): Effect.fn.Return<ScheduleState<A> | undefined, RuntimeError> {
    if (!row) return undefined;
    if (row.status === "cancelled") return { status: "cancelled" };
    const { generation, attempt, status } = row;
    const details = { generation, attempt, payload: yield* decode(job, row.payload) };
    return status === "scheduled"
        ? { ...details, status, due: row.due, everyMs: row.everyMs }
        : { ...details, status, due: null, everyMs: null };
});

export type Changes = Map<string, Stored | undefined>;

/** Each transaction attempt gets a private change set. Only its committed result reaches the cache. */
export function writer(tx: Transaction, changes: Changes): ScheduleWriter {
    const save = (key: string, row: Stored) =>
        tx.put(schedules, key, row).pipe(
            Effect.mapError(failure("scheduler.save")),
            Effect.tap(() => Effect.sync(() => changes.set(key, row)))
        );
    const write = (ensure: boolean) =>
        Effect.fnUntraced(function* <A>(job: Job<A>, options: ScheduleOptions<A>) {
            const { id, at } = options;
            const key = yield* keyFor(job.name, id);
            if (ensure && (yield* tx.get(schedules, key).pipe(Effect.mapError(failure("scheduler.get")))))
                return;
            const payload = yield* Schema.encodeEffect(job.payload)(options.payload).pipe(
                Effect.mapError(() =>
                    failure("scheduler.encode")(new Error("Payload does not match the job schema."))
                )
            );
            const now = yield* Clock.currentTimeMillis;
            const due = typeof at === "number" ? at : (at.firstAt ?? now + at.everyMs);
            const everyMs = typeof at === "number" ? null : at.everyMs;
            if (
                !Number.isSafeInteger(due) ||
                due < 0 ||
                (everyMs !== null &&
                    (!Number.isSafeInteger(everyMs) ||
                        everyMs <= 0 ||
                        !Number.isSafeInteger(Math.max(now, due) + everyMs)))
            )
                return yield* failure("scheduler.schedule")(new Error("Invalid deadline or interval."));
            const generation = yield* tx
                .allocateRevision(schedules.name)
                .pipe(Effect.mapError(failure("scheduler.generation")));
            yield* save(key, {
                name: job.name,
                id,
                generation,
                payload,
                attempt: 0,
                status: "scheduled",
                due,
                everyMs,
            });
        });
    return {
        schedule: write(false),
        ensure: write(true),
        cancel: (job, id) =>
            keyFor(job.name, id).pipe(
                Effect.flatMap((key) => save(key, { name: job.name, id, status: "cancelled", due: null }))
            ),
        forget: (job, id) =>
            keyFor(job.name, id).pipe(
                Effect.flatMap((key) =>
                    tx.delete(schedules, key).pipe(
                        Effect.mapError(failure("scheduler.forget")),
                        Effect.tap(() => Effect.sync(() => changes.set(key, undefined)))
                    )
                )
            ),
        get: (job, id) =>
            keyFor(job.name, id).pipe(
                Effect.flatMap((key) =>
                    tx.get(schedules, key).pipe(
                        Effect.mapError(failure("scheduler.get")),
                        Effect.flatMap((row) => describeSchedule(job, row))
                    )
                )
            ),
    };
}
