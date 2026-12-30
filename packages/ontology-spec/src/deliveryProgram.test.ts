import { expect, test } from "vite-plus/test";
import * as s from "./author.js";
import { bindSubscriptions, compileSubscriptions, analyzeDelivery } from "./delivery.js";
import { program as build } from "./deliveryProgram.js";
import { eq } from "./query/typed.js";
import { inputPath, recordExpression } from "./records.js";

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
const definition = build({
    ontology,
    parameters: { order: s.string(), privateNote: s.string() },
    steps: ({ query, parameters, applyAction, waitFor, forEach }) => {
        const reservation = applyAction("reserve", { order: parameters.order });
        const packages = query
            .from({ p: "Package" })
            .where(({ p }) => eq(p.reservation, reservation))
            .select(({ p }) => ({ box: p.id, reservation }));
        waitFor(packages, { timeoutMs: 60_000 });
        forEach(packages, (row) => applyAction("ship", { box: row.box, reservation: row.reservation }));
        return { reservation };
    },
});
test("programs close over parameters and prior receipts without capturing unrelated input", () => {
    const parsed = JSON.parse(JSON.stringify(definition)) as typeof definition;
    expect(parsed).toEqual(definition);
    const receivers = analyzeDelivery(ontology, parsed);
    const steps = receivers.map((node) => node.request);
    const result = receivers.find((r) => r.output)?.output;
    const [start, hold, batch] = steps;
    if (start?.kind !== "applyAction" || hold?.kind !== "waitFor" || batch?.kind !== "snapshot")
        throw new Error("Missing steps.");
    expect(start.parameters({ order: "a", privateNote: "hidden" })).toEqual({ order: "a" });
    expect(hold.query.inputs?.map((f) => f.name)).toEqual([start.result]);
    expect(batch.query.inputs).toEqual(hold.query.inputs);
    expect(batch.key).toBe("box");
    expect(result?.({ [start.result!]: "value" })).toEqual({ reservation: "value" });
});
test("a resumed program cannot reference future receipts or a removed action", () => {
    const first = definition.receivers.$step0!;
    const last = definition.receivers.$step2!;
    expect(() =>
        analyzeDelivery(ontology, {
            ...definition,
            receivers: {
                ...definition.receivers,
                $step0: { ...last, then: "$step1", output: undefined },
                $step2: { request: first.request },
            },
        })
    ).toThrow(/input/);
    expect(() => analyzeDelivery({ ...ontology, actionTypes: [] }, definition)).toThrow(/action/);
    expect(() =>
        analyzeDelivery(ontology, {
            ...definition,
            receivers: {
                ...definition.receivers,
                $step2: {
                    ...last,
                    output: recordExpression({ missing: inputPath("missing") }),
                },
            },
        })
    ).toThrow(/input/);
    expect(() => analyzeDelivery(ontology, { ...definition, receivers: {} })).toThrow(/receivers/);
});
test("type checking protects the program author and validation checks imported data", () => {
    expect(() =>
        build({
            ontology,
            parameters: { id: s.integer() },
            steps: ({ applyAction, parameters }) => {
                // @ts-expect-error The order is a string.
                applyAction("reserve", { order: parameters.id });
            },
        })
    ).toThrow(/incompatible/);
    expect(() =>
        build({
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
    const program = build({
        ontology,
        parameters: { delay: s.integer(), wake: s.timestamp() },
        steps: ({ parameters, sleep, sleepUntil }) => {
            sleep(20);
            sleep(parameters.delay);
            sleepUntil(parameters.wake);
        },
    });
    const [first, next] = analyzeDelivery(ontology, program).map((node) => node.request);
    if (first?.kind !== "sleep" || next?.kind !== "sleep") throw new Error("Expected a sleep");
    expect(first.deadline({}, 40)).toBe(60);
    expect(next.deadline({ delay: 30 }, 60)).toBe(90);
    for (const delay of [-1, 0.1, Number.NaN, Number.MAX_SAFE_INTEGER])
        expect(() => next.deadline({ delay }, 60)).toThrow();
    expect(() => build({ ontology, parameters: {}, steps: ({ sleep }) => sleep(-1) })).toThrow(
        /milliseconds/
    );
    expect(() =>
        build({
            ontology,
            parameters: { id: s.string() },
            steps: ({ parameters, sleep }) => {
                // @ts-expect-error A text parameter is not a duration.
                sleep(parameters.id);
            },
        })
    ).toThrow(/milliseconds/);
    expect(() =>
        build({
            ontology,
            parameters: {},
            steps: ({ sleepUntil }) => {
                // @ts-expect-error A number is not an instant.
                sleepUntil(500);
            },
        })
    ).toThrow(/timestamp/);
});

test("a program call flows through the same typed expressions as action results", () => {
    const program = build({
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
    expect(parsed.receivers.$step1?.request).toMatchObject({ kind: "call", function: "label" });
    const receivers = analyzeDelivery(ontology, parsed);
    const steps = receivers.map((node) => node.request);
    const result = receivers.find((r) => r.output)?.output;
    const [start, print, finish] = steps;
    if (start?.kind !== "applyAction" || print?.kind !== "call" || finish?.kind !== "applyAction")
        throw new Error("Missing steps.");
    const state = { [start.result!]: "reserved", [print.result!]: { id: "parcel-1" } };
    expect(print.parameters(state)).toEqual({ reservation: "reserved" });
    expect(finish.parameters(state)).toEqual({ reservation: "reserved", box: "parcel-1" });
    expect(result?.(state)).toEqual({ box: "parcel-1" });
    expect(() => analyzeDelivery({ ...ontology, functions: [] }, parsed)).toThrow(/function/);
    expect(() =>
        analyzeDelivery(ontology, {
            ...program,
            receivers: {
                ...program.receivers,
                $step1: {
                    ...program.receivers.$step1!,
                    request: { kind: "call", function: "subscribe", parameters: recordExpression({}) },
                },
            },
        })
    ).toThrow(/stream/);
});
test("the program rejects invalid arguments and forbids unbounded calls", () => {
    expect(() =>
        build({
            ontology,
            parameters: {},
            steps: ({ call }) => {
                // @ts-expect-error A function argument is required.
                call("label", {});
            },
        })
    ).toThrow(/reservation/);
    expect(() =>
        build({
            ontology,
            parameters: {},
            steps: ({ call }) => {
                // @ts-expect-error Scalar calls never take batch settings.
                call("label", { reservation: "x" }, { batchSize: 5 });
            },
        })
    ).toThrow(/stream/);
});

test("durable receiver graphs check joins, cycles, reachability and deadlines before activation", () => {
    const plan = definition;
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
            a: {
                request: {
                    kind: "applyAction",
                    action: "reserve",
                    parameters: recordExpression({ order: inputPath("saved") }),
                },
                then: wait!.then,
            },
        })
    ).toThrow(/input/);
});

test("streams bound batch size and latency without becoming checkpoint variables", () => {
    const source = build({
        ontology,
        parameters: {},
        steps: ({ call }) => call("subscribe", {}, { batchSize: 32, flushMs: 10 }),
    });
    const first = source.receivers[source.entry]!.request;
    if (first.kind !== "call") throw new Error("Missing stream.");
    expect(source.receivers[source.entry]?.save).toBeUndefined();
    expect(() =>
        analyzeDelivery(ontology, { ...source, receivers: { [source.entry]: { request: first, save: "x" } } })
    ).toThrow(/checkpoint/);
    expect(analyzeDelivery(ontology, source)[0]?.request).toMatchObject({ batchSize: 32, flushMs: 10 });
    for (const bad of [
        { batchSize: -1 },
        { batchSize: 257 },
        { batchSize: 1.1 },
        { flushMs: 0 },
        { flushMs: 1001 },
    ]) {
        expect(() =>
            analyzeDelivery(ontology, {
                ...source,
                receivers: { [source.entry]: { request: { ...first, ...bad } } },
            })
        ).toThrow(/batch/);
    }
});

test("branch joins accept only dominating results, including on the empty arm", () => {
    const graph = build({
        ontology,
        parameters: { order: s.string() },
        steps: ({ parameters, applyAction, when }) => {
            const reservation = applyAction("reserve", parameters);
            when(eq(parameters.order, "A"), () => {
                applyAction("ship", { box: "A", reservation });
            });
            return { reservation };
        },
    });
    const [entry, branch, ship] = analyzeDelivery(ontology, graph);
    expect(branch?.request.kind).toBe("notify");
    expect(branch?.receive({ order: "A" })).toEqual({ next: 2 });
    expect(branch?.receive({ order: "B", $step0: "x" })).toEqual({ next: -1, result: { reservation: "x" } });
    for (const end of [branch, ship]) expect(end?.output?.({ $step0: "x" })).toEqual({ reservation: "x" });
    expect(entry?.output).toBeUndefined();
    expect(() =>
        build({
            ontology,
            parameters: { order: s.string() },
            steps: ({ parameters, when, sleep }) => {
                // @ts-expect-error A string cannot be used as a condition.
                when(parameters.order, () => sleep(1));
            },
        })
    ).toThrow(/boolean expression/);
    expect(() =>
        build({
            ontology,
            parameters: { order: s.string() },
            steps: ({ parameters, applyAction, when, sleep }) => {
                let hidden: unknown;
                when(eq(parameters.order, "A"), () => {
                    hidden = applyAction("reserve", parameters);
                });
                sleep(1);
                return { hidden };
            },
        })
    ).toThrow(/input/);
});
test("nested branches share their successor even when one arm emits no operations", () => {
    const graph = build({
        ontology,
        parameters: { order: s.string() },
        steps: ({ parameters, when, sleep }) => {
            for (let i = 0; i < 50; i++)
                when(eq(parameters.order, "A"), () => when(eq(parameters.order, "B"), () => sleep(1)));
            sleep(2);
        },
    });
    expect(analyzeDelivery(ontology, graph)).toHaveLength(151);
    expect(() =>
        analyzeDelivery(ontology, {
            ...graph,
            receivers: { ...graph.receivers, $step2: { ...graph.receivers.$step2!, otherwise: "$step3" } },
        })
    ).toThrow(/otherwise/);
});

test("immediate, predictive and durable transactions serialize the same instruction", () => {
    const fields = { id: s.string(), label: s.string() };
    const board = s.ontology({
        objectTypes: { Card: s.objectType({ primaryKey: "id", properties: fields }) },
        actionTypes: ({ createObject }) => ({
            publish: s.actionType({
                parameters: fields,
                program: (p) => [createObject("Card", p)],
                prediction: (p) => [createObject("Card", p)],
            }),
        }),
    });
    const plan = build({
        ontology: board,
        parameters: fields,
        steps: ({ parameters, atomic }) => atomic(({ createObject }) => [createObject("Card", parameters)]),
    });
    const instruction = plan.receivers[plan.entry]!.request;
    expect(instruction).toMatchObject({ kind: "atomic", edits: [{ kind: "createObject" }] });
    const action = board.actionTypes[0]!;
    expect(action.program).toEqual(instruction);
    expect(action.prediction).toEqual(instruction);
    expect(action).not.toHaveProperty("logic");
});

test("an empty prediction disables replay of a nonempty authoritative program", () => {
    const ir = s.ontology({
        objectTypes: { Card: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
        actionTypes: ({ createObject }) => ({
            add: s.actionType({
                parameters: { id: s.string() },
                program: (p) => [createObject("Card", p)],
                prediction: () => [],
            }),
        }),
    });
    expect(ir.actionTypes[0]?.prediction).toEqual({ kind: "atomic", edits: [] });
    expect(ir.actionTypes[0]?.program?.edits).toHaveLength(1);
});

test("item and scalar dependencies are derived without capturing unused inputs", () => {
    const source = compileSubscriptions(ontology, definition);
    const [first, wait, selection, send] = bindSubscriptions(ontology, source);
    expect(first?.captures).toEqual(new Set(["order"]));
    expect(wait?.dependencies).toEqual([0]);
    expect(selection?.dependencies).toEqual([0]);
    expect(send?.dependencies).toEqual([2]);
    expect(send?.captures).toEqual(new Set(["$step2"]));
    expect(source.bindings.map((b) => b.request.kind)).toEqual([
        "applyAction",
        "waitFor",
        "snapshot",
        "applyAction",
    ]);
    expect(() =>
        bindSubscriptions(ontology, {
            ...source,
            bindings: source.bindings.map((b, i) => (i === 0 ? { ...b, receive: inputPath("order") } : b)),
        })
    ).toThrow(/literal receipt target/);
    expect(() =>
        bindSubscriptions(ontology, {
            ...source,
            bindings: source.bindings.map((b, i) =>
                i === 2 ? { ...b, receive: b.each!, output: undefined } : b
            ),
        })
    ).toThrow(/item scopes/);
});

test("a result produced in a row cannot be used in the enclosing action", () => {
    expect(() =>
        build({
            ontology,
            parameters: {},
            steps: ({ query, forEach, applyAction }) => {
                let receipt: unknown;
                forEach(
                    query.from({ p: "Package" }).select(({ p }) => ({ id: p.id })),
                    (p) => {
                        receipt = applyAction("reserve", { order: p.id });
                    }
                );
                return { receipt };
            },
        })
    ).toThrow(/input/);
});
