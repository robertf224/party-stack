import {
    type DeliveryRequest,
    inputPath,
    recordExpression,
    type QueryDocument,
    type Receiver,
    type InvocationBinding,
    type SubscriptionBindings,
    compileSubscriptions,
    type DeliveryPlan,
    type OntologyIR,
    schema as s,
    implementation,
    type ObjectOf,
} from "@party-stack/ontology-spec";
import { caseWhen, eq as equal, and } from "@party-stack/ontology-spec/query";
import { user, eq, field, selectField, sub, literal } from "@party-stack/ontology-spec/query/ir";
import { makeOntologyStorage } from "@party-stack/ontology-storage";
import {
    buildModule,
    generateMigration,
    revisionOf,
    installModuleIn,
    readModuleState,
} from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { properties } from "./events.js";
import type { Definition, Run, WorkItem } from "./deliveryStore.js";
import type { Subscription } from "@party-stack/ontology-spec";
import type { TablesService, Transaction } from "@party-stack/ontology-storage/tables";

// Persistent v1 layout. These names predate component deliveries. They are
// storage identifiers only and are never exported as an application ontology.
/** Migrate only authenticated v1 receipts. Preserve their original digest,
 * indices and keys even when a new step is added to the installed code. */
type Legacy = Pick<DeliveryPlan<unknown>, "parameters"> & {
    steps: readonly (
        | DeliveryRequest
        | {
              kind: "invoke";
              action: string;
              parameters: Extract<DeliveryRequest, { kind: "applyAction" }>["parameters"];
          }
    )[];
    result?: NonNullable<DeliveryPlan["receivers"][string]["output"]>;
};
export function decodeDelivery(
    ir: OntologyIR,
    data: SubscriptionBindings | DeliveryPlan<unknown> | Legacy
): SubscriptionBindings {
    if ("bindings" in data) return data;
    const old = "receivers" in data ? data : migrateSteps(ir, data);
    // Legacy per-row invocations are expanded once on read. Append their
    // private body after all old slots to preserve in-flight dispatch ids.
    type Fanout = { kind: "forEach"; query: QueryDocument; action: string; key: string };
    type StreamCall = Omit<Extract<DeliveryRequest, { kind: "call" }>, "kind"> & { kind: "stream" };
    const batches = new Map<number, Fanout>();
    const receivers: Record<string, Receiver> = Object.create(null);
    function migrate(name: string) {
        if (Object.hasOwn(receivers, name)) return;
        const node = old.receivers[name]!;
        const request = node.request as DeliveryRequest | Fanout | StreamCall;
        if (request.kind === "forEach") {
            batches.set(Object.keys(receivers).length, request);
            receivers[name] = { ...node, request: { kind: "notify" } };
        } else
            receivers[name] =
                request.kind === "stream" ? { ...node, request: { ...request, kind: "call" } } : node;
        for (const target of [node.then, node.otherwise, node.onTimeout])
            if (target !== undefined) migrate(target);
    }
    migrate(old.entry);
    const { parameters, bindings } = compileSubscriptions(ir, { ...old, receivers });
    const result: InvocationBinding[] = [...bindings];
    for (const [index, batch] of batches) {
        const input = "$legacyRow" + index;
        result[index] = {
            ...result[index]!,
            request: { kind: "snapshot", input, query: batch.query, key: batch.key },
            each: literal(result.length),
        };
        const action = ir.actionTypes.find((a) => a.name === batch.action);
        if (!action) throw new TypeError("Missing legacy action.");
        const bound = ir.policy?.actions?.find((a) => a.actionType === batch.action)?.bind;
        const args = action.parameters.filter((p) => !bound?.some((b) => b.parameter === p.name));
        result.push({
            request: {
                kind: "applyAction",
                action: batch.action,
                parameters: recordExpression(
                    Object.fromEntries(args.map((p) => [p.name, inputPath(input, p.name)]))
                ),
            },
            receive: literal(-1),
        });
    }
    return { parameters, bindings: result };
}

function oldCursor(
    run: Run,
    item: WorkItem,
    input: string,
    target: number,
    after: { next: number; result?: Record<string, unknown> }
) {
    const { batch, ...prior } = run;
    return {
        ...prior,
        step: target,
        values: { ...run.values, [input]: item.parameters },
        selections: [
            { ...batch!, slot: run.step, key: item.key, captures: run.values, input, item: target, after },
        ],
    };
}

/** Only cold starts of an existing frozen v2 selection need this. Never
 * re-read the live query or reset an outstanding remote receipt. */
export function restoreSelection(
    run: Run,
    item: WorkItem,
    bindings: ReturnType<typeof import("@party-stack/ontology-spec").bindSubscriptions>
) {
    const binding = bindings[run.step];
    if (binding?.request.kind !== "snapshot" || !binding.each) throw new TypeError("Invalid batch receipt.");
    return oldCursor(
        run,
        item,
        binding.request.input.name,
        binding.each(run.values).next,
        binding.receive(run.values)
    );
}

