import { Table, type Key, type Query } from "../model.js";
import type { ReleaseManifest, EgressMethod } from "@party-stack/ontology-spec";
import type { Encrypted } from "@party-stack/ontology-spec/values";

type Fields = Record<string, unknown>;

/** Authority follows the implementation that contributed the entry point.
 * Combining releases into one database never combines their private storage. */
export function operationOwner(
    manifest: Pick<ReleaseManifest, "ontology" | "components">,
    target: { actionType: string } | { objectType: string }
) {
    const parts = manifest.components
        ? Object.values(manifest.components).map((p) => p.ontology)
        : [manifest.ontology];
    const matches = parts.filter((ir) =>
        "actionType" in target
            ? ir.actionTypes.some((a) => a.name === target.actionType)
            : ir.objectTypes.some((t) => t.name === target.objectType)
    );
    const owner = matches[0];
    if (!owner?.id || matches.length !== 1 || parts.some((p) => p !== owner && p.id === owner.id))
        throw new TypeError("An operation requires an unambiguous ontology ID.");
    return { id: owner.id, objectTypes: owner.objectTypes };
}

/** Read, decide, then write. A commit compares the observed values and
 * ranges before applying any edits. Nothing is retried behind the handler's
 * back. Reads within the decision see the input before the staged edits. */
export interface OperationState {
    get(type: string, key: Key): Promise<Fields | undefined>;
    query(type: string, query: Query): Promise<Fields[]>;
    put(type: string, value: Fields): Promise<void>;
    delete(type: string, key: Key): Promise<void>;
}
export interface OperationContext {
    readonly name: string;
    readonly id: string;
    readonly user?: string | number;
    readonly caller?: string | number;
    readonly now: () => Promise<number>;
    readonly transaction: <A>(body: (state: OperationState) => Promise<A>) => Promise<A>;
    /** Wait during an effect operation for a condition on its authorized
     * reads. The predicate can run repeatedly and must be pure. A timeout
     * returns false. The wait ends with the invocation and holds no writes. */
    readonly waitFor: (
        predicate: (state: Pick<OperationState, "get" | "query">) => Promise<boolean>,
        options: { timeoutMs: number }
    ) => Promise<boolean>;
    readonly encrypted: {
        encrypt<T>(value: T): Promise<Encrypted<T>>;
        decrypt<T>(handle: Encrypted<T>): Promise<T>;
    };
    readonly env: Readonly<
        Record<
            string,
            {
                fetch(
                    path: string,
                    init?: {
                        method?: EgressMethod;
                        headers?: HeadersInit;
                        body?: string;
                    }
                ): Promise<Response>;
            }
        >
    >;
    /** Enqueue transient cleanup after an atomic action commits. This does
     * not create a durable job. Failed or replayed actions never run it. */
    readonly afterCommit: (value: unknown) => void;
}
export type OperationFailure =
    | "InvalidRequest"
    | "Unauthenticated"
    | "Forbidden"
    | "Conflict"
    | "NotFound"
    | "InvalidConfiguration"
    | "Unavailable";
export class OperationError extends Error {
    constructor(
        readonly kind: OperationFailure,
        readonly retryable = false,
        readonly outcome?: "unknown" | "not-committed"
    ) {
        super("Module operation failed.");
    }
}
export interface OperationInput {
    readonly name: string;
    readonly id: string;
    readonly parameters: Fields;
    readonly user?: string | number;
    readonly caller?: string | number;
    readonly imports: readonly string[];
    readonly phase: "effect" | "atomic" | "cleanup";
}
type Handler = (parameters: Fields, ctx: OperationContext) => unknown;
type Send = (message: string) => Promise<string | Response>;
const wire = Table.make<unknown>({ name: "operation" });
/** Public guest ABI. The host validates messages independently. No package
 * identity, JS object, transaction, key or callback crosses this boundary. */
