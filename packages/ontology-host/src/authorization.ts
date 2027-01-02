import {
    objectResult,
    coverageSelection,
    readObjects,
    queryData,
    intersectReadLimits,
    liveQueryHandler,
    watchObjects,
    type ReadLimits,
    BackendError,
    classifyBackendFailure,
    projectBackendError,
    schemaValidationIssues,
} from "@party-stack/ontology-backend";
import { resolveReadActionParameters } from "@party-stack/ontology-backend/actions";
import {
    liveProjection,
    maintainProjectedQuery,
    type ObserveInputs,
    maintainAuthorizedQuery,
    type QueryMaintenance,
} from "@party-stack/ontology-backend/owned";
import {
    authorizeAction,
    CurrentActionAuthorization,
    CurrentUser,
    CurrentQueryAuthorization,
    CurrentExecutionContext,
    receiptScope,
    receiptAccess,
    policyView,
    policyIndexes,
    actionReferenceIssues,
} from "@party-stack/ontology-backend/policy";
import {
    boundedReader,
    queryExecutor,
    executeQuery,
    objectDocument,
} from "@party-stack/ontology-backend/query";
import {
    objectSubset,
    resolveSubsetSnapshot,
    compileObjectSubset,
} from "@party-stack/ontology-backend/subset";
import { exportedOntology, immutableDefinition } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import {
    and,
    eq,
    exists,
    field as column,
    selectCase,
    user,
    validatePolicy,
} from "@party-stack/ontology-spec/query/ir";
import { resolveType, userObject } from "@party-stack/ontology-spec/utils";
import {
    field,
    inArray,
    containsOntologyReference,
    containsEgressReference,
} from "@party-stack/ontology-storage";
import { attachmentByteSource, collectAttachments } from "@party-stack/ontology-storage/blobs";
import { Table } from "@party-stack/ontology-storage/tables";
import { Cause, Effect, Exit, Schema, Scope, Stream } from "effect";
import {
    CurrentInvocation,
    boundOntology,
    type BoundView,
    type BoundOntology,
    type ReferenceSnapshot,
} from "./binding.js";
import { projectOntologyDefinition } from "./definitionProjection.js";
import { attempt, identity } from "./deployments.js";
import { errorContext, projectValidationReport } from "./errorProjection.js";
import { withExports } from "./exports.js";
import { projectPolicyDefinition, validateContext } from "./policyDefinition.js";
import { policyWatches, adapterInputs } from "./policyWatches.js";
import { receiptPolicyProof } from "./receiptPolicy.js";
import type {
    ActionRequest,
    ActionReceipt,
    OntologyBackendService,
    ValidationReport,
} from "@party-stack/ontology-backend";
import type { OwnedReadTransaction, OwnedStorageService } from "@party-stack/ontology-backend/owned";
import type { QueryReader } from "@party-stack/ontology-backend/query";
import type {
    OntologyIR,
    OntologyReference,
    EgressReference,
    QueryDocument,
} from "@party-stack/ontology-spec";

export interface OntologyProjectionOptions {
    /** A compiled public surface can further restrict an existing policy. */
    readonly surface?: OntologyIR;
    readonly guard?: {
        /** The trusted caller may have more fields than a child contract
         * sees. Receipt isolation must survive that projection. */
        readonly user?: string | number;
        readonly receiptScope?: string;
        readonly receiptAccess?: string;
        readonly check: Effect.Effect<void, BackendError>;
        readonly run: <A, R>(
            operation: Effect.Effect<A, BackendError, R>
        ) => Effect.Effect<A, BackendError, R>;
    };
    readonly backend: OntologyBackendService;
    readonly ir: OntologyIR;
    readonly context: Record<string, unknown>;
}
const unavailable = (operation: string) =>
    new BackendError({
        operation,
        kind: "NotFound",
        message: "Resource not found.",
        retryable: false,
        actionOutcome: "not-committed",
    });
const permitted = (check: { certain: boolean; value?: unknown }) => check.certain && check.value === true;

/** Reuse a bound backend as one named query source, keeping the caller's view
 * and failing closed if a provider cannot give the planner complete rows. */
export const bindingReader = (
    { ir, backend }: Pick<OntologyProjectionOptions, "ir" | "backend">,
    readLimits?: ReadLimits
): QueryReader => ({
    ir: ir,
    loadSubset: (type, query) => {
        const subset = objectSubset(type, query);
        return readObjects(backend, subset, { readLimits }).pipe(
            Effect.flatMap((snapshot) => resolveSubsetSnapshot(ir, subset, snapshot)),
            Effect.flatMap(({ snapshot }) =>
                snapshot.complete
                    ? Effect.succeed(snapshot.rows)
                    : Effect.fail(
                          new BackendError({
                              operation: "query",
                              kind: "InvalidResponse",
                              retryable: false,
                              message: "Query evaluation requires a complete subset snapshot.",
                          })
                      )
            )
        );
    },
});

type Shape = Omit<Effect.Success<ReturnType<typeof projectPolicyDefinition>>, "context">;
interface CompiledView {
    readonly ir: OntologyIR;
    /** Only unconditional grants without action expressions are caller independent. */
    readonly constant: boolean;
    shape?: Shape;
}

