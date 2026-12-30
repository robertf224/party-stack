import { Temporal } from "temporal-polyfill";
import { bindSubscriptions, type SubscriptionBindings } from "./delivery.js";
import { inferredKey, analyzeRows, actionParameters } from "./invocations.js";
import { literal as destination } from "./query/ir.js";
import { compileQuery, type TypedQuery } from "./query/typed.js";
import { inputPath, recordExpression } from "./records.js";
import type { TypedOntology } from "./author.js";
import type { OntologyIR, QueryDocument } from "./ir/index.js";
import type { OntologyDefinition, PrimaryKeyOf } from "./model.js";
import type { Subscription } from "./utils/values.js";

/** Each row of the selected relation is one invocation. The selected field
 * names are the action parameters. Only the identity can be extra. */
interface RowSubscription<A extends string, R> {
    readonly query: QueryDocument & TypedQuery<R[]>;
    readonly key?: string;
    readonly actionType: A;
    /** Maximum simultaneous invocations of independent entries. Defaults to one. */
    readonly concurrency?: number;
}
export interface EntrySubscription<A extends string = string, R = unknown> extends RowSubscription<A, R> {
    readonly kind: "onEnter";
    /** Dispatch existing matches on the first authorized read. Off by default. */
    readonly includeExisting?: boolean;
}
export interface ChangeSubscription<A extends string = string, R = unknown> extends RowSubscription<A, R> {
    readonly kind: "onChange";
}
export interface ExitSubscription<A extends string = string, R = unknown> extends RowSubscription<A, R> {
    readonly kind: "onExit";
}
/** Fixed UTC intervals, aligned to the Unix epoch. Each interval contributes
 * one current row. After downtime only the latest elapsed tick enters. */
export interface ScheduleSubscription<
    A extends string = string,
    P extends Record<string, unknown> = Record<string, unknown>,
> {
    readonly kind: "onSchedule";
    readonly intervalMs: number;
    readonly actionType: A;
    readonly parameters: P;
}
/** One durable invocation at an instant, or on the first observed match.
 * The query is a predicate over current state. It does not supply parameters,
 * and it needs neither a key nor a projected result per matching row. */
export type OnceSubscription<
    A extends string = string,
    P extends Record<string, unknown> = Record<string, unknown>,
> = {
    readonly kind: "once";
    readonly actionType: A;
    readonly parameters: P;
} & (
    | { readonly at: string; readonly query?: never; readonly timeoutMs?: never }
    | { readonly query: QueryDocument; readonly timeoutMs?: number; readonly at?: never }
);
export type SubscriptionDefinition =
    | OnceSubscription
    | EntrySubscription
    | ChangeSubscription
    | ExitSubscription
    | ScheduleSubscription;
type Period = number | Pick<Temporal.DurationLike, "hours" | "minutes" | "seconds" | "milliseconds">;
function periodMs(period: Period) {
    if (typeof period === "number") return period;
    const duration = Temporal.Duration.from(period);
    if (
        duration.years ||
        duration.months ||
        duration.weeks ||
        duration.days ||
        duration.microseconds ||
        duration.nanoseconds
    )
        throw new TypeError("Expected a fixed duration in hours, minutes, seconds or milliseconds.");
    return duration.total({ unit: "millisecond" });
}

/** Desired objects are keyed by their own primary key. A declaration holds
 * a definition where a live object will have an issued handle. */
export type ObjectValues = Readonly<Record<string, readonly Record<string, unknown>[]>>;
/** A deployment can own objects in the module itself or in a separately
 * supplied system ontology. A contract never confers runtime access. */
export interface ObjectGroup {
    readonly ontology?: OntologyIR;
    readonly values: ObjectValues;
}
export type ModuleObjects = ObjectValues | readonly ObjectGroup[];
type Trigger<O extends OntologyDefinition> = {
    [A in keyof O["actionTypes"] & string]:
        | EntrySubscription<A, O["actionTypes"][A]["parameters"]>
        | ChangeSubscription<A, O["actionTypes"][A]["parameters"]>
        | ExitSubscription<A, O["actionTypes"][A]["parameters"]>
        | OnceSubscription<A, O["actionTypes"][A]["parameters"]>
        | ScheduleSubscription<A, O["actionTypes"][A]["parameters"]>;
}[keyof O["actionTypes"] & string];
type Initial<S, T> = T extends Subscription ? S : T;
type Managed<S, Object> = { readonly [K in keyof Object]: Initial<S, Object[K]> };
type ValuesFor<IR, S> =
    IR extends TypedOntology<infer O extends OntologyDefinition>
        ? {
              readonly [Name in keyof O["objectTypes"]]?: readonly Managed<
                  S,
                  O["objectTypes"][Name]["properties"]
              >[];
          }
        : ObjectValues;
