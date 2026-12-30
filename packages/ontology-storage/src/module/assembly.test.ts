import {
    implementation,
    egress,
    schema as s,
    provide,
    type EgressBinding,
    type ModuleInterface,
} from "@party-stack/ontology-spec";
import { expect, expectTypeOf, test } from "vite-plus/test";
import {
    module as mod,
    checkModuleInputs,
    build,
    buildModule,
    releaseInterface,
    decodeRelease,
    encodeRelease,
} from "./index.js";

const accounts = s.ontology({
    id: "directory",
    objectTypes: {
        Group: s.objectType({ primaryKey: "id", properties: { id: s.integer(), title: s.string() } }),
    },
});
const directory = implementation(accounts, { version: "1.2.3" });
const classification = s.reference({ Role: s.oneOf(["author", "viewer"]) }, "Role");
const user = s.struct({ group: s.objectReference("Group", "integer"), role: classification });
const definition = mod({
    imports: {
        directory: s.ontologyReference(accounts),
        model: s.egressReference(),
        enabled: s.boolean(),
        retries: s.integer(),
        administrator: user,
        label: s.optional(s.string()),
    },
    exports: {
        accounts,
        selected: user,
        preview: s.boolean(),
        chat: s.egressReference({ methods: ["POST"], pathPrefix: "/messages" }),
    },
    build({ directory, model, enabled, retries, administrator, label }) {
        expectTypeOf(administrator).toEqualTypeOf<{ group: number; role: "author" | "viewer" }>();
        expectTypeOf(label).toEqualTypeOf<string | undefined>();
        expectTypeOf(model).toEqualTypeOf<EgressBinding>();
        return { accounts: directory, selected: administrator, preview: enabled && retries > 0, chat: model };
    },
});
const inputs = {
    directory,
    model: egress("https://operator.example", { methods: ["GET", "POST"] }),
    enabled: false,
    retries: 0,
    administrator: { group: 0, role: "viewer" },
} as const;

test("a module's plain IR can drive an installer without a factory or its implementation", () => {
    const copy = JSON.parse(JSON.stringify(definition.ir)) as ModuleInterface;
    expect(copy).toEqual(definition.ir);
    expect(copy.imports.map((f) => f.type.kind)).toEqual([
        "ontologyReference",
        "egressReference",
        "boolean",
        "integer",
        "struct",
        "optional",
    ]);
    expect(copy.imports[0]).toMatchObject({
        name: "directory",
        type: { value: { ontology: "directory" } },
        contract: expect.any(String),
    });
    expect(copy.imports[1]).not.toHaveProperty("limits");
    expect(copy.exports?.find((f) => f.name === "chat")).toMatchObject({
        type: { kind: "egressReference", value: { egress: "chat" } },
        limits: { methods: ["POST"], pathPrefix: "/messages" },
    });
    expect(copy.exports?.map((f) => f.name)).toEqual(["accounts", "selected", "preview", "chat"]);
    expect(copy.objectKeys.Group?.kind).toBe("integer");
    expect(copy.types[0]?.name).toBe("Role");
    expect(JSON.stringify(copy)).not.toContain("operator");
    expect(JSON.stringify(copy)).not.toContain("objectTypes");
    const checked = checkModuleInputs(copy, inputs);
    expect(checked.directory).toBe(directory);
    expect(checked.enabled).toBe(false);
    expect(checked.retries).toBe(0);
    expect(checked.administrator).toEqual(inputs.administrator);
    expect(checked.administrator).not.toBe(inputs.administrator);
    const app = definition(inputs);
    expect(app.accounts).toBe(directory);
    expect(app.chat.methods).toEqual(["POST"]);
    expect(app.chat.pathPrefix).toBe("/messages");
    expect(app.selected).toEqual(inputs.administrator);
    expect(definition({ ...inputs, directory: buildModule(directory), label: "workspace" }).preview).toBe(
        false
    );
    if (false) {
        // @ts-expect-error The user chooses a known role.
        definition({ ...inputs, administrator: { group: 0, role: "other" } });
        // @ts-expect-error A stored handle cannot grant egress at installation.
        definition({ ...inputs, model: { egress: "operator" } });
        // @ts-expect-error The group key is numeric.
        definition({ ...inputs, administrator: { group: "a", role: "viewer" } });
    }
});
test("reject incompatible values, resources and forged installation descriptors", () => {
    const copy = JSON.parse(JSON.stringify(definition.ir)) as ModuleInterface;
    for (const patch of [
        { enabled: 0 },
        { retries: 0.4 },
        { administrator: { group: "0", role: "viewer" } },
        { administrator: { group: 0, role: "owner" } },
        { administrator: { ...inputs.administrator, unsafe: true } },
        { directory: implementation(s.ontology({ id: "directory" })) },
        { model: { egress: "foo" } },
        { undeclared: true },
        { retries: undefined },
    ]) {
        expect(() => checkModuleInputs(copy, { ...inputs, ...patch })).toThrow();
        expect(() => definition({ ...inputs, ...patch } as never)).toThrow();
    }
    expect(() => checkModuleInputs({ ...copy, imports: copy.imports.concat(copy.imports) }, inputs)).toThrow(
        /Duplicate/
    );
    expect(() =>
        mod({ imports: { hidden: s.struct({ http: s.egressReference() }) }, build: () => ({}) })
    ).toThrow(/own module field/);
    expect(() =>
        mod({
            imports: { a: s.objectReference("Group"), b: s.objectReference("Group", "integer") },
            build: () => ({}),
        })
    ).toThrow(/Conflicting/);
    expect(() => definition({ ...inputs, model: egress("https://restricted.example") })).toThrow(/grant/);
    expect(() => checkModuleInputs({ ...copy, types: copy.types.concat(copy.types) }, inputs)).toThrow(
        /Duplicate/
    );
    expect(() =>
        checkModuleInputs({ ...copy, objectKeys: { Group: s.integer().ir, Invalid: s.boolean().ir } }, inputs)
    ).toThrow();
    expect(() =>
        checkModuleInputs(
            {
                ...copy,
                imports: copy.imports.map((f) =>
                    f.name === "model" ? { ...f, type: s.egressReference("unrelated").ir } : f
                ),
            },
            inputs
        )
    ).toThrow(/egress/);
});
test("typed public exports are checked in both directions, including the untyped JavaScript boundary", () => {
    const fn = mod({
        exports: { directory: accounts },
        build: () => ({ directory: implementation(s.ontology({ id: "directory" })) }),
    });
    expect(() => fn()).toThrow(/Incompatible module output/);
    const wrong = mod({ exports: { answer: s.integer() }, build: () => ({ answer: 1.1 }) });
    expect(() => wrong()).toThrow(/output values/);
    if (false) {
        // @ts-expect-error Public return values obey their declaration.
        mod({ exports: { answer: s.integer() }, build: () => ({ answer: "x" }) });
        // @ts-expect-error An undeclared capability cannot leave the module.
        mod({ exports: { answer: s.integer() }, build: () => ({ answer: 1, extra: inputs.model }) });
    }
});

