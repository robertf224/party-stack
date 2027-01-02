import { makeOntologyBackend, type ActionBinding, type BackendError } from "@party-stack/ontology-backend";
import { patternCheck } from "@party-stack/ontology-spec";
import { schema as s } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { lte, metadata, gte } from "@party-stack/ontology-spec/expression";
import { userId, type UserId } from "@party-stack/ontology-spec/utils";
import { collectByteBlob, defaultBlobBufferLimit, type ByteInput } from "@party-stack/ontology-storage/blobs";
import { decodeGraph } from "@party-stack/ontology-storage/module";
import { Effect, Schema } from "effect";
import { exposeBinding } from "./authorization.js";
import { attempt, failure, type Deployments } from "./deployments.js";
import type { Host } from "./host.js";

/** Publication grants apply to an exact graph digest, independent of any
 * deployment. The same credential must still be valid after the upload. */
export interface PublicationPolicy<C> {
    readonly authenticate: (credential: C) => Effect.Effect<UserId | undefined, BackendError>;
    readonly authorize: (user: UserId, release: string) => Effect.Effect<boolean, BackendError>;
}

const digest = s.string({ checks: [patternCheck(/^[0-9a-f]{64}$/.source)] });
export const registryOntology = s.ontology({
    id: "registry",
    actionTypes: {
        publish: s.actionType({
            parameters: {
                release: digest,
                graph: s.attachment({
                    checks: [
                        { test: (v) => gte(metadata(v).size, 1) },
                        { test: (v) => lte(metadata(v).size, defaultBlobBufferLimit) },
                    ],
                }),
            },
            returnType: digest,
        }),
    },
});

const invalid = () => failure("InvalidRequest", "Expected a release digest and its encoded graph upload.");
const unauthenticated = () => failure("Unauthenticated", "A publication credential is required.");
const decodePublish = Schema.decodeUnknownEffect(
    compileEffectSchemas(registryOntology).actionParameterSchemas.publish!,
    { onExcessProperty: "error" }
);

export function makePublisher<C>(publish: Deployments["publish"], policy?: PublicationPolicy<C>) {
    const check = Effect.fnUntraced(function* (credential: C, release: string) {
        if (!policy) return yield* failure("Forbidden", "Registry publication is disabled.");
        if (credential === undefined) return yield* unauthenticated();
        const account = yield* policy.authenticate(credential);
        if (account === undefined) return yield* unauthenticated();
        const user = yield* attempt(() => userId(account), "Invalid authenticated identity.");
        if ((yield* policy.authorize(user, release)) !== true)
            return yield* failure("Forbidden", "Publication is not allowed.");
        return user;
    });
    return Effect.fn("Registry.publish")(function* (release: string, upload: ByteInput, credential: C) {
        const publisher = yield* check(credential, release);
        const blob = yield* collectByteBlob(upload, defaultBlobBufferLimit).pipe(Effect.mapError(invalid));
        const graph = yield* Effect.tryPromise({
            try: async () => {
                const text = new TextDecoder("utf-8", { fatal: true }).decode(await blob.arrayBuffer());
                return decodeGraph(text, release);
            },
            catch: invalid,
        });
        if (publisher !== (yield* check(credential, graph.id)))
            return yield* failure("Forbidden", "The publishing account changed.");
        return yield* publish(graph);
    });
}

/** Only the verified digest is returned. There is no graph read, activation
 * or caller-supplied identity on the registry binding. */
export const openRegistry = Effect.fn("Registry.open")(function* <C>(
    host: Pick<Host<C>, "publishUpload">,
    credential: C
) {
    if (credential === undefined) return yield* unauthenticated();
    const publish: ActionBinding = {
        // Repeating the same graph is safe, but there are no keyed receipts.
        supportsIdempotency: false,
        apply: Effect.fnUntraced(function* ({ id, parameters, attachmentUploads }) {
            if (!id || attachmentUploads?.length !== 1) return yield* invalid();
            const { graph, release } = (yield* decodePublish(parameters).pipe(
                Effect.mapError(invalid)
            )) as typeof registryOntology.Type.actionTypes.publish.parameters;
            const upload = attachmentUploads[0]!;
            if (!graph.id || graph.source || graph.id !== upload.attachment.id) return yield* invalid();
            const result = yield* host.publishUpload(release, upload.blob, credential);
            return { operationId: id, outcome: "committed" as const, result };
        }),
    };
    const backend = makeOntologyBackend({
        execute: () => undefined,
        ir: registryOntology,
        name: "registry",
        sourceId: "registry",
        networks: [],
        executeFunction: () => Effect.fail(failure("NotFound", "Unknown registry function.")),
        action: (name) => (name === "publish" ? publish : undefined),
    });
    const view = { ir: registryOntology, backend, context: {} };
    return exposeBinding(
        { ...view, open: () => Effect.fail(failure("NotFound", "Unknown ontology reference.")) },
        view,
        "upstream"
    );
});