function migrateSteps(ir: OntologyIR, data: Legacy): DeliveryPlan<unknown> {
    return {
        parameters: data.parameters,
        entry: "$step0",
        receivers: Object.fromEntries(
            data.steps.map((step, index) => {
                const request = step.kind === "invoke" ? { ...step, kind: "applyAction" as const } : step;
                const save =
                    request.kind === "call" ||
                    (request.kind === "applyAction" &&
                        ir.actionTypes.find((a) => a.name === request.action)?.returnType);
                const name = "$step" + index;
                return [
                    name,
                    {
                        request,
                        ...(save && { save: name }),
                        ...(index + 1 < data.steps.length
                            ? { then: "$step" + (index + 1) }
                            : { output: data.result }),
                    },
                ];
            })
        ),
    };
}
// Only opening an old store needs to compile these historic definitions.
export function legacyLayouts() {
    const contract = { id: "party-stack.workflow", user: s.string() };
    const records = {
        receipt: "WorkflowRun",
        source: "WorkflowSource",
        definition: "WorkflowProgram",
        item: "WorkflowItem",
    } as const;
    const fields = Object.keys(properties) as (keyof typeof properties)[];
    const document = s.objectType({ primaryKey: "id", properties: { id: s.string(), payload: s.unknown() } });
    const details = {
        // Only the interpreter sees the waiting query's dependencies.
        interests: s.list(s.string()),
        dirty: s.boolean(),
        program: s.string(),
        input: s.string(),
        continuation: s.optional(s.unknown()),
    };
    const related = {
        WorkflowProgram: document,
        WorkflowItem: document,
        WorkflowSource: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                active: s.double(),
            },
        }),
    };
    const policy = {
        objects: {
            select: [
                sub("runs", {
                    from: { source: { objectType: "WorkflowRun" }, binding: "r" },
                    where: eq(field("r", "requestedBy"), user()),
                    select: fields.map((k) => selectField(k, field("r", k))),
                }),
            ],
        },
    };

    // The previous adoption contract has separate timer and changed-wait queues.
    const legacyExecution = s.ontology({
        ...contract,
        objectTypes: {
            WorkflowRun: s.objectType({
                primaryKey: "id",
                properties: {
                    ...properties,
                    version: s.double(),
                    dueAt: s.optional(s.timestamp()),
                    ...details,
                },
            }),
            ...related,
        },
        policy,
    });

    /** A time boundary, a data change and an expired dispatch lease all mean
     * the same thing to the scheduler. A run occupies at most one queue slot. */
    const embeddedExecution = s.ontology({
        ...contract,
        objectTypes: {
            WorkflowRun: s.objectType({
                primaryKey: "id",
                properties: {
                    ...properties,
                    version: s.double(),
                    readyAt: s.optional(s.timestamp()),
                    ...details,
                },
            }),
            ...related,
        },
        policy,
    });

    const previousExecution = revisionOf(legacyExecution);
    // Old executions embedded the lease, interests and incoming writes in
    // the continuation. Keep them through the schema switch until the adoption
    // transaction can issue real handles. New executions never write this field.
    const receipt = {
        ...properties,
        version: s.double(),
        program: details.program,
        input: details.input,
        continuation: details.continuation,
        legacySchedule: s.optional(
            s.struct({
                at: s.optional(s.timestamp()),
                interests: details.interests,
                dirty: details.dirty,
            })
        ),
    };
    const layout = {
        ...contract,
        objectTypes: {
            ...related,
            WorkflowSource: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), active: s.double(), adopted: s.optional(s.boolean()) },
            }),
            WorkflowRun: s.objectType({
                primaryKey: "id",
                properties: {
                    ...receipt,
                    wake: s.optional(s.subscription()),
                },
            }),
        },
        policy,
    } as const;
    // The previous release exposed a private "resume" action solely for
    // the deadline queue. The handle, version and receipt already fence every
    // claim. Older installations upgrade without rewriting pending deliveries.
    const handleExecution = s.ontology(layout);
    const previousLedger = s.ontology({
        ...layout,
        actionTypes: { resume: s.actionType({ parameters: { id: s.string(), version: s.double() } }) },
    });
    const ledger = {
        ...layout,
        objectTypes: {
            ...layout.objectTypes,
            WorkflowProgram: s.objectType({
                primaryKey: "id",
                // Legacy programs have independent receipt retention. Only
                // owner-bound receipts participate in reference counting.
                properties: { id: s.string(), payload: s.unknown(), owners: s.optional(s.double()) },
            }),
        },
    } as const;
    const executionOntology = s.ontology(ledger);
    // There is exactly one subscription per continuation. When an application
    // owns it, its receipt is a checkpoint, never another scheduled object.
    const checkpointOntology = s.ontology({
        ...ledger,
        objectTypes: {
            ...ledger.objectTypes,
            WorkflowRun: s.objectType({ primaryKey: "id", properties: receipt }),
        },
    });
    const migrations = [
        generateMigration(legacyExecution, embeddedExecution, {
            objects: {
                WorkflowRun: ({ dueAt, ...row }) => ({
                    ...row,
                    readyAt: caseWhen(
                        {
                            when: and(equal(row.status, "waiting"), equal(row.dirty, true)),
                            then: row.updatedAt,
                        },
                        { else: dueAt }
                    ),
                }),
            },
        }),
        generateMigration(embeddedExecution, handleExecution, {
            objects: {
                WorkflowRun: ({ readyAt, interests, dirty, ...row }) => ({
                    ...row,
                    legacySchedule: { at: readyAt, interests, dirty },
                }),
            },
        }),
        generateMigration(handleExecution, previousLedger),
        generateMigration(previousLedger, executionOntology),
    ];

    // Only old installations can have this private ledger. New subscriptions
    // carry the checkpoint directly on the scheduled handle.
    const executionRelease = buildModule(
        implementation(executionOntology, {
            migrations,
            indexes: ({ ordered }) => ({ byUser: ordered("WorkflowRun", (r) => [r.requestedBy]) }),
        })
    );

    const checkpointRelease = buildModule(
        implementation(checkpointOntology, {
            migrations: [
                ...migrations,
                generateMigration(executionOntology, checkpointOntology, {
                    objects: { WorkflowRun: ({ wake: _, ...row }) => row },
                }),
            ] as const,
        })
    );

    return {
        legacyExecution,
        previousLedger,
        previousExecution,
        checkpointRelease,
        executionRelease,
        executionOntology,
        records,
    };
}
type Execution = ObjectOf<ReturnType<typeof legacyLayouts>["executionOntology"]["Type"], "WorkflowRun">;
interface Transfer {
    run: Run;
    updated: number;
    definition: Definition | undefined;
    embedded: boolean;
    handle?: Subscription;
}
function transfer(row: Execution, definition: unknown): Transfer {
    const { writes, ...data } = (row.continuation ?? {}) as Pick<
        Run,
        "attempt" | "started" | "dispatch" | "values" | "result" | "batch" | "user" | "writes"
    >;
    const updated = row.updatedAt.epochMilliseconds;
    const previous = row.legacySchedule;
    const run: Run = {
        id: row.id,
        program: row.program,
        input: row.input,
        status: row.status,
        step: row.step,
        version: row.version,
        attempts: row.attempts,
        failure: row.failure as Run["failure"],
        submission: {
            action: row.action,
            requestedBy: row.requestedBy,
            steps: row.steps,
            created: row.createdAt.epochMilliseconds,
        },
        ...data,
        attempt: data.attempt ?? 0,
        deadline: previous?.at?.epochMilliseconds,
        interests: previous?.interests,
        writes: previous?.dirty ? (writes ?? null) : undefined,
    };

    return {
        run,
        updated,
        definition: definition as Definition | undefined,
        embedded: !!previous,
        handle: row.wake,
    };
}

