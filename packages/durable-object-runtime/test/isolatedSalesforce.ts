import { connectModule } from "@party-stack/connect/server";
import { compose, implementOntology, owned, provide, router, schema as s } from "@party-stack/ontology-spec";
import { instantiate, lookup } from "@party-stack/ontology-spec/program";
import { eq, input, field, literal, or, selectField, sub, user } from "@party-stack/ontology-spec/query/ir";
import { moduleReference, module, moduleSignature } from "@party-stack/ontology/module";
import type { ModuleNode } from "@party-stack/ontology-spec";

const origin = "https://forms.example.my.salesforce.com";
const admin = eq(user(), literal("issuer"));
const members = or(admin, eq(user(), literal("alice")), eq(user(), literal("bob")));
const { connections, callbackRouter } = provide(connectModule, {
    manage: admin,
    use: members,
    useShared: members,
    egress: {
        api: {
            objectType: "OAuthConnection",
            serviceInstance: "org",
            pathPrefix: "/services/data/v65.0",
            methods: ["GET", "POST"],
        },
    },
    serviceUser: "issuer",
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
});

// Neither a URL, account credential nor connector code is required to
// author a form. The installer approves a separate package for this slot.
const crm = moduleSignature({
    exports: { crm: s.ontologyReference() },
    imports: { api: s.egressReference() },
});
const connector = { id: s.string(), deployment: moduleReference(crm) };

const fields = { id: s.string(), shared: s.optional(s.string()) };
const forms = s.ontology({
    id: "forms",
    user: s.optional(s.string()),
    objectTypes: {
        Connector: s.objectType({ primaryKey: "id", properties: connector }),
        Form: s.objectType({ primaryKey: "id", properties: fields, lifecycle: { create: "publish" } }),
        Target: s.objectType({
            primaryKey: "owner",
            properties: { owner: s.string(), data: s.ontologyReference() },
        }),
    },
    actionTypes: (actions) => ({
        register: s.actionType({
            parameters: connector,
            program: (values) => [actions.createObject("Connector", values)],
        }),
        publish: s.actionType({
            parameters: fields,
            program: (args) => [actions.createObject("Form", args)],
        }),
        useAccount: s.actionType({
            parameters: {
                owner: s.string(),
                api: s.egressReference("api"),
                connector: actions.objectReference("Connector"),
            },
            program: ({ owner, api, connector }) => [
                actions.createObject("Target", {
                    owner,
                    data: instantiate(lookup(connector).deployment, { api }).crm,
                }),
            ],
            prediction: false,
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("connectors", {
                    from: { source: { objectType: "Connector" }, binding: "c" },
                    where: members,
                    select: [selectField("id", field("c", "id"))],
                }),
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
            { actionType: "register", check: admin },
            { actionType: "publish", check: admin },
            {
                actionType: "useAccount",
                check: members,
                bind: [{ parameter: "owner", expression: user() }],
                // A user picks a connector by name. Only this action can read
                // its approved release and bind it to the caller's account.
                additionalObjects: {
                    select: [
                        sub("configured", {
                            from: { source: { objectType: "Connector" }, binding: "c" },
                            where: eq(field("c", "id"), input("connector")),
                            select: ["id", "deployment"].map((k) => selectField(k, field("c", k))),
                        }),
                    ],
                },
            },
        ],
    },
});
const { app } = provide(
    module({
        build(_, { object }) {
            const app = implementOntology(forms);
            object(app, "Form", { id: "personal" });
            object(app, "Form", { id: "shared", shared: "issuer" });
            return { app };
        },
    })
);
const deployment = provide(owned(compose({ id: "office", imports: { connections, app } })), { crm });
// Re-export Connect's callback on the composed ontology. The server
// chooses its own public origin and supplies the session at mount time.
const fixture: ModuleNode = { ...deployment, router: router(deployment.ontology, callbackRouter.routes) };
export default fixture;
