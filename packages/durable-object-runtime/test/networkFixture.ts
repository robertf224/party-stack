import { defineModule, networkAccess, schema as s } from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { context, eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { buildModule } from "@party-stack/ontology-storage/module";

const properties = { id: s.string(), owner: s.string(), egress: s.networkReference("saved") };
const objectTypes = { Account: s.objectType({ primaryKey: "id", properties }) };
const caller = { type: s.struct({ user: s.string() }) };
const all = {
    from: { source: { objectType: "Account" }, binding: "c" },
    select: ["id", "owner", "egress"].map((k) => selectField(k, field("c", k))),
};
const mine = { select: [sub("accounts", { ...all, where: eq(field("c", "owner"), context("user")) })] };
export const inventory = s.ontology({
    id: "inventory",
    objectTypes,
    context: caller,
    policy: { objects: mine },
});
export const vault = s.ontology({
    id: "vault",
    objectTypes,
    context: caller,
    policy: { objects: mine },
});
const localProperties = { ...properties, vault: s.ontologyReference(vault) };
const local = { ...all, select: Object.keys(localProperties).map((k) => selectField(k, field("c", k))) };
export const imports = { directory: networkAccess(), inventory };
const signature = s.functionSignature({
    parameters: { path: s.string(), mode: s.string() },
    returnType: s.string(),
});
const operations = {
    id: "reader",
    context: caller,
    objectTypes: { Account: s.objectType({ primaryKey: "id", properties: localProperties }) },
    functions: { request: signature },
};
export const reader = s.ontology({
    ...operations,
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: properties,
            program: (args) => [createObject("Account", { ...args, vault: createOntology(vault) })],
        }),
    }),
    policy: {
        objects: { select: [sub("accounts", { ...local, where: eq(field("c", "owner"), context("user")) })] },
        actions: [{ actionType: "add", check: literal(true) }],
        functions: [
            { function: "request", check: literal(true), additionalObjects: { select: [sub("all", local)] } },
        ],
    },
});
export const api = { ...reader, policy: undefined };
const query = queryBuilder<typeof reader.Type>().from({ c: "Account" });
const external = queryBuilder<typeof inventory.Type>().from({ c: "Account" });
export const handler = defineModule({
    ontology: reader,
    imports,
    functions: {
        request: async ({ mode, path }, { ontology, env }) => {
            if (mode === "fixed") {
                const client = await ontology.networks.open(env.directory);
                return (await client.fetch(path, { method: "POST", body: "hello" })).text();
            }
            if (mode === "copy") {
                const client = await ontology.networks.open({ ...env.directory });
                return (await client.fetch(path)).text();
            }
            if (mode === "import" || mode === "child") {
                const ref = mode === "child" ? (await ontology.query(query))[0]!.vault : env.inventory;
                const view = await ontology.open(ref);
                const [account] = await view.query(external);
                if (!account) return "missing";
                const client = await view.networks.open(account.egress);
                return (await client.fetch(path)).text();
            }
            const [account] = await ontology.query(query);
            if (!account) return "missing";
            const remote = await ontology.networks.open(account.egress);
            if (mode === "pair") {
                const replies = await Promise.all(
                    ["a", "b"].map((suffix) => remote.fetch(path + "/" + suffix))
                );
                return (await Promise.all(replies.map((response) => response.text()))).join("|");
            }
            const value = await remote.fetch(path);
            return value.text();
        },
    },
});
export const release = buildModule(
    defineModule({
        ontology: reader,
        imports,
        functions: { request: { javascript: "request" } },
    })
);
