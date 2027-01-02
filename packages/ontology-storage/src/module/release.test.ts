import {
    recordExpression,
    type Invocation,
    type PrivateModule,
    type PrivateSource,
    inputPath,
    Expression,
    implementOntology as makeImplementation,
    schema as s,
} from "@party-stack/ontology-spec";
import { continueDelivery } from "@party-stack/ontology-spec/program";
import { literal, length } from "@party-stack/ontology-spec/query";
import { literal as value } from "@party-stack/ontology-spec/query/ir";
import { expect, test } from "vite-plus/test";
import { contentAndPins } from "../testing/notes.js";
import { schemaRevision } from "./identity.js";
import { buildModule, verifyRelease, encodeRelease, decodeRelease } from "./index.js";

test("a shallow freeze or changing getter never pins a schema identity", () => {
    const mutable = structuredClone(ir);
    Object.freeze(mutable);
    const before = schemaRevision(mutable);
    mutable.functions[0]!.name = "newName";
    expect(schemaRevision(mutable)).not.toBe(before);
    let current = ir.functions;
    const dynamic = Object.freeze({
        ...ir,
        get functions() {
            return current;
        },
    });
    const initial = schemaRevision(dynamic);
    current = Object.freeze([...ir.functions].slice(1)) as typeof current;
    expect(schemaRevision(dynamic)).not.toBe(initial);
});

const testAction = (activity: PrivateModule, request: Invocation): PrivateSource => ({
    activity,
    receipt: "runId",
    handlers: {
        parameters: [],
        start: recordExpression({
            subscription: recordExpression({ actionType: value("send"), parameters: recordExpression({}) }),
        }),
        actions: {
            send: { parameters: [], request, onResult: recordExpression({}) },
        },
    },
});
const ir = s.ontology({
    objectTypes: {
        Task: s.objectType({ properties: { id: s.string(), label: s.string() }, primaryKey: "id" }),
    },
    functions: {
        upper: s.functionSignature({ parameters: { text: s.string() }, returnType: s.string() }),
        lower: s.functionSignature({ parameters: { text: s.string() }, returnType: s.string() }),
        search: s.functionSignature({ parameters: { q: s.string() }, returnType: s.list(s.string()) }),
    },
});
const source = "export const upper=({text})=>text.toUpperCase(), lower=({text})=>text.toLowerCase();";
const module = makeImplementation(ir, {
    functions: {
        upper: { javascript: source },
        lower: { javascript: source },
        search: { external: "search", version: "v3" },
    },
});
const first = buildModule(module);
const bindings = first.manifest.implementation.functions;
const digest = bindings.upper!.artifact!;
test("deduplicates artifacts, pins imports and gives each export an independent version", () => {
    expect(buildModule(module)).toEqual(first);
    expect(decodeRelease(encodeRelease(first), first.id)).toEqual(first);
    expect(first.id).toMatch(/^[a-f0-9]{64}$/u);
    expect(Object.keys(first.artifacts)).toEqual([digest]);
    expect(JSON.stringify(first.manifest)).not.toContain(source);
    expect(bindings.lower!.version).not.toBe(bindings.upper!.version);
    expect(bindings.search).toEqual({ external: "search", version: "v3" });
    expect(Object.isFrozen(first.manifest.ontology.functions[0])).toBe(true);
    const next = buildModule({
        ...module,
        functions: { ...module.functions, lower: { javascript: "export const lower=()=> 'ok';" } },
    });
    expect(next.id).not.toBe(first.id);
    expect(next.manifest.revision).toBe(first.manifest.revision);
    expect(next.manifest.implementation.functions.upper).toEqual(bindings.upper);
    expect(next.manifest.implementation.functions.lower!.version).not.toEqual(bindings.lower!.version);
    const indexed = buildModule({
        ...module,
        indexes: [
            { name: "byLabel", kind: "ordered", objectType: "Task", expressions: [inputPath("label")] },
        ],
    });
    expect(indexed.id).not.toBe(first.id);
    expect(indexed.manifest.revision).toBe(first.manifest.revision);
    expect(indexed.manifest.implementation).toEqual(first.manifest.implementation);
});
test("only the exact verified immutable release reuses an integrity check", () => {
    const input = { ...first, artifacts: { ...first.artifacts } };
    const pinned = verifyRelease(input);
    expect(verifyRelease(pinned, pinned.id)).toBe(pinned);
    expect(() => verifyRelease(pinned, "elsewhere")).toThrow("Unexpected release");
    input.artifacts[digest] = "edited";
    expect(() => verifyRelease(input)).toThrow("digest");
    expect(() => verifyRelease({ ...pinned, artifacts: input.artifacts })).toThrow("digest");
    expect(verifyRelease(pinned).artifacts[digest]).toBe(source);
});

