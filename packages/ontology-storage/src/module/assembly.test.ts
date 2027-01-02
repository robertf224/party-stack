import {
    implementOntology,
    adapter,
    moduleReference,
    proxy,
    egress,
    egressAuthority,
    ingress,
    ingressAuthority,
    schema as s,
    provide,
    type EgressInput,
    type Expression,
    type ModuleSignature,
} from "@party-stack/ontology-spec";
import { createOntology, instantiate, lookup } from "@party-stack/ontology-spec/program";
import { literal } from "@party-stack/ontology-spec/query/ir";
import { moduleInput } from "@party-stack/ontology-spec/utils";
import { expect, expectTypeOf, test } from "vite-plus/test";
import {
    module as mod,
    moduleSignature,
    checkModuleInputs,
    build,
    buildModule,
    decodeGraph,
    encodeGraph,
    lockfile,
    instanceParameters,
    verifyGraph,
    releaseSignature,
    decodeRelease,
    encodeRelease,
} from "./index.js";

const accounts = s.ontology({
    id: "directory",
    objectTypes: {
        Group: s.objectType({ primaryKey: "id", properties: { id: s.integer(), title: s.string() } }),
    },
});
const directory = implementOntology(accounts, { version: "1.2.3" });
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
        chat: s.egressReference(),
    },
    build({ directory, model, enabled, retries, administrator, label }) {
        expectTypeOf(administrator).toEqualTypeOf<{ group: number; role: "author" | "viewer" }>();
        expectTypeOf(label).toEqualTypeOf<string | undefined>();
        expectTypeOf(model).toEqualTypeOf<EgressInput>();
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
    expect(typeof definition).toBe("object");
    expectTypeOf(definition).not.toBeFunction();
    const copy = JSON.parse(JSON.stringify(definition.signature)) as ModuleSignature;
    expect(copy).toEqual(definition.signature);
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
    const app = provide(definition, inputs);
    expect(app.accounts).toBe(directory);
    expect(app.chat).toEqual(inputs.model);
    expect(app.selected).toEqual(inputs.administrator);
    expect(
        provide(definition, { ...inputs, directory: buildModule(directory), label: "workspace" }).preview
    ).toBe(false);
    if (false) {
        // @ts-expect-error The user chooses a known role.
        provide(definition, { ...inputs, administrator: { group: 0, role: "other" } });
        // @ts-expect-error A stored handle cannot grant egress at installation.
        provide(definition, { ...inputs, model: { egress: "operator" } });
        // @ts-expect-error The group key is numeric.
        provide(definition, { ...inputs, administrator: { group: "a", role: "viewer" } });
    }
});
test("installation policies reference canonical IR without becoming ontology property types", () => {
    const library = mod({
        imports: { manage: { type: "Expression" }, use: { type: "Expression", optional: true } },
        build({ manage, use }) {
            expectTypeOf(manage).toEqualTypeOf<Expression>();
            expectTypeOf(use).toEqualTypeOf<Expression | undefined>();
            return { check: use ?? manage };
        },
    });
    const form = JSON.parse(JSON.stringify(library.signature)) as ModuleSignature;
    const names = form.types.map((type) => type.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("Expression");
    expect(names).toContain("Query");
    expect(names).not.toContain("IconName");
    expect(names).not.toContain("OntologyIR");
    const input = { manage: literal(true) };
    expect(checkModuleInputs(form, input)).toEqual(input);
    expect(provide(library, input).check).toEqual(literal(true));
    expect(() => checkModuleInputs(form, { ...input, use: false })).toThrow(/Invalid module input/);
    expect(() =>
        mod({
            imports: {
                unrelated: s.reference({ Expression: s.string() }, "Expression"),
                check: { type: "Expression" },
            },
            build: () => ({}),
        })
    ).toThrow(/Conflicting/);
    if (false) {
        // @ts-expect-error A source module must be supplied with its required imports.
        provide(library);
        // @ts-expect-error Installation options cannot be stored as properties.
        s.objectType({ primaryKey: "id", properties: { id: s.string(), check: library.imports.manage } });
    }
});
test("an ingress import cannot confer delegation or cross the network boundary", () => {
    const root = ingressAuthority("https://web.example/team", {
        methods: ["POST", "GET"],
        webSocket: true,
        countries: ["CA", "US"],
    });
    const editor = ingressAuthority(root, {
        pathPrefix: "/team/editor",
        methods: ["GET"],
        countries: ["US"],
    });
    const page = ingress(editor, { webSocket: false });
    const use = mod({
        imports: { site: s.ingressReference() },
        exports: { route: s.ingressReference() },
        build: ({ site }) => ({ route: site }),
    });
    const issuer = mod({
        imports: { site: s.ingressAuthorityReference() },
        build: ({ site }) => ({ route: ingress(site) }),
    });
    const ir = JSON.parse(JSON.stringify(use.signature));
    expect(ir.imports[0].type).toEqual({ kind: "ingressReference" });
    expect(checkModuleInputs(ir, { site: editor }).site).toEqual(ingress(editor));
    expect(provide(use, { site: editor }).route).not.toHaveProperty("delegation");
    expect(provide(issuer, { site: editor }).route.countries).toEqual(["US"]);
    for (const limits of [
        { pathPrefix: "/team/editorial" },
        { countries: ["US", "CA"] },
        { methods: ["POST"] },
    ] as const)
        expect(() => ingressAuthority(editor, limits)).toThrow(/parent authority/);
    // @ts-expect-error A published route can't issue another grant.
    expect(() => provide(issuer, { site: page })).toThrow(/authority/);
    // @ts-expect-error An inbound listener is not a destination.
    expect(() => egressAuthority(page)).toThrow();
    expect(() => checkModuleInputs(ir, { site: egress("https://web.example") })).toThrow(/ingress/);
    expect(() =>
        checkModuleInputs(issuer.signature, { site: egressAuthority("https://web.example") })
    ).toThrow(/ingress/);
    expect(() => ingressAuthority("https://web.example/team", { pathPrefix: "/teammate" })).toThrow();
    expect(() => ingressAuthority("http://web.example/team")).toThrow(/HTTPS/);
    expect(() => ingressAuthority("https://web.example", { countries: [] })).toThrow();
});

test("one public signature supports owned and external implementations with different installation inputs", () => {
    const connector = moduleSignature({ exports: { crm: accounts } });
    const local = mod(connector, () => ({ crm: directory }));
    const api = { api: s.egressReference() };
    const hosted = mod(connector, {
        imports: api,
        build: ({ api: destination }) => {
            expectTypeOf(destination).toEqualTypeOf<EgressInput>();
            const remote = adapter(accounts, {
                imports: api,
                run: { javascript: "export default () => {}" },
            });
            return { crm: provide(remote, { api: destination }) };
        },
    });
    expect(local.signature).toBe(connector.signature);
    expect(local.signature.imports).toEqual([]);
    expect(provide(local).crm).toBe(directory);
    expect(hosted.signature.exports).toEqual(connector.signature.exports);
    const form = JSON.parse(JSON.stringify(hosted.signature)) as ModuleSignature;
    expect(form.imports.map(({ name }) => name)).toEqual(["api"]);
    const config = { api: inputs.model };
    expect(checkModuleInputs(form, config)).toEqual(config);
    expect(() => checkModuleInputs(form, {})).toThrow(/Missing module input api/);
    // The application binds either implementation through the same public
    // slot. An unconfigured adapter cannot leak its own requirements to it.
    const app = mod({
        imports: { contacts: connector.exports.crm },
        build: ({ contacts }) => ({ contacts }),
    });
    expect(provide(app, { contacts: provide(local).crm }).contacts).toBe(directory);
    const remote = provide(hosted, config).crm;
    expect(provide(app, { contacts: remote }).contacts).toBe(remote);
    const graph = build(remote);
    expect(graph.nodes[graph.root]?.egress?.api).toEqual(inputs.model);
    const unconfigured = adapter(accounts, { imports: api, run: { javascript: "export default () => {}" } });
    expect(() => provide(app, { contacts: unconfigured })).toThrow(/Incompatible module inputs/);

    const incompatible = mod(connector, () => ({ crm: implementOntology(s.ontology({ id: "directory" })) }));
    expect(() => provide(incompatible)).toThrow(/Incompatible module output/);
    // @ts-expect-error Only moduleSignature declares a contract without an implementation.
    expect(() => mod({ exports: { crm: accounts } })).toThrow(/moduleSignature/);
    // @ts-expect-error The implementation cannot omit the required export.
    const missing = mod(connector, () => ({}));
    expect(() => provide(missing)).toThrow(/Missing module output crm/);
    // @ts-expect-error Extra resources aren't public.
    const extra = mod(connector, () => ({ crm: directory, hidden: inputs.model }));
    expect(() => provide(extra)).toThrow(/Unknown module output hidden/);
    // @ts-expect-error Only the hosted implementation requires an installation grant.
    expect(() => provide(hosted)).toThrow(/Missing module input api/);
    // @ts-expect-error The owned implementation takes no inputs.
    expect(() => provide(local, config)).toThrow(/Unknown module input api/);
});

test("an implementation can add installation requirements without overriding declared inputs", () => {
    const declaration = moduleSignature({
        imports: { enabled: s.boolean() },
        exports: { directory: accounts },
    });
    const library = mod(declaration, {
        imports: { retries: s.integer() },
        build({ enabled, retries }) {
            expectTypeOf(enabled).toEqualTypeOf<boolean>();
            expectTypeOf(retries).toEqualTypeOf<number>();
            expect({ enabled, retries }).toEqual({ enabled: true, retries: 3 });
            return { directory };
        },
    });
    expect(provide(library, { enabled: true, retries: 3 }).directory).toBe(directory);
    expect(() =>
        mod(declaration, {
            // @ts-expect-error An implementation cannot replace an existing import.
            imports: { enabled: s.string() },
            build: () => ({ directory }),
        })
    ).toThrow(/replace a declared import/);
});

test("runtime instance signatures cannot manufacture authority from a use handle", () => {
    expect(() =>
        // @ts-expect-error Only installation inputs can receive an issuer.
        moduleSignature({ imports: { api: s.egressAuthorityReference() }, exports: { directory: accounts } })
    ).toThrow(/installation/);
});

test("reject incompatible values, resources and forged installation descriptors", () => {
    const copy = JSON.parse(JSON.stringify(definition.signature)) as ModuleSignature;
    for (const patch of [
        { enabled: 0 },
        { retries: 0.4 },
        { administrator: { group: "0", role: "viewer" } },
        { administrator: { group: 0, role: "owner" } },
        { administrator: { ...inputs.administrator, unsafe: true } },
        { directory: implementOntology(s.ontology({ id: "directory" })) },
        { model: { egress: "foo" } },
        { undeclared: true },
        { retries: undefined },
    ]) {
        expect(() => checkModuleInputs(copy, { ...inputs, ...patch })).toThrow();
        expect(() => provide(definition, { ...inputs, ...patch } as never)).toThrow();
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
    const reduced = egress("https://restricted.example/messages");
    expect(provide(definition, { ...inputs, model: reduced }).chat).toEqual(reduced);
    expect(() =>
        checkModuleInputs(
            {
                ...copy,
                imports: copy.imports.map((f) =>
                    f.name === "model" ? { ...f, limits: { methods: ["POST"] } } : f
                ),
            },
            inputs
        )
    ).toThrow();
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
        build: () => ({ directory: implementOntology(s.ontology({ id: "directory" })) }),
    });
    expect(() => provide(fn)).toThrow(/Incompatible module output/);
    const wrong = mod({ exports: { answer: s.integer() }, build: () => ({ answer: 1.1 }) });
    expect(() => provide(wrong)).toThrow(/output values/);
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
                    chat: s.ontologyReference(s.ontology({ id: "room" })),
                    profile: s.egressReference("profile"),
                },
            }),
        },
        functions: { time: s.functionSignature({ parameters: {}, returnType: s.string() }) },
        actionTypes: { save: s.actionType({ parameters: {} }) },
    });
    const module = provide(
        implementOntology(app, {
            imports: { directory: { ontology: accounts, range: "^1" } },
            functions: {
                time: {
                    imports: { clock: s.egressReference() },
                    run: { javascript: "time" },
                },
            },
            actionTypes: {
                save: {
                    mode: "effect",
                    imports: { remote: s.egressReference() },
                    javascript: "save",
                },
            },
        }),
        { clock: egress("https://deployment-only.example"), remote: egress("https://another.example") }
    );
    const { bindings, ...code } = module;
    const release = decodeRelease(encodeRelease(buildModule(code)));
    const shape = releaseSignature(release);
    expect(shape.imports.map(({ name, type }) => [name, type.kind])).toEqual([
        ["clock", "egressReference"],
        ["directory", "ontologyReference"],
        ["profile", "egressAuthorityReference"],
        ["remote", "egressReference"],
        ["room", "ontologyReference"],
    ]);
    expect(shape.exports?.[0]).toMatchObject({ name: "ontology", type: s.ontologyReference(app).ir });
    expect(JSON.stringify(shape)).not.toMatch(/deployment-only|another|javascript/);
    expect(shape.imports[1]).toMatchObject({ range: "^1", contract: expect.any(String) });
    const providers = {
        ...bindings,
        directory,
        room: implementOntology(s.ontology({ id: "room" })),
        profile: egressAuthority("https://people.example"),
    };
    const plain = JSON.parse(JSON.stringify(shape)) as ModuleSignature;
    expect(checkModuleInputs(plain, providers).directory).toBe(directory);
    expect(() =>
        checkModuleInputs(plain, { ...providers, profile: egress("https://people.example") })
    ).toThrow(/authority/);
    const incompatible = { ...providers, directory: implementOntology(accounts, { version: "2.0.0" }) };
    expect(() => checkModuleInputs(plain, incompatible)).toThrow(/version/);
    expect(() => build(provide(implementOntology({ release }), incompatible))).toThrow(/version/);
    expect(() => checkModuleInputs(plain, { ...providers, room: directory })).toThrow(/Incompatible/);
    expect(() => checkModuleInputs(plain, { ...providers, remote: directory })).toThrow(/egress/);
    expect(build(provide(implementOntology({ release }), providers)).nodes).toBeDefined();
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
    const checked = checkModuleInputs(definition.signature, input);
    expect(checked.administrator).toEqual({ group: 0, role: "author" });
    expect(i).toBe(1);
    const share = mod({
        imports: { first: accounts, second: s.ontologyReference(accounts) },
        exports: { one: accounts, two: accounts },
        build: ({ first, second }) => ({ one: first, two: second }),
    });
    const pair = provide(share, { first: directory, second: directory });
    expect(pair.one).toBe(pair.two);
});

