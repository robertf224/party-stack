import { expect, expectTypeOf, test } from "vite-plus/test";
import { provide } from "./index.js";
import { egress, implementOntology, schema as s } from "./index.js";

const messages = s.ontology({
    id: "tickets",
    objectTypes: {
        Ticket: s.objectType({ primaryKey: "id", properties: { id: s.string(), open: s.boolean() } }),
    },
    actionTypes: {
        save: s.actionType({ parameters: { ticket: s.string() }, returnType: s.boolean() }),
        post: s.actionType({ parameters: { ticket: s.string() }, returnType: s.string() }),
        edit: s.actionType({ parameters: { ticket: s.string() } }),
    },
});

test("JavaScript action modes infer the contract and expose only their phase's imports", () => {
    const destination = egress("https://alerts.example", { methods: ["POST"] });
    const mod = provide(
        implementOntology(messages, {
            actionTypes: {
                save: {
                    mode: "atomic",
                    imports: { alerts: s.egressReference() },
                    run: async ({ ticket }, ctx) => {
                        expectTypeOf(ticket).toEqualTypeOf<string>();
                        // @ts-expect-error an atomic action cannot send HTTP before commit
                        await (await ctx.egress.open(ctx.env.alerts)).fetch("/");
                        // @ts-expect-error waiting would span a commit
                        await ctx.waitFor(async () => true, { timeoutMs: 10 });
                        await ctx.transaction(async (tx) => {
                            await tx.put("Ticket", { id: ticket, open: true });
                            const row = await tx.get("Ticket", ticket);
                            expectTypeOf(row?.id).toEqualTypeOf<string | undefined>();
                            // @ts-expect-error state cannot escape its object types
                            await tx.get("Account", ticket);
                            // @ts-expect-error keys agree with the object's primary key
                            await tx.get("Ticket", 1);
                            // @ts-expect-error a snapshot must satisfy the full object contract
                            await tx.put("Ticket", { id: ticket });
                        });
                        ctx.afterCommit(ticket);
                        return true;
                    },
                    afterCommit: async (data, { env, transaction, egress }) => {
                        // @ts-expect-error post-commit cleanup cannot change stored state
                        await transaction((tx) => tx.delete("Ticket", "id"));
                        await (
                            await egress.open(env.alerts)
                        ).fetch("/sent", { method: "POST", body: String(data) });
                        // @ts-expect-error no such declared service
                        await (await egress.open(env.other)).fetch("/");
                    },
                },
                post: {
                    mode: "effect",
                    imports: { api: s.egressReference() },
                    run: async ({ ticket }, ctx) => {
                        // @ts-expect-error another handler's grant is never implicit
                        await (await ctx.egress.open(ctx.env.alerts)).fetch("/");
                        // @ts-expect-error no commit hook for effects
                        ctx.afterCommit("done");
                        await ctx.waitFor(async (tx) => !!(await tx.get("Ticket", ticket)), {
                            timeoutMs: 10,
                        });
                        return (
                            await (
                                await ctx.egress.open(ctx.env.api)
                            ).fetch("/ticket", { method: "POST", body: ticket })
                        ).text();
                    },
                },
                edit: ({ ticket }) => ({ edits: [{ kind: "delete", objectType: "Ticket", key: ticket }] }),
            },
        }),
        { alerts: destination, api: destination }
    );
    expect(mod.actionTypes.save.imports).toMatchObject({ alerts: { kind: "egressReference" } });
    expect(mod.actionTypes.post.imports).toMatchObject({ api: { kind: "egressReference" } });
    expect(mod.bindings).toMatchObject({ alerts: destination, api: destination });
});