test("the bundle validates the full history, descriptors and reference closure", () => {
    const manifest = first.manifest;
    const replace = (upper: unknown) => ({
        ...first,
        manifest: {
            ...manifest,
            implementation: {
                ...manifest.implementation,
                functions: { ...bindings, upper },
            },
        },
    });
    expect(() => verifyRelease(first, "different")).toThrow("Unexpected release");
    expect(() => verifyRelease({ ...first, id: "wrong" })).toThrow("Release digest");
    expect(() => verifyRelease({ ...first, artifacts: {} })).toThrow("Missing artifact");
    expect(() => verifyRelease({ ...first, artifacts: { [digest]: "throw 'tampered'" } })).toThrow(
        "Artifact digest"
    );
    expect(() => verifyRelease({ ...first, artifacts: { ...first.artifacts, extra: source } })).toThrow(
        "Unexpected artifact"
    );
    expect(() => verifyRelease(replace({ ...bindings.upper, version: "nope" }))).toThrow("Function version");
    expect(() => verifyRelease(replace({ ...bindings.upper, external: "bad" }))).toThrow(/upper/);
    expect(() => verifyRelease({ ...first, unexpected: "surprise" })).toThrow(/unexpected/i);
    expect(() => buildModule({ ontology: ir })).toThrow("Missing function");
    expect(() =>
        buildModule({ ...module, functions: { ...module.functions, bad: { javascript: "x" } } })
    ).toThrow("Unknown function");
    expect(() =>
        buildModule({ ...module, functions: { ...module.functions, upper: { javascript: "\ud800" } } })
    ).toThrow("UTF-8");
    const release = buildModule(contentAndPins);
    expect(decodeRelease(encodeRelease(release))).toEqual(release);
    const edge = contentAndPins.migrations[0]!;
    expect(() =>
        verifyRelease({
            ...release,
            manifest: { ...release.manifest, migrations: [{ ...edge, objects: { Note: false } }] },
        })
    ).toThrow("preserved");
});
test("function signature changes follow referenced types but unrelated schema edits leave the code pin alone", () => {
    const make = (value: string, label: string) => {
        const shade = s.oneOf([value]);
        return buildModule({
            ontology: s.ontology({
                displayName: label,
                types: { Shade: shade },
                functions: ({ reference }) => ({
                    color: s.functionSignature({
                        parameters: {},
                        returnType: reference("Shade"),
                    }),
                }),
            }),
            functions: { color: { javascript: "export const color=()=> 'red';" } },
        });
    };
    const one = make("red", "Colors"),
        two = make("blue", "Colors"),
        three = make("red", "Palettes");
    expect(two.manifest.implementation).not.toEqual(one.manifest.implementation);
    expect(three.manifest.implementation).toEqual(one.manifest.implementation);
    expect(three.id).not.toBe(one.id);
});

test("a referenced key is part of the function's signature", () => {
    const version = (integer: boolean) =>
        buildModule({
            ontology: s.ontology({
                objectTypes: {
                    Task: s.objectType({
                        properties: { id: integer ? s.integer() : s.string() },
                        primaryKey: "id",
                    }),
                },
                functions: {
                    lookup: s.functionSignature({
                        parameters: {
                            id: integer ? s.objectReference("Task", "integer") : s.objectReference("Task"),
                        },
                        returnType: s.string(),
                    }),
                },
            }),
            functions: { lookup: { javascript: "export const lookup=({id})=> String(id);" } },
        }).manifest.implementation.functions.lookup!.version;
    expect(version(false)).not.toBe(version(true));
});

