import { defineOntology, Type, type OntologyIR } from "@party-stack/ontology-spec";
import { Result as ResultCodec, TemporalTimestamp } from "@party-stack/ontology-spec/effect";
import { Effect, Result, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import {
    makeOntologyStorage,
    makeStorageModel,
    contains,
    eq,
    field,
    type StorageTransaction,
} from "../index.js";
import { Table } from "../model.js";
import { runQueryContract } from "./queries.js";
import type { TablesService } from "../tables.js";

const assert = (value: unknown, message: string): void => {
    if (!value) throw new Error(message);
};
const User = Schema.Struct({ id: Schema.String, name: Schema.String });
const Task = Schema.Struct({
    id: Schema.Number.check(Schema.isInt32()),
    owner: Schema.String,
    rank: Schema.Number.check(Schema.isInt32()),
    tags: Schema.Array(Schema.String),
    outcome: ResultCodec(Schema.String, Schema.String),
    updated: TemporalTimestamp,
    thumbnail: Schema.optional(Schema.Struct({ id: Schema.String, type: Schema.optional(Schema.String) })),
});
const ir = defineOntology({
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "User",
            displayName: "User",
            pluralDisplayName: "Users",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "name", displayName: "Name", type: Type.string({}) },
            ],
        },
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.integer({}) },
                { name: "owner", displayName: "Owner", type: Type.objectReference({ objectType: "User" }) },
                { name: "rank", displayName: "Rank", type: Type.integer({}) },
                { name: "tags", displayName: "Tags", type: Type.list({ elementType: Type.string({}) }) },
                {
                    name: "outcome",
                    displayName: "Outcome",
                    type: Type.result({ okType: Type.string({}), errType: Type.string({}) }),
                },
                { name: "updated", displayName: "Updated", type: Type.timestamp({}) },
                {
                    name: "thumbnail",
                    displayName: "Thumbnail",
                    type: Type.optional({ type: Type.attachment({}) }),
                },
            ],
        },
    ],
});
const schemas = { User, Task };

