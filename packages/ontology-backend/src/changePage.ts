import { Type, type OntologyIR, type QueryDocument, type TypeDef } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect, Stream, Option } from "effect";
import { BackendError } from "./errors.js";
import { executeQuery } from "./query.js";
import type { BackendChangePage, OntologyBackendService } from "./index.js";

const property = (name: string, type: TypeDef = Type.string({})) => ({ name, displayName: name, type });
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
                property("ordinal", Type.integer({})),
                property("operationId", Type.optional({ type: Type.string({}) })),
                property("changeCount", Type.integer({})),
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
                property("ordinal", Type.integer({})),
                property("objectType"),
                property("kind"),
                property("key", Type.unknown({})),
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

/** Run all roots against each authorized page at a common position. A live
 * reader registers before pulling so writes during catch-up are buffered.
 * Persist cursor after processing the whole result, including empty matches.
 * An expired cursor or a lost watch is surfaced to the owner for recovery. */
export const queryChanges = (
    feed: NonNullable<OntologyBackendService["changes"]>,
    document: QueryDocument,
    options: {
        cursor?: string;
        limit?: number;
        live?: boolean;
        inputs?: Record<string, unknown>;
        /** Require every commit in order, e.g. for counting transitions. */
        requireHistory?: boolean;
    } = {}
) =>
    Stream.unwrap(
        Effect.gen(function* () {
            if (options.requireHistory && feed.mode !== "journal")
                return yield* new BackendError({
                    operation: "queryChanges",
                    kind: "NotImplemented",
                    message: "A coalesced view cannot replay historical events.",
                    retryable: false,
                });
            let cursor = options.cursor;
            if (options.live && !feed.watch)
                return yield* new BackendError({
                    operation: "queryChanges",
                    kind: "NotImplemented",
                    message: "This feed has no live watch.",
                    retryable: false,
                });
            const hints = options.live && feed.watch ? yield* feed.watch : Stream.empty;
            return Stream.concat(Stream.make(undefined), hints).pipe(
                Stream.flatMap(() =>
                    Stream.paginate(
                        cursor,
                        Effect.fnUntraced(function* (after: string | undefined) {
                            const page = yield* feed.pull({ cursor: after, limit: options.limit });
                            if (page.cursor === after && (page.hasMore || page.commits.length))
                                return yield* new BackendError({
                                    operation: "queryChanges",
                                    kind: "InvalidResponse",
                                    message: "The change feed did not advance.",
                                    retryable: false,
                                });
                            if (page.cursor === after) return [[], Option.none<string>()] as const;
                            const value = yield* queryChangePage(page, document, options.inputs);
                            cursor = page.cursor;
                            return [
                                [{ cursor, value }],
                                page.hasMore ? Option.some(cursor) : Option.none<string>(),
                            ] as const;
                        })
                    )
                )
            );
        })
    );