test("changing mutable literal values cannot invalidate an authored module or its release", () => {
    const date = new Date(100);
    const names = new Set(["A"]);
    const labels = new Map([["first", names]]);
    const draft = makeImplementation(
        s.ontology({
            actionTypes: {
                set: s.actionType({
                    parameters: {
                        value: {
                            type: s.unknown(),
                            defaultValue: literal({ date, names, labels }),
                        },
                    },
                }),
            },
        })
    );
    const release = buildModule(draft);
    const expected = encodeRelease(release);
    date.setTime(200);
    names.clear();
    labels.clear();
    for (const { ontology } of [draft, release.manifest]) {
        const expr = ontology.actionTypes[0]!.parameters[0]!.defaultValue!;
        if (expr.kind !== "literal") throw new Error("Expected a literal default.");
        const value = expr.value.value as {
            date: Date;
            names: Set<string>;
            labels: Map<string, Set<string>>;
        };
        value.date.setTime(500);
        value.labels.get("first")!.clear();
        value.labels.clear();
        value.names.clear();
    }
    expect(encodeRelease(release)).toBe(expected);
    expect(encodeRelease(buildModule(draft))).toBe(expected);
    expect(encodeRelease(decodeRelease(expected))).toBe(expected);
});

test("index expressions use typed object fields and survive release serialization", () => {
    const ontology = s.ontology({
        objectTypes: {
            Task: s.objectType({
                primaryKey: "id",
                properties: { id: s.integer(), tags: s.list(s.string()), rank: s.integer() },
            }),
        },
    });
    const module = makeImplementation(ontology, {
        indexes: ({ ordered, membership }) => ({
            byRank: ordered("Task", (task) => [task.rank, length(task.tags)]),
            byTag: membership("Task", (task) => task.tags),
        }),
    });
    const release = buildModule(module);
    const roundTrip = decodeRelease(encodeRelease(release), release.id);
    expect(roundTrip.manifest.indexes).toEqual([
        {
            name: "byRank",
            objectType: "Task",
            kind: "ordered",
            expressions: [inputPath("rank"), Expression.length(inputPath("tags"))],
        },
        { name: "byTag", objectType: "Task", kind: "membership", expression: inputPath("tags") },
    ]);
    const invalid = (expression: Expression) =>
        buildModule({
            ontology,
            indexes: [{ kind: "ordered", name: "bad", objectType: "Task", expressions: [expression] }],
        });
    expect(() => invalid(Expression.now())).toThrow("Unsupported index expression");
    expect(() => invalid(Expression.length(inputPath("rank")))).toThrow();
    expect(() => invalid(inputPath("missing"))).toThrow();
    function invalidIndexes() {
        makeImplementation(ontology, {
            indexes: ({ ordered, membership }) => ({
                // @ts-expect-error no such property
                typo: ordered("Task", (task) => [task.typo]),
                // @ts-expect-error membership requires a list
                scalar: membership("Task", (task) => task.rank),
                // @ts-expect-error no such object
                other: ordered("Other", (t) => [t.id]),
            }),
        });
    }
    void invalidIndexes;
});

test("only a private receiver with matching item types can subscribe to function output", () => {
    const input = s.ontology({
        id: "prompt",
        objectTypes: {},
        actionTypes: () => ({
            ask: s.actionType({ parameters: {}, returnType: s.struct({ runId: s.string() }) }),
        }),
        functions: { text: s.functionSignature({ parameters: {}, returnType: s.stream(s.string()) }) },
    });
    const fields = { id: s.string(), items: s.list(s.integer()) };
    const target = s.ontology({
        id: "private",
        objectTypes: { Output: s.objectType({ primaryKey: "id", properties: fields }) },
        actionTypes: ({ createObject }) => ({
            append: s.actionType({
                parameters: fields,
                program: (packet) => [createObject("Output", packet)],
            }),
        }),
    });
    for (const activity of [
        { name: "missing" },
        {
            name: "mismatch",
            state: makeImplementation(target),
            receive: { batch: "append" },
        },
    ]) {
        expect(() =>
            buildModule(
                makeImplementation(input, {
                    functions: { text: { external: "text", version: "1" } },
                    actionTypes: {
                        ask: testAction(activity, {
                            kind: "call",
                            function: "text",
                            parameters: recordExpression({}),
                        }),
                    },
                })
            )
        ).toThrow(/private batch/);
    }
});