const compileView = Effect.fnUntraced(function* (input: Pick<OntologyProjectionOptions, "ir" | "surface">) {
    const codec = Table.make<OntologyIR>({ name: "bound-ontology-definition" });
    const sourceIr = yield* Effect.try({
        try: () =>
            codec.decode(codec.encode(input.surface ? withExports(input.ir, input.surface) : input.ir)),
        catch: () =>
            new BackendError({
                operation: "policy",
                kind: "InvalidConfiguration",
                message: "Invalid portable ontology definition.",
                retryable: false,
            }),
    });
    const issues = validatePolicy(sourceIr);
    if (!sourceIr.policy || issues.length)
        return yield* new BackendError({
            operation: "policy",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "A valid ontology policy is required for a projected view.",
            issues,
        });
    const api = input.surface ?? input.ir;
    const constant =
        !input.ir.policy &&
        api.actionTypes.every(
            (action) =>
                !action.program && !action.prediction && !action.parameters.some((p) => p.defaultValue)
        );
    return { ir: sourceIr, constant } as CompiledView;
});

/** One compiler per host. Only deep immutable graph and cache definitions
 * enter it. Retain no provider, principal, credentials, decisions or row data. */
export function makeHostProjector() {
    const views = new WeakMap<OntologyIR, { surface?: OntologyIR; view: CompiledView }>();
    return Effect.fnUntraced(function* (
        input: OntologyProjectionOptions,
        execution: "owned" | "upstream" | "private-replica",
        inputs?: ObserveInputs
    ) {
        let entry = views.get(input.ir);
        if (!entry || entry.surface !== input.surface) {
            entry = { surface: input.surface, view: yield* compileView(input) };
            views.set(input.ir, entry);
        }
        return yield* project(input, execution, entry.view, inputs);
    });
}

/** IR is the only domain permission contract. Never inherit privileged journals,
 * selected delivery or speculative state through a row-filtered binding.
 */
export const projectOntologyBackend = Effect.fn("Ontology.projectBackend")(function* (
    input: OntologyProjectionOptions,
    execution: "owned" | "upstream" = "upstream"
) {
    const { view } = yield* project(input, execution, yield* compileView(input));
    return exposeBinding(
        { ...view, open: () => Effect.fail(unavailable("ontology.open")) },
        input,
        execution
    );
});

// A projection may erase metadata or fill in optional attributes. Compare the
// queryable schema, not display names or authoring metadata.
function fullSchema(source: OntologyIR, visible: OntologyIR) {
    const schema = (view: OntologyIR) =>
        identity([
            view.objectTypes.map((t) => [t.name, t.primaryKey, t.properties.map((p) => [p.name, p.type])]),
            view.types,
            view.linkTypes,
        ]);
    return schema(source) === schema(visible);
}

/** The account predicate belongs to the data, so it participates in the
 * same read snapshot, action transaction and live invalidation as a policy.
 * Only the original authority can see a private directory. */
const requireAccount = Effect.fnUntraced(function* (
    ir: OntologyIR,
    reader: QueryReader,
    context: Record<string, unknown>
) {
    const account = userObject(ir);
    if (!account || context.user === undefined) return ir;
    const present = exists({
        from: { source: { objectType: account.name }, binding: "caller" },
        where: eq(column("caller", account.primaryKey), user()),
    });
    // Admission gives an immediate error on a deleted identity. Binding the
    // condition below keeps an open client from retaining the old decision.
    const check = yield* queryExecutor({ reader, context }).evaluate(present);
    if (!permitted(check)) return yield* unavailable("user");
    const policy = ir.policy!;
    return {
        ...ir,
        policy: {
            ...policy,
            objects: {
                ...policy.objects,
                select: [selectCase({ branches: [{ condition: present, select: policy.objects.select }] })],
            },
            actions: policy.actions?.map((rule) => ({ ...rule, check: and(present, rule.check) })),
            functions: policy.functions?.map((rule) => ({ ...rule, check: and(present, rule.check) })),
        },
    };
});

