import {
    ActionImplementationError,
    type ActionTransaction,
    type StateActionContext,
    type StateContext,
    type ActionFailure,
    type HttpEvent,
    type HttpExchange,
    type ReleaseManifest,
} from "@party-stack/ontology-spec";
import { Effect, type Scope } from "effect";
import { Table } from "../model.js";
import { guestActionAttachments } from "./attachments.js";
import { guestNetwork, type GuestSend } from "./network.js";

type Fields = Record<string, unknown>;

/** Authority follows the implementation that contributed the entry point.
 * Combining releases into one database never combines their private storage. */
export function stateOwner(
    manifest: Pick<ReleaseManifest, "ontology" | "components">,
    target: { actionType: string } | { objectType: string } | undefined
) {
    const parts = manifest.components
        ? Object.values(manifest.components).map((p) => p.ontology)
        : [manifest.ontology];
    const matches = parts.filter((ir) =>
        !target
            ? true
            : "actionType" in target
              ? ir.actionTypes.some((a) => a.name === target.actionType)
              : ir.objectTypes.some((t) => t.name === target.objectType)
    );
    const owner = matches[0];
    if (!owner?.id || matches.length !== 1 || parts.some((p) => p !== owner && p.id === owner.id))
        throw new TypeError("A stateful handler requires an unambiguous ontology ID.");
    return { id: owner.id, objectTypes: owner.objectTypes };
}

export type OperationInput = {
    readonly session: Fields;
    readonly parentObject: import("@party-stack/ontology-spec").ParentObject | null;
    readonly user?: string | number;
    readonly invokedBy?: string | number;
    readonly imports: readonly string[];
    readonly values?: Fields;
} & (
    | {
          readonly phase: "effect" | "atomic" | "cleanup";
          readonly id: string;
          readonly name: string;
          readonly parameters: Fields;
      }
    | { readonly phase: "egress"; readonly event: HttpEvent }
);
type Handler = (
    parameters: Fields,
    ctx: StateActionContext & {
        readonly attachments?: import("@party-stack/ontology-spec").ActionAttachments;
    }
) => unknown;
type Outbound = (request: HttpExchange, ctx: StateContext) => unknown;

const wire = Table.make<unknown>({ name: "actionType" });
export const guestAction = (action: Handler) => guestOperation({ action });
export const guestEgress = (egress: Outbound) => guestOperation({ egress });

/** Both entry points use the same transaction protocol. Only the outbound
 * bridge can lend a live request and only the action can schedule cleanup. */
function guestOperation(entry: { action: Handler } | { egress: Outbound }) {
    return async (input: string, send: GuestSend) => {
        const message = wire.decode(input) as OperationInput;
        const { imports, phase, user, invokedBy } = message;
        const call = async <A>(command: Fields, upload?: ReadableStream<Uint8Array>) => {
            const reply = await send(wire.encode(command), upload);
            if ((command.kind === "fetch" || command.kind === "attachment.open") && typeof reply !== "string")
                return reply as A;
            if (typeof reply !== "string") throw new Error("Invalid operation response.");
            const response = wire.decode(reply) as { value: A } | { error: ActionFailure };
            if ("error" in response) throw new ActionImplementationError(response.error);
            return response.value;
        };
        const decide = async <A>(body: (state: ActionTransaction) => Promise<A>) => {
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
                        writes.push({ kind: "put", objectType: type, value });
                    },
                    async delete(type, key) {
                        check();
                        writes.push({ kind: "delete", objectType: type, key });
                    },
                });
                open = false;
                return { result, reads, writes };
            } finally {
                open = false;
            }
        };
        let pending: { cleanup: unknown } | undefined;
        const exchange = (http: HttpEvent): HttpExchange =>
            http.kind === "check"
                ? http
                : http.kind === "fetch"
                  ? { ...http, kind: "fetch", forward: (options = {}) => call({ kind: "forward", options }) }
                  : {
                        ...http,
                        kind: "webSocket",
                        upgrade: (options = {}) => call({ kind: "upgrade", options }),
                    };
        const env = Object.freeze(
            Object.fromEntries(imports.map((slot) => [slot, Object.freeze({ egress: slot })]))
        );
        const fixed = new Map<unknown, string>(Object.entries(env).map(([key, value]) => [value, key]));
        const api: StateContext = {
            session: message.session,
            parentObject: message.parentObject,
            user,
            invokedBy,
            transaction: async (body) => {
                const { result, reads, writes } = await decide(body);
                if (writes.length || reads.length > 1) await call({ kind: "commit", reads, writes });
                return result;
            },
            waitFor: async (predicate, { timeoutMs }) => {
                if (
                    (phase !== "effect" && phase !== "egress") ||
                    !Number.isSafeInteger(timeoutMs) ||
                    timeoutMs < 0
                )
                    throw new ActionImplementationError("InvalidRequest");
                const until = Math.min(Number.MAX_SAFE_INTEGER, (await api.now()) + timeoutMs);
                for (;;) {
                    const { result, reads } = await decide(({ get, query }) => predicate({ get, query }));
                    if (result && reads.length <= 1) return true;
                    if (!reads.length) throw new ActionImplementationError("InvalidRequest");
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
            env,
            egress: {
                open: guestNetwork(call, 0, (ref) =>
                    fixed.has(ref) ? { slot: fixed.get(ref) } : { reference: ref }
                ),
            },
        };
        try {
            let output: unknown;
            if (message.phase === "egress") {
                if (!("egress" in entry)) throw new Error("Mismatched entry point.");
                output = entry.egress(exchange(message.event), api);
            } else {
                if (!("action" in entry)) throw new Error("Mismatched entry point.");
                const { parameters, name } = message;
                output = entry.action(phase === "cleanup" ? (parameters.data as Fields) : parameters, {
                    ...api,
                    ...(phase === "effect" && { attachments: guestActionAttachments(call) }),
                    // The per-action declaration supplies the concrete environment type.
                    env: Object.freeze({ ...message.values, ...env }) as StateActionContext["env"],
                    id: message.id,
                    name,
                    afterCommit(value) {
                        if (pending || phase !== "atomic" || value === undefined)
                            throw new Error("Unexpected cleanup.");
                        pending = { cleanup: value };
                    },
                });
            }
            const value = Effect.isEffect(output)
                ? await Effect.runPromise(
                      Effect.scoped(output as Effect.Effect<unknown, unknown, Scope.Scope>)
                  )
                : await output;
            return wire.encode({ value, ...pending });
        } catch (e) {
            if (!(e instanceof Error) || !("_tag" in e) || e._tag !== "ActionImplementationError") throw e;
            const failure = e as ActionImplementationError;
            return wire.encode({
                error: failure.kind,
                retryable: failure.retryable,
                outcome: failure.outcome,
            });
        }
    };
}
