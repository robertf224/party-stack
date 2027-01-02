import {
    Type,
    type TypeDef,
    type ActionBinding,
    type EgressHandler,
    type ReleaseManifest,
} from "@party-stack/ontology-spec";
import { actionReadProperties } from "@party-stack/ontology-spec/query/ir";
import { handlerIdentity, handleTypes, resolveType, userObjectName } from "@party-stack/ontology-spec/utils";
import { QuerySchema, withObjectSources } from "@party-stack/ontology-storage";
import {
    attachmentReadCommand,
    attachmentCreateCommand,
    dispatchAttachment,
    networkCommand,
    networkPort,
    type GuestSend,
    moduleFingerprint,
    stateOwner,
    type OperationInput,
} from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Option, Queue, Schema, Scope, Semaphore } from "effect";
import { applyEdits, transactionEdits } from "./actionEdits.js";
import { actionAttachments } from "./attachments.js";
import { EncryptedValueSchema } from "./encrypted.js";
import { BackendError } from "./errors.js";
import { actionInputs } from "./inputEncryption.js";
import { bindInvocation, CurrentInvocation, type HttpDispatch } from "./invocation.js";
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
    attachmentReadCommand,
    attachmentCreateCommand,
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
        writes: transactionEdits,
    }),
    Schema.Struct({ kind: Schema.Literal("encrypt"), value: Schema.Unknown }),
    Schema.Struct({ kind: Schema.Literal("decrypt"), handle: EncryptedValueSchema }),
    networkCommand,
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
/** Packaged actions and outbound handlers share scoped transactions, private
 * encrypted values and fixed imports. Only actions consume action parameters
 * or produce action results. The transport lends a request directly. */
type ActionEntry = (body: string, send: GuestSend) => unknown;
type Call =
    | { phase: "effect" | "atomic" | "cleanup"; request: ActionRequest }
    | { phase: "egress"; http: HttpDispatch; caller?: string | number };

