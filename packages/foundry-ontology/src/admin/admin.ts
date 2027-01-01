import { createClient, type Client } from "@party-stack/foundry-client";
import {
    objectExecutor,
    BackendError,
    makeOntologyBackend,
    resolveReadLimits,
    readLimitExceeded,
    objectRead,
} from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { compileLens, projectFields, type Lens } from "@party-stack/ontology-spec";
import { sliceByteSource } from "@party-stack/ontology-storage/blobs";
import { Effect } from "effect";
import { classifyFoundryFailure } from "../adapter/foundryErrors.js";
import { transport, type FoundryConnection } from "../transport.js";
import { readDirectory } from "./directory.js";
import {
    createFoundryUserObjectType,
    decodeFoundryUserProfilePictureAttachment,
    foundryAdminOntology,
    foundryUserObjectType,
} from "./foundryUser.js";
import { readMemberships, supportsMemberships } from "./memberships.js";
import { readProfilePicture } from "./profile.js";

const groups = compileLens(projectFields("id", "name", "description"));
const users = compileLens(projectFields(...foundryUserObjectType.properties.map((p) => p.name)));

interface Limits {
    readonly maxOverfetchFactor?: number;
    readonly maxUnboundedRows?: number;
}

const unsupported = (operation: string) =>
    Effect.fail(
        new BackendError({
            operation,
            kind: "NotImplemented",
            retryable: false,
            message: "The directory exposes reads only.",
        })
    );

/** Users and groups live in the account directory, independent of any
 * project ontology. Its endpoints provide candidate rows; the shared planner
 * checks residual predicates, ordering, projections and limits. */
const adminBackend = Effect.fn("Foundry.admin")(function* (
    client: Client,
    options: Limits & { readonly context?: Record<string, unknown> },
    projection?: ReturnType<typeof userProjection>
) {
    const ir = projection?.ir ?? foundryAdminOntology;
    const userType = projection?.objectType ?? "FoundryUser";
    const userLens = projection?.lens ?? users;
    const pictures = projection?.pictures ?? true;
    const limits = resolveReadLimits(options);
    if (limits instanceof BackendError) return yield* limits;
    const denied = () =>
        new BackendError({
            operation: "foundry.admin.profile",
            kind: "NotFound",
            retryable: false,
            message: "Unknown profile picture.",
        });
    return makeOntologyBackend({
        ir,
        name: "foundry-admin",
        sourceId: "foundry-admin:" + client.baseUrl,
        context: options.context,
        readLimits: limits,
        supportsIdempotency: false,
        refresh: () => ({ pollIntervalMs: 60_000 }),
        executeFunction: () => unsupported("foundry.admin.executeFunction"),
        applyAction: () => unsupported("foundry.admin.applyAction"),
        supports: (document) => {
            const leaf = objectRead(document);
            const type = leaf?.subset.from.source.objectType;
            const accepted =
                leaf &&
                (type === userType ||
                    (!projection &&
                        (type === "FoundryGroup" ||
                            (type === "FoundryGroupMembership" && supportsMemberships(leaf.subset)))));
            return { execute: accepted ? "exact" : "unsupported", watch: "unsupported" };
        },
        execute: objectExecutor((request, _columns, allowance) =>
            Effect.gen(function* () {
                const { objectType, query = {} } = yield* compileObjectSubset(ir, request, options.context);
                if (query.limit === 0) return { rows: [], complete: true, fetchedRows: 0 };
                const membership = !projection && objectType === "FoundryGroupMembership";
                if (!membership && objectType !== userType && (projection || objectType !== "FoundryGroup"))
                    return yield* unsupported("foundry.admin.read");
                const budget = allowance?.maxRows ?? Infinity;
                const isUser = objectType === userType;
                const snapshot = yield* Effect.tryPromise({
                    try: (signal) =>
                        membership
                            ? readMemberships(client, query, signal, budget)
                            : readDirectory(
                                  client,
                                  objectType,
                                  isUser ? userLens : groups,
                                  query,
                                  signal,
                                  budget,
                                  isUser ? "Users" : "Groups"
                              ),
                    catch: (cause) => classifyFoundryFailure("foundry.admin.read", cause),
                });
                if (snapshot.rows.length > budget || (snapshot.fetchedRows ?? 0) > budget)
                    return yield* readLimitExceeded({
                        operation: "foundry.admin.read",
                        subject: "This read of " + objectType,
                        budget,
                        limits: allowance?.limits ?? limits,
                        reason: membership
                            ? "Narrow the user or group IDs to look up fewer memberships."
                            : "Narrow the ID list or user name prefix. The Admin API cannot order results or apply arbitrary filters.",
                    });
                return snapshot;
            })
        ),
        attachments: !pictures
            ? undefined
            : {
                  read: (value, range) =>
                      Effect.gen(function* () {
                          const userId = decodeFoundryUserProfilePictureAttachment(value.id);
                          if (!userId) return yield* denied();
                          const input = yield* Effect.tryPromise({
                              try: (signal) => readProfilePicture(client, userId, signal),
                              catch: (cause) => classifyFoundryFailure("foundry.admin.profile", cause),
                          });
                          return range ? sliceByteSource(input, range.offset, range.length) : input;
                      }),
                  metadata: (value) => {
                      const id = decodeFoundryUserProfilePictureAttachment(value.id);
                      return id
                          ? Effect.succeed({ type: value.type, name: id + " profile picture" })
                          : Effect.fail(denied());
                  },
              },
    });
});

function userProjection(name: string, lens: Lens) {
    const type = createFoundryUserObjectType(name, lens);
    const compiled = compileLens(lens);
    return {
        ir: { ...foundryAdminOntology, objectTypes: [type], linkTypes: [] },
        objectType: name,
        lens: compiled,
        pictures: type.properties.some((p) => compiled.path([p.name])[0] === "profilePicture"),
    };
}

/** Provide a read-only projection under the app's own vocabulary. Keep
 * native ID and prefix reads, even when fields are renamed. */
export function projectFoundryUsers(name: string, lens: Lens) {
    const projection = userProjection(name, lens);
    const { ir } = projection;
    return {
        ir,
        open: Effect.fn("Foundry.admin.users")(function* (
            options: Limits & { baseUrl: string; egress: FoundryConnection["egress"] }
        ) {
            const web = yield* transport(options);
            const client = createClient({ baseUrl: options.baseUrl, fetch: web.fetch });
            return { ir, backend: yield* adminBackend(client, options, projection) };
        }),
    };
}

export const makeFoundryAdminBackend = Effect.fn("Foundry.admin.open")(function* (
    options: Limits & {
        readonly baseUrl: string;
        readonly egress: FoundryConnection["egress"];
        readonly context?: Record<string, unknown>;
    }
) {
    const web = yield* transport(options);
    return yield* adminBackend(createClient({ baseUrl: options.baseUrl, fetch: web.fetch }), options);
});