test("a Wasm dependency is pinned with its handler and cannot change after verification", () => {
    const empty = "AGFzbQEAAAA=";
    const library = { source, wasm: [empty] };
    const pack = (wasm: string[]) =>
        buildModule({
            ...module,
            functions: {
                ...module.functions,
                upper: { javascript: { source, wasm } },
                lower: { javascript: library },
            },
        });
    const release = pack([empty]);
    expect(release.manifest.revision).toBe(first.manifest.revision);
    expect(release.id).not.toBe(first.id);
    expect(Object.keys(release.artifacts)).toHaveLength(1);
    const key = release.manifest.implementation.functions.upper!.artifact!;
    const copy = decodeRelease(encodeRelease(release), release.id);
    expect(copy.artifacts[key]).toEqual(library);
    expect(Object.isFrozen((copy.artifacts[key] as typeof library).wasm)).toBe(true);
    const replace = (value: unknown) => verifyRelease({ ...copy, artifacts: { [key]: value } });
    // A second valid module with one empty custom section.
    expect(() => replace({ source, wasm: ["AGFzbQEAAAAAAQA="] })).toThrow(/digest/);
    expect(() => replace(source)).toThrow(/digest/);
    expect(() => replace({ ...library, extra: "x" })).toThrow();
    for (const invalid of [[], ["not-wasm"], [empty, empty], ["AAAA"], [empty + "\n"]])
        expect(() => pack(invalid)).toThrow(/WebAssembly/);
});

test("a private action cannot impersonate the caller or leak a receipt through metadata", () => {
    const source = s.ontology({
        id: "events",
        objectTypes: {},
        actionTypes: () => ({
            submit: s.actionType({ parameters: {}, returnType: s.struct({ runId: s.string() }) }),
        }),
    });
    function release(metadata: Record<string, unknown>, declaration?: string, dynamic = false) {
        const submit = testAction(
            {
                name: "events",
                metadata: declaration
                    ? [{ name: declaration, displayName: declaration, type: s.string().ir }]
                    : [],
            },
            { kind: "notify" }
        );
        const send = {
            ...submit.handlers.actions.send!,
            metadata,
            ...(dynamic && { onResult: recordExpression({ metadata: inputPath("caller") }) }),
        };
        return buildModule(
            makeImplementation(source, {
                actionTypes: {
                    submit: {
                        ...submit,
                        handlers: { ...submit.handlers, actions: { send } },
                    },
                },
            })
        );
    }
    expect(() => release({ label: "started" }, "label")).not.toThrow();
    expect(() => release({ requestedBy: "alice" }, "requestedBy")).toThrow(/reserved/i);
    expect(() => release({ failure: "Forbidden" })).toThrow(/undeclared/i);
    expect(() => release({ label: 0 }, "label")).toThrow();
    expect(() => release({}, undefined, true)).toThrow(/static delivery metadata/i);
});

test("a continuation and lifecycle actions stay private in the packaged contract", () => {
    const input = s.ontology({
        id: "posts",
        objectTypes: {},
        actionTypes: () => ({
            submit: s.actionType({ parameters: {}, returnType: s.struct({ runId: s.string() }) }),
        }),
    });
    const event = { id: s.string(), delivery: s.optional(s.string()) };
    const fields = { id: s.string(), next: s.optional(s.subscription()) };
    const state = makeImplementation(
        s.ontology({
            id: "activity",
            objectTypes: { Receipt: s.objectType({ primaryKey: "id", properties: fields }) },
            actionTypes: ({ createObject }) => ({
                skip: s.actionType({
                    parameters: event,
                    program: ({ id }) => [createObject("Receipt", { id })],
                }),
                save: s.actionType({
                    parameters: event,
                    program: ({ id, delivery }) => [
                        createObject("Receipt", { id, next: continueDelivery(delivery) }),
                    ],
                }),
            }),
        })
    );
    const make = (exports: PrivateModule["exports"], changed?: string) => {
        const submit = testAction(
            { state, name: "posts", exports, receive: { accepted: "save", changed } },
            { kind: "sleep", milliseconds: value(100) }
        );
        return buildModule(makeImplementation(input, { actionTypes: { submit } }));
    };
    expect(() => make({ objectTypes: { Receipt: ["id"] } })).toThrow(/both lifecycle/i);
    expect(() => make({ objectTypes: { Receipt: ["id"] } }, "skip")).toThrow(/both lifecycle/i);
    expect(() => make({ objectTypes: ["Receipt"] }, "save")).toThrow(/continuation must be private/i);
    expect(() => make({ actionTypes: ["save"] }, "save")).toThrow(/receivers must be private/i);
});