export function operationHandler(run: Handler, cleanup?: (data: unknown, ctx: OperationContext) => unknown) {
    return async (input: string, send: Send) => {
        const { parameters, imports, phase, ...details } = wire.decode(input) as OperationInput;
        const call = async <A>(command: Fields) => {
            const reply = await send(wire.encode(command));
            if (typeof reply !== "string") throw new Error("Invalid operation response.");
            const response = wire.decode(reply) as { value: A } | { error: OperationFailure };
            if ("error" in response) throw new OperationError(response.error);
            return response.value;
        };
        const decide = async <A>(body: (state: OperationState) => Promise<A>) => {
            const reads: Fields[] = [];
            const writes: Fields[] = [];
            const read = async <T>(request: Fields) => {
                const { version, value } = await call<{ version: string; value: T }>({
                    kind: "read",
                    request,
                });
                reads.push({ request, version });
                return value;
            };
            let open = true;
            const check = () => {
                if (!open) throw new Error("Closed operation.");
            };
            try {
                const result = await body({
                    get(type, key) {
                        check();
                        return read({ type, key });
                    },
                    query(type, query) {
                        check();
                        return read({ type, query });
                    },
                    async put(type, value) {
                        check();
                        writes.push({ type, value });
                    },
                    async delete(type, key) {
                        check();
                        writes.push({ type, key });
                    },
                });
                open = false;
                return { result, reads, writes };
            } finally {
                open = false;
            }
        };
        let pending: { cleanup: unknown } | undefined;
        const api: OperationContext = {
            ...details,
            transaction: async (body) => {
                const { result, reads, writes } = await decide(body);
                if (writes.length || reads.length > 1) await call({ kind: "commit", reads, writes });
                return result;
            },
            waitFor: async (predicate, { timeoutMs }) => {
                if (phase !== "effect" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0)
                    throw new OperationError("InvalidRequest");
                const until = Math.min(Number.MAX_SAFE_INTEGER, (await api.now()) + timeoutMs);
                for (;;) {
                    const { result, reads } = await decide(({ get, query }) => predicate({ get, query }));
                    if (result && reads.length <= 1) return true;
                    if (!reads.length) throw new OperationError("InvalidRequest");
                    // A positive decision must describe a single snapshot.
                    // An inconsistent decision gets evaluated again.
                    const changed = await call<boolean>({
                        kind: "changed",
                        reads,
                        until: result ? 0 : until,
                    });
                    if (!changed) return result;
                    if ((await api.now()) >= until) return false;
                }
            },
            now: () => call({ kind: "now" }),
            encrypted: {
                encrypt: (value) => call({ kind: "encrypt", value }),
                decrypt: (handle) => call({ kind: "decrypt", handle }),
            },
            env: Object.fromEntries(
                imports.map((slot) => [
                    slot,
                    {
                        async fetch(
                            path: string,
                            init: Parameters<OperationContext["env"][string]["fetch"]>[1] = {}
                        ) {
                            const reply = await send(
                                wire.encode({
                                    kind: "fetch",
                                    slot,
                                    path,
                                    method: init.method ?? "GET",
                                    headers: Object.fromEntries(new Headers(init.headers)),
                                    body: init.body,
                                })
                            );
                            if (typeof reply === "string")
                                throw new OperationError("Unavailable", false, "unknown");
                            return reply;
                        },
                    },
                ])
            ),
            afterCommit(value) {
                if (!cleanup || pending || phase !== "atomic" || value === undefined)
                    throw new Error("Unexpected cleanup.");
                pending = { cleanup: value };
            },
        };
        try {
            if (phase === "cleanup" && !cleanup) throw new Error("No cleanup implementation.");
            const value =
                phase === "cleanup" ? await cleanup!(parameters.data, api) : await run(parameters, api);
            return wire.encode({ value, ...pending });
        } catch (e) {
            if (!(e instanceof OperationError)) throw e;
            return wire.encode({ error: e.kind, retryable: e.retryable, outcome: e.outcome });
        }
    };
}
