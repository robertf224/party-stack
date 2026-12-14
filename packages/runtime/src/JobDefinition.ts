import { Schema } from "effect";
import type { RuntimeError } from "./RuntimeError.js";
import type { Effect, Scope } from "effect";

/** Code shared by writers and workers. Version the name for incompatible changes. */
export interface JobDefinition<A> {
    readonly name: string;
    readonly payload: Schema.Codec<A, string>;
}

export const JobDefinition = {
    make: <A, I>(options: {
        readonly name: string;
        readonly payload: Schema.Codec<A, I>;
    }): JobDefinition<A> => ({
        name: options.name,
        payload: Schema.fromJsonString(Schema.toCodecJson(options.payload)),
    }),
};

export interface ScheduledJob<A> {
    /** Stable within this job definition and storage partition. */
    readonly id: string;
    readonly payload: A;
    /** One deadline, in epoch milliseconds. */
    readonly at: number;
}

export interface JobExecution {
    readonly id: string;
    /** Stable across retries, fresh for every replacement, even at the same time. */
    readonly occurrenceId: string;
    readonly scheduledAt: number;
    /** One-based, persisted before invoking the handler. */
    readonly attempt: number;
}

type Result<A = void> = Effect.Effect<A, RuntimeError>;

export interface SchedulerService {
    /** Replace by default. Use ifAbsent for startup defaults that must survive restarts. */
    readonly schedule: <A>(
        job: JobDefinition<A>,
        options: ScheduledJob<NoInfer<A>> & { readonly ifAbsent?: boolean }
    ) => Result;
    /** Delete the pending instance. Already-started effects may still finish. */
    readonly cancel: <A>(job: JobDefinition<A>, id: string) => Result;
    /** Only pending instances are stored. */
    readonly get: <A>(job: JobDefinition<A>, id: string) => Result<ScheduledJob<A> | undefined>;
}

export interface SchedulerHostService {
    /** Return a next deadline to repeat only if this occurrence is still current. */
    readonly register: <A>(
        job: JobDefinition<A>,
        handler: (
            payload: NoInfer<A>,
            execution: JobExecution
        ) => Effect.Effect<void | { readonly nextAt: number }, unknown>
    ) => Effect.Effect<void, RuntimeError, Scope.Scope>;
    /** Bind wake delivery and reconcile stored deadlines after all handlers are installed. */
    readonly start: Result;
}

export interface Scheduling {
    readonly scheduler: SchedulerService;
    readonly schedulerHost: SchedulerHostService;
}
