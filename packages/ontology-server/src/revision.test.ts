import { queryData, readObjects } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, Expression, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, field, input, literal, lookup, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { make as memory } from "@party-stack/ontology-storage/memory/tables";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { projectOntologyBackend } from "./authorization.js";

test("an older contract reads and writes through the current principal's projection, including revocation", async () => {
    const { contentAndPins } = notesUpgradeFixture;
    const ir: OntologyIR = {
        ...contentAndPins.ontology,
        context: { type: Type.struct({ fields: [] }) },
        policy: {
            objects: {
                select: [
                    sub("notes", {
                        from: { source: { objectType: "Note" }, binding: "n" },
                        select: [
                            selectField("id", field("n", "id")),
                            selectField("content", field("n", "content")),
                        ],
                        where: eq(field("n", "pinned"), literal(false)),
                    }),
                ],
            },
            actions: [
                {
                    actionType: "edit",
                    check: eq(
                        Expression.getAt({ source: lookup(input("note")), path: ["pinned"] }),
                        literal(false)
                    ),
                },
            ],
        },
    };
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const current = yield* ownedFixture({
                    tables: yield* memory(),
                    namespace: "policy",
                    module: { ...contentAndPins, ontology: ir },
                });
                expect((yield* Effect.flip(current.atRevision("1"))).kind).toBe("SchemaMismatch");
                const principal = yield* projectOntologyBackend(
                    { backend: current, ir, context: {} },
                    "owned"
                );
                const { backend } = yield* current.atRevision("1", principal);
                const request = objectDocument(objectSubset("Note"), ["id", "body"]);
                yield* current.applyAction({
                    name: "create",
                    id: "c",
                    parameters: { id: "a", content: "original" },
                });
                expect(yield* queryData(backend, request)).toEqual({ rows: [{ id: "a", body: "original" }] });
                const edit = { name: "edit", id: "e", parameters: { note: "a", body: "visible" } };
                yield* backend.applyAction(edit);
                expect(yield* queryData(backend, request)).toEqual({ rows: [{ id: "a", body: "visible" }] });
                yield* current.applyAction({ name: "pin", id: "p", parameters: { note: "a" } });
                expect(yield* queryData(backend, request)).toEqual({ rows: [] });
                expect(
                    (yield* Effect.flip(
                        backend.applyAction({
                            ...edit,
                            id: "denied",
                            parameters: { note: "a", body: "lost" },
                        })
                    )).kind
                ).toBe("NotFound");
                // As on the current endpoint, denial must not disclose whether a hidden note exists.
                expect(
                    (yield* Effect.flip(
                        backend.applyAction({
                            ...edit,
                            id: "missing",
                            parameters: { note: "missing", body: "lost" },
                        })
                    )).kind
                ).toBe("NotFound");
                expect((yield* readObjects(current, objectSubset("Note"))).rows[0]?.value).toEqual({
                    id: "a",
                    content: "visible",
                    pinned: true,
                });
            })
        )
    );
});
