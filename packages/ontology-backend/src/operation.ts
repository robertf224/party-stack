import {
    egressMethods,
    type ActionBinding,
    type EgressHandler,
    type ReleaseManifest,
} from "@party-stack/ontology-spec";
import { handleTypes, userObjectName } from "@party-stack/ontology-spec/utils";
import { QuerySchema } from "@party-stack/ontology-storage";
import { moduleFingerprint, stateOwner, type OperationInput } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Option, Queue, Schema, Scope, Semaphore } from "effect";
import { EncryptedValueSchema } from "./encrypted.js";
import { BackendError } from "./errors.js";
import { actionInputs } from "./inputEncryption.js";
import { CurrentInvocation, type HttpDispatch } from "./invocation.js";
import {
    CurrentUser,
    CurrentExecutionContext,
    CurrentActionAuthorization,
    authorizeAction,
    specializePolicy,
    policyView,
} from "./policy.js";
import type { ActionRequest } from "./index.js";
import type {
    ExternalAction,
    OwnedReadTransaction,
    OwnedStorageService,
    OwnedStorageTransaction,
} from "./owned.js";

type Fields = Record<string, unknown>;
const fields = Schema.Record(Schema.String, Schema.Unknown);
const key = Schema.Union([Schema.String, Schema.Finite]);
const type = Schema.NonEmptyString;
const read = Schema.Union([Schema.Struct({ type, key }), Schema.Struct({ type, query: QuerySchema })]);
const readSet = Schema.Array(Schema.Struct({ request: read, version: Schema.String }));
const forward = {
    path: Schema.optional(Schema.String),
    headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
};
const protocol = Schema.NonEmptyString.check(Schema.isPattern(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/));
const message = Schema.Union([
    Schema.Struct({ kind: Schema.Literal("forward"), options: Schema.Struct(forward) }),
    Schema.Struct({
        kind: Schema.Literal("upgrade"),
        options: Schema.Struct({
            ...forward,
            protocols: Schema.optional(Schema.NonEmptyArray(protocol)),
            state: Schema.optional(Schema.NonEmptyString),
        }),
    }),
    Schema.Struct({ kind: Schema.Literal("now") }),
    Schema.Struct({ kind: Schema.Literal("read"), request: read }),
    Schema.Struct({ kind: Schema.Literal("changed"), reads: readSet, until: Schema.Finite }),
    Schema.Struct({
        kind: Schema.Literal("commit"),
        reads: readSet,
        writes: Schema.Array(
            Schema.Union([Schema.Struct({ type, key }), Schema.Struct({ type, value: fields })])
        ),
    }),
    Schema.Struct({ kind: Schema.Literal("encrypt"), value: Schema.Unknown }),
    Schema.Struct({ kind: Schema.Literal("decrypt"), handle: EncryptedValueSchema }),
    Schema.Struct({
        kind: Schema.Literal("fetch"),
        slot: Schema.NonEmptyString,
        path: Schema.String,
        method: Schema.Literals(egressMethods),
        headers: Schema.Record(Schema.String, Schema.String),
        body: Schema.optional(Schema.String),
    }),
]);
const output = Schema.Union([
    Schema.Struct({ value: Schema.Unknown, cleanup: Schema.optional(Schema.Unknown) }),
    Schema.Struct({
        error: Schema.Literals([
            "InvalidRequest",
            "Unauthenticated",
            "Forbidden",
            "Conflict",
            "NotFound",
            "InvalidConfiguration",
            "Unavailable",
        ]),
        retryable: Schema.Boolean,
        outcome: Schema.optional(Schema.Literals(["unknown", "not-committed"])),
    }),
]);
const wire = Table.make<unknown>({ name: "actionType" });
const failure = (
    kind: BackendError["kind"] = "InvalidResponse",
    actionOutcome: "unknown" | "not-committed" = "unknown"
) =>
    new BackendError({
        operation: "applyAction",
        kind,
        actionOutcome,
        retryable: false,
        message: "Action implementation failed.",
    });