test("module imports can be filled by a package or deferred until an action chooses a reviewed release", () => {
    const args = { api: s.egressReference(), deployment: s.string() };
    const source = moduleSignature({ imports: args, exports: { ontology: accounts } });
    // @ts-expect-error A signature is not an implementation you can deploy.
    expect(() => build(source)).toThrow(/requires a provider/);
    const selection = moduleReference(source);
    // A selection is plain data. Its interface belongs to the importing module.
    expectTypeOf(selection.Input).toEqualTypeOf<{
        readonly name: string;
        readonly release: string;
        readonly generation: number;
    }>();
    const catalog = mod({
        imports: { directory: source },
        build({ directory }) {
            const app = s.ontology({
                id: "app",
                objectTypes: {
                    Connector: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), source: selection },
                    }),
                    Target: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), data: s.ontologyReference(accounts) },
                    }),
                },
                actionTypes: ({ createObject, objectReference }) => ({
                    add: s.actionType({
                        parameters: {
                            connector: objectReference("Connector"),
                            api: s.egressReference("url"),
                            id: s.string(),
                        },
                        program: ({ connector, api, id }) => {
                            const chosen = lookup(connector).source;
                            const data =
                                "signature" in directory
                                    ? instantiate(chosen, { api, deployment: id }).ontology
                                    : createOntology(directory, { api, deployment: id });
                            expectTypeOf(data).toEqualTypeOf(createOntology(accounts));
                            // @ts-expect-error The chosen module needs a deployment input of its own.
                            instantiate(chosen, { api });
                            // @ts-expect-error Extra grants do not match the module's interface.
                            instantiate(chosen, { api, deployment: id, other: api });
                            // @ts-expect-error A module can only receive capabilities, never a raw URL in their place.
                            instantiate(chosen, { api: "https://example.org", deployment: id });
                            return [createObject("Target", { id, data })];
                        },
                    }),
                }),
            });
            return { app: provide(implementOntology(app), { directory }) };
        },
    });
    expect(catalog.signature.imports[0]?.module).toEqual(source.signature);
    const graph = decodeGraph(encodeGraph(build(provide(catalog, { directory: source }).app)));
    expect(Object.keys(graph.nodes)).toEqual([graph.root]);
    expect(graph.nodes[graph.root]?.imports.directory?.module).toEqual(source.signature);
    expect(lockfile(graph).packages[graph.root]?.modules?.directory).toEqual({
        output: "ontology",
        signature: source.signature,
    });
    const code = { javascript: "export default () => {}" };
    const packaged = adapter(accounts, { imports: args, run: code });
    const fixed = build(provide(catalog, { directory: packaged }).app);
    expect(Object.keys(fixed.nodes)).toHaveLength(2);
    expect(fixed.nodes[fixed.root]?.imports.directory).not.toHaveProperty("module");
    expect(() => provide(catalog, { directory: adapter(accounts, code) })).toThrow(/inputs/);
    expect(() =>
        provide(catalog, {
            directory: adapter(accounts, { imports: { ...args, api: s.string() }, run: code }),
        })
    ).toThrow(/inputs/);
    // @ts-expect-error The signature describes the inputs. It cannot select a release on its own.
    expect(() => createOntology(source, { api: { egress: "url" }, deployment: "org" })).toThrow(/Select/);
});

