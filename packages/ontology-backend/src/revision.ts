import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { compileUpgradePlan } from "@party-stack/ontology-storage/module";
import { Context, Effect, Schema } from "effect";
import { BackendError } from "./errors.js";
import { makeOntologyBackend, objectDocument, objectRead, queryHandler } from "./query.js";
import { resolveSubsetSnapshot } from "./subset.js";
import type { ActionReceipt, OntologyBackendService } from "./index.js";
import type { OwnedStorageService } from "./owned.js";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Installation, UpgradePlan } from "@party-stack/ontology-storage/module";

const mismatch = (message: string) =>
    new BackendError({
        kind: "SchemaMismatch",
        operation: "revision",
        retryable: false,
        message,
    });

export interface RevisionBinding {
    readonly backend: OntologyBackendService;
    readonly ir: OntologyIR;
    readonly context?: Record<string, unknown>;
}

/** Only a server-side binding sets this, after translating and validating the old input.
 * The receipt key and authorization still come from the current owner and principal. */
export const OriginalSubmission = Context.Reference<
    | {
          readonly installation: Installation;
          readonly id: string;
          readonly revision: string;
          readonly name: string;
          readonly encoded: unknown;
      }
    | undefined
>("@party-stack/ontology-backend/OriginalSubmission", { defaultValue: () => undefined });

const stableValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stableValue);
    if (value !== null && typeof value === "object")
        return Object.fromEntries(
            Object.entries(value)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([key, entry]) => [key, stableValue(entry)])
        );
    return value;
};
export const actionIdentity = (name: string, encoded: unknown, uploads: unknown, replay: unknown) =>
    JSON.stringify(stableValue([name, encoded, uploads, replay]));

interface StoredIdentity {
    readonly fingerprint: string;
    readonly revision?: string;
    readonly custom?: boolean;
}

export function revisionHistory(installation: Installation, custom: ReadonlySet<string>) {
    const module = installation.plan.module;
    const plans = new Map<string, UpgradePlan>();
    const parameters = new Map<string, ReturnType<typeof compileEffectSchemas>["actionParameterSchemas"]>();
    const resolve = (revision: string) => {
        const from = module.migrations?.find((t) => t.from.revision === revision)?.from;
        if (!from) throw new Error("This revision is no longer supported.");
        let plan = plans.get(revision);
        if (!plan) {
            plan = compileUpgradePlan(module, from);
            plans.set(revision, plan);
        }
        return plan;
    };
    const parameterCodec = (revision: string, name: string) => {
        let schemas = parameters.get(revision);
        if (!schemas) {
            schemas = compileEffectSchemas(
                revision === module.revision ? module.ontology : resolve(revision).from.ontology
            ).actionParameterSchemas;
            parameters.set(revision, schemas);
        }
        return Schema.toCodecJson(Schema.toEncoded(schemas[name]!));
    };
    const translate = (
        plan: UpgradePlan,
        name: string,
        input: Record<string, unknown>,
        priorCustom = false
    ): ReturnType<UpgradePlan["migrateAction"]> => {
        const next = plan.migrateAction(name, input);
        if (!next.explicit && (priorCustom || custom.has(next.actionType)))
            throw new Error("Custom code needs an explicit action mapping.");
        return next;
    };
    // Lazily normalize a retained receipt. A many-to-one conversion is not evidence of
    // retry identity. In that case only an exact original request may recover the result.
    const normalize = (stored: StoredIdentity) => {
        const revision = stored.revision ?? installation.state.adoptedRevision;
        if (!revision) return;
        if (revision === module.revision) return stored.fingerprint;
        const plan = resolve(revision);
        const [name, encoded, uploads, replay] = JSON.parse(stored.fingerprint) as [
            string,
            unknown,
            unknown,
            unknown,
        ];
        const input = Schema.decodeUnknownSync(parameterCodec(revision, name))(encoded);
        let nextName = name;
        for (const step of plan.steps) {
            const action = step.actions.get(nextName);
            if (!action || action.kind === "blocked" || !action.parameters.backward) return;
            nextName = action.target;
        }
        const next = translate(plan, name, input, stored.custom);
        return actionIdentity(
            next.actionType,
            Schema.encodeSync(parameterCodec(module.revision, next.actionType))(next.parameters),
            uploads,
            replay
        );
    };
    const matches = (previous: StoredIdentity, current: StoredIdentity) => {
        if ((previous.revision ?? installation.state.adoptedRevision) === current.revision)
            return previous.fingerprint === current.fingerprint;
        try {
            const identity = normalize(previous);
            return identity !== undefined && identity === normalize(current);
        } catch {
            // Missing, retired or incompatible history cannot authorize a second application.
            return false;
        }
    };
    return { matches, resolve, translate, parameterCodec };
}