const denied = () => failure("Forbidden");
const conflict = () => failure("Conflict");
const decode = <S extends Schema.Top>(schema: S, source: unknown) =>
    Effect.try({
        try: () => {
            if (typeof source !== "string") throw new TypeError();
            return Schema.decodeUnknownSync(schema as S & Schema.Decoder<S["Type"]>)(wire.decode(source), {
                onExcessProperty: "error",
            });
        },
        catch: () => failure(),
    });
const encode = (value: unknown) => Effect.try({ try: () => wire.encode(value), catch: () => failure() });
const knownFields = (current: Fields, visible: Fields) =>
    Object.keys(current).every((k) => Object.hasOwn(visible, k) || current[k] === undefined);

/** Packaged actions and outbound handlers share scoped transactions, private
 * encrypted values and fixed imports. Only actions consume action parameters
 * or produce action results. The transport lends a request directly. */
type ActionEntry = (body: string, send: (body: string) => Promise<string | Response>) => unknown;
type Call =
    | { phase: "effect" | "atomic" | "cleanup"; request: ActionRequest }
    | { phase: "egress"; http: HttpDispatch; caller?: string | number };

export function outboundHandler(manifest: ReleaseManifest, binding: EgressHandler, run: ActionEntry) {
    const invoke = operation(
        manifest,
        stateOwner(manifest, binding.source),
        {
            runAs: binding.runAs,
            egress: binding.imports,
            additionalObjects: binding.additionalObjects,
        },
        run
    );
    return (storage: OwnedStorageService, http: HttpDispatch, caller?: string | number) =>
        Effect.scoped(invoke(storage, { phase: "egress", http, caller })).pipe(
            Effect.asVoid,
            Effect.mapError(
                ({ kind, retryable }) =>
                    new BackendError({
                        operation: "egress",
                        kind,
                        retryable,
                        message: "Outbound request handler failed.",
                    })
            )
        );
}

export function statefulAction(
    manifest: ReleaseManifest,
    name: string,
    binding: Extract<ActionBinding, { mode: "atomic" | "effect" }>,
    run: ActionEntry,
    afterCommit?: ActionEntry
): ExternalAction {
    const execute = operation(
        manifest,
        stateOwner(manifest, { actionType: name }),
        binding,
        run,
        afterCommit,
        name
    );
    const invoke = (
        storage: OwnedStorageService | OwnedStorageTransaction,
        request: ActionRequest,
        phase: "atomic" | "effect" | "cleanup"
    ) => execute(storage, { phase, request });
    if (binding.mode === "effect")
        return {
            run: (storage, request) => invoke(storage, request, "effect").pipe(Effect.map((x) => x.value)),
        };
    return {
        mutate: (tx, request) =>
            Effect.scoped(invoke(tx, request, "atomic")).pipe(
                Effect.map(({ value, cleanup }) => ({
                    result: value,
                    ...(cleanup !== undefined && {
                        afterCommit: (storage: OwnedStorageService) =>
                            Effect.scoped(
                                invoke(storage, { ...request, parameters: { data: cleanup } }, "cleanup")
                            ).pipe(Effect.asVoid),
                    }),
                }))
            ),
    };
}

