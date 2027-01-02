import { provide } from "@party-stack/ontology-spec";
import { egress, implementOntology, schema as s } from "@party-stack/ontology-spec";
import { createOntology, deriveEgress } from "@party-stack/ontology-spec/program";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { user, eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { buildModule } from "@party-stack/ontology-storage/module";

const account = { id: s.string(), owner: s.string() };
const properties = { ...account, egress: s.egressReference("saved") };
const objectTypes = { Account: s.objectType({ primaryKey: "id", properties }) };

const all = {
    from: { source: { objectType: "Account" }, binding: "c" },
    select: ["id", "owner", "egress"].map((k) => selectField(k, field("c", k))),
};
const mine = { select: [sub("accounts", { ...all, where: eq(field("c", "owner"), user()) })] };
export const inventory = s.ontology({
    id: "inventory",
    objectTypes,
    user: s.string(),
    policy: { objects: mine },
});
export const vault = s.ontology({
    id: "vault",
    objectTypes,
    user: s.string(),
    policy: { objects: mine },
});
const localProperties = { ...properties, vault: s.ontologyReference(vault) };
const local = { ...all, select: Object.keys(localProperties).map((k) => selectField(k, field("c", k))) };
export const imports = { inventory };
export const audit = egress("https://profiles.example", { methods: ["POST"], pathPrefix: "/audit" });
const outbound = { directory: egress("https://profiles.example", { pathPrefix: "/api", methods: ["POST"] }) };
const signature = s.functionSignature({
    parameters: { path: s.string(), mode: s.string() },
    returnType: s.string(),
});
const operations = {
    id: "reader",
    user: s.string(),
    objectTypes: { Account: s.objectType({ primaryKey: "id", properties: localProperties }) },
    functions: { request: signature },
};
export const reader = s.ontology({
    ...operations,
    actionTypes: ({ createObject }) => ({
        record: s.actionType({ parameters: {}, returnType: s.string() }),
        notify: s.actionType({ parameters: {}, returnType: s.string() }),
        add: s.actionType({
            parameters: account,
            program: (args) => [
                createObject("Account", {
                    ...args,
                    egress: deriveEgress("saved"),
                    vault: createOntology(vault),
                }),
            ],
        }),
    }),
    policy: {
        objects: { select: [sub("accounts", { ...local, where: eq(field("c", "owner"), user()) })] },
        actions: [
            { actionType: "add", check: literal(true) },
            { actionType: "record", check: literal(true) },
            { actionType: "notify", check: literal(true) },
        ],
        functions: [
            { function: "request", check: literal(true), additionalObjects: { select: [sub("all", local)] } },
        ],
    },
});
export const api = { ...reader, policy: undefined };
const query = queryBuilder<typeof reader.Type>().from({ c: "Account" });
const external = queryBuilder<typeof inventory.Type>().from({ c: "Account" });
export const handler = provide(
    implementOntology(reader, {
        imports,
        functions: {
            request: {
                imports: { directory: s.egressReference() },
                run: async ({ mode, path }, { env, query: read, open, egress }) => {
                    if (mode === "disabled") {
                        const client = await egress.open(env.directory);
                        await client.webSocket(path);
                        return "unexpected";
                    }
                    if (mode === "fixed") {
                        const client = await egress.open(env.directory);
                        return (await client.fetch(path, { method: "POST", body: "hello" })).text();
                    }
                    if (mode === "copy") {
                        const client = await egress.open({ ...env.directory });
                        return (await client.fetch(path)).text();
                    }
                    if (mode === "import" || mode === "child" || mode === "watch") {
                        const ref = mode === "child" ? (await read(query))[0]!.vault : env.inventory;
                        const view = await open(ref);
                        const [account] = await view.query(external);
                        if (!account) return "missing";
                        const client = await view.egress.open(account.egress);
                        if (mode === "watch") {
                            const socket = await client.webSocket(path);
                            await socket.send("sensitive");
                            return String(await socket.receive());
                        }
                        return (await client.fetch(path)).text();
                    }
                    const [account] = await read(query);
                    if (!account) return "missing";
                    const remote = await egress.open(account.egress);
                    if (mode === "socket") {
                        const channel = await remote.webSocket(path);
                        await channel.send("Unavailable");
                        const text = await channel.receive();
                        await channel.send(new Uint8Array([0, 1, 255]));
                        const bytes = await channel.receive();
                        await channel.close();
                        if ((await channel.receive()) !== null)
                            throw new Error("Data escaped a closed grant.");
                        if (!(bytes instanceof Uint8Array)) throw new Error("Expected binary data.");
                        return String(text) + ":" + bytes.join(",");
                    }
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
        },
    }),
    { directory: outbound.directory }
);
// The worker receives the release while its parent supplies the target.
export const release = buildModule({
    ontology: reader,
    imports,
    actionTypes: {
        record: { mode: "effect", javascript: "record", imports: { audit: s.egressReference().ir } },
        notify: {
            mode: "effect",
            javascript: "notify",
            imports: { team: s.egressReference().ir, owner: s.string().ir },
            runAs: "service",
        },
    },
    functions: { request: { javascript: "request", imports: handler.functions.request.imports } },
});