test("late module imports must be reached through an authorized reference and cannot change the reviewed signature", () => {
    const provider = moduleSignature({ exports: { ontology: accounts } });
    const service = implementOntology(s.ontology({ id: "fixed" }), { imports: { directory: accounts } });
    expect(() => build(provide(service, { directory: provider }))).toThrow(/below a reference/);

    const app = implementOntology(
        s.ontology({
            id: "contacts",
            objectTypes: {
                Account: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), people: s.ontologyReference(accounts) },
                }),
            },
        })
    );
    const narrow = moduleSignature({
        imports: { api: s.egressReference() },
        exports: { ontology: accounts },
    });
    const extended = moduleSignature({
        imports: { api: s.egressReference(), edition: s.string() },
        exports: { ontology: accounts },
    });
    const release = (upstream: typeof narrow) =>
        provide(app, { directory: provide(proxy(accounts), { upstream }) });
    const reviewed = build(release(narrow));
    expect(() => build(release(extended), { lock: lockfile(reviewed) })).toThrow(/lock/i);
    const mismatched = moduleSignature({ exports: { ontology: s.ontology({ id: "directory" }) } });
    expect(() =>
        build(provide(app, { directory: { ...provider, signature: mismatched.signature } }))
    ).toThrow(/Incompatible/);
});

