import { policyView } from "@party-stack/ontology-backend/policy";
import {
    implementation,
    schema as s,
    type Expression,
    type QuerySelection,
} from "@party-stack/ontology-spec";
import {
    and,
    user as currentUser,
    eq,
    field,
    literal,
    ne,
    or,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { buildModule } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { draftFoundryObjectPolicy, foundryTarget } from "./index.js";

const ontologyRid = "ri.ontology.main.ontology.help";
const rid = "ri.ontology.main.object-type.ticket";
const id = (name: string) => "ri.ontology.main.property." + name;
const owner = eq(currentUser(), field("t", "owner"));
const stage = eq(field("t", "stage"), literal("OPEN"));
const shared = eq(field("t", "shared"), literal(true));
const where = or(owner, and(stage, shared));
const names = ["id", "owner", "stage", "shared"];
const grant = (where: Expression, columns = names, name = "tickets") =>
    sub(name, {
        from: { source: { objectType: "Ticket" }, binding: "t" },
        where,
        select: columns.map((n) => selectField(n, field("t", n))),
    });
const release = (select: QuerySelection[], objectRid = rid) =>
    buildModule(
        implementation({
            ontology: s.ontology({
                id: ontologyRid,
                user: s.string(),
                objectTypes: {
                    Ticket: s.objectType({
                        id: objectRid,
                        primaryKey: "id",
                        properties: {
                            id: { type: s.string(), id: id("id") },
                            owner: { type: s.optional(s.string()), id: id("owner") },
                            stage: { type: s.optional(s.string()), id: id("stage") },
                            shared: { type: s.optional(s.boolean()), id: id("shared") },
                        },
                    }),
                },
                policy: { objects: { select } },
            }),
        })
    );
const target = foundryTarget({
    baseUrl: "https://foundry.example",
    ontologyRid,
    connection: {},
    deploy: {
        repositoryRid: "ri.repo.main.repository.example",
        runtime: { functionRid: "ri.functions.main.function.sample", version: "1.0.0" },
    },
});
const binding = (): Parameters<typeof draftFoundryObjectPolicy>[1] => ({
    ontologyRid,
    user: "foundryUserId",
    additionalMandatory: { markings: ["private"], assumedMarkings: ["org"] },
    object: {
        rid,
        apiName: "Ticket",
        primaryKeys: [id("id")],
        propertyTypes: Object.fromEntries(
            names.map((apiName) => [
                id(apiName),
                {
                    apiName,
                    rid: id(apiName),
                    id: "oms-" + apiName,
                    type: { type: apiName === "shared" ? ("boolean" as const) : ("string" as const) },
                },
            ])
        ),
    },
});

type Rule = ReturnType<
    typeof draftFoundryObjectPolicy
>["security"]["granular"]["viewPolicy"]["granularPolicyCondition"];
type Operand = Extract<Rule, { type: "comparison" }>["comparison"]["left"];
// Evaluate only the emitted OMS fragment. The oracle uses the regular
// Party Stack policy planner against the same object and user.
function permits(rule: Rule, row: Record<string, unknown>, user: string): boolean {
    if (rule.type === "or") return rule.or.conditions.some((c) => permits(c, row, user));
    if (rule.type === "and") return rule.and.conditions.every((c) => permits(c, row, user));
    const get = (operand: Operand) => {
        if (operand.type === "userProperty") return user;
        if (operand.type === "property") return row[operand.property];
        return operand.constant.type === "string" ? operand.constant.string : operand.constant.boolean;
    };
    return rule.comparison.operator === "EQUAL" && get(rule.comparison.left) === get(rule.comparison.right);
}

test("positive user, string and boolean comparisons agree with the policy for every fixture", async () => {
    const rows: { key: string; value: Record<string, unknown> }[] = [];
    for (const owner of ["alice", "bob", undefined])
        for (const stage of ["OPEN", "open", undefined])
            for (const shared of [true, false, undefined]) {
                const key = String(rows.length);
                rows.push({
                    key,
                    value: {
                        id: key,
                        ...(owner && { owner }),
                        ...(stage && { stage }),
                        ...(shared !== undefined && { shared }),
                    },
                });
            }
    for (const roots of [[grant(where)], [grant(owner), grant(and(stage, shared), names, "published")]]) {
        const bundle = release(roots);
        const { objectPolicies, blockers } = await Effect.runPromise(target.plan(bundle));
        const [plan] = objectPolicies;
        if (plan?.kind !== "rowFilter") throw new Error(JSON.stringify(plan));
        expect(blockers.join(" ")).toContain("drafts only");
        const config = binding();
        const group = draftFoundryObjectPolicy(plan, config);
        expect(group.type.type).toBe("primaryKey");
        expect(new Set(group.properties)).toEqual(new Set(names.map((n) => "oms-" + n)));
        const view = group.security.granular.viewPolicy;
        expect(view.additionalMandatory).toEqual(config.additionalMandatory);
        for (const user of ["alice", "bob", "carol"]) {
            const oracle = await Effect.runPromise(
                policyView(
                    {
                        ir: bundle.manifest.ontology,
                        loadSubset: (_, scan = {}) => Effect.succeed(evaluateQuery(rows, scan)),
                    },
                    { user }
                )
            );
            const visible = await Effect.runPromise(oracle.tx.loadSubset("Ticket"));
            const granted = rows.filter(({ value }) =>
                permits(
                    view.granularPolicyCondition,
                    Object.fromEntries(Object.entries(value).map(([k, v]) => ["oms-" + k, v])),
                    user
                )
            );
            expect(new Set(granted.map((r) => r.key))).toEqual(new Set(visible.map((r) => r.key)));
        }
    }
});

test("unsupported branches and incomplete grants never become a broader draft", async () => {
    const cases = [
        { roots: [grant(or(shared, ne(field("t", "owner"), currentUser())))], reason: "filter" },
        { roots: [grant(shared), grant(stage, ["id", "owner"], "partial")], reason: "visibility" },
        { roots: [grant(eq(field("t", "owner"), field("t", "stage")))], reason: "filter" },
        { roots: [grant(where)], rid: "localTicket", reason: "identity" },
    ];
    for (const item of cases) {
        const plan = await Effect.runPromise(target.plan(release(item.roots, item.rid)));
        expect(plan.objectPolicies).toMatchObject([{ kind: "unsupported", reason: item.reason }]);
        expect(plan.blockers.join(" ")).toContain("Unsupported Foundry object policy");
    }
    const { Platform } = await import("@party-stack/runtime");
    const error = await Effect.runPromise(
        Effect.scoped(target.deploy!(release([grant(where)]))).pipe(
            Effect.provideService(Platform, { acquire: () => Effect.die("Unexpected credential lookup") }),
            Effect.flip
        )
    );
    expect(error).toMatchObject({ message: expect.stringContaining("drafts only") });
});

test("a draft requires all property identities and the original comparison types", async () => {
    const [plan] = (await Effect.runPromise(target.plan(release([grant(where)])))).objectPolicies;
    if (plan?.kind !== "rowFilter") throw new Error(JSON.stringify(plan));
    for (const change of [
        (c) => {
            c.object.redacted = true;
        },
        (c) => {
            c.ontologyRid += "other";
        },
        (c) => {
            c.object.rid += "other";
        },
        (c) => {
            c.object.primaryKeys = [id("owner")];
        },
        (c) => {
            delete c.object.propertyTypes[id("owner")];
        },
        (c) => {
            c.object.propertyTypes[id("owner")]!.type = { type: "integer" };
        },
        (c) => {
            c.object.propertyTypes[id("owner")]!.id = "oms-stage";
        },
        (c) => {
            c.object.propertyTypes[id("owner")]!.apiName = "other";
        },
        (c) => {
            c.object.propertyTypes[id("other")] = c.object.propertyTypes[id("owner")]!;
        },
    ] satisfies ((config: ReturnType<typeof binding>) => void)[]) {
        const config = binding();
        change(config);
        expect(() => draftFoundryObjectPolicy(plan, config)).toThrow(/Foundry/);
    }
});
