import { connectModule } from "@party-stack/connect/server";
import { compose, egress, implementation, owned, provide, schema as s } from "@party-stack/ontology-spec";
import { instantiate } from "@party-stack/ontology-spec/program";
import { eq, field, literal, or, selectField, sub, user } from "@party-stack/ontology-spec/query/ir";
import { adapter } from "@party-stack/ontology/module";
import { makeSalesforceAdapter } from "@party-stack/salesforce-ontology/connect";
import { Effect } from "effect";

const origin = "https://forms.example.my.salesforce.com";
const admin = eq(user(), literal("issuer"));
const members = or(admin, eq(user(), literal("alice")), eq(user(), literal("bob")));
const { connections } = connectModule({
    serviceUser: "issuer",
    manage: admin,
    use: members,
    useShared: members,
    instances: [
        {
            id: "org",
            service: "salesforce",
            title: "Intake",
            instanceUrl: origin,
            oauth: {
                authorize: "/services/oauth2/authorize",
                token: "/services/oauth2/token",
                authentication: "client_secret_post",
                identity: { path: "/services/oauth2/userinfo" },
            },
        },
    ],
    applications: [
        {
            id: "office",
            title: "Office",
            serviceInstance: "org",
            clientId: "office",
            flow: "client-credentials",
        },
        {
            id: "personal",
            title: "Agent",
            serviceInstance: "org",
            clientId: "personal",
            flow: "authorization-code",
            redirectUrl: "https://forms.example/callback",
        },
    ],
    egress: {
        api: {
            objectType: "OAuthConnection",
            serviceInstance: "org",
            pathPrefix: "/services/data",
            methods: ["GET", "POST"],
        },
    },
});

// The application supplies one approved account handle. Only the adapter
// knows which Salesforce operations implement a submission.
const crm = adapter(
    "crm",
    ({ env, egress, context }) =>
        Effect.gen(function* () {
            return yield* makeSalesforceAdapter({
                instanceUrl: "https://forms.example.my.salesforce.com",
                apiVersion: "65.0",
                context,
                egress: yield* egress.open(env.api),
                select: { objectTypeNames: ["Lead"], actionTypeNames: ["createLead"], functionNames: [] },
                crudActionTypes: [{ objectType: "Lead", operations: ["create"] }],
                maxConcurrentRequests: 1,
            });
        }),
    { imports: { api: egress({ pathPrefix: "/services/data/v65.0", methods: ["GET", "POST"] }) } }
);

const fields = { id: s.string(), shared: s.optional(s.string()) };
const forms = s.ontology({
    id: "forms",
    user: s.optional(s.string()),
    objectTypes: {
        Form: s.objectType({ primaryKey: "id", properties: fields, lifecycle: { create: "publish" } }),
        Target: s.objectType({
            primaryKey: "owner",
            properties: { owner: s.string(), data: s.ontologyReference("crm") },
        }),
    },
    actionTypes: ({ createObject }) => ({
        publish: s.actionType({ parameters: fields, program: (args) => [createObject("Form", args)] }),
        useAccount: s.actionType({
            parameters: { owner: s.string(), api: s.egressReference("api") },
            program: ({ owner, api }) => [createObject("Target", { owner, data: instantiate(crm, { api }) })],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("forms", {
                    from: { source: { objectType: "Form" }, binding: "f" },
                    where: members,
                    select: [
                        selectField("id", field("f", "id")),
                        selectField("shared", field("f", "shared")),
                    ],
                }),
                sub("targets", {
                    from: { source: { objectType: "Target" }, binding: "t" },
                    where: or(eq(field("t", "owner"), user()), eq(field("t", "owner"), literal("issuer"))),
                    select: [
                        selectField("owner", field("t", "owner")),
                        selectField("data", field("t", "data")),
                    ],
                }),
            ],
        },
        actions: [
            { actionType: "publish", check: admin },
            { actionType: "useAccount", check: members, bind: [{ parameter: "owner", expression: user() }] },
        ],
    },
});
const app = implementation(forms, {
    objects(object) {
        object("Form", { id: "personal" });
        object("Form", { id: "shared", shared: "issuer" });
    },
});
const deployment = provide(owned(compose({ id: "office", imports: { connections, app } })), { crm });
export default deployment as ReturnType<typeof provide>;
