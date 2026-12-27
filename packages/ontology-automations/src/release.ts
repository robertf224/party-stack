import {
    BackendError,
    supportsActionRetry,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { analyzeAutomation, type ModuleAutomation, type ReleaseManifest } from "@party-stack/ontology-spec";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Exit, Scope } from "effect";
import { backendDocument } from "./backend.js";
import { ownedDocument } from "./owned.js";
import { installRule } from "./runner.js";
import type { AutomationHandle } from "./types.js";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";

type Row = Record<string, unknown>;
const codec = Table.make<unknown>({ name: "automation.identity" });
const bytes = new TextEncoder();
const fingerprint = (value: unknown) => digestBytesSync(bytes.encode(codec.encode(value)));

type Source = {
    /** The service principal's authorized backend, for both reads and actions. */
    readonly backend: OntologyBackendService;
    /** Stable across activations. Change this when replacing a principal or upstream instance. */
    readonly identity: string;
} & (
    | { readonly owner: OwnedBackendService; readonly recheckMs?: never }
    | { readonly owner?: never; readonly recheckMs: number }
);
const invalid = (message: string) =>
    new BackendError({ operation: "automation", kind: "InvalidConfiguration", message, retryable: false });

function prepare(manifest: ReleaseManifest, source: Source, name: string, rule: ModuleAutomation) {
    const ir = manifest.ontology;
    const { backend, owner } = source;
    const { root, action, keyType } = analyzeAutomation(ir, rule);
    if (!supportsActionRetry(backend, action.name))
        throw invalid("The action must accept idempotent retries.");
    if (owner && backend.sourceId !== owner.sourceId)
        throw invalid("Automation reads and notifications must share an authority.");
    if (!source.identity.trim() || (owner === backend && (ir.policy || ir.context)))
        throw invalid("Provide a stable, authorized automation principal.");
    const project = (result: Row) => {
        const rows = result[root.name];
        if (!Array.isArray(rows)) throw new TypeError("Missing automation query result.");
        return rows as Row[];
    };
    const query = owner
        ? ownedDocument(owner, backend, rule.query, project, true)
        : backendDocument(backend, ir, rule.query, project, source.recheckMs);
    // Do not carry membership into another audience or a different trigger.
    // A new release alone (e.g. an index change) leaves membership intact.
    const identifier = fingerprint([source.identity, ir.id, name, rule]);
    const parameters = (row: Row) =>
        Object.fromEntries(
            action.parameters.flatMap(({ name }) => (Object.hasOwn(row, name) ? [[name, row[name]]] : []))
        );
    const key =
        keyType === "integer"
            ? (row: Row) => (Number.isSafeInteger(row[rule.key]) ? String(row[rule.key]) : "")
            : rule.key;
    return installRule<Row, BackendError>(
        {
            name: "module:" + identifier,
            query,
            key,
            run: (row, { id }) => backend.applyAction({ name: action.name, id, parameters: parameters(row) }),
            retryable: (e: BackendError) => e.retryable,
        },
        (row) => fingerprint(parameters(row))
    );
}

/** Activate one release in its runtime scope. An owned writer schedules work
 * in the same transaction. A remote source supplies a periodic safety read.
 * Only one host should observe an installation. */
export const runAutomations = Effect.fn("Automation.activate")(function* (
    manifest: ReleaseManifest,
    source: Source
) {
    const plans = yield* Effect.try({
        try: () =>
            Object.entries(manifest.automations ?? {}).map(
                ([name, rule]) => [name, prepare(manifest, source, name, rule)] as const
            ),
        catch: (cause) => (cause instanceof BackendError ? cause : invalid("Invalid automation definition.")),
    });
    const scope = yield* Scope.fork(yield* Effect.scope);
    const handles = new Map<string, AutomationHandle>();
    yield* Effect.forEach(plans, ([name, plan]) => Effect.map(plan, (handle) => handles.set(name, handle)), {
        discard: true,
    }).pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void))
    );
    return handles as ReadonlyMap<string, AutomationHandle>;
});
