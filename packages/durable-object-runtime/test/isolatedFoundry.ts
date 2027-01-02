import { connectModule } from "@party-stack/connect/server";
import { makeFoundryAdapter } from "@party-stack/foundry-ontology";
import {
    compose,
    implementOntology,
    isolated,
    owned,
    provide,
    schema as s,
} from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { eq, user, literal } from "@party-stack/ontology-spec/query/ir";
import { adapter } from "@party-stack/ontology/module";
import { Effect } from "effect";
import type { ModuleNode } from "@party-stack/ontology-spec";

const upstream = provide(connectModule, {
    manage: eq(user(), literal("operator")),
    use: literal(true),
    egress: {
        api: {
            objectType: "ApiKeyConnection",
            serviceInstance: "org",
            pathPrefix: "/api",
            methods: ["GET", "POST"],
            webSocket: true,
        },
    },
    serviceUser: "issuer",
    instances: [
        {
            id: "org",
            service: "foundry",
            title: "Example",
            instanceUrl: "https://stack.example",
            apiKey: { identity: { path: "/identity" } },
            webSocketAuthentication: "bearer-subprotocol",
        },
    ],
});

const remote = adapter("foundry", {
    imports: { api: s.egressReference(), ontologyId: s.string() },
    run: ({ env, egress, user }) =>
        Effect.gen(function* () {
            return yield* makeFoundryAdapter({
                baseUrl: "https://stack.example",
                ontologyId: env.ontologyId,
                egress: yield* egress.open(env.api),
                context: { user },
                select: { objectTypeNames: ["Task"], actionTypeNames: [], functionNames: [] },
            });
        }),
});
const directory = s.ontology({
    id: "directory",
    user: s.optional(s.string()),
    objectTypes: {
        Source: s.objectType({
            primaryKey: "account",
            properties: { account: s.string(), data: s.ontologyReference() },
        }),
    },
    actionTypes: ({ createObject }) => ({
        publish: s.actionType({
            parameters: { account: s.string(), api: s.egressReference("api"), ontologyId: s.string() },
            program: ({ account, api, ontologyId }) => [
                createObject("Source", { account, data: createOntology(remote, { api, ontologyId }) }),
            ],
        }),
    }),
});

const deployment = provide(
    owned(
        compose({
            id: "workspace",
            imports: { connections: upstream.connections, directory: implementOntology(directory) },
        }),
        { storage: isolated("account") }
    ),
    { foundry: remote }
);

const fixture: ModuleNode = deployment;
export default fixture;
