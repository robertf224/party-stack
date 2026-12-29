import { expect, test } from "vite-plus/test";
import * as s from "./author.js";
import { analyzeDelivery } from "./delivery.js";
import { eq } from "./query/typed.js";
import { inputPath, recordExpression } from "./records.js";
import { analyzeWorkflow, lowerWorkflow, workflow } from "./workflow.js";

const ontology = s.ontology({
    id: "shipping",
    objectTypes: {
        Package: s.objectType({ primaryKey: "id", properties: { id: s.string(), reservation: s.string() } }),
    },
    functions: {
        label: s.functionSignature({
            parameters: { reservation: s.string() },
            returnType: s.struct({ id: s.string() }),
        }),
        subscribe: s.functionSignature({ parameters: {}, returnType: s.stream(s.string()) }),
    },
    actionTypes: () => ({
        reserve: s.actionType({ parameters: { order: s.string() }, returnType: s.string() }),
        ship: s.actionType({ parameters: { box: s.string(), reservation: s.string() } }),
    }),
});
const definition = workflow({
    ontology,
    parameters: { order: s.string(), privateNote: s.string() },
    steps: ({ query, parameters, applyAction, waitFor, forEach }) => {
        const reservation = applyAction("reserve", { order: parameters.order });
        const packages = query
            .from({ p: "Package" })
            .where(({ p }) => eq(p.reservation, reservation))
            .select(({ p }) => ({ box: p.id, reservation }));
        waitFor(packages, { timeoutMs: 60_000 });
        forEach(packages, { actionType: "ship" });
        return { reservation };
    },
});
test("workflows close over parameters and prior receipts without capturing unrelated input", () => {
    const parsed = JSON.parse(JSON.stringify(definition)) as typeof definition;
    expect(parsed).toEqual(definition);
    const { steps, result } = analyzeWorkflow(ontology, parsed);
    const [start, hold, batch] = steps;
    if (start?.kind !== "applyAction" || hold?.kind !== "waitFor" || batch?.kind !== "forEach")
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
            steps: ({ applyAction, parameters }) => {
                // @ts-expect-error The order is a string.
                applyAction("reserve", { order: parameters.id });
            },
        })
    ).toThrow(/incompatible/);
    expect(() =>
        workflow({
            ontology,
            parameters: {},
            steps: ({ applyAction }) => {
                // @ts-expect-error No such action.
                applyAction("deposit", {});
            },
        })
    ).toThrow(/action/);
});

test("sleeps have typed, deterministic deadlines", () => {
    const program = workflow({
        ontology,
        parameters: { delay: s.integer(), wake: s.timestamp() },
        steps: ({ parameters, sleep, sleepUntil }) => {
            sleep(20);
            sleep(parameters.delay);
            sleepUntil(parameters.wake);
        },
    });
    const [first, next] = analyzeWorkflow(ontology, program).steps;
    if (first?.kind !== "sleep" || next?.kind !== "sleep") throw new Error("Expected a sleep");
    expect(first.deadline({}, 40)).toBe(60);
    expect(next.deadline({ delay: 30 }, 60)).toBe(90);
    for (const delay of [-1, 0.1, Number.NaN, Number.MAX_SAFE_INTEGER])
        expect(() => next.deadline({ delay }, 60)).toThrow();
    expect(() => workflow({ ontology, parameters: {}, steps: ({ sleep }) => sleep(-1) })).toThrow(
        /milliseconds/
    );
    expect(() =>
        workflow({
            ontology,
            parameters: { id: s.string() },
            steps: ({ parameters, sleep }) => {
                // @ts-expect-error A text parameter is not a duration.
                sleep(parameters.id);
            },
        })
    ).toThrow(/milliseconds/);
    expect(() =>
        workflow({
            ontology,
            parameters: {},
            steps: ({ sleepUntil }) => {
                // @ts-expect-error A number is not an instant.
                sleepUntil(500);
            },
        })
    ).toThrow(/timestamp/);
});