test("one signature supplies typed named outputs and retains their identities when wired under local IDs", () => {
    const imports = { api: s.egressReference() };
    const order = s.ontology({ id: "orders" });
    const customer = s.ontology({ id: "customers" });
    const crm = moduleSignature({ imports, exports: { orders: order, customers: customer } });
    const reordered = moduleSignature({ imports, exports: { customers: customer, orders: order } });
    expect(crm.signature).toEqual(reordered.signature);
    expectTypeOf(crm.exports.customers.output).toEqualTypeOf<"customers">();
    expectTypeOf(crm.exports.orders.target.id).toEqualTypeOf<"orders">();
    const app = s.ontology({
        id: "office",
        objectTypes: {
            Tenant: s.objectType({
                primaryKey: "id",
                properties: {
                    id: s.string(),
                    customers: s.ontologyReference(customer),
                    orders: s.ontologyReference(order),
                },
            }),
        },
        actionTypes: ({ createObject }) => ({
            install: s.actionType({
                parameters: {
                    id: s.string(),
                    provider: s.moduleReference(crm),
                    api: s.egressReference("api"),
                },
                program: ({ id, provider, api }) => {
                    const refs = instantiate(provider, { api });
                    expectTypeOf(refs.customers).toEqualTypeOf(createOntology(customer));
                    expectTypeOf(refs.orders).toEqualTypeOf(createOntology(order));
                    expectTypeOf<keyof typeof refs>().toEqualTypeOf<"customers" | "orders">();
                    return [createObject("Tenant", { id, ...refs })];
                },
            }),
        }),
    });
    const consumer = implementOntology(app);
    const graph = build(provide(consumer, { ...crm.exports }));
    expect(build(provide(consumer, reordered.exports), { lock: lockfile(graph) })).toEqual(graph);
    const root = graph.nodes[graph.root]!;
    const parameters = instanceParameters(graph, root);
    for (const id of ["orders", "customers"]) {
        const edge = root.imports[id]!;
        expect(edge).toMatchObject({ module: crm.signature, output: id });
        expect(parameters.get(id)?.modules).toEqual(new Map([[moduleInput(id), edge.target]]));
    }
    // @ts-expect-error A multi-export package does not pick an arbitrary default output.
    expect(() => build(provide(consumer, { customers: crm, orders: crm.exports.orders }))).toThrow(
        /Select a named module export/
    );
    const renamed = moduleSignature({ imports, exports: { history: order, people: customer } });
    const library = mod({
        imports: { purchases: renamed.exports.history, contacts: renamed.exports.people },
        build: ({ purchases, contacts }) => ({
            app: provide(consumer, { customers: contacts, orders: purchases }),
        }),
    });
    const assembled = provide(library, {
        purchases: renamed.exports.history,
        contacts: renamed.exports.people,
    });
    const linked = decodeGraph(encodeGraph(build(assembled.app)));
    expect(linked.nodes[linked.root]?.imports.customers?.output).toBe("people");
    expect(linked.nodes[linked.root]?.imports.orders?.output).toBe("history");
    expect(() =>
        provide(library, { purchases: crm.exports.orders, contacts: renamed.exports.people })
    ).toThrow(/Incompatible/);
    expect(() => build(assembled.app, { lock: lockfile(graph) })).toThrow(/lockfile/);
    const { output: selected, ...edge } = root.imports.customers!;
    expect(selected).toBe("customers");
    const alter = (output?: string) =>
        verifyGraph({
            ...graph,
            nodes: {
                [graph.root]: {
                    ...root,
                    imports: { ...root.imports, customers: { ...edge, ...(output && { output }) } },
                },
            },
        });
    expect(() => alter("orders")).toThrow(/Incompatible module export/);
    expect(() => alter("unknown")).toThrow(/Incompatible module export/);
    expect(() => alter()).toThrow(/select a named export/);
    expect(() => moduleSignature({ exports: {} })).toThrow(/at least one/);
    // @ts-expect-error A string is neither a contract nor a dynamic reference.
    expect(() => moduleSignature({ exports: { orders: "orders" } })).toThrow(/ontology export/);
    expect(() => moduleSignature({ exports: { left: order, orders: s.ontologyReference() } })).toThrow(
        /distinct/
    );
});