const project = Effect.fnUntraced(function* (
    input: OntologyProjectionOptions,
    execution: "owned" | "upstream" | "private-replica",
    compiled: CompiledView,
    inputs?: ObserveInputs
) {
    const options = { ...input, ir: compiled.ir, errors: "projected" as const };
    const { backend } = options;
    const context = immutableDefinition(yield* validateContext(options.ir, options.context));
    const storage = "storage" in backend ? (backend.storage as OwnedStorageService) : undefined;
    const remoteReader = (limits?: ReadLimits) => bindingReader({ ir: options.ir, backend }, limits);
    const sourceReader = remoteReader();
    let shape = compiled.shape;
    if (!shape) {
        const { ir, specialized, fixed } = yield* projectPolicyDefinition({
            ...options,
            context,
            reader: sourceReader,
        });
        // A caller must not be able to change the private policy definition
        // by mutating a field on the exposed schema.
        shape = { ir: immutableDefinition(ir), specialized, fixed };
        if (compiled.constant) compiled.shape = shape;
    }
    const definition = { ...shape, context };
    const ir = definition.ir;
    const boundIr =
        execution === "owned"
            ? yield* requireAccount(definition.specialized, sourceReader, context)
            : definition.specialized;
    if (storage)
        yield* storage.transaction((tx) =>
            Effect.forEach(
                policyIndexes(boundIr),
                ({ objectType, index }) => tx.ensureIndex(objectType, index),
                { discard: true }
            )
        );

    const reader = { ...sourceReader, ir: boundIr };
    const withRead = <A>(
        work: (reader: QueryReader) => Effect.Effect<A, BackendError>,
        document?: QueryDocument,
        readLimits?: ReadLimits
    ): Effect.Effect<A, BackendError> =>
        storage
            ? storage.read(
                  (tx) =>
                      work({
                          ir: boundIr,
                          loadSubset: (type, query) => tx.loadSubset(type, query),
                          loadGroupedSubset: tx.loadGroupedSubset,
                      }),
                  document && { ir, document }
              )
            : work(readLimits ? { ...remoteReader(readLimits), ir: boundIr } : reader);
    const proveIdentity = receiptPolicyProof(boundIr, context);
    const projectAffected = Effect.fn("Ontology.projectReceipt")(function* (
        affected: NonNullable<ActionReceipt["affected"]>
    ) {
        const targets = affected.filter((target) =>
            ir.objectTypes.some((type) => type.name === target.objectType)
        );
        const fallback = targets.map(({ objectType, keys }) => ({
            objectType,
            ...(keys?.length === 0 ? { keys: [] } : {}),
        }));
        if (!targets.length) return fallback;
        // Additional invocation reads do not grant visibility to receipt IDs.
        // Only the caller's base object policy can justify exposing these keys.
        return yield* Effect.gen(function* () {
            const proofs = yield* Effect.forEach(targets, (target) =>
                Effect.forEach(target.keys ?? [], (key) => proveIdentity(target.objectType, key))
            );
            if (targets.every((target, i) => !target.keys || proofs[i]!.every(Boolean))) return targets;
            return yield* withRead(
                Effect.fnUntraced(function* (source) {
                    const view = yield* policyView(source, context);
                    return yield* Effect.forEach(
                        targets,
                        Effect.fnUntraced(function* (target, index) {
                            if (!target.keys) return { objectType: target.objectType };
                            const object = ir.objectTypes.find((type) => type.name === target.objectType)!;
                            const visible = new Set(target.keys.filter((_, i) => proofs[index]![i]));
                            const unresolved = target.keys.filter((key) => !visible.has(key));
                            for (let offset = 0; offset < unresolved.length; offset += 128) {
                                const rows = yield* view.tx.loadSubset(target.objectType, {
                                    where: inArray(
                                        field(object.primaryKey),
                                        unresolved.slice(offset, offset + 128)
                                    ),
                                });
                                for (const row of rows) visible.add(row.key);
                            }
                            return target.keys.every((key) => visible.has(key))
                                ? { objectType: target.objectType, keys: target.keys }
                                : { objectType: target.objectType };
                        })
                    );
                })
            );
        }).pipe(
            Effect.catchCause((cause) =>
                // An optional proof must not turn a committed action into a failed
                // submission. Missing/deleted/hidden keys retain type-wide read-back.
                Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.succeed(fallback)
            )
        );
    });
    const schemas = yield* Effect.try({
        try: () => compileEffectSchemas(options.ir),
        catch: () =>
            new BackendError({
                operation: "policy",
                kind: "InvalidConfiguration",
                message: "Invalid policy source schemas.",
                retryable: false,
            }),
    });
    const publicSchemas = yield* Effect.try({
        try: () => compileEffectSchemas(ir),
        catch: () =>
            new BackendError({
                operation: "policy",
                kind: "InvalidConfiguration",
                message: "Invalid projected schemas.",
                retryable: false,
            }),
    });
    const projection = { ir, errors: options.errors, upstreamErrors: true };
    const watches = policyWatches(backend, boundIr);
    const projectFailure = (name: string, error: BackendError) =>
        projectBackendError(
            error.kind === "Forbidden" ? unavailable(name) : error,
            options.errors,
            errorContext(projection, name)
        );
    const expose = <A, R>(name: string, work: Effect.Effect<A, BackendError, R>) =>
        (input.guard ? input.guard.run(work) : work).pipe(
            Effect.mapError((error) => projectFailure(name, error))
        );
    const recheck = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
        input.guard ? stream.pipe(Stream.tap(() => input.guard!.check)) : stream;
    const authorized = Effect.fnUntraced(function* (
        source: QueryReader,
        name: string,
        parameters: Record<string, unknown>,
        known?: ReadonlySet<string>
    ) {
        if (!ir.actionTypes.some((a) => a.name === name)) return yield* unavailable("applyAction");
        return yield* authorizeAction(source, context, name, parameters, known);
    });
    const actionHook = Effect.fnUntraced(function* (tx: OwnedReadTransaction, request: ActionRequest) {
        const result = yield* authorized(
            { ir: boundIr, loadSubset: (type, query) => tx.loadSubset(type, query) },
            request.name,
            request.parameters
        );
        if (!permitted(result.check)) return yield* unavailable("applyAction");
        return { parameters: result.parameters, read: result.read };
    });
    const checkFunction = Effect.fnUntraced(function* (
        source: QueryReader,
        name: string,
        parameters: Record<string, unknown>
    ) {
        const rule = boundIr.policy?.functions?.find((q) => q.function === name);
        const query = boundIr.functions.find((q) => q.name === name);
        if (!rule || !query || !ir.functions.some((q) => q.name === name))
            return yield* unavailable("executeFunction");
        const check = yield* queryExecutor({
            reader: source,
            context,
            inputs: parameters,
            inputDefinitions: query.parameters,
        }).evaluate(rule.check);
        if (!permitted(check)) return yield* unavailable("executeFunction");
        return { rule, query };
    });
    const functionRead = Effect.fnUntraced(function* (
        source: QueryReader,
        name: string,
        parameters: Record<string, unknown>
    ) {
        const { rule, query } = yield* checkFunction(source, name, parameters);
        const { tx } = yield* policyView(source, context, {
            additionalObjects: rule.additionalObjects,
            inputs: parameters,
            inputDefinitions: query.parameters,
        });
        // The ordinary projection already includes this host's policy. A
        // transport may supply an additional policy from an enclosing host.
        // Evaluate it on the ordinary projection in this very transaction,
        // even when the function may read extra objects for its computation.
        const referenceRow: NonNullable<OwnedReadTransaction["referenceRow"]> = Effect.fnUntraced(
            function* (type, key, policy) {
                const local = rule.additionalObjects ? (yield* policyView(source, context)).tx : tx;
                if (policy === undefined || policy === boundIr) return yield* local.get(type, key);
                const outer = yield* policyView(
                    { ir: policy, loadSubset: (name, query) => local.loadSubset(name, query) },
                    context
                );
                return yield* outer.tx.get(type, key);
            }
        );
        return { ...tx, referenceRow };
    });
    // An allowed constant grant needs no data transaction. A row-dependent
    // rule is checked at admission, in each read snapshot and on new requests.
    // Returning more bytes from an existing computation is not a new read.
    const functionAccess = (name: string, parameters: Record<string, unknown>, streaming: boolean) => {
        const visible = ir.functions.find((fn) => fn.name === name);
        const rule = boundIr.policy?.functions?.find((q) => q.function === name);
        if (!visible || !rule || (visible.returnType.kind === "stream") !== streaming)
            return Effect.fail(unavailable("executeFunction"));
        if (rule.check.kind === "literal")
            return rule.check.value.value === true
                ? Effect.void
                : Effect.fail(unavailable("executeFunction"));
        return Effect.suspend(() =>
            Effect.asVoid(withRead((source) => checkFunction(source, name, parameters)))
        );
    };
    const authorizeRead = (tx: OwnedReadTransaction, name: string, parameters: Record<string, unknown>) =>
        functionRead(
            { ir: boundIr, loadSubset: (type, query) => tx.loadSubset(type, query) },
            name,
            parameters
        );
    const functionContext = execution === "owned" ? context : undefined;
    // Only an unchanged, context-free schema with synthetic all-row grants can
    // delegate a validated projection. A real policy, even if the current rows
    // appear unrestricted, needs the authorized reader and its field masks.
    const supports =
        !input.ir.policy &&
        !input.ir.context &&
        !input.ir.user &&
        backend.supports &&
        fullSchema(input.ir, ir)
            ? backend.supports
            : undefined;
    const projected: OntologyBackendService = {
        name: backend.name,
        sourceId: backend.sourceId,
        // A projected watch also covers policy dependencies. It cannot
        // inherit the underlying watcher's exactness.
        supports: supports && ((fragment) => ({ ...supports(fragment), watch: "unsupported" })),
        networks: backend.networks,
        // Projecting an account changes the data a caller sees, not the
        // number of simultaneous requests its connection can handle.
        requestBudget: backend.requestBudget,
        supportsIdempotency: backend.supportsIdempotency,
        readLimits: backend.readLimits,
        // A view can introduce authorization reads outside the underlying
        // action's declared object access. Never delegate a narrower ordering proof.
        actionCapabilities: backend.actionCapabilities
            ?.filter((a) => ir.actionTypes.some((t) => t.name === a.name))
            .map(({ access, ...rest }) => (supports && access ? { ...rest, access } : rest)),

        execute: (document, settings) => {
            if (settings?.coverage)
                return coverageSelection(document, settings).pipe(
                    Effect.flatMap((request) => {
                        return expose(
                            "loadSubset",
                            withRead(
                                Effect.fnUntraced(function* (source) {
                                    // Paths outside the projected schema are unavailable, without exposing validation details.
                                    const subset = yield* compileObjectSubset(ir, request, context).pipe(
                                        Effect.mapError((error) =>
                                            error.kind === "InvalidRequest"
                                                ? unavailable("loadSubset")
                                                : error
                                        )
                                    );
                                    return yield* policyView(source, context).pipe(
                                        Effect.flatMap((view) =>
                                            boundedReader(
                                                view.reader,
                                                intersectReadLimits(backend.readLimits, settings?.readLimits)
                                            ).loadSubset(subset.objectType, subset.query)
                                        ),
                                        Effect.map((rows) => ({ rows, complete: true }))
                                    );
                                }),
                                objectDocument(request),
                                settings?.readLimits
                            )
                        );
                    }),
                    Effect.map((snapshot) => objectResult(snapshot))
                );
            return expose(
                "query",
                // The owned planner must bind all native and residual work
                // in one snapshot. Do not re-enter storage from its reader.
                storage && supports
                    ? queryData(backend, document, settings)
                    : withRead(
                          Effect.fnUntraced(function* (source) {
                              const view = yield* policyView(source, context);
                              const snapshot = storage && view.forSnapshotQuery(ir);
                              const readLimits = intersectReadLimits(
                                  backend.readLimits,
                                  settings?.readLimits
                              );
                              const plan = {
                                  reader: boundedReader(snapshot ?? { ...view.reader, ir }, readLimits),
                                  context: definition.context,
                                  inputs: settings?.inputs,
                                  canReadProperty: snapshot ? undefined : view.canReadProperty,
                              };
                              if (!supports)
                                  return yield* executeQuery(document, plan).pipe(Effect.map((r) => r.value));
                              return yield* executeQuery(document, {
                                  ...plan,
                                  canReadProperty: undefined,
                                  pushdown: (fragment, inputs) => {
                                      if (supports(fragment).execute !== "exact") return;
                                      // A group adapter can decline an individual expression.
                                      // Evaluate just that fragment under the same visibility
                                      // and budget. Never retry a denial or a failed read.
                                      return queryData(backend, fragment, { inputs, readLimits }).pipe(
                                          Effect.catch((error) =>
                                              error.kind === "NotImplemented"
                                                  ? executeQuery(fragment, plan).pipe(
                                                        Effect.map((r) => r.value)
                                                    )
                                                  : Effect.fail(error)
                                          )
                                      );
                                  },
                              }).pipe(Effect.map((r) => r.value));
                          }),
                          document,
                          settings?.readLimits
                      )
            ).pipe(Effect.map((data) => ({ data })));
        },
        applyAction: (request) =>
            expose(
                request.name,
                Effect.gen(function* () {
                    if (!ir.actionTypes.some((a) => a.name === request.name))
                        return yield* unavailable("applyAction");
                    const parameters = storage
                        ? request.parameters
                        : yield* withRead(
                              Effect.fnUntraced(function* (source) {
                                  const result = yield* authorized(source, request.name, request.parameters);
                                  const parsed = yield* Schema.decodeUnknownEffect(
                                      Schema.toEncoded(schemas.actionParameterSchemas[request.name]!),
                                      { onExcessProperty: "error" }
                                  )(result.parameters).pipe(
                                      Effect.mapError(
                                          (error) =>
                                              new BackendError({
                                                  operation: "applyAction",
                                                  kind: "ValidationFailed",
                                                  message: "Action parameters do not match their definition.",
                                                  issues: schemaValidationIssues(error),
                                                  retryable: false,
                                                  actionOutcome: "not-committed",
                                              })
                                      )
                                  );
                                  const issues = yield* actionReferenceIssues(
                                      boundIr,
                                      boundIr.actionTypes.find((a) => a.name === request.name)!.parameters,
                                      parsed,
                                      result.read
                                  );
                                  if (issues.length)
                                      return yield* new BackendError({
                                          operation: "applyAction",
                                          kind: "ValidationFailed",
                                          message: "Submission failed validation.",
                                          issues,
                                          retryable: false,
                                          actionOutcome: "not-committed",
                                      });
                                  if (!permitted(result.check)) return yield* unavailable("applyAction");
                                  return parsed;
                              })
                          );
                    const receipt = yield* backend.applyAction({ ...request, parameters }).pipe(
                        Effect.provideService(CurrentUser, input.guard?.user),
                        Effect.provideService(CurrentActionAuthorization, {
                            projection: projectionBinding,
                            scope: input.guard?.receiptScope ?? scope,
                            access: input.guard?.receiptAccess ?? access,
                            parameterSchemas: publicSchemas.actionParameterSchemas,
                            apply: actionHook,
                        }),
                        Effect.provideService(
                            CurrentExecutionContext,
                            execution === "owned" ? context : undefined
                        )
                    );
                    return {
                        operationId: receipt.operationId,
                        outcome: receipt.outcome,
                        result: receipt.result,
                        attachmentIdMappings: receipt.attachmentIdMappings,
                        affected: receipt.affected && (yield* projectAffected(receipt.affected)),
                        affectedComplete: receipt.affectedComplete,
                    };
                })
            ),
        validateAction: (name, values, settings) =>
            expose(
                name,
                withRead(
                    Effect.fnUntraced(function* (source): Effect.fn.Return<ValidationReport, BackendError> {
                        const result = yield* authorized(
                            source,
                            name,
                            values,
                            settings?.knownParameters ? new Set(settings.knownParameters) : undefined
                        );
                        const action = boundIr.actionTypes.find((a) => a.name === name)!;
                        const fields = settings?.knownParameters
                            ? action.parameters.filter((p) => result.knownInputs.has(p.name))
                            : action.parameters;
                        const schema =
                            fields === action.parameters
                                ? schemas.actionParameterSchemas[name]!
                                : compileEffectSchemas({
                                      ...boundIr,
                                      actionTypes: [{ ...action, parameters: fields }],
                                  }).actionParameterSchemas[name]!;
                        const parsed = yield* Effect.result(
                            Schema.decodeUnknownEffect(Schema.toEncoded(schema), {
                                onExcessProperty: "error",
                            })(result.parameters)
                        );
                        if (parsed._tag === "Failure")
                            return projectValidationReport(
                                {
                                    certain: true,
                                    value: { kind: "err", value: schemaValidationIssues(parsed.failure) },
                                },
                                projection,
                                name
                            );
                        const refs = yield* actionReferenceIssues(
                            boundIr,
                            fields,
                            parsed.success,
                            result.read
                        );
                        if (refs.length)
                            return projectValidationReport(
                                { certain: true, value: { kind: "err", value: refs } },
                                projection,
                                name
                            );
                        if (result.check.certain && !result.check.value)
                            return yield* unavailable("validateAction");
                        if (!result.check.certain) return { certain: false };
                        const report =
                            !storage && backend.validateAction
                                ? yield* backend.validateAction(
                                      name,
                                      result.parameters,
                                      settings?.knownParameters
                                          ? { knownParameters: [...result.knownInputs] }
                                          : undefined
                                  )
                                : { certain: false as const };
                        return projectValidationReport(report, projection, name);
                    })
                )
            ),
        resolveActionParameters: (name, values) =>
            expose(
                name,
                withRead(
                    Effect.fnUntraced(function* (source) {
                        const result = yield* authorized(source, name, values, new Set(Object.keys(values)));
                        const resolutionIr = projectOntologyDefinition({
                            ir: { ...options.ir, policy: undefined },

                            context: definition.context,

                            allowedObjectTypeProperties: Object.fromEntries(
                                ir.objectTypes.map((t) => [t.name, t.properties.map((p) => p.name)])
                            ),
                            visibleActionTypes: ir.actionTypes.map((a) => a.name),
                            visibleFunctions: [],
                            fixedActionParameterValues: definition.fixed,
                            projectFixedActionParameterValuesInDefaults: true,
                            filterSchemaByAuthorization: true,
                        });
                        const resolved = yield* resolveReadActionParameters({
                            ir: resolutionIr,
                            name,
                            context: definition.context,
                            parameters: result.parameters,
                            read: (yield* policyView(source, context)).tx,
                        });
                        const visible = new Set(
                            ir.actionTypes.find((a) => a.name === name)!.parameters.map((p) => p.name)
                        );
                        return Object.fromEntries(
                            Object.entries(resolved).filter(([key]) => visible.has(key))
                        );
                    })
                )
            ),
        executeFunction: (...call) => {
            const check = functionAccess(call[0], call[1], false);
            return expose(
                call[0],
                check.pipe(
                    Effect.andThen(() =>
                        backend.executeFunction(...call).pipe(
                            Effect.provideService(CurrentQueryAuthorization, {
                                read: authorizeRead,
                                check,
                            }),
                            Effect.provideService(CurrentUser, input.guard?.user),
                            Effect.provideService(CurrentExecutionContext, functionContext)
                        )
                    )
                )
            );
        },
        streamFunction: backend.streamFunction
            ? (name, parameters) =>
                  Stream.unwrap(
                      expose(
                          name,
                          Effect.gen(function* () {
                              const check = functionAccess(name, parameters, true);
                              yield* check;
                              const invocation = yield* CurrentInvocation;
                              const decode = Schema.decodeUnknownEffect(
                                  Schema.toEncoded(publicSchemas.functionReturnSchemas[name]!)
                              );
                              return backend.streamFunction!(name, parameters).pipe(
                                  Stream.provideService(CurrentInvocation, invocation),
                                  Stream.provideService(CurrentUser, input.guard?.user),
                                  Stream.provideService(CurrentQueryAuthorization, {
                                      read: authorizeRead,
                                      check,
                                  }),
                                  Stream.provideService(CurrentExecutionContext, functionContext),
                                  Stream.mapEffect((item) =>
                                      decode(item).pipe(Effect.mapError(() => unavailable("executeFunction")))
                                  ),
                                  recheck,
                                  Stream.mapError((error) => projectFailure(name, error))
                              );
                          })
                      )
                  )
            : undefined,
        watch:
            backend.watch || backend.changes?.watch || backend.check
                ? watchObjects((subset) => {
                      const watched = watches.watch(subset);
                      if (!watched) return undefined;
                      return Effect.gen(function* () {
                          const scope = yield* Scope.fork(yield* Effect.scope);
                          return yield* Scope.provide(
                              Effect.gen(function* () {
                                  // Adapter registration can open imports. Carry the captured
                                  // invocation into later pulls without pinning the deployment lock.
                                  const acquire = Effect.gen(function* () {
                                      const invocation = yield* CurrentInvocation;
                                      const events = yield* watched;
                                      return events.pipe(
                                          Stream.provideService(CurrentInvocation, invocation)
                                      );
                                  });
                                  const stream = yield* input.guard ? input.guard.run(acquire) : acquire;
                                  yield* readObjects(projected, subset);
                                  return recheck(stream).pipe(
                                      Stream.mapError((error) => projectFailure("watchSubset", error))
                                  );
                              }),
                              scope
                          ).pipe(
                              Effect.onExit((exit) =>
                                  Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void
                              )
                          );
                      }).pipe(Effect.mapError((error) => projectFailure("watchSubset", error)));
                  })
                : undefined,
        refresh: watches.refresh,
    };
    const sourceRow = Effect.fnUntraced(function* (
        source: { objectType: string; primaryKey: string | number; property: string } | undefined,
        snapshot?: ReferenceSnapshot
    ) {
        const object = ir.objectTypes.find((t) => t.name === source?.objectType);
        const property = object?.properties.find((p) => p.name === source?.property);
        if (!source || !object || !property) return yield* unavailable("property.read");
        const get = (reader: QueryReader) =>
            policyView(reader, context).pipe(
                Effect.flatMap((view) => view.tx.get(object.name, source.primaryKey))
            );
        const value = yield* snapshot ? snapshot(boundIr) : withRead(get);
        if (!value || value[object.primaryKey] !== source.primaryKey || !Object.hasOwn(value, property.name))
            return yield* unavailable("property.read");
        return { value: value[property.name], property, record: value };
    });
    const attachments = backend.attachments && {
        read: (
            value: Parameters<NonNullable<OntologyBackendService["attachments"]>["read"]>[0],
            settings?: Parameters<NonNullable<OntologyBackendService["attachments"]>["read"]>[1]
        ) =>
            expose(
                "attachment.read",
                Effect.gen(function* () {
                    const row = yield* sourceRow(value.source);
                    if (
                        !collectAttachments(ir, row.property.type, row.value).some(
                            (entry) => entry.attachment.id === value.id
                        )
                    )
                        return yield* unavailable("attachment.read");
                    const source = attachmentByteSource(yield* backend.attachments!.read(value, settings));
                    return {
                        ...source,
                        stream: recheck(source.stream).pipe(
                            Stream.mapError((cause) =>
                                projectFailure(
                                    "attachment.read",
                                    classifyBackendFailure("attachment.read", cause)
                                )
                            )
                        ),
                    };
                })
            ),
        metadata: (
            value: Parameters<NonNullable<OntologyBackendService["attachments"]>["metadata"]>[0],
            settings?: Parameters<NonNullable<OntologyBackendService["attachments"]>["metadata"]>[1]
        ) =>
            expose(
                "attachment.metadata",
                Effect.gen(function* () {
                    const row = yield* sourceRow(value.source);
                    if (
                        !collectAttachments(ir, row.property.type, row.value).some(
                            (entry) => entry.attachment.id === value.id
                        )
                    )
                        return yield* unavailable("attachment.metadata");
                    return yield* backend.attachments!.metadata(value, settings);
                })
            ),
    };
    const encrypted = backend.encrypted && {
        ...(backend.encrypted.encrypt && {
            encrypt: (request: import("@party-stack/ontology-backend").EncryptRequest) =>
                expose(
                    "encrypt",
                    Effect.gen(function* () {
                        const action = ir.actionTypes.find((a) => a.name === request.actionType);
                        if (!action?.parameters.some((p) => p.name === request.parameter))
                            return yield* unavailable("encrypt");
                        return yield* backend.encrypted!.encrypt!(request).pipe(
                            Effect.provideService(CurrentUser, input.guard?.user)
                        );
                    })
                ),
        }),
        decrypt: (value: Parameters<NonNullable<OntologyBackendService["encrypted"]>["decrypt"]>[0]) =>
            expose(
                "decrypt",
                Effect.gen(function* () {
                    const row = yield* sourceRow(value.source);
                    let type = resolveType(ir, row.property.type);
                    while (type.kind === "optional") type = resolveType(ir, type.value.type);
                    if (
                        type.kind !== "encrypted" ||
                        !row.value ||
                        typeof row.value !== "object" ||
                        !("ciphertext" in row.value) ||
                        row.value.ciphertext !== value.ciphertext
                    )
                        return yield* unavailable("decrypt");
                    return yield* backend.encrypted!.decrypt(value);
                })
            ),
    };
    const { scope, access } = yield* Effect.try({
        try: () => ({ scope: receiptScope(context), access: receiptAccess(context) }),
        catch: () =>
            new BackendError({
                operation: "action.scope",
                kind: "InvalidConfiguration",
                message: "Invalid action receipt scope.",
                retryable: false,
            }),
    });
    const projectionBinding = { ir: boundIr, context, visible: ir, visibleContext: definition.context };
    const replication = storage?.projectReplication && (yield* storage.projectReplication(projectionBinding));
    const observe = storage ?? inputs ?? (backend.watch && adapterInputs(boundIr, backend, expose));
    const maintain =
        !backend.readLimits &&
        (storage
            ? maintainAuthorizedQuery(storage, projectionBinding)
            : observe &&
              maintainProjectedQuery((document, read) => withRead(read, document), projectionBinding));
    const incremental: QueryMaintenance | undefined = maintain
        ? (document, compile) => {
              const read = maintain(document, compile);
              return (writes) => expose("query", read(writes));
          }
        : undefined;
    const live =
        observe && incremental && liveProjection(observe, projected.execute, projectionBinding, incremental);
    // Preserve the provider's ordinary planning for a direct read. Its
    // private watch feeds the enclosing composition only when needed.
    const maintained = (storage || inputs) && live?.liveQuery;
    const visibleBackend: OntologyBackendService = {
        ...projected,
        attachments,
        encrypted,
        changes: replication && {
            mode: replication.changes.mode,
            pull: (request) => expose("changes", replication.changes.pull(request)),
            watch:
                replication.changes.watch &&
                expose(
                    "changes",
                    replication.changes.watch.pipe(
                        Effect.map((events) =>
                            recheck(events).pipe(Stream.mapError((error) => projectFailure("changes", error)))
                        )
                    )
                ),
        },
        // Never forward the provider's raw result stream. Ordinary views are
        // planned over the same authorized reads and watches as finite queries.
        liveQuery:
            (replication || maintained) &&
            liveQueryHandler(
                maintained &&
                    ((document, settings) => {
                        const view = maintained(document, settings);
                        return (
                            view &&
                            recheck(view).pipe(Stream.mapError((error) => projectFailure("liveQuery", error)))
                        );
                    }),
                replication && {
                    acknowledge: {
                        committed: (position) =>
                            expose("acknowledge", replication.liveQuery.acknowledge!.committed!(position)),
                    },
                    open: (document, settings) =>
                        expose(
                            "liveQuery",
                            replication.liveQuery(document, settings).pipe(
                                Effect.map((opened) => ({
                                    frames: recheck(opened.frames).pipe(
                                        Stream.mapError((error) => projectFailure("liveQuery", error))
                                    ),
                                    acknowledge: (position) =>
                                        expose("acknowledge", opened.acknowledge(position)),
                                }))
                            )
                        ),
                }
            ),
    };
    // Only the host can create this session. Its data and outbox are already
    // scoped to the authenticated caller's projected upstream. A raw adapter
    // cannot opt into forwarding by advertising a speculative capability.
    let serving = visibleBackend;
    if (execution === "private-replica") {
        const parent = backend.speculative;
        const acknowledge = backend.liveQuery?.acknowledge?.speculative;
        const open = backend.liveQuery;
        if (!parent || !open || !acknowledge || input.ir.policy || !input.guard || input.surface !== input.ir)
            return yield* unavailable("replica");
        serving = {
            ...visibleBackend,
            speculative: {
                openClient: (...args) => expose("openClient", parent.openClient(...args)),
                read: (...args) => expose("read", parent.read(...args)),
                updateView:
                    parent.updateView && ((...args) => expose("updateView", parent.updateView!(...args))),
                submit: (...args) => expose("submit", parent.submit(...args)),
                acknowledge: (...args) => expose("acknowledge", parent.acknowledge(...args)),
            },
            liveQuery: liveQueryHandler(undefined, {
                acknowledge: { speculative: (position) => expose("acknowledge", acknowledge(position)) },
                open: (document, settings) => {
                    if (!settings.delivery.client) return Effect.fail(unavailable("liveQuery"));
                    return expose(
                        "liveQuery",
                        open(document, settings).pipe(
                            Effect.map((stream) => ({
                                frames: recheck(stream.frames).pipe(
                                    Stream.mapError((error) => projectFailure("liveQuery", error))
                                ),
                                acknowledge: (position) =>
                                    expose("acknowledge", stream.acknowledge(position)),
                            }))
                        )
                    );
                },
            }),
        };
    }
    // Check the published, policy-filtered row on every use. A source may be a
    // nested reference, but it must still belong to this exact visible property.
    const verify = Effect.fnUntraced(
        function* (ref: OntologyReference, snapshot?: ReferenceSnapshot) {
            const row = yield* sourceRow(ref.source, snapshot);
            if (!containsOntologyReference(ir, row.property.type, row.value, ref))
                return yield* unavailable("ontology.open");
            return row.record;
        },
        Effect.mapError((error) => projectFailure("ontology.open", error))
    );
    return {
        view: { backend: serving, ir, context: definition.context },
        incremental,
        observe: live?.observe,
        projection: projectionBinding,
        verify,
        verifyEgress: Effect.fnUntraced(
            function* (ref: EgressReference, snapshot?: ReferenceSnapshot) {
                const row = yield* sourceRow(ref.source, snapshot);
                if (!containsEgressReference(ir, row.property.type, row.value, ref))
                    return yield* unavailable("egress.open");
            },
            Effect.mapError((error) => projectFailure("egress.open", error))
        ),
        // The descendant already owns admission and rechecks the full grant.
        // Only forward invalidations for the parent's readable source.
        watchSource: (name: string) => watches.watch(objectSubset(name)),
        refreshSource: (name: string) => watches.refresh(objectSubset(name)),
    };
});

