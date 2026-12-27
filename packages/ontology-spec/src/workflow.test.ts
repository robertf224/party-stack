import { expect, test } from "vite-plus/test";
import * as s from "./author.js";
import { eq } from "./query/typed.js";
import { inputPath, recordExpression } from "./records.js";
import { analyzeWorkflow, workflow } from "./workflow.js";

const ontology = s.ontology({
    id: "shipping",
    objectTypes: {
        Package: s.objectType({ primaryKey: "id", properties: { id: s.string(), reservation: s.string() } }),
    },
    actionTypes: () => ({
        reserve: s.actionType({ parameters: { order: s.string() }, returnType: s.string() }),
        ship: s.actionType({ parameters: { box: s.string(), reservation: s.string() } }),
    }),
});
const definition = workflow({
    ontology,
    parameters: { order: s.string(), privateNote: s.string() },
    steps: ({ query, parameters, invoke, waitFor, forEach }) => {
        const reservation = invoke("reserve", { order: parameters.order });
        const packages = query
            .from({ p: "Package" })
            .where(({ p }) => eq(p.reservation, reservation))
            .select(({ p }) => ({ box: p.id, reservation }));
        waitFor(packages, { timeoutMs: 60_000 });
        forEach(packages, { action: "ship" });
        return { reservation };
    },
});
test("workflows close over parameters and prior receipts without capturing unrelated input", () => {
    const parsed = JSON.parse(JSON.stringify(definition)) as typeof definition;
    expect(parsed).toEqual(definition);
    const { steps, result } = analyzeWorkflow(ontology, parsed);
    const [start, hold, batch] = steps;
    if (start?.kind !== "invoke" || hold?.kind !== "waitFor" || batch?.kind !== "forEach")
        throw new Error("Missing steps.");
    expect(start.parameters({ order: "a", privateNote: "hidden" })).toEqual({ order: "a" });
    expect(hold.query.inputs?.map((f) => f.name)).toEqual([start.result]);
    expect(batch.query.inputs).toEqual(hold.query.inputs);
    expect(batch.key).toBe("box");
    expect(result?.({ [start.result!]: "value" })).toEqual({ reservation: "value" });
});
test("a resumed program cannot reference future receipts or a removed action", () => {
    expect(() =>
        analyzeWorkflow(ontology, { ...definition, steps: [...definition.steps].reverse() })
    ).toThrow(/input/);
    expect(() => analyzeWorkflow({ ...ontology, actionTypes: [] }, definition)).toThrow(/action/);
    expect(() =>
        analyzeWorkflow(ontology, {
            ...definition,
            result: recordExpression({ missing: inputPath("missing") }),
        })
    ).toThrow(/input/);
    expect(() => analyzeWorkflow(ontology, { ...definition, steps: [] })).toThrow(/steps/);
});
test("type checking protects the program author and validation checks imported data", () => {
    expect(() =>
        workflow({
            ontology,
            parameters: { id: s.integer() },
            steps: ({ invoke, parameters }) => {
                // @ts-expect-error The order is a string.
                invoke("reserve", { order: parameters.id });
            },
        })
    ).toThrow(/incompatible/);
    expect(() =>
        workflow({
            ontology,
            parameters: {},
            steps: ({ invoke }) => {
                // @ts-expect-error No such action.
                invoke("deposit", {});
            },
        })
    ).toThrow(/action/);
});