function operation(
    manifest: ReleaseManifest,
    owner: ReturnType<typeof stateOwner>,
    binding: {
        readonly runAs?: string | number;
        readonly egress?: readonly string[];
        readonly additionalObjects?: EgressHandler["additionalObjects"];
    },
    run: ActionEntry,
    afterCommit?: ActionEntry,
    actionType?: string
) {
    const ir = manifest.ontology;
    const inputs = actionType === undefined ? undefined : actionInputs(manifest, actionType, owner.id);
    const objects = new Map(owner.objectTypes.map((o) => [o.name, o]));
    const named = new Map(ir.types.map((t) => [t.name, t.type]));
    const handles = new Map(
        owner.objectTypes.map((o) => [
            o.name,
            o.properties.flatMap((p) => {
                const kinds = new Set(Array.from(handleTypes(p.type, named), (h) => h.kind));
                return kinds.size
                    ? [{ name: p.name, encrypted: kinds.size === 1 && kinds.has("encrypted") }]
                    : [];
            }),
        ])
    );
    const account = userObjectName(ir);
    return Effect.fn("Module.invoke")(function* (
        storage: OwnedStorageService | OwnedStorageTransaction,
        call: Call
    ) {
        const { phase } = call;
        const atomic = !("read" in storage);
        const caller = call.phase === "egress" ? call.caller : yield* CurrentUser;
        const user = binding.runAs ?? caller;
        const current = yield* CurrentExecutionContext;
        const context =
            binding.runAs === undefined ? (current ?? (user === undefined ? {} : { user })) : { user };
        const original = yield* CurrentActionAuthorization;
        // An ambient username or a raw backend has no proof the caller was
        // allowed to invoke this action. Only a successfully authorized
        // atomic invocation can schedule its own in-memory cleanup.
        if (binding.runAs !== undefined && !original && phase !== "cleanup" && phase !== "egress")
            return yield* denied();
        // Context specialization is invariant for this invocation. Only
        // literal and caller conditions are folded. Recheck data-dependent
        // conditions against the current transaction on every access.
        let specialized: typeof ir | undefined;
        const auth = Effect.fnUntraced(function* (tx: OwnedReadTransaction) {
            if (account && user !== undefined && !(yield* tx.get(account, user))) return yield* denied();
            if (call.phase === "egress") {
                if (user === undefined) return yield* denied();
                if (!ir.policy) return tx;
                return (yield* policyView({ ir, loadSubset: tx.loadSubset }, context, {
                    additionalObjects: binding.additionalObjects,
                })).tx;
            }
            const { request } = call;
            if (!ir.policy) {
                if (binding.runAs !== undefined) return yield* denied();
                return original ? (yield* original.apply(tx, request)).read : tx;
            }
            if (original && phase !== "cleanup") {
                const verified = yield* original.apply(tx, request);
                if (moduleFingerprint(verified.parameters) !== moduleFingerprint(request.parameters))
                    return yield* denied();
                if (binding.runAs === undefined) return verified.read;
            }
            const reader = { ir, loadSubset: tx.loadSubset };
            specialized ??= (yield* specializePolicy({ ir, reader, context })).specialized;
            const result = yield* authorizeAction(
                { ...reader, ir: specialized },
                context,
                request.name,
                request.parameters
            );
            if (!result.check.certain || result.check.value !== true) return yield* denied();
            return result.read;
        });
        const inspect = <A>(body: (view: OwnedReadTransaction) => Effect.Effect<A, BackendError>) => {
            const read = (tx: OwnedReadTransaction) => Effect.flatMap(auth(tx), body);
            return atomic ? read(storage) : storage.read(read);
        };
        const crypto = storage.encryptedValuesFor?.(owner.id);
        const seen = new Map<string, { type: string; key: string | number; property: string }>();
        const minted = new Set<string>();
        const remember = (type: string, row: Fields | undefined) => {
            if (!row) return;
            for (const p of handles.get(type) ?? []) {
                const handle = row[p.name];
                if (
                    !p.encrypted ||
                    !handle ||
                    typeof handle !== "object" ||
                    !("ciphertext" in handle) ||
                    typeof handle.ciphertext !== "string"
                )
                    continue;
                seen.set(handle.ciphertext, {
                    type,
                    key: row[objects.get(type)!.primaryKey] as string | number,
                    property: p.name,
                });
            }
        };
        const select = Effect.fnUntraced(function* (view: OwnedReadTransaction, req: typeof read.Type) {
            if (!objects.has(req.type)) return yield* denied();
            if ("key" in req) {
                const row = yield* view.get(req.type, req.key);
                remember(req.type, row);
                return row;
            }
            const rows = yield* view.loadSubset(req.type, req.query);
            for (const row of rows) remember(req.type, row.value);
            return rows.map((r) => r.value);
        });
        const changed = Effect.fnUntraced(function* (view: OwnedReadTransaction, reads: typeof readSet.Type) {
            for (const check of reads) {
                if (moduleFingerprint(yield* select(view, check.request)) !== check.version) return true;
            }
            return false;
        });
        const invocation = yield* CurrentInvocation;
        const http = call.phase === "egress" ? call.http : undefined;
        const issued = phase === "atomic" ? [] : (binding.egress ?? []);
        const scope = yield* Effect.scope;
        yield* inspect(() => Effect.void);
        const submitted =
            call.phase === "cleanup" || call.phase === "egress" || !inputs
                ? new Map<string, unknown>()
                : yield* inputs(storage.encryptedValuesFor, caller, call.request.parameters);
        const dispatch = Effect.fnUntraced(function* (
            input: string
        ): Effect.fn.Return<string | Response, BackendError> {
            const command = yield* decode(message, input);
            const send = (value: unknown) => encode({ value });
            switch (command.kind) {
                case "now":
                    return yield* send(yield* Clock.currentTimeMillis);
                case "read": {
                    const value = yield* inspect((view) => select(view, command.request));
                    return yield* send({ version: moduleFingerprint(value), value });
                }
                case "changed": {
                    if (atomic || (phase !== "effect" && phase !== "egress") || !command.reads.length)
                        return yield* denied();
                    const different = inspect((view) => changed(view, command.reads));
                    if (!command.until) return yield* send(yield* different);
                    const wait = Effect.scoped(
                        Effect.gen(function* () {
                            // Additional action grants may depend on any type.
                            // Register before comparing to cover an intervening
                            // commit. Never keep a transaction open while parked.
                            const signal = yield* Queue.sliding<void>(1);
                            yield* storage.observeWrites("*", {
                                afterCommit: () => Effect.asVoid(Queue.offer(signal, undefined)),
                            });
                            while (!(yield* different)) yield* Queue.take(signal);
                        })
                    );
                    const remaining = command.until - (yield* Clock.currentTimeMillis);
                    if (remaining <= 0) return yield* send(false);
                    return yield* send(Option.isSome(yield* Effect.timeoutOption(wait, remaining)));
                }
                case "encrypt": {
                    if (!crypto) return yield* failure("InvalidConfiguration");
                    yield* inspect(() => Effect.void);
                    const value = yield* crypto
                        .encrypt(Schema.Unknown, command.value)
                        .pipe(Effect.mapError(() => failure()));
                    minted.add(value.ciphertext);
                    return yield* send(value);
                }
                case "decrypt": {
                    if (!crypto) return yield* failure("InvalidConfiguration");
                    const handle = command.handle;
                    yield* inspect(
                        Effect.fnUntraced(function* (view) {
                            if (minted.has(handle.ciphertext) || submitted.has(handle.ciphertext)) return;
                            const source = seen.get(handle.ciphertext);
                            if (!source) return yield* denied();
                            const row = yield* view.get(source.type, source.key);
                            const current = row?.[source.property];
                            if (
                                !current ||
                                typeof current !== "object" ||
                                !("ciphertext" in current) ||
                                current.ciphertext !== handle.ciphertext
                            )
                                return yield* denied();
                        })
                    );
                    if (submitted.has(handle.ciphertext))
                        return yield* send(submitted.get(handle.ciphertext));
                    return yield* send(
                        yield* crypto.decrypt(Schema.Unknown, handle).pipe(Effect.mapError(denied))
                    );
                }
                case "forward":
                case "upgrade": {
                    if (!http) return yield* denied();
                    yield* inspect(() => Effect.void);
                    if (command.kind === "forward" && http.forward)
                        return yield* send(yield* http.forward(command.options));
                    if (command.kind === "upgrade" && http.upgrade)
                        return yield* send(yield* http.upgrade(command.options));
                    return yield* denied();
                }
                case "fetch": {
                    const slot = command.slot;
                    if (
                        atomic ||
                        !issued.includes(slot) ||
                        !invocation?.egress ||
                        !Object.hasOwn(invocation.egress, slot)
                    )
                        return yield* denied();
                    yield* inspect(() => Effect.void);
                    const client = yield* invocation.egress[slot]!.pipe(
                        Scope.provide(scope),
                        Effect.provideService(CurrentUser, user)
                    );
                    return yield* client
                        .fetch(command.path, {
                            method: command.method,
                            headers: command.headers,
                            body: command.body,
                        })
                        .pipe(Effect.provideService(CurrentUser, user));
                }
                case "commit": {
                    if (phase === "cleanup" && command.writes.length) return yield* denied();
                    const commit = Effect.fnUntraced(function* (tx: OwnedStorageTransaction) {
                        const view = yield* auth(tx);
                        if (yield* changed(view, command.reads)) return yield* conflict();
                        for (const edit of command.writes) {
                            const def = objects.get(edit.type);
                            if (!def) return yield* denied();
                            const id = "key" in edit ? edit.key : edit.value[def.primaryKey];
                            if (typeof id !== "number" && typeof id !== "string") return yield* denied();
                            const previous = yield* tx.get(edit.type, id, { forUpdate: true });
                            if (previous) {
                                const row = yield* view.get(edit.type, id);
                                if (!row || !knownFields(previous, row)) return yield* denied();
                            }
                            if ("key" in edit) {
                                if (previous) yield* tx.delete(edit.type, id);
                                continue;
                            }
                            // New capabilities must come from their issuers. A regular
                            // update can keep or clear existing grants on the same row.
                            for (const field of handles.get(edit.type) ?? []) {
                                const value = edit.value[field.name];
                                if (
                                    value === undefined ||
                                    moduleFingerprint(value) === moduleFingerprint(previous?.[field.name])
                                )
                                    continue;
                                if (
                                    !field.encrypted ||
                                    !value ||
                                    typeof value !== "object" ||
                                    !("ciphertext" in value) ||
                                    typeof value.ciphertext !== "string" ||
                                    !minted.has(value.ciphertext)
                                )
                                    return yield* denied();
                            }
                            if (previous) yield* tx.put(edit.type, edit.value);
                            else yield* tx.append(edit.type, [edit.value]);
                        }
                    });
                    if (atomic) yield* commit(storage);
                    else yield* storage.transaction(commit);
                    return yield* send(undefined);
                }
            }
        });
        const payload = yield* encode({
            user,
            caller,
            imports: issued,
            ...(call.phase === "egress"
                ? { phase: call.phase, event: call.http.event }
                : {
                      phase: call.phase,
                      id: call.request.id,
                      name: call.request.name,
                      parameters: call.request.parameters,
                  }),
        } satisfies OperationInput);
        const execute = Effect.runPromiseWith(yield* Effect.context<never>());
        const gate = Semaphore.makeUnsafe(1);
        const controller = new AbortController();
        let failed: BackendError | undefined;
        const send = (input: string) =>
            execute(
                gate
                    .withPermits(1)(
                        Effect.suspend(() =>
                            controller.signal.aborted ? Effect.fail(denied()) : dispatch(input)
                        )
                    )
                    .pipe(
                        Effect.catch((err) => {
                            if (atomic) failed = err;
                            return encode({ error: err.kind });
                        })
                    ),
                { signal: controller.signal }
            );
        const result = yield* Effect.gen(function* () {
            const entry = phase === "cleanup" ? afterCommit : run;
            if (!entry) return yield* failure();
            const reply = yield* Effect.try({ try: () => entry(payload, send), catch: () => failure() });
            if (Effect.isEffect(reply))
                return yield* (reply as Effect.Effect<unknown, unknown>).pipe(
                    Effect.mapError(() => failure())
                );
            return yield* Effect.tryPromise({ try: () => Promise.resolve(reply), catch: () => failure() });
        }).pipe(Effect.ensuring(Effect.sync(() => controller.abort())));
        if (failed) return yield* failed;
        const answer = yield* decode(output, result);
        if ("error" in answer)
            return yield* new BackendError({
                operation: "applyAction",
                kind: answer.error,
                message: "Action implementation failed.",
                retryable: answer.retryable,
                actionOutcome: atomic ? "not-committed" : (answer.outcome ?? "unknown"),
            });
        if ((!atomic || !afterCommit) && answer.cleanup !== undefined) return yield* failure();
        return answer;
    });
}
