import { BackendError } from "@party-stack/ontology-backend";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema } from "effect";
import { rewriteCheckpoint, rewriteRows, type RowRewrite, type RewriteCheckpoint } from "./rowRewrite.js";
import type { ClientToken } from "@party-stack/ontology-backend/clients";
import type { Transaction } from "@party-stack/ontology-storage/tables";

export interface Position {
    changeScope?: string;
    access?: string;
    cursor?: string;
    sequence: number;
    source: string;
    mode?: "parent";
    parentClient?: ClientToken;
    parentSubmissionSequence?: number;
    parentViewGeneration?: number;
    parentViewIdentity?: string;
    deliverySelection?: string;
    deliveryMembershipVersion?: 1;
    deliveryResident?: boolean;
    /** The last receipt read-back supersedes a possibly buffered committed frame. */
    deliveryRefresh?: boolean;
}

// An app migration may read and replace the full signature at position/head
// before opening the replica. Do not hash it or move it. The cursor, sequence and
// client leases change frequently and must not encode the whole ontology with them.
interface DefinitionHead {
    readonly source: string;
    readonly signature: string;
    readonly revision?: string;
    readonly progressKey: string;
    // Older engines accept only undefined or a serialized list of object types.
    // Fence downgrades so they cannot reuse sequence 0 or forget a pending submission.
    readonly changeScope: null;
}

interface OpenPosition {
    readonly signature: string;
    readonly revision?: string;
    readonly progressKey?: string;
    readonly position: Position;
    readonly rewrite?: RewriteCheckpoint;
}

export const missingPosition = () =>
    new BackendError({
        operation: "replica.position",
        kind: "SchemaMismatch",
        retryable: false,
        message: "Replica position is missing or has been replaced. Reopen this replica.",
    });

export const replicaPositions = (name: string) => {
    const header = Table.make<DefinitionHead | (Position & { signature: string })>({ name });
    const progress = Table.make<Position>({ name });
    // Store the small cursor apart from the full definition. A legacy
    // reader rejects the head prefix while mixed physical rows exist.
    const work = Table.make<RewriteCheckpoint>({
        name,
        codec: {
            encode: Schema.encodeSync(rewriteCheckpoint),
            decode: Schema.decodeUnknownSync(rewriteCheckpoint),
        },
    });
    const fence = "rewriting:";

    const open = Effect.fnUntraced(function* (tx: Transaction) {
        const stored = yield* tx.get(header, "head", { forUpdate: true });
        if (!stored) return;
        if ("sequence" in stored) {
            const { signature, ...position } = stored;
            return { signature, position };
        }
        const { signature, revision } = stored;
        if (typeof stored.progressKey !== "string") return yield* missingPosition();
        const mixed = stored.progressKey.startsWith(fence);
        const progressKey = mixed ? stored.progressKey.slice(fence.length) : stored.progressKey;
        if (!progressKey.startsWith("progress:")) return yield* missingPosition();
        const rewrite = mixed ? yield* tx.get(work, "rewrite", { forUpdate: true }) : undefined;
        if (mixed && rewrite?.generation !== progressKey) return yield* missingPosition();
        const position = yield* tx.get(progress, progressKey, { forUpdate: true });
        if (!position || position.source !== stored.source || !Number.isSafeInteger(position.sequence))
            return yield* missingPosition();
        return { signature, revision, progressKey, position, rewrite };
    });

    // Installing a new generation removes the old cursor in the same transaction.
    // A reader opened against the old schema must never follow a new schema's cursor.
    const install = Effect.fnUntraced(function* (
        tx: Transaction,
        prior: OpenPosition | undefined,
        signature: string,
        position: Position,
        reset: boolean,
        revision?: string,
        rules?: readonly RowRewrite[]
    ) {
        let progressKey = prior?.progressKey;
        if (!progressKey || reset) {
            if (progressKey) yield* tx.delete(progress, progressKey);
            progressKey = "progress:" + crypto.randomUUID();
            yield* tx.put(progress, progressKey, position);
        } else if (signature === prior?.signature) {
            revision ??= prior.revision;
            if (revision === prior.revision) return progressKey;
        }
        const pending = rules?.length
            ? {
                  generation: progressKey,
                  remaining: [rules[0]!, ...rules.slice(1)] as const,
                  inherited: false,
              }
            : reset
              ? undefined
              : prior?.rewrite;
        if (pending) yield* tx.put(work, "rewrite", pending);
        else if (prior?.rewrite) yield* tx.delete(work, "rewrite");
        yield* tx.put(header, "head", {
            source: position.source,
            signature,
            ...(revision && { revision }),
            progressKey: pending ? fence + progressKey : progressKey,
            changeScope: null,
        });
        return progressKey;
    });
    const advance = Effect.fnUntraced(function* (
        tx: Transaction,
        key: string,
        views: Parameters<typeof rewriteRows>[1]
    ) {
        const checkpoint = yield* tx.get(work, "rewrite", { forUpdate: true });
        if (!checkpoint) return false;
        if (checkpoint.generation !== key || !(yield* tx.get(progress, key))) return yield* missingPosition();
        const next = yield* rewriteRows(tx, views, checkpoint);
        if (next) {
            yield* tx.put(work, "rewrite", next);
            return true;
        }
        const stored = yield* tx.get(header, "head", { forUpdate: true });
        if (!stored || !("progressKey" in stored) || stored.progressKey !== fence + key)
            return yield* missingPosition();
        yield* tx.put(header, "head", { ...stored, progressKey: key });
        yield* tx.delete(work, "rewrite");
        return false;
    });
    return { progress, open, install, work, advance };
};
