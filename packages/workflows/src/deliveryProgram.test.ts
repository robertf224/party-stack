import { preparePrivateActions, inputPath, recordExpression } from "@party-stack/ontology-spec";
import { Expression } from "@party-stack/ontology-spec";
import * as s from "@party-stack/ontology-spec/author";
import { count, eq, map } from "@party-stack/ontology-spec/query";
import { expect, test } from "vite-plus/test";
import { compileWorkflow, analyzeDelivery } from "./compiler.js";
import { program as build } from "./deliveryProgram.js";
import { programEffects } from "./effects.js";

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
    expect(hold.query?.inputs?.map((f) => f.name)).toEqual([start.result]);
    expect(batch.query.inputs).toEqual(hold.query?.inputs);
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
                $step0: { ...last, after: "$step1", output: undefined },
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
    if (first?.kind !== "waitFor" || !first.clock || next?.kind !== "waitFor" || !next.clock)
        throw new Error("Expected a sleep");
    expect(first.clock.resolve({}, 40)).toBe(60);
    const clock = next.clock;
    expect(clock.resolve({ delay: 30 }, 60)).toBe(90);
    for (const delay of [-1, 0.1, Number.NaN, Number.MAX_SAFE_INTEGER])
        expect(() => clock.resolve({ delay }, 60)).toThrow(/milliseconds/);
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
    const second = start!.after!;
    const compile = (receivers: typeof plan.receivers) =>
        analyzeDelivery(ontology, { ...plan, receivers: { ...plan.receivers, ...receivers } });
    expect(() => compile({ extra: start! })).toThrow(/Unreachable/);
    expect(() => compile({ [first]: { ...start!, after: first } })).toThrow(/Recursive/);
    expect(() => compile({ [first]: { ...start!, after: "no-such-callback" } })).toThrow(/Unknown receiver/);
    expect(() => compile({ [first]: { ...start!, onTimeout: second } })).toThrow(/requires a query deadline/);
    expect(() => compile({ [second]: { ...wait!, onTimeout: first } })).toThrow(/Recursive/);
    const query = plan.receivers[second]!.request;
    if (query.kind !== "waitFor") throw new TypeError("Missing gate.");
    expect(() =>
        compile({
            [second]: { request: query, after: "b", onTimeout: "a" },
            b: { request: start!.request, save: "saved", after: "a" },
            a: {
                request: {
                    kind: "applyAction",
                    action: "reserve",
                    parameters: recordExpression({ order: inputPath("saved") }),
                },
                after: wait!.after,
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
        steps: ({ parameters, applyAction, caseWhen }) => {
            const reservation = applyAction("reserve", parameters);
            caseWhen({
                when: eq(parameters.order, "A"),
                then: () => {
                    applyAction("ship", { box: "A", reservation });
                },
            });
            return { reservation };
        },
    });
    const [entry, branch, ship] = analyzeDelivery(ontology, graph);
    expect(branch?.request.kind).toBe("notify");
    const { actions } = preparePrivateActions(ontology, compileWorkflow(ontology, graph));
    expect([...actions.keys()]).toEqual(["reserve_0", "ship_2"]);
    const choose = actions.get("reserve_0")!;
    expect(choose.onResult({ order: "A", $step0: "x" })).toEqual({
        subscription: { actionType: "ship_2", parameters: { $step0: "x" } },
    });
    expect(choose.onResult({ order: "B", $step0: "x" })).toEqual({
        metadata: { step: 3, steps: 3 },
        result: { reservation: "x" },
    });
    for (const end of [branch, ship]) expect(end?.output?.({ $step0: "x" })).toEqual({ reservation: "x" });
    expect(entry?.output).toBeUndefined();
    expect(() =>
        build({
            ontology,
            parameters: { order: s.string() },
            steps: ({ parameters, caseWhen, sleep }) => {
                // @ts-expect-error A string cannot be used as a condition.
                caseWhen({ when: parameters.order, then: () => sleep(1) });
            },
        })
    ).toThrow(/boolean expression/);
    expect(() =>
        build({
            ontology,
            parameters: { order: s.string() },
            steps: ({ parameters, applyAction, caseWhen, sleep }) => {
                let hidden: unknown;
                caseWhen({
                    when: eq(parameters.order, "A"),
                    then: () => {
                        hidden = applyAction("reserve", parameters);
                    },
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
        steps: ({ parameters, caseWhen, sleep }) => {
            for (let i = 0; i < 50; i++)
                caseWhen({
                    when: eq(parameters.order, "A"),
                    then: () => caseWhen({ when: eq(parameters.order, "B"), then: () => sleep(1) }),
                });
            sleep(2);
        },
    });
    expect(analyzeDelivery(ontology, graph)).toHaveLength(151);
    const compiled = compileWorkflow(ontology, graph);
    expect(JSON.stringify(compiled).length).toBeLessThan(2_000_000);
    expect(() => preparePrivateActions(ontology, compiled)).not.toThrow();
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
    const source = compileWorkflow(ontology, definition);
    const [first, wait, selection, send] = analyzeDelivery(ontology, definition);
    expect(first?.captures).toEqual(new Set(["order"]));
    expect(wait?.dependencies).toEqual([0]);
    expect(selection?.dependencies).toEqual([0]);
    expect(send?.dependencies).toEqual([2]);
    expect(send?.captures).toEqual(new Set(["$step2"]));
    expect(Object.values(source.actions).map((b) => b.request.kind)).toEqual([
        "applyAction",
        "waitFor",
        "snapshot",
        "applyAction",
    ]);
    expect(() =>
        preparePrivateActions(ontology, {
            ...source,
            start: recordExpression({
                subscription: recordExpression({
                    actionType: inputPath("order"),
                    parameters: recordExpression({}),
                }),
            }),
        })
    ).toThrow(/declared private action/);
    expect(() =>
        analyzeDelivery(ontology, {
            ...definition,
            receivers: {
                ...definition.receivers,
                $step2: { ...definition.receivers.$step2!, after: "$step3", output: undefined },
            },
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

test("snapshot actions send all and only the values needed by their recipients", () => {
    const source = compileWorkflow(ontology, definition);
    const { actions, start } = preparePrivateActions(ontology, source);
    expect(start({ order: "order-1", privateNote: "secret" })).toEqual({
        subscription: { actionType: "reserve_0", parameters: { order: "order-1" } },
    });
    const wait = actions.get("reserve_0")!.onResult({ order: "order-1", $step0: "accepted" });
    expect(wait.subscription).toEqual({ actionType: "waitFor_1", parameters: { $step0: "accepted" } });
    const collect = actions.get("waitFor_1")!.onResult(wait.subscription!.parameters);
    expect(collect.subscription).toEqual({ actionType: "snapshot_2", parameters: { $step0: "accepted" } });
    const snapshot = actions.get("snapshot_2")!;
    if (snapshot.request.kind !== "snapshot") throw new Error("Expected a single read.");
    const read = (rows: { box: string; reservation: string }[]) =>
        snapshot.onResult({
            ...collect.subscription!.parameters,
            $step2_rows: rows,
        });
    const complete = { result: { reservation: "accepted" }, metadata: { step: 4, steps: 4 } };
    expect(read([])).toEqual(complete);
    const rows = [
        { box: "a", reservation: "first" },
        { box: "b", reservation: "second" },
    ];
    const shipping = actions.get("ship_3")!;
    if (shipping.request.kind !== "applyAction") throw new Error("Expected shipping.");
    const first = read(rows).subscription!;
    expect(shipping.request.parameters(first.parameters)).toEqual(rows[0]);
    const second = shipping.onResult(first.parameters).subscription!;
    expect(shipping.request.parameters(second.parameters)).toEqual(rows[1]);
    expect(shipping.onResult(second.parameters)).toEqual(complete);
});

test("serialized private messages suffice for nested loops, empty branches, joins and restarts", () => {
    const nested = build({
        ontology,
        parameters: { batch: s.string(), privateNote: s.string() },
        steps: ({ query, parameters, forEach, applyAction, caseWhen, sleep }) => {
            forEach(
                query.from({ p: "Package" }).select(({ p }) => ({ id: p.id })),
                (outer) => {
                    const reservation = applyAction("reserve", { order: outer.id });
                    forEach(
                        query
                            .from({ p: "Package" })
                            .where(({ p }) => eq(p.reservation, reservation))
                            .select(({ p }) => ({ id: p.id })),
                        (inner) => {
                            caseWhen(
                                { when: eq(inner.id, "hold"), then: () => sleep(50) },
                                {
                                    else: () => {
                                        applyAction("ship", { box: inner.id, reservation });
                                    },
                                }
                            );
                        }
                    );
                    applyAction("ship", { box: outer.id, reservation: parameters.batch });
                }
            );
            return { batch: parameters.batch };
        },
    });
    const encoded = JSON.stringify(compileWorkflow(ontology, nested));
    const restore = () => preparePrivateActions(ontology, JSON.parse(encoded));
    const orders = ["first", "empty", "last"];
    const expected: string[] = [];
    const boxes = (id: string) => (id === "empty" ? [] : [id + "-a", "hold", id + "-b"]);
    for (const id of orders) {
        expected.push("reserve:" + id);
        for (const box of boxes(id)) expected.push(box === "hold" ? "wait" : id + ":" + box);
        expected.push("batch:" + id);
    }
    // This driver can execute one action and acknowledge its reply. Reopen
    // the emitted package and the sole outstanding message every time.
    const seen: string[] = [];
    let reply = restore().start({ batch: "batch", privateNote: "secret" });
    for (let count = 0; reply.subscription; count++) {
        if (count === 50) throw new Error("Unexpected extra deliveries");
        const serialized = JSON.stringify(reply.subscription);
        expect(serialized).not.toContain("secret");
        const message: NonNullable<typeof reply.subscription> = JSON.parse(serialized);
        const { actionType, parameters } = message;
        const action = restore().actions.get(actionType)!;
        const request = action.request;
        const values = { ...parameters };
        if (request.kind === "snapshot") {
            const order = request.query.inputs?.[0]?.name;
            const keys = order ? boxes(String(parameters[order])) : orders;
            values[request.result!] = keys.map((id) => ({ id }));
        } else if (request.kind === "applyAction") {
            const args = request.parameters(parameters);
            if (request.action === "reserve") {
                seen.push("reserve:" + String(args.order));
                values[request.result!] = args.order;
            } else seen.push(String(args.reservation) + ":" + String(args.box));
        } else if (request.kind === "waitFor" && !request.query) seen.push("wait");
        else throw new Error("Unexpected request.");
        reply = action.onResult(values);
    }
    expect(seen).toEqual(expected);
    expect(reply.result).toEqual({ batch: "batch" });
});

test("caseWhen dispatches only the first match and an empty arm discards private inputs", () => {
    const plan = build({
        ontology,
        parameters: { order: s.string(), secret: s.string() },
        steps: ({ parameters, caseWhen, applyAction, sleep }) => {
            caseWhen(
                { when: eq(parameters.order, "fast"), then: () => sleep(5) },
                { when: eq(parameters.order, "fast"), then: () => sleep(50) },
                {
                    when: eq(parameters.order, "ship"),
                    then: () => applyAction("ship", { box: "box", reservation: parameters.secret }),
                }
            );
            return { order: parameters.order };
        },
    });
    const { start, actions } = preparePrivateActions(ontology, compileWorkflow(ontology, plan));
    const select = (order: string) => start({ order, secret: "confidential" }).subscription!;
    const fast = select("fast");
    const wait = actions.get(fast.actionType)!.request;
    if (wait.kind !== "waitFor" || !wait.clock) throw new Error("Expected a direct delay.");
    expect(wait.clock.resolve(fast.parameters, 100)).toEqual(105);
    expect(fast.parameters).toEqual({ order: "fast" });
    const send = select("ship");
    expect(actions.get(send.actionType)!.request.kind).toEqual("applyAction");
    expect(send.parameters).toEqual({ order: "ship", secret: "confidential" });
    const skipped = select("other");
    expect(skipped.parameters).toEqual({ order: "other" });
    expect(actions.get(skipped.actionType)!.onResult(skipped.parameters).result).toEqual({ order: "other" });
});

test("an atomic action keeps entry arguments for reauthorization but forgets unused private receipts", () => {
    const plan = build({
        ontology,
        parameters: { order: s.string(), account: s.string() },
        steps: ({ parameters, applyAction, atomic }) => {
            applyAction("reserve", { order: "unrelated" });
            const needed = applyAction("reserve", { order: parameters.order });
            atomic(({ createObject }) => [
                createObject("Package", { id: parameters.order, reservation: needed }),
            ]);
        },
    });
    const handlers = compileWorkflow(ontology, plan);
    const atomic = handlers.actions.atomic_2!;
    expect(atomic.parameters.map((f) => f.name)).toEqual(["order", "account", "$step1"]);
    expect(() => preparePrivateActions(ontology, handlers)).not.toThrow();
});

test("snapshot internals cannot shadow declared arguments or later results", () => {
    const savedField = { ...definition.parameters[0]!, name: "$step2_rows" };
    expect(() =>
        compileWorkflow(ontology, { ...definition, parameters: [...definition.parameters, savedField] })
    ).toThrow(/snapshot input/);
});

test("effects include control edges, receipt dependencies and declared errors in alternate arms", () => {
    const source = build({
        ontology,
        parameters: { order: s.string() },
        steps: ({ parameters, applyAction, caseWhen, fail, forEach, query }) => {
            const reservation = applyAction("reserve", parameters);
            caseWhen({ when: eq(reservation, "closed"), then: () => fail("Closed") });
            forEach(
                query.from({ p: "Package" }).select(({ p }) => ({ id: p.id })),
                (row) => applyAction("ship", { box: row.id, reservation }),
                { concurrency: 4 }
            );
        },
    });
    const schema = {
        ...ontology,
        actionTypes: ontology.actionTypes.map((action) =>
            action.name === "ship"
                ? { ...action, checks: [{ test: Expression.literal({ value: true }), code: "UnknownBox" }] }
                : action
        ),
    };
    const summary = programEffects(schema, source);
    expect(summary.steps).toMatchObject([
        { name: "$step0", kind: "applyAction", actionType: "reserve", dependencies: [] },
        { name: "$step1", kind: "if", dependencies: ["$step0"], after: "$step2", otherwise: "$step3" },
        { name: "$step2", kind: "fail", errorCode: "Closed" },
        { name: "$step3", kind: "snapshot" },
        {
            name: "$step4",
            kind: "applyActions",
            dependencies: ["$step0", "$step3"],
            actionType: "ship",
            concurrency: 4,
        },
    ]);
    expect(summary.errorCodes.sort()).toEqual(["Closed", "UnknownBox"]);
    const compiled = compileWorkflow(ontology, source);
    const { actions } = preparePrivateActions(ontology, compiled);
    const first = actions.get("reserve_0")!;
    const reject = first.onResult({ $step0: "closed" }).subscription!;
    expect(actions.get(reject.actionType)!.onResult(reject.parameters)).toEqual({ errorCode: "Closed" });
    expect(() =>
        preparePrivateActions(ontology, {
            ...compiled,
            actions: {
                ...compiled.actions,
                reserve_0: {
                    ...compiled.actions.reserve_0!,
                    onResult: recordExpression({ errorCode: inputPath("$step0") }),
                },
            },
        })
    ).toThrow(/static action error/);
});

test("concurrency is explicit and only a single action body can opt in", () => {
    const make = (concurrency: number, extra = false) =>
        build({
            ontology,
            parameters: {},
            steps: ({ query, forEach, applyAction, sleep }) => {
                const rows = query
                    .from({ p: "Package" })
                    .select(({ p }) => ({ id: p.id, reservation: p.reservation }));
                forEach(
                    rows,
                    (row) => {
                        applyAction("ship", { box: row.id, reservation: row.reservation });
                        if (extra) sleep(50);
                    },
                    { concurrency }
                );
            },
        });
    expect(() => make(2, true)).toThrow(/one applyAction/);
    for (const n of [0, 1.5, 129]) expect(() => make(n)).toThrow(/concurrency/);
    expect(programEffects(ontology, make(1, true)).steps.map((s) => s.kind)).toEqual([
        "snapshot",
        "applyAction",
        "waitFor",
    ]);
});

test("clock and query conditions lower to one wait instruction, including a deadline race", () => {
    const plan = build({
        ontology,
        parameters: { at: s.timestamp(), delay: s.integer() },
        steps: ({ parameters, sleep, waitFor, query, fail }) => {
            sleep(parameters.delay);
            waitFor({ afterMs: parameters.delay });
            waitFor({ at: parameters.at });
            const rows = query.from({ p: "Package" }).select(({ p }) => ({ id: p.id }));
            waitFor(rows, { until: parameters.at, onTimeout: () => fail("Late") });
        },
    });
    expect(plan.receivers.$step0!.request).toEqual(plan.receivers.$step1!.request);
    const graph = compileWorkflow(ontology, plan);
    const requests = Object.values(graph.actions).map((a) => a.request.kind);
    expect(requests).toEqual(["waitFor", "waitFor", "waitFor", "waitFor", "notify"]);
    expect(() => preparePrivateActions(ontology, graph)).not.toThrow();
    // Untrusted serialized plans must be checked without relying on builder types.
    const replaceFirst = (deadline: { at?: Expression; afterMs?: Expression }) =>
        preparePrivateActions(ontology, {
            ...graph,
            actions: {
                ...graph.actions,
                waitFor_0: { ...graph.actions.waitFor_0!, request: { kind: "waitFor", ...deadline } },
            },
        });
    expect(() => replaceFirst({})).toThrow(/condition/);
    expect(() => replaceFirst({ at: inputPath("at"), afterMs: inputPath("delay") })).toThrow(/either/);
});

test("list expressions, saved rows and aggregate results feed ordinary actions", () => {
    const plan = build({
        ontology,
        parameters: { alternative: s.string() },
        steps: ({ parameters, query, snapshot, forEach, applyAction }) => {
            const packages = query.from({ p: "Package" });
            const first = snapshot(packages.select(({ p }) => ({ id: p.id })).first());
            const total = snapshot(packages.aggregate(() => ({ items: count() })));
            const boxes = snapshot(packages.select(({ p }) => ({ id: p.id })));
            const labels = map({ row: boxes }, ({ row }) => row.id);
            forEach(labels, (box) => applyAction("ship", { box, reservation: parameters.alternative }));
            return { first, count: total.items };
        },
    });
    const compiled = compileWorkflow(ontology, plan);
    const { actions } = preparePrivateActions(ontology, compiled);
    const loop = actions.get("notify_3")!;
    const first = loop.onResult({ alternative: "r", $step2: [{ id: "a" }, { id: "b" }] }).subscription!;
    expect(first.parameters).toMatchObject({ $step3: "a", $step3_index: 0, $step3_rows: ["a", "b"] });
    const next = actions.get(first.actionType)!.onResult(first.parameters).subscription!;
    expect(next.parameters).toMatchObject({ $step3: "b", $step3_index: 1 });
    expect(programEffects(ontology, plan).steps[3]).toMatchObject({
        kind: "forEach",
        dependencies: ["$step0", "$step1", "$step2"],
    });
});

test("concurrent list iteration uses the same receipt and dependency checks as a query", () => {
    const plan = build({
        ontology,
        parameters: { orders: s.list(s.string()) },
        steps: ({ parameters, forEach, applyAction }) => {
            forEach(parameters.orders, (order) => applyAction("reserve", { order }), { concurrency: 4 });
        },
    });
    const [step] = analyzeDelivery(ontology, plan);
    const batch = step!.request;
    if (batch.kind !== "applyActions") throw new Error("Expected a batch.");
    expect(batch.parameters({ orders: ["a", "b"] })).toEqual({ items: [{ order: "a" }, { order: "b" }] });
    expect(() => preparePrivateActions(ontology, compileWorkflow(ontology, plan))).not.toThrow();
});