const publicReceipt = ({
    cursor: _cursor,
    affected: _affected,
    affectedComplete: _complete,
    ...rest
}: ActionReceipt) => rest;

/** Bind one older, already published contract to a current principal. Read through
 * the principal's current query path, including grants, before reversing any fields.
 * Only row identity and order-preserving field mappings can serve old demand.
 * Journal cursors, delivery leases and private helpers never cross this boundary. */
export const revisionBinding = Effect.fn("OwnedBackend.atRevision")(function* (
    installation: Installation,
    history: ReturnType<typeof revisionHistory>,
    storage: OwnedStorageService,
    revision: string,
    current: RevisionBinding
): Effect.fn.Return<RevisionBinding, BackendError> {
    const plan = yield* Effect.try({
        try: () => history.resolve(revision),
        catch: () => mismatch("Unknown or retired ontology revision."),
    });
    const ir = plan.from.ontology;
    const { backend, context } = current;
    if ((plan.module.ontology.policy || ir.policy) && "storage" in backend)
        return yield* mismatch("Bind a current authorized view before selecting a historical revision.");
    if (ir.policy)
        return yield* mismatch("Serve a previously projected contract, never its private policy definition.");
    // Do not even advertise a field the current principal cannot see.
    for (const object of ir.objectTypes) {
        const view = plan.previousView(object.name);
        const visible = current.ir.objectTypes.find((o) => o.name === view?.objectType);
        if (
            !view ||
            !visible ||
            object.properties.some((p) => {
                const property = plan.translateProperty(object.name, [p.name]);
                return !property || !visible.properties.some((f) => f.name === property.path[0]);
            })
        )
            return yield* mismatch("The current view cannot serve this historical object definition.");
    }
    const adapter = makeOntologyBackend({
        name: backend.name,
        sourceId: backend.sourceId,
        networks: backend.networks,
        supportsIdempotency: backend.supportsIdempotency,
        readLimits: backend.readLimits,
        ir,
        context,
        watch: backend.changes?.watch && (() => backend.changes!.watch),
        scan: Effect.fnUntraced(function* (selection, _columns, allowance) {
            const view = plan.previousView(selection.from.source.objectType);
            const translated = yield* Effect.try({
                try: () => objectRead(plan.translateQuery(objectDocument(selection))),
                catch: () => mismatch("No reversible query for the requested revision."),
            });
            if (!view || !translated)
                return yield* mismatch("No reversible query for the requested revision.");
            const request = translated.subset;
            const answer = yield* backend.query(request, { readLimits: allowance?.limits });
            const { snapshot } = yield* resolveSubsetSnapshot(current.ir, request, answer);
            return yield* Effect.try({
                try: () => ({
                    complete: snapshot.complete,
                    rows: snapshot.rows.map(({ key, value }) => ({ key, value: view.read(value) })),
                    fetchedRows: answer.fetchedRows,
                }),
                catch: () => mismatch("A current row cannot be represented in the requested revision."),
            });
        }),
        applyAction: Effect.fnUntraced(function* (invocation) {
            const { next, encoded } = yield* Effect.try({
                try: () => ({
                    next: history.translate(plan, invocation.name, invocation.parameters),
                    encoded: Schema.encodeSync(history.parameterCodec(revision, invocation.name))(
                        invocation.parameters
                    ),
                }),
                catch: () =>
                    mismatch("This action cannot be translated. Retain the original inputs for review."),
            });
            if (!current.ir.actionTypes.some((a) => a.name === next.actionType))
                return yield* new BackendError({
                    operation: "applyAction",
                    kind: "Forbidden",
                    retryable: false,
                    message: "Action unavailable.",
                });
            return yield* backend
                .applyAction({ ...invocation, name: next.actionType, parameters: next.parameters })
                .pipe(
                    Effect.provideService(OriginalSubmission, {
                        installation,
                        revision,
                        id: invocation.id,
                        name: invocation.name,
                        encoded,
                    }),
                    Effect.map(publicReceipt)
                );
        }),
        executeFunction: () =>
            Effect.fail(mismatch("This version does not expose a compatible function binding.")),
    });
    return {
        ir,
        context,
        backend: {
            ...adapter,
            query: queryHandler(
                (document, settings) => storage.read(() => adapter.query(document, settings)),
                (selection, settings) => storage.read(() => adapter.query(selection, settings))
            ),
        },
    };
});
