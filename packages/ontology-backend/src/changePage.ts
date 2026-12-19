import { o, type OntologyIR, type QueryDocument, type TypeDef } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { executeQuery } from "./query.js";
import type { BackendChangePage } from "./index.js";

const property = (name: string, type: TypeDef = o.string({})) => ({ name, displayName: name, type });
/** A finite view of an already authorized journal page. A position is an
 * opaque identity. Only the order within the page has comparison semantics. */
export const changePageOntology: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Commit",
            displayName: "Commit",
            pluralDisplayName: "Commits",
            primaryKey: "id",
            properties: [
                property("id"),
                property("ordinal", o.integer({})),
                property("operationId", o.optional({ type: o.string({}) })),
                property("changeCount", o.integer({})),
            ],
        },
        {
            name: "ObjectChange",
            displayName: "Object change",
            pluralDisplayName: "Object changes",
            primaryKey: "id",
            properties: [
                property("id"),
                property("commitId"),
                property("ordinal", o.integer({})),
                property("objectType"),
                property("kind"),
                property("key", o.unknown({})),
            ],
        },
    ],
};

/** Project metadata without copying row bodies or writing a second journal.
 * Run after pull. Even an empty query result must advance by the page cursor.
 * Cross-page aggregation, checkpointing and recovery belong to the consumer. */
export const queryChangePage = (
    page: BackendChangePage,
    document: QueryDocument,
    inputs?: Record<string, unknown>
) =>
    executeQuery(document, {
        inputs,
        reader: {
            ir: changePageOntology,
            loadSubset: (name, scan) =>
                Effect.sync(() => {
                    const rows: { key: string; value: Record<string, unknown> }[] = [];
                    for (const [ordinal, commit] of page.commits.entries()) {
                        if (name === "Commit") {
                            rows.push({
                                key: commit.cursor,
                                value: {
                                    id: commit.cursor,
                                    ordinal,
                                    operationId: commit.operationId,
                                    changeCount: commit.changes.length,
                                },
                            });
                        } else
                            for (const [index, change] of commit.changes.entries()) {
                                const id = JSON.stringify([commit.cursor, index]);
                                rows.push({
                                    key: id,
                                    value: {
                                        id,
                                        commitId: commit.cursor,
                                        ordinal: rows.length,
                                        objectType: change.objectType,
                                        kind: change.kind,
                                        key: change.key,
                                    },
                                });
                            }
                    }
                    return evaluateQuery(rows, scan ?? {});
                }),
        },
    }).pipe(Effect.map((result) => result.value));
