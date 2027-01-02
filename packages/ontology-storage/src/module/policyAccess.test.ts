import { inputPath, schema as s } from "@party-stack/ontology-spec";
import { forEach } from "@party-stack/ontology-spec/program";
import { eq, exists } from "@party-stack/ontology-spec/query";
import { expect, expectTypeOf, it } from "vite-plus/test";
import { actionWaves, compileActionDependencies } from "./access.js";
import { actionEffects, policyAccess } from "./effects.js";

const ir = s.ontology({
    user: s.string(),
    objectTypes: {
        Note: s.objectType({ primaryKey: "id", properties: { id: s.string(), owner: s.string() } }),
        Member: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string(), owner: s.string() },
            program: ({ id, owner }) => [createObject("Note", { id, owner })],
        }),
        invite: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Member", { id })],
        }),
    }),
    policy: ({ user, query }) => ({
        objects: {
            notes: query
                .from({ n: "Note" })
                .where(({ n }) => eq(n.owner, user()))
                .select(({ n }) => ({ id: n.id, owner: n.owner })),
            members: query.from({ m: "Member" }),
        },
        actions: {
            add: ({ owner }) => ({
                check: exists(query.from({ m: "Member" }).where(({ m }) => eq(m.id, owner))),
                bind: { owner: user() },
            }),
            invite: ({ id }) => ({ check: eq(id, user()) }),
        },
    }),
});

const add = ir.actionTypes[0]!;
const invite = ir.actionTypes[1]!;
it("independent writes can overlap while an authorization read orders any membership change", () => {
    // A computed grant cannot promise access to arbitrary non-key fields.
    expectTypeOf<typeof ir.Type.objectTypes.Note.readable>().toEqualTypeOf<"id">();
    const a = actionEffects(ir, add);
    const b = actionEffects(ir, invite);
    expect(a.access).toEqual({
        reads: [{ objectType: "Member" }],
        writes: [{ objectType: "Note", key: inputPath("id") }],
    });
    expect(a.operations).toContain("user");
    const work = [a, a, b, a].map(({ access }, i) =>
        compileActionDependencies({ access, supportsIdempotency: true })?.({ id: String(i) })
    );
    expect([...actionWaves(work.length, (i) => work[i], 4)]).toEqual([[0, 1], [2], [3]]);
});
it("a projected action cannot publish private types or key a write by a policy-bound parameter", () => {
    const access = actionEffects(ir, add).access!;
    expect(
        policyAccess(ir, add.name, access, { ...ir, objectTypes: ir.objectTypes.slice(0, 1) })
    ).toBeUndefined();
    expect(
        policyAccess(ir, add.name, { reads: [], writes: [{ objectType: "Note", key: inputPath("owner") }] })
    ).toBeUndefined();
    const rule = ir.policy!.actions![0]!;
    const extra = {
        ...ir,
        policy: { ...ir.policy!, actions: [{ ...rule, additionalObjects: ir.policy!.objects }] },
    };
    expect(actionEffects(extra, add).access?.reads).toContainEqual({ objectType: "Note" });
});

it("derives each created key from the loop input and preserves conflicts between batches", () => {
    const schema = s.ontology({
        objectTypes: { Note: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
        actionTypes: ({ createObject }) => ({
            add: s.actionType({
                parameters: { notes: s.list(s.struct({ id: s.string() })) },
                program: ({ notes }) => [
                    forEach({ n: notes }, ({ n }) => [createObject("Note", { id: n.id })]),
                ],
            }),
        }),
    });
    const { access } = actionEffects(schema, schema.actionTypes[0]!);
    const plan = compileActionDependencies({ access, supportsIdempotency: true });
    const keys = [["a", "b"], ["c", "d"], ["b", "e"], ["f"]].map((batch) =>
        plan?.({ notes: batch.map((id) => ({ id })) })
    );
    expect(keys[0]?.writes.get("Note")).toEqual(new Set(["a", "b"]));
    expect([...actionWaves(4, (i) => keys[i], 4)]).toEqual([[0, 1, 3], [2]]);
});