test("a registry can inspect and install a published implementation with no access to its build function", () => {
    const app = s.ontology({
        id: "team-tools",
        objectTypes: {
            Team: s.objectType({
                primaryKey: "id",
                properties: {
                    id: s.string(),
                    chat: s.ontologyReference("room"),
                    profile: s.egressReference("profile"),
                },
            }),
        },
        functions: { time: s.functionSignature({ parameters: {}, returnType: s.string() }) },
        actionTypes: { save: s.actionType({ parameters: {} }) },
    });
    const module = implementation(app, {
        imports: { directory: { ontology: accounts, range: "^1" } },
        functions: {
            time: {
                imports: { clock: egress("https://deployment-only.example") },
                run: { javascript: "time" },
            },
        },
        actionTypes: {
            save: {
                mode: "effect",
                imports: { remote: egress("https://another.example") },
                javascript: "save",
            },
        },
    });
    const { bindings, ...code } = module;
    const release = decodeRelease(encodeRelease(buildModule(code)));
    const shape = releaseInterface(release);
    expect(shape.imports.map(({ name, type }) => [name, type.kind])).toEqual([
        ["clock", "egressReference"],
        ["directory", "ontologyReference"],
        ["profile", "egressReference"],
        ["remote", "egressReference"],
        ["room", "ontologyReference"],
    ]);
    expect(shape.exports?.[0]).toMatchObject({ name: "ontology", type: s.ontologyReference(app).ir });
    expect(JSON.stringify(shape)).not.toMatch(/deployment-only|another|javascript/);
    expect(shape.imports[1]).toMatchObject({ range: "^1", contract: expect.any(String) });
    const providers = {
        ...bindings,
        directory,
        room: implementation(s.ontology({ id: "room" })),
        profile: egress("https://people.example"),
    };
    const plain = JSON.parse(JSON.stringify(shape)) as ModuleInterface;
    expect(checkModuleInputs(plain, providers).directory).toBe(directory);
    const incompatible = { ...providers, directory: implementation(accounts, { version: "2.0.0" }) };
    expect(() => checkModuleInputs(plain, incompatible)).toThrow(/version/);
    expect(() => build(provide(implementation({ release }), incompatible))).toThrow(/version/);
    expect(() => checkModuleInputs(plain, { ...providers, room: directory })).toThrow(/Incompatible/);
    expect(() => checkModuleInputs(plain, { ...providers, remote: directory })).toThrow(/egress/);
    expect(build(provide(implementation({ release }), providers)).nodes).toBeDefined();
});
test("snapshot values before validating them and preserve shared resources", () => {
    let i = 0;
    const input = {
        ...inputs,
        administrator: {
            group: 0,
            get role() {
                return ++i === 1 ? "author" : "admin";
            },
        },
    };
    const checked = checkModuleInputs(definition.ir, input);
    expect(checked.administrator).toEqual({ group: 0, role: "author" });
    expect(i).toBe(1);
    const share = mod({
        imports: { first: accounts, second: s.ontologyReference(accounts) },
        exports: { one: accounts, two: accounts },
        build: ({ first, second }) => ({ one: first, two: second }),
    });
    const pair = share({ first: directory, second: directory });
    expect(pair.one).toBe(pair.two);
});
