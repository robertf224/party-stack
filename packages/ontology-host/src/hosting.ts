import { makeOntologyBackend, type ActionBinding } from "@party-stack/ontology-backend";
import { patternCheck } from "@party-stack/ontology-spec";
import { schema as s } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { Effect, Schema } from "effect";
import { exposeBinding } from "./authorization.js";
import { failure, identity } from "./deployments.js";
import type { Host } from "./host.js";

const identifier = s.string({ checks: [patternCheck(/\S/.source)] });
const target = {
    name: identifier,
    release: identifier,
    for: s.optional(s.struct({ deployment: identifier })),
};
const deployment = {
    name: s.string(),
    release: s.string(),
    generation: s.integer(),
    changed: s.boolean(),
    installedBy: s.unknown(), // user IDs may be strings or integers
    for: s.optional(
        s.struct({
            deployment: s.string(),
            release: s.string(),
            generation: s.integer(),
            bindings: s.map(s.struct({ slot: s.string(), node: s.string() })),
        })
    ),
    adapters: s.optional(s.map(s.string())),
    egress: s.optional(s.string()),
};

/** A plan describes a published release, its consumer and its grants. Only
 * its digest travels back with an approval. Publication is a separate channel. */
export const hostingOntology = s.ontology({
    id: "hosting",
    functions: {
        plan: s.functionSignature({
            parameters: target,
            returnType: s.struct({
                plan: s.struct({ ...deployment, expected: s.unknown(), nodes: s.list(s.unknown()) }),
                review: s.string(),
            }),
        }),
    },
    actionTypes: {
        deploy: s.actionType({
            parameters: { ...target, review: identifier },
            returnType: s.struct(deployment),
        }),
    },
});

const { actionParameterSchemas, functionParameterSchemas } = compileEffectSchemas(hostingOntology);
const decodePlan = Schema.decodeUnknownEffect(functionParameterSchemas.plan!, { onExcessProperty: "error" });
const decodeDeploy = Schema.decodeUnknownEffect(actionParameterSchemas.deploy!, {
    onExcessProperty: "error",
});
const invalid = () => failure("InvalidRequest", "Expected a published release and installation target.");
type Model = typeof hostingOntology.Type;

/** Scope the hosting API to the current transport credential. Authentication
 * belongs to the host and runs on every operation, including confirmation.
 * No credential or grant from the candidate release enters the catalog. */
export const openHosting = Effect.fn("Hosting.open")(function* <C>(
    host: Pick<Host<C>, "plan" | "deploy">,
    credential: C
) {
    if (credential === undefined)
        return yield* failure("Unauthenticated", "An installation credential is required.");
    const review = Effect.fnUntraced(function* ({
        name,
        release,
        for: consumer,
    }: Omit<Model["actionTypes"]["deploy"]["parameters"], "review">) {
        if (consumer === null) return yield* invalid();
        const plan = yield* host.plan(name, release, { credential, ...(consumer && { for: consumer }) });
        return { plan, review: identity(plan) };
    });
    const deploy: ActionBinding = {
        // The generation check fences stale approvals. It cannot recover
        // an action receipt after a lost reply, so never advertise retries.
        supportsIdempotency: false,
        apply: Effect.fnUntraced(function* ({ id, parameters, attachmentUploads }) {
            if (!id || attachmentUploads?.length) return yield* invalid();
            const input = (yield* decodeDeploy(parameters).pipe(
                Effect.mapError(invalid)
            )) as Model["actionTypes"]["deploy"]["parameters"];
            const checked = yield* review(input);
            if (input.review !== checked.review)
                return yield* failure("Conflict", "The installation plan changed. Review it again.");
            const result = yield* host.deploy(checked.plan, { credential });
            return { operationId: id, outcome: "committed" as const, result };
        }),
    };
    const backend = makeOntologyBackend({
        execute: () => undefined,
        ir: hostingOntology,
        name: "hosting",
        sourceId: "hosting",
        networks: [],
        executeFunction: Effect.fnUntraced(function* (name, parameters, uploads) {
            if (name !== "plan" || uploads?.length) return yield* invalid();
            const input = yield* decodePlan(parameters).pipe(Effect.mapError(invalid));
            return yield* review(input as Model["functions"]["plan"]["parameters"]);
        }),
        action: (name) => (name === "deploy" ? deploy : undefined),
    });
    const view = { ir: hostingOntology, backend, context: {} };
    return exposeBinding(
        { ...view, open: () => Effect.fail(failure("NotFound", "Unknown ontology reference.")) },
        view,
        "upstream"
    );
});
