import { Schema } from "effect";
import type { AlarmGuarantee } from "./Alarm.js";
import type { RuntimeError } from "./RuntimeError.js";
import type { Transaction } from "@party-stack/ontology-storage/tables";
import type { Effect, Scope } from "effect";

/** Stable protocol shared by producers and handlers. Version the name for incompatible changes. */
export interface Job<A> {
    readonly name: string;
    readonly payload: Schema.Codec<A, string>;
}

export const Job = {
    make: <A, I>(options: { readonly name: string; readonly payload: Schema.Codec<A, I> }): Job<A> => ({
        name: options.name,
        payload: Schema.fromJsonString(Schema.toCodecJson(options.payload)),
    }),
};

export interface FixedDelay {
    readonly everyMs: number;
    readonly firstAt?: number;
}

/** Repeat after completion. Without firstAt the first run is one interval from creation. */
export const every = (everyMs: number, firstAt?: number): FixedDelay => ({ everyMs, firstAt });

export interface ScheduleOptions<A> {
    readonly id: string;
    readonly payload: A;
    /** Epoch milliseconds for a one-shot or every(...) for a fixed delay. */
    readonly at: number | FixedDelay;
}

export interface JobExecution {
    readonly id: string;
    /** A replacement gets a fresh generation even at the same time. */
    readonly generation: number;
    readonly scheduledAt: number;
    /** One-based dispatch attempt for this occurrence, persisted before invocation. */
    readonly attempt: number;
}

interface ScheduleDetails<A> {
    readonly payload: A;
    readonly generation: number;
    readonly attempt: number;
}

export type ScheduleState<A> =
    | { readonly status: "cancelled" }
    | (ScheduleDetails<A> & {
          readonly status: "scheduled";
          readonly due: number;
          readonly everyMs: number | null;
      })
    | (ScheduleDetails<A> & {
          readonly status: "completed" | "failed";
          readonly due: null;
          readonly everyMs: null;
      });

type Result<A = void> = Effect.Effect<A, RuntimeError>;
type Write = <A>(job: Job<A>, options: ScheduleOptions<NoInfer<A>>) => Result;

export interface ScheduleWriter {
    readonly schedule: Write;
    /** Preserve any existing record, including cancellation and finished one-shots. */
    readonly ensure: Write;
    readonly cancel: <A>(job: Job<A>, id: string) => Result;
    readonly forget: <A>(job: Job<A>, id: string) => Result;
    readonly get: <A>(job: Job<A>, id: string) => Result<ScheduleState<A> | undefined>;
}

/** Producer capability. A writer does not need to have the executable code installed. */
export interface SchedulerService extends ScheduleWriter {
    readonly guarantee: AlarmGuarantee;
    /**
     * Available when application tables and schedules share storage. Use only the supplied
     * writer inside the callback. A subsequent alarm error does not roll back committed data.
     */
    readonly transaction?: <A, E, R>(
        body: (tx: Transaction, schedules: ScheduleWriter) => Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | RuntimeError, R>;
}

export interface SchedulerHostService {
    readonly register: <A>(
        job: Job<A>,
        handler: (payload: NoInfer<A>, execution: JobExecution) => Effect.Effect<void, unknown>
    ) => Effect.Effect<void, RuntimeError, Scope.Scope>;
    readonly start: Result;
    readonly runDue: Result;
    readonly nextDue: Result<number | null>;
}

export interface Scheduling {
    readonly scheduler: SchedulerService;
    readonly schedulerHost: SchedulerHostService;
}