test("a workflow call flows through the same typed expressions as action results", () => {
    const program = workflow({
        ontology,
        parameters: { order: s.string() },
        steps: ({ parameters, applyAction, call }) => {
            const reservation = applyAction("reserve", parameters);
            const label = call("label", { reservation });
            applyAction("ship", { box: label.id, reservation });
            return { box: label.id };
        },
    });
    const parsed = JSON.parse(JSON.stringify(program)) as typeof program;
    expect(parsed.steps[1]).toMatchObject({ kind: "call", function: "label" });
    const { steps, result } = analyzeWorkflow(ontology, parsed);
    const [start, print, finish] = steps;
    if (start?.kind !== "applyAction" || print?.kind !== "call" || finish?.kind !== "applyAction")
        throw new Error("Missing steps.");
    const state = { [start.result!]: "reserved", [print.result!]: { id: "parcel-1" } };
    expect(print.parameters(state)).toEqual({ reservation: "reserved" });
    expect(finish.parameters(state)).toEqual({ reservation: "reserved", box: "parcel-1" });
    expect(result?.(state)).toEqual({ box: "parcel-1" });
    expect(() => analyzeWorkflow({ ...ontology, functions: [] }, parsed)).toThrow(/function/);
    expect(() =>
        analyzeWorkflow(ontology, {
            ...program,
            steps: program.steps.map((step) =>
                step.kind === "call" ? { ...step, function: "subscribe" } : step
            ),
        })
    ).toThrow(/stream/);
});
test("the program rejects invalid arguments and forbids unbounded calls", () => {
    expect(() =>
        workflow({
            ontology,
            parameters: {},
            steps: ({ call }) => {
                // @ts-expect-error A function argument is required.
                call("label", {});
            },
        })
    ).toThrow(/reservation/);
    expect(() =>
        workflow({
            ontology,
            parameters: {},
            steps: ({ call }) => {
                // @ts-expect-error A stream cannot be a checkpoint value.
                call("subscribe", {});
            },
        })
    ).toThrow(/stream/);
});

test("durable receiver graphs check joins, cycles, reachability and deadlines before activation", () => {
    const plan = lowerWorkflow(ontology, definition);
    const [start, wait] = Object.values(plan.receivers);
    const first = plan.entry;
    const second = start!.then!;
    const compile = (receivers: typeof plan.receivers) =>
        analyzeDelivery(ontology, { ...plan, receivers: { ...plan.receivers, ...receivers } });
    expect(() => compile({ extra: start! })).toThrow(/Unreachable/);
    expect(() => compile({ [first]: { ...start!, then: first } })).toThrow(/Recursive/);
    expect(() => compile({ [first]: { ...start!, then: "no-such-callback" } })).toThrow(/Unknown receiver/);
    expect(() => compile({ [first]: { ...start!, onTimeout: second } })).toThrow(/requires a query deadline/);
    expect(() => compile({ [second]: { ...wait!, onTimeout: first } })).toThrow(/Recursive/);
    const query = plan.receivers[second]!.request;
    if (query.kind !== "waitFor") throw new TypeError("Missing gate.");
    expect(() =>
        compile({
            [second]: { request: query, then: "b", onTimeout: "a" },
            b: { request: start!.request, save: "saved", then: "a" },
            a: { request: start!.request, then: wait!.then },
        })
    ).toThrow(/Ambiguous/);
});

test("streams bound batch size and latency without becoming checkpoint variables", () => {
    const source = workflow({
        ontology,
        parameters: {},
        steps: ({ stream }) => stream("subscribe", {}, { batchSize: 32, flushMs: 10 }),
    });
    const first = source.steps[0]!;
    if (first.kind !== "stream") throw new Error("Missing stream.");
    expect(analyzeWorkflow(ontology, source).steps[0]).toMatchObject({ batchSize: 32, flushMs: 10 });
    for (const bad of [
        { batchSize: -1 },
        { batchSize: 257 },
        { batchSize: 1.1 },
        { flushMs: 0 },
        { flushMs: 1001 },
    ]) {
        expect(() => analyzeWorkflow(ontology, { ...source, steps: [{ ...first, ...bad }] })).toThrow(
            /batch/
        );
    }
});
