import type { FunctionOntologyClient } from "./client.js";
import type { Expression } from "./ir/index.js";
import type { ObjectOf, OntologyDefinition, PrimaryKeyOf } from "./model.js";
import type { EgressReference, Encrypted } from "./utils/values.js";

export type RowKey = string | number;
export type RowScalar =
    | string
    | number
    | bigint
    | boolean
    | Date
    | null
    | undefined
    | { readonly [Symbol.toStringTag]: "Temporal.Instant" | "Temporal.PlainDate"; toString(): string };
/** Explicit reference; scalar literals never become field names based on position. */
export interface RowField {
    readonly _tag: "Field";
    readonly path: readonly string[];
}
export interface RowOrder {
    readonly field: RowField;
    readonly direction?: "asc" | "desc";
    /** Explicit nullish placement groups null and undefined as equal ordering values. */
    readonly nulls?: "first" | "last";
}
export interface RowCursor {
    readonly values: readonly RowScalar[];
    readonly key: RowKey;
}
export interface RowQuery {
    readonly where?: Expression;
    readonly orderBy?: readonly RowOrder[];
    readonly limit?: number;
    readonly offset?: number;
    /** Exclusive keyset cursor in the query's complete sort order. */
    readonly after?: RowCursor;
}

type ObjectName<O extends OntologyDefinition> = keyof O["objectTypes"] & string;
// Older declarations and dynamically installed contracts only guarantee the key.
type Readable<T extends { primaryKey: string }> =
    | T["primaryKey"]
    | (T extends { readable: infer R } ? R : never);
type Visible<O extends OntologyDefinition, N extends ObjectName<O>> =
    string extends ObjectName<O>
        ? Record<string, unknown>
        : N extends ObjectName<O>
          ? Partial<ObjectOf<O, N>> &
                Pick<ObjectOf<O, N>, Readable<O["objectTypes"][N]> & keyof ObjectOf<O, N>>
          : never;

/** Reads describe the input snapshot, excluding staged writes. A short
 * transaction rechecks both reads and ranges before committing all writes. */
export interface ActionTransaction<O extends OntologyDefinition = OntologyDefinition> {
    get<N extends ObjectName<O>>(
        type: N,
        key: PrimaryKeyOf<O, NoInfer<N>> & RowKey
    ): Promise<Visible<O, N> | undefined>;
    query<N extends ObjectName<O>>(type: N, query: RowQuery): Promise<Visible<O, N>[]>;
    put<N extends ObjectName<O>>(type: N, value: ObjectOf<O, NoInfer<N>>): Promise<void>;
    delete<N extends ObjectName<O>>(type: N, key: PrimaryKeyOf<O, NoInfer<N>> & RowKey): Promise<void>;
}
/** Shared capabilities for packaged code running under a scoped identity. */
export interface StateContext<
    O extends OntologyDefinition = OntologyDefinition,
    Slot extends string = string,
> {
    /** Effective user for this handler's reads and writes. */
    readonly user: string | number | undefined;
    /** A service account and a background continuation do not inherit session claims. */
    readonly session: Readonly<Partial<Omit<NonNullable<O["context"]>, "user">>>;
    readonly parentObject: import("./client.js").ParentObject | null;
    /** Immediate invoker's user ID before applying `runAs`. A later
     * delivery may have a different invoker from the initial request. */
    readonly invokedBy?: string | number;
    readonly now: () => Promise<number>;
    readonly transaction: <A>(body: (state: ActionTransaction<O>) => Promise<A>) => Promise<A>;
    /** Wait during an effect action or outbound request for a condition on its authorized
     * reads. The predicate can run repeatedly and must be pure. A timeout
     * returns false. The wait ends with the invocation and holds no writes. */
    readonly waitFor: (
        predicate: (state: Pick<ActionTransaction<O>, "get" | "query">) => Promise<boolean>,
        options: { timeoutMs: number }
    ) => Promise<boolean>;
    readonly encrypted: {
        encrypt<T>(value: T): Promise<Encrypted<T>>;
        decrypt<T>(handle: Encrypted<T>): Promise<T>;
    };
    /** Fixed imports and policy-visible object properties use the same client. */
    readonly env: { readonly [K in Slot]: EgressReference<K> };
    readonly egress: FunctionOntologyClient<O>["egress"];
}
export interface StateActionContext<
    O extends OntologyDefinition = OntologyDefinition,
    Slot extends string = string,
> extends StateContext<O, Slot> {
    readonly name: string;
    readonly id: string;
    /** Enqueue transient cleanup after an atomic action commits. This does
     * not create a durable job. Failed or replayed actions never run it. */
    readonly afterCommit: (value: unknown) => void;
}
export type ActionFailure =
    | "InvalidRequest"
    | "Unauthenticated"
    | "Forbidden"
    | "Conflict"
    | "NotFound"
    | "InvalidConfiguration"
    | "Unavailable";
export class ActionImplementationError extends Error {
    /** An artifact bundles its own constructor, including in the same isolate.
     * The host still validates the failure against its closed error schema. */
    readonly _tag = "ActionImplementationError";
    constructor(
        readonly kind: ActionFailure,
        readonly retryable = false,
        readonly outcome?: "unknown" | "not-committed"
    ) {
        super("Action implementation failed.");
    }
}