export const runOntologyContract = Effect.fnUntraced(function* (tables: TablesService) {
    yield* runQueryContract(tables);
    const model = yield* makeStorageModel({ namespace: "ontology_contract", ir, schemas });
    const storage = makeOntologyStorage(model, tables);
    const { User: users, Task: tasks } = model.objects;
    const updated = Temporal.Instant.from("2026-10-19T12:34:56.123456789Z");
    const task = {
        id: 1,
        owner: "user",
        rank: 1,
        tags: ["urgent"],
        outcome: Result.succeed("done"),
        updated,
        thumbnail: { id: "image", type: "image/png" },
    };
    const errorReason = <A>(effect: Effect.Effect<A, unknown>, reason: string) =>
        Effect.gen(function* () {
            const result = yield* Effect.result(effect);
            assert(
                Result.isFailure(result) &&
                    typeof result.failure === "object" &&
                    result.failure !== null &&
                    "reason" in result.failure &&
                    (result.failure.reason as { _tag: string })._tag === reason,
                `Expected ${reason}.`
            );
        });
    yield* storage.transaction(() =>
        Effect.gen(function* () {
            yield* storage.put(users, { id: "user", name: "Owner" });
            yield* storage.put(tasks, task);
            yield* storage.ensureIndex(tasks, { name: "rank", field: field("rank"), unique: true });
            yield* storage.ensureIndex(tasks, { name: "tags", field: field("tags"), multiEntry: true });
            yield* storage.ensureIndex(tasks, { name: "outcome", field: field("outcome", "kind") });
        })
    );
    const loaded = yield* storage.get(tasks, 1);
    assert(
        (yield* storage.query(tasks, { where: contains(field("tags"), "urgent") }))
            .map((row) => row.key)
            .join() === "1",
        "Declared list fields support membership and element indexes"
    );
    assert(
        loaded?.id === 1 && loaded.updated.epochNanoseconds === updated.epochNanoseconds,
        "Primary-key derivation or Temporal precision failed."
    );
    assert(
        loaded && Result.isSuccess(loaded.outcome) && loaded.outcome.success === "done",
        "Effect Result did not round-trip."
    );
    assert(loaded?.thumbnail?.id === "image", "Attachment handles did not round-trip.");
    const runtimeModel = yield* makeStorageModel({ namespace: model.namespace, ir });
    const runtimeStorage = makeOntologyStorage(runtimeModel, tables);
    const runtimeTask = yield* runtimeStorage.get(runtimeModel.objects.Task!, 1);
    assert(
        runtimeTask && Result.isSuccess(runtimeTask.outcome as Result.Result<string, string>),
        "Runtime-derived codecs could not read the generated-codec namespace."
    );
    yield* runtimeStorage.put(runtimeModel.objects.Task!, { ...task, rank: 2 });
    assert(
        (yield* storage.get(tasks, 1))?.rank === 2,
        "Generated codecs could not read runtime-codec writes."
    );
    yield* storage.put(tasks, task);
    const subset = yield* storage.query(tasks, {
        where: eq(field("outcome", "kind"), "ok"),
        orderBy: [{ field: field("rank") }],
        limit: 2,
    });
    assert(
        subset.length === 1 && subset[0]?.key === 1,
        "Queries must use portable ontology paths, including Result tags."
    );
    yield* errorReason(
        storage.ensureIndex(tasks, { name: "missing", field: field("missing") }),
        "QueryError"
    );
    yield* errorReason(storage.query(tasks, { where: eq(field("missing"), 1) }), "QueryError");
    yield* errorReason(
        storage.query(tasks, { where: eq(field("outcome", "_tag"), "Success") }),
        "QueryError"
    );
    yield* errorReason(storage.put(tasks, { ...task, rank: 1.5 }), "CodecError");
    yield* errorReason(storage.put(tasks, { ...task, id: 2 }), "UniqueConstraint");
    yield* errorReason(storage.get(tasks, "1" as unknown as number), "QueryError");
    const rolledBack = yield* Effect.result(
        storage.transaction((tx) =>
            Effect.gen(function* () {
                yield* tx.put(users, { id: "rollback", name: "Rollback" });
                yield* tx.put(tasks, { ...task, id: 3, rank: 3 });
                return yield* Effect.fail("rollback");
            })
        )
    );
    assert(Result.isFailure(rolledBack), "Transaction should have failed.");
    assert(
        (yield* storage.get(users, "rollback")) === undefined && (yield* storage.get(tasks, 3)) === undefined,
        "Object writes were not atomic."
    );
    yield* errorReason(
        storage.put(tasks, { ...task, id: 4, rank: 4 }).pipe(storage.withReadTransaction),
        "TransactionError"
    );
    let escaped: StorageTransaction | undefined;
    yield* storage.transaction((tx) =>
        Effect.sync(() => {
            escaped = tx;
        })
    );
    yield* errorReason(escaped!.get(tasks, 1), "TransactionError");

    const presentation: OntologyIR = structuredClone(ir);
    presentation.objectTypes[1]!.displayName = "Renamed presentation";
    presentation.objectTypes.reverse();
    const same = yield* makeStorageModel({ namespace: model.namespace, ir: presentation, schemas });
    assert(
        (yield* makeOntologyStorage(same, tables).get(same.objects.Task, 1))?.id === 1,
        "Presentation edits changed storage identity."
    );
    const changed: OntologyIR = structuredClone(ir);
    changed.objectTypes[1]!.properties.find((property) => property.name === "rank")!.type = Type.double({});
    const drifted = yield* makeStorageModel({ namespace: model.namespace, ir: changed, schemas });
    yield* errorReason(
        makeOntologyStorage(drifted, tables).get(drifted.objects.Task, 1),
        "DefinitionMismatch"
    );
    yield* errorReason(
        makeOntologyStorage(drifted, tables).transaction(() => Effect.void),
        "DefinitionMismatch"
    );
    // Migrations use the ordinary table by name. A cached validation must
    // see changes from that handle as well as writes made by another model.
    const stamp = Table.make<{ signature: string }>({
        name: JSON.stringify(["ontology", model.namespace, "model"]),
    });
    const original = yield* tables.get(stamp, "definition");
    if (!original) throw new Error("Missing storage model stamp.");
    const migrated = { signature: "another model" };
    const rollback = yield* Effect.result(
        tables.transaction((tx) =>
            Effect.gen(function* () {
                yield* storage.get(users, "user");
                yield* tx.put(stamp, "definition", migrated);
                yield* errorReason(storage.get(users, "user"), "DefinitionMismatch");
                return yield* Effect.fail("migration interrupted");
            })
        )
    );
    assert(
        Result.isFailure(rollback) && rollback.failure === "migration interrupted",
        "Expected a migration rollback."
    );
    assert(
        (yield* storage.get(users, "user"))?.name === "Owner",
        "A rolled-back migration changed the binding."
    );
    yield* tables.putMany(stamp, [{ key: "definition", value: migrated }]);
    yield* errorReason(storage.get(users, "user"), "DefinitionMismatch");
    yield* tables.put(stamp, "definition", original);
    assert((yield* storage.get(users, "user"))?.name === "Owner", "Restoring a model failed to reopen it.");
    // Replacing the model by deletion and installation must also invalidate
    // every prior binding. This is how app migrations install a new shape.
    yield* tables.delete(stamp, "definition");
    const nextModel = makeOntologyStorage(drifted, tables);
    yield* nextModel.transaction(() => Effect.void);
    yield* errorReason(storage.get(users, "user"), "DefinitionMismatch");
    yield* tables.put(stamp, "definition", original);
    yield* errorReason(nextModel.get(drifted.objects.User, "user"), "DefinitionMismatch");
    const other = yield* makeStorageModel({ namespace: "other_namespace", ir, schemas });
    assert(
        (yield* makeOntologyStorage(other, tables).get(other.objects.Task, 1)) === undefined,
        "Ontology namespaces leaked."
    );
    yield* errorReason(storage.get(other.objects.Task, 1), "ConfigurationError");
    yield* storage.delete(tasks, 1);
    assert(
        (yield* storage.get(tasks, 1)) === undefined && (yield* storage.get(users, "user"))?.name === "Owner",
        "Explicit deletion crossed object stores."
    );

    const metadata = Table.make<{ value: string }>({ name: "ontology-composition-metadata" });
    const decorated = makeOntologyStorage(model, { ...tables });
    yield* tables.transaction((tx) =>
        Effect.gen(function* () {
            yield* storage.put(users, { id: "raw-outer", name: "Joined" });
            yield* decorated.put(users, { id: "decorated", name: "Shared identity" });
            yield* tx.put(metadata, "commit", { value: "same transaction" });
            assert(
                (yield* storage.get(users, "raw-outer"))?.name === "Joined",
                "Object service must read its writes within a raw transaction"
            );
        })
    );
    assert(
        (yield* storage.get(users, "raw-outer"))?.name === "Joined",
        "Raw-outer object mutation did not commit"
    );
    assert(
        (yield* tables.get(metadata, "commit"))?.value === "same transaction",
        "Raw and object writes must commit together"
    );
    const rejected = yield* Effect.result(
        tables.transaction(() =>
            Effect.gen(function* () {
                yield* tables.put(metadata, "rollback", { value: "must disappear" });
                yield* decorated.put(users, { id: "joined-rollback", name: "Must disappear" });
                return yield* Effect.fail("expected rollback");
            })
        )
    );
    assert(Result.isFailure(rejected), "Expected mixed transaction rollback");
    assert(
        (yield* storage.get(users, "joined-rollback")) === undefined &&
            (yield* tables.get(metadata, "rollback")) === undefined,
        "Raw-outer rollback must include object writes"
    );
    yield* tables.read(() =>
        Effect.gen(function* () {
            assert(
                (yield* storage.get(users, "raw-outer"))?.name === "Joined",
                "Object reads must join a raw read transaction"
            );
            assert(
                (yield* decorated.query(users)).some((row) => row.key === "decorated"),
                "Object queries must join a raw read transaction"
            );
        })
    );
    const readonly = yield* Effect.result(
        tables.read(() => storage.put(users, { id: "readonly", name: "Rejected" }))
    );
    assert(
        Result.isFailure(readonly) &&
            readonly.failure.reason._tag === "TransactionError" &&
            readonly.failure.reason.kind === "ReadOnly",
        "Joining a raw read transaction must reject writes as ReadOnly, not Nested"
    );
    yield* errorReason(
        storage.read(() => tables.put(metadata, "readonly", { value: "rejected" })),
        "TransactionError"
    );
    yield* errorReason(
        tables.transaction(() => storage.transaction(() => Effect.void)),
        "TransactionError"
    );
    yield* errorReason(
        storage.transaction(() => tables.transaction(() => Effect.void)),
        "TransactionError"
    );

    const typeChecks = () => {
        // @ts-expect-error Primary-key inputs follow the ontology definition and model.
        storage.get(tasks, "wrong");
        // @ts-expect-error Writes require the complete object shape.
        storage.put(tasks, { id: 2 });
    };
    void typeChecks;
});