export function outboundHandler(manifest: ReleaseManifest, binding: EgressHandler, run: ActionEntry) {
    const invoke = operation(
        manifest,
        stateOwner(manifest, binding.source),
        {
            runAs: binding.runAs,
            imports: Object.fromEntries(
                (binding.imports ?? []).map((name) => [name, Type.egressReference({ egress: name })])
            ),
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

// Handlers are typed against their owner. A composed authority or external
// policy can further restrict the view. Never fill a redaction from raw
// storage or send a partial row to code that expects a complete one.
const requiredReads = new WeakMap<ReleaseManifest["ontology"], Map<string, string[]>>();
function requiredProperties(ir: ReleaseManifest["ontology"]) {
    const known = requiredReads.get(ir);
    if (known) return known;
    const visible = actionReadProperties(ir);
    const fields = new Map(
        ir.objectTypes.map((object) => {
            const granted = visible.get(object.name);
            return [
                object.name,
                object.properties
                    .filter(
                        (field) => granted?.has(field.name) && resolveType(ir, field.type).kind !== "optional"
                    )
                    .map((field) => field.name),
            ];
        })
    );
    requiredReads.set(ir, fields);
    return fields;
}

function operation(
    manifest: ReleaseManifest,
    owner: ReturnType<typeof stateOwner>,
    binding: {
        readonly runAs?: string | number;
        readonly imports?: Readonly<Record<string, TypeDef>>;
        readonly additionalObjects?: EgressHandler["additionalObjects"];
    },
    run: ActionEntry,
    afterCommit?: ActionEntry,
    actionType?: string
) {
    const ir = manifest.ontology;
    const inputs = actionType === undefined ? undefined : actionInputs(manifest, actionType, owner.id);
    const source =
        Object.values(manifest.components ?? {}).find((p) => p.ontology.id === owner.id)?.ontology ?? ir;
    const required = actionType === undefined ? undefined : requiredProperties(source);
    const objects = new Map(owner.objectTypes.map((o) => [o.name, o]));
    const named = new Map(ir.types.map((t) => [t.name, t.type]));
    const handles = new Map(
        owner.objectTypes.map((o) => [
            o.name,
            o.properties.flatMap((p) => {
                const kinds = new Set(Array.from(handleTypes(p.type, named), (h) => h.kind));
                return kinds.size
                    ? [
                          {
                              name: p.name,
                              network: kinds.has("egressReference"),
                              files: kinds.size === 1 && kinds.has("attachment") ? p.type : undefined,
                              encrypted: kinds.size === 1 && kinds.has("encrypted"),
                          },
                      ]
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
        const locate = (name: string, row: Fields) =>
            phase === "effect" &&
            handles.get(name)?.some((field) => field.files || (binding.runAs === undefined && field.network))
                ? withObjectSources({ ir, objectType: objects.get(name)!, object: row })
                : row;
        const select = Effect.fnUntraced(function* (view: OwnedReadTransaction, req: typeof read.Type) {
            if (!objects.has(req.type)) return yield* denied();
            const fields = required?.get(req.type);
            const incomplete = (row: Fields) =>
                fields?.some((field) => !Object.hasOwn(row, field) || row[field] === undefined);
            if ("key" in req) {
                const row = yield* view.get(req.type, req.key);
                if (row && incomplete(row)) return yield* denied();
                remember(req.type, row);
                return row && locate(req.type, row);
            }
            const rows = yield* view.loadSubset(req.type, req.query);
            for (const row of rows) {
                if (incomplete(row.value)) return yield* denied();
                remember(req.type, row.value);
            }
            return rows.map((r) => locate(req.type, r.value));
        });
        const changed = Effect.fnUntraced(function* (view: OwnedReadTransaction, reads: typeof readSet.Type) {
            for (const check of reads) {
                if (moduleFingerprint(yield* select(view, check.request)) !== check.version) return true;
            }
            return false;
        });
        const invocation = yield* CurrentInvocation;
        const http = call.phase === "egress" ? call.http : undefined;
        const imports = phase === "atomic" ? {} : (binding.imports ?? {});
        const issued = Object.keys(imports).filter((name) => imports[name]!.kind === "egressReference");
        const scope = yield* Effect.scope;
        const files =
            !atomic && phase === "effect"
                ? actionAttachments(storage, ir, new Set(objects.keys()), inspect, scope, denied)
                : undefined;
        const bound = yield* bindInvocation(invocation, {
            inputs: imports,
            serviceAction: binding.runAs !== undefined ? actionType : undefined,
        });
        const network = networkPort<BackendError>(scope, denied, ({ port, slot, reference }) => {
            if (port !== 0) return Effect.fail(denied());
            if (slot !== undefined) {
                const fixed = Object.hasOwn(bound.grants, slot) && bound.grants[slot];
                return fixed && "egress" in fixed && issued.includes(slot)
                    ? bound.egress.open(fixed)
                    : Effect.fail(denied());
            }
            // A service implementation cannot borrow the caller's policy or
            // recursively invoke a signing handler via its own grant.
            if (
                phase !== "effect" ||
                binding.runAs !== undefined ||
                !reference ||
                !objects.has(reference.source.objectType)
            )
                return Effect.fail(denied());
            return bound.egress.open(reference);
        });
        yield* inspect(() => Effect.void);
        const submitted =
            call.phase === "cleanup" || call.phase === "egress" || !inputs
                ? new Map<string, unknown>()
                : yield* inputs(storage.encryptedValuesFor, caller, call.request.parameters);
        const dispatch = Effect.fnUntraced(function* (
            input: string,
            upload?: ReadableStream<Uint8Array>
        ): Effect.fn.Return<string | Response, BackendError> {
            const command = yield* decode(message, input);
            const send = (value: unknown) => encode({ value });
            if (command.kind === "attachment.create") {
                if (!files || !upload) return yield* denied();
                return yield* send(yield* files.create(command, upload));
            }
            if (upload && command.kind !== "fetch") return yield* denied();
            if (command.kind === "attachment.open" || command.kind === "attachment.metadata") {
                if (!files || command.port !== 0) return yield* denied();
                const value = yield* Scope.provide(dispatchAttachment(files.reader, command), scope);
                return value instanceof Response ? value : yield* send(value);
            }
            if (
                command.kind === "egress" ||
                "socket" in command ||
                ("handle" in command && command.kind !== "decrypt")
            ) {
                if (atomic) return yield* denied();
                yield* inspect(() => Effect.void);
                const value = yield* network
                    .dispatch(command, upload)
                    .pipe(Scope.provide(scope), Effect.provideService(CurrentUser, user));
                return value instanceof Response ? value : yield* send(value);
            }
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
                case "commit": {
                    if (phase === "cleanup" && command.writes.length) return yield* denied();
                    const commit = Effect.fnUntraced(function* (tx: OwnedStorageTransaction) {
                        const view = yield* auth(tx);
                        if (yield* changed(view, command.reads)) return yield* conflict();
                        yield* applyEdits({
                            tx,
                            view,
                            types: objects,
                            edits: command.writes,
                            invalid: denied,
                            verify: Effect.fnUntraced(function* (type, values, previous) {
                                // New capabilities must come from their issuers. A regular
                                // update can keep or clear existing grants on the same row.
                                const original = previous && locate(type.name, previous);
                                for (const field of handles.get(type.name) ?? []) {
                                    const value = values[field.name];
                                    if (
                                        previous &&
                                        original &&
                                        original !== previous &&
                                        value !== undefined &&
                                        moduleFingerprint(value) === moduleFingerprint(original[field.name])
                                    ) {
                                        values[field.name] = previous[field.name];
                                        continue;
                                    }
                                    if (
                                        value === undefined ||
                                        moduleFingerprint(value) === moduleFingerprint(previous?.[field.name])
                                    )
                                        continue;
                                    if (files && field.files) {
                                        values[field.name] = yield* files.retain(
                                            tx,
                                            field.files,
                                            value,
                                            previous?.[field.name]
                                        );
                                        continue;
                                    }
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
                            }),
                        });
                    });
                    if (atomic) yield* commit(storage);
                    else yield* storage.transaction(commit);
                    return yield* send(undefined);
                }
            }
        });
        const payload = yield* encode({
            session: handlerIdentity(context).session,
            parentObject: (yield* CurrentInvocation)?.parentObject ?? null,
            user,
            invokedBy: caller,
            imports: issued,
            values: bound.values,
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
        // One transaction has one ordered command stream. Separate effect
        // calls can progress concurrently, including socket sends during a read.
        const gate = atomic ? Semaphore.makeUnsafe(1).withPermits(1) : undefined;
        const controller = new AbortController();
        let failed: BackendError | undefined;
        const send: GuestSend = (input, upload) => {
            const run = Effect.suspend(() =>
                controller.signal.aborted ? Effect.fail(denied()) : dispatch(input, upload)
            );
            return execute(
                (gate ? gate(run) : run).pipe(
                    Effect.catch((err) => {
                        if (atomic) failed = err;
                        return encode({ error: err.kind });
                    })
                ),
                { signal: controller.signal }
            );
        };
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