/** Drain old rows, including pre-handle schedules, in the same transaction
 * as their replacement. No host services or competing timers are started. */
export const drainLedger = Effect.fnUntraced(function* <E>(
    tables: TablesService,
    tx: Transaction,
    namespace: string,
    accept: (state: Transfer) => Effect.Effect<void, E>,
    item: (key: string, payload: WorkItem) => Effect.Effect<void, E>
) {
    const { previousExecution, checkpointRelease, executionRelease, records } = legacyLayouts();
    const state = yield* readModuleState(tables, namespace);
    const module =
        state?.revision === checkpointRelease.manifest.revision ? checkpointRelease : executionRelease;
    const { model } = yield* installModuleIn(tx, {
        namespace,
        module: module.manifest,
        adopt: [previousExecution.revision],
    });
    const old = makeOntologyStorage(model, tables);
    for (const type of [records.receipt, records.item, records.definition, records.source]) {
        const object = model.objects[type]!;
        for (;;) {
            const rows = yield* old.query(object, { limit: 256 });
            for (const { key, value } of rows) {
                if (type === records.receipt) {
                    const row = value as Execution;
                    const program = yield* old.get(model.objects[records.definition]!, row.program);
                    yield* accept(transfer(row, program?.payload));
                }
                if (type === records.item) yield* item(String(key), value.payload as WorkItem);
                yield* old.delete(object, key);
            }
            if (rows.length < 256) break;
        }
    }
});