type Triggers<IR> =
    IR extends TypedOntology<infer O extends OntologyDefinition> ? Trigger<O> : SubscriptionDefinition;
type Local<IR> = ValuesFor<IR, Triggers<IR>>;
/** Declare desired rows at assembly time. A row returns its typed primary
 * key immediately, so subsequent declarations can link to it. */
export type DeclareObject<IR> =
    IR extends TypedOntology<infer O extends OntologyDefinition>
        ? <N extends keyof O["objectTypes"] & string>(
              type: N,
              value: Managed<Triggers<IR>, O["objectTypes"][NoInfer<N>]["properties"]>
          ) => PrimaryKeyOf<O, N>
        : (type: string, value: Record<string, unknown>) => string | number;
export type ObjectDeclarations<IR> =
    | Local<IR>
    | ((declare: DeclareObject<IR>) => void)
    | readonly (
          | { readonly ontology?: never; readonly values: Local<IR> }
          | { readonly ontology: OntologyIR; readonly values: ObjectValues }
      )[];

/** The destination supplies the object shape. Subscription triggers still
 * address the domain being installed. Both are checked again for decoded IR. */
export type CheckObjectGroups<G> = G extends readonly unknown[]
    ? {
          [K in keyof G as K extends `${number}` ? K : never]: G[K] extends {
              readonly ontology: infer T extends OntologyIR;
              readonly values: infer V;
          }
              ? {
                    readonly values: ValuesFor<T, SubscriptionDefinition> &
                        Record<Exclude<keyof V, keyof ValuesFor<T, SubscriptionDefinition>>, never>;
                }
              : unknown;
      }
    : unknown;

type Keys<R> = { [K in keyof R & string]: R[K] extends string | number ? K : never }[keyof R & string];

type Target<A extends string, R> = {
    readonly key?: Keys<NoInfer<R>>;
    readonly actionType: A;
    readonly concurrency?: number;
};
/** The typed query carries its selected parameters. Check them against
 * the receiving ontology at module construction and again on deployment.
 * Infer identity from that ontology, never just from a field called id. */
export function onEnter<R, const A extends string>(
    query: TypedQuery<R[]>,
    effect: Target<A, R> & { readonly includeExisting?: boolean },
    options?: { readonly ir: OntologyIR }
): EntrySubscription<A, R> {
    const { document } = compileQuery(query, options);
    return { kind: "onEnter", query: document, ...effect };
}

/** Emit the new projection only for keys present in both observations. */
export function onChange<R, const A extends string>(
    query: TypedQuery<R[]>,
    effect: Target<A, R>,
    options?: { readonly ir: OntologyIR }
): ChangeSubscription<A, R> {
    return { kind: "onChange", query: compileQuery(query, options).document, ...effect };
}

/** An exit supplies just the previously visible identity. No historical
 * projection survives a deletion or a change in the reader's grants. */
export function onExit<R, const A extends string>(
    query: TypedQuery<R[]>,
    effect: Target<A, R>,
    options?: { readonly ir: OntologyIR }
): ExitSubscription<A, R> {
    return { kind: "onExit", query: compileQuery(query, options).document, ...effect };
}
type OnceTrigger =
    | { readonly at: Temporal.Instant; readonly when?: never; readonly timeoutMs?: never }
    | { readonly when: TypedQuery<unknown[]>; readonly timeoutMs?: number; readonly at?: never };