/** Application projections also restrict the operations performed through
 * handles. Each projection starts with the caller's authorized view and can
 * only narrow it. An independent replica must not inherit a wider cache. */
export function exposeBinding(
    view: BoundView,
    base: OntologyProjectionOptions,
    execution: "owned" | "upstream"
): BoundOntology {
    return boundOntology({
        openExport: () =>
            Effect.fail(
                new BackendError({
                    operation: "host.export",
                    kind: "NotFound",
                    retryable: false,
                    message: "Unknown module export.",
                })
            ),
        ...view,
        projected: (fields) =>
            Effect.gen(function* () {
                const selection = immutableDefinition(fields);
                const surface = yield* attempt(
                    () => exportedOntology(view.ir, selection),
                    "Invalid application projection."
                );
                // Keep the policy and the journal at their original authority.
                // A second projection over a materialized backend loses live delivery.
                if (base.guard) yield* base.guard.check;
                const input = { ...base, surface };
                const slice = yield* project(input, execution, yield* compileView(input));
                const parent = view.replicaIdentity;
                const access = view.egress;
                return exposeBinding(
                    {
                        ...slice.view,
                        ...(parent && {
                            replicaIdentity: {
                                key: identity([parent.key, selection]),
                                access: identity([parent.access, selection]),
                            },
                        }),
                        open: (ref) => slice.verify(ref).pipe(Effect.andThen(() => view.open(ref))),
                        ...(access && {
                            egress: {
                                open: (ref: EgressReference) =>
                                    slice.verifyEgress(ref).pipe(Effect.andThen(() => access.open(ref))),
                            },
                        }),
                    },
                    base,
                    execution
                );
            }),
    });
}