export function once<const A extends string, P extends Record<string, unknown> = {}>(
    trigger: OnceTrigger,
    effect: { readonly actionType: A; readonly parameters?: P },
    options?: { readonly ir: OntologyIR }
): OnceSubscription<A, P> {
    const target = {
        kind: "once" as const,
        actionType: effect.actionType,
        parameters: effect.parameters ?? ({} as P),
    };
    if (trigger.at !== undefined) return { ...target, at: trigger.at.toString() };
    return {
        ...target,
        query: compileQuery(trigger.when, options).document,
        ...(trigger.timeoutMs !== undefined && { timeoutMs: trigger.timeoutMs }),
    };
}

type Schedule = { readonly every: Period };
export function onSchedule<const A extends string, P extends Record<string, unknown>>(
    schedule: Schedule,
    effect: { readonly actionType: A; readonly parameters: P }
): ScheduleSubscription<A, P>;
export function onSchedule<const A extends string>(
    schedule: Schedule,
    effect: { readonly actionType: A; readonly parameters?: never }
): ScheduleSubscription<A, {}>;
export function onSchedule(
    { every }: Schedule,
    { actionType, parameters }: { actionType: string; parameters?: Record<string, unknown> }
): ScheduleSubscription {
    const intervalMs = periodMs(every);
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1)
        throw new TypeError("Expected a positive interval in milliseconds.");
    return { kind: "onSchedule", intervalMs, actionType, parameters: parameters ?? {} };
}

/** Validate authored and decoded definitions alike. No code runs while planning a trigger. */
export function analyzeSubscription(ir: OntologyIR, rule: SubscriptionDefinition) {
    if (rule.kind === "once") {
        const action = actionParameters(ir, rule.actionType);
        const parameters = action.parameters
            .filter((p) => Object.hasOwn(rule.parameters, p.name))
            .map(({ name, displayName, type }) => ({ name, displayName, type }));
        const deliver = {
            request: {
                kind: "applyAction" as const,
                action: action.name,
                parameters: recordExpression(
                    Object.fromEntries(parameters.map(({ name }) => [name, inputPath(name)]))
                ),
            },
        };
        const query = rule.query;
        if (query !== undefined && rule.at !== undefined)
            throw new TypeError("A single delivery needs only one trigger.");
        const at =
            query === undefined
                ? Math.max(
                      0,
                      Temporal.Instant.from(rule.at!).round({
                          smallestUnit: "millisecond",
                          roundingMode: "ceil",
                      }).epochMilliseconds
                  )
                : undefined;
        const program: SubscriptionBindings = {
            parameters,
            bindings: [
                ...(query
                    ? [
                          {
                              request: {
                                  kind: "waitFor" as const,
                                  query,
                                  ...(rule.timeoutMs !== undefined && { timeoutMs: rule.timeoutMs }),
                              },
                              receive: destination(1),
                          },
                      ]
                    : []),
                { ...deliver, receive: destination(-1) },
            ],
        };
        bindSubscriptions(ir, program);
        return { kind: rule.kind, action, parameters: rule.parameters, program, at } as const;
    }
    if (rule.kind === "onSchedule") {
        if (!Number.isSafeInteger(rule.intervalMs) || rule.intervalMs < 1)
            throw new TypeError("Expected a positive interval in milliseconds.");
        return {
            kind: rule.kind,
            action: actionParameters(ir, rule.actionType),
            intervalMs: rule.intervalMs,
            parameters: rule.parameters,
        } as const;
    }
    if (!["onEnter", "onChange", "onExit"].includes(rule.kind) || rule.query.inputs?.length)
        throw new TypeError("An entry trigger needs one many-row query without inputs.");
    if (
        rule.concurrency !== undefined &&
        (!Number.isSafeInteger(rule.concurrency) || rule.concurrency < 1 || rule.concurrency > 32)
    )
        throw new TypeError("Choose subscription concurrency between 1 and 32.");
    const action = actionParameters(ir, rule.actionType);
    const key = rule.key ?? inferredKey(ir, rule.query);
    if (!key) throw new TypeError("Select a unique key for the subscription.");
    const rows = analyzeRows(ir, rule.query, key, action.parameters);
    if (rule.kind === "onExit" && rows.root.query.select.length !== 1)
        throw new TypeError("Select only the identity for an exit trigger.");
    return {
        kind: rule.kind,
        includeExisting: rule.kind === "onEnter" && rule.includeExisting === true,
        ...rows,
        query: rule.query,
        key,
        action,
        concurrency: rule.concurrency,
    } as const;
}
