import { expect, expectTypeOf, it } from "vitest";
import { board } from "./generate/parityFixture.js";
import { createOntology } from "./program.js";
import { coalesce, exprIr } from "./query/typed.js";
import { hasDynamicReferences, referenceTargets } from "./utils/index.js";
import { egressAuthority } from "./index.js";
import {
    implementOntology,
    moduleSlots,
    Expression,
    adapter,
    packageExport,
    exportedOntology,
    provide,
    projected,
    cachedProxy,
    compose,
    alias,
    requirements,
    egress,
    schema as s,
    type ContractIR,
    type ModuleArguments,
    type ModuleEnvironment,
    type ModuleInputs,
    type ModuleProvider,
    type OntologyReferenceTargets,
} from "./index.js";

const home = s.ontology({
    id: "home",
    user: s.string(),
    context: { type: s.struct({ tenant: s.string() }) },
});
const contract = { ontology: board, range: "^1.0.0" };
const game = implementOntology(home, { imports: { score: board, play: contract } });

it("retains outstanding imports through nested and partial provision", () => {
    const cache = cachedProxy(contract);
    const partial = provide(game, { play: cache });
    expect(requirements(partial)).toEqual([["play", "upstream"], ["score"]]);
    const scoreboard = implementOntology(board);
    // Both property-selected slots are implicit, even behind a private export.
    expect(requirements(provide(partial, { score: scoreboard }))).toEqual([
        ["play", "upstream"],
        ["score", "directory"],
        ["score", "editor"],
    ]);
    const editor = implementOntology(s.ontology({ id: "editor" }));
    const directory = egressAuthority("https://public.example");
    // @ts-expect-error A stored egress grants HTTP, never an ontology.
    expect(() => provide(scoreboard, { directory: editor })).toThrow(/binding kind/);
    // @ts-expect-error A declared ontology cannot be provided with an egress.
    expect(() => provide(game, { score: directory })).toThrow(/binding kind/);
    const score = provide(scoreboard, { editor, directory });
    expect(requirements(provide(partial, { score }))).toEqual([["play", "upstream"]]);
    expect(requirements(game)).toEqual([["play"], ["score"]]);
    expectTypeOf<ContractIR<typeof game.imports.play>>().toEqualTypeOf<typeof board>();
    // @ts-expect-error Typo in a binding name.
    expect(() => provide(game, { scores: score })).toThrow(/Unknown import/);
    // @ts-expect-error A resolved requirement cannot be provided twice.
    expect(() => provide(partial, { play: score })).toThrow(/Already provided/);
    // @ts-expect-error Instance identity comes from the contract, never a second module key.
    implementOntology(home, { key: ["group"] });
    // @ts-expect-error Unknown member.
    implementOntology(board, { exports: { objectTypes: { Task: ["secret"] } } });
    // @ts-expect-error Physical providers belong to the host.
    implementOntology(home, { provider: { name: "gateway" } });
    // @ts-expect-error Only an owned implementation can manage local indexes.
    implementOntology(home, { external: true, indexes: [] });
    // @ts-expect-error Unknown call.
    implementOntology(board, { exports: { actionTypes: ["publish"] } });
});

it("links typed fields and dynamic allocations without granting access through declarations or data", () => {
    const editor = s.ontology({ id: "editor" });
    const directory = s.ontology({ id: "directory" });
    const app = s.ontology({
        types: { Target: s.ontologyReference() },
        objectTypes: ({ reference }) => ({
            Page: s.objectType({
                primaryKey: "id",
                properties: {
                    id: s.string(),
                    editor: s.optional(s.list(s.ontologyReference(editor))),
                    data: s.optional(reference("Target")),
                    metadata: s.unknown(),
                },
            }),
        }),
        actionTypes: ({ createObject }) => ({
            add: s.actionType({
                parameters: { previous: s.optional(s.ontologyReference()) },
                program: ({ previous }) => [
                    createObject("Page", {
                        id: "p",
                        data: coalesce(previous, createOntology(directory)),
                        metadata: { kind: "createOntology", value: { ontology: "literal" } },
                    }),
                ],
                prediction: () => [
                    createObject("Page", {
                        id: "p",
                        data: createOntology(s.ontology({ id: "prediction" })),
                        metadata: null,
                    }),
                ],
            }),
        }),
    });
    const imports = { editor, fixed: home };
    const root = implementOntology(app, { imports });
    expectTypeOf<OntologyReferenceTargets<typeof app>>().toEqualTypeOf<"editor">();
    expectTypeOf<keyof ModuleEnvironment<typeof imports, typeof app>>().toEqualTypeOf<"fixed">();
    expect(hasDynamicReferences(app)).toBe(true);
    expect(referenceTargets(app)).toEqual(new Set(["directory", "editor"]));
    expect(moduleSlots(root).targets).toEqual(new Set(["directory", "editor"]));
    expect(referenceTargets(exportedOntology(app))).toEqual(new Set(["editor"]));
    const partial = provide(root, { directory: implementOntology(directory) });
    expect(requirements(partial)).toEqual([["editor"], ["fixed"]]);
    // @ts-expect-error Dynamic allocations still take ontology providers.
    expect(() => provide(root, { directory: egress("https://public.example") })).toThrow(/binding kind/);
    // @ts-expect-error A slot cannot be provided twice.
    expect(() => provide(partial, { directory: implementOntology(directory) })).toThrow(/Already provided/);
    expect(() => provide(root, { literal: implementOntology(directory) })).toThrow(/Unknown import/);

    const other = s.ontology({
        actionTypes: { use: s.actionType({ parameters: { data: s.ontologyReference() } }) },
    });
    expect(hasDynamicReferences(other)).toBe(false);
    expect(referenceTargets(other)).toEqual(new Set());
    // @ts-expect-error A dynamic parameter alone does not declare a dependency.
    expect(() => provide(implementOntology(other), { directory: implementOntology(directory) })).toThrow(
        /Unknown import/
    );
});

it("exports a closed signature, including referenced value types without implicit object exports", () => {
    const selection = { objectTypes: { Task: ["id", "address"] } } as const;
    // Narrowing the public API cannot change how the implementation is linked.
    expect(requirements(implementOntology(board, { exports: selection }))).toEqual([
        ["directory"],
        ["editor"],
    ]);
    const api = exportedOntology(board, selection);
    expect(api.types.map((t) => t.name)).toEqual(["Address"]);
    expect(api.objectTypes.map((t) => t.name)).toEqual(["Task"]);
    expect(api.linkTypes).toEqual([]);
    expect(api.functions).toEqual([]);
    expect(api.actionTypes).toEqual([]);
    expect(exportedOntology(board).actionTypes.map((t) => t.name)).toEqual(
        board.actionTypes.map((t) => t.name)
    );
    expect(exportedOntology(board).actionTypes.every((t) => !t.program)).toBe(true);
    expect(() => exportedOntology(board, { objectTypes: ["Task"] })).toThrow(/Private object reference/);
    expect(() => exportedOntology(board, { actionTypes: ["edit"] })).toThrow(/Private object reference/);
    expect(() => exportedOntology(board, { objectTypes: { Task: ["priority"] } })).toThrow(/primary key/);
    expect(() => exportedOntology(board, { linkTypes: ["Task.creator"] })).toThrow(/export/i);
    expect(() => exportedOntology(board, { objectTypes: ["Unknown"] })).toThrow(/Unknown/);
    expect(() => exportedOntology(board, { types: ["Address", "Address"] })).toThrow(/Duplicate/);
    const commands = exportedOntology(board, { actionTypes: ["add"], objectTypes: ["User"] });
    expect(commands.actionTypes[0]!.program).toBeUndefined();
    expect(board.actionTypes[0]!.program!.edits.length).toBeGreaterThan(0);
});

it("types a closed app projection with the original values and key", () => {
    const tasks = projected(board, { objectTypes: { Task: ["id", "status"] } });
    expectTypeOf<keyof typeof tasks.Type.objectTypes>().toEqualTypeOf<"Task">();
    expectTypeOf<typeof tasks.Type.objectTypes.Task.properties>().toEqualTypeOf<{
        id: number;
        status: "open" | "done";
    }>();
    expectTypeOf<keyof typeof tasks.Type.actionTypes>().toBeNever();
    expect(tasks.objectTypes[0]!.properties.map((p) => p.name)).toEqual(["id", "status"]);
    const linked = projected(board, { objectTypes: ["Task", "User"], linkTypes: ["Task.creator"] });
    expectTypeOf<typeof linked.Type.linkTypes>().toEqualTypeOf<typeof board.Type.linkTypes>();
    const unlinked = projected(linked, { objectTypes: ["Task", "User"], linkTypes: [] });
    expectTypeOf<keyof typeof unlinked.Type.linkTypes>().toBeNever();
    expect(unlinked.linkTypes).toEqual([]);
    // @ts-expect-error This projection cannot widen itself.
    expect(() => projected(tasks, { objectTypes: { Task: ["id", "priority"] } })).toThrow(/Unknown/);
});

it("only a function's own fixed egress names enter its typed environment", () => {
    const signature = s.functionSignature({ parameters: {}, returnType: s.string() });
    const ontology = s.ontology({ id: "example", functions: { clock: signature, offline: signature } });
    const example = provide(
        implementOntology(ontology, {
            imports: { home },
            functions: {
                clock: {
                    imports: { time: s.egressReference() },
                    run: async (_, { env, egress }) => {
                        expectTypeOf<keyof typeof env>().toEqualTypeOf<"time" | "home">();
                        const remote = await egress.open(env.time);
                        return (await remote.fetch("/now")).text();
                    },
                },
                offline: (_, { env, egress }) => {
                    expectTypeOf<keyof typeof env>().toEqualTypeOf<"home">();
                    expectTypeOf(egress.open).toBeFunction();
                    return "offline";
                },
            },
        }),
        { time: egress("https://clock.example") }
    );
    expect(requirements(example)).toEqual([["home"]]);
    // @ts-expect-error A separate permissions map cannot grant access.
    expect(() => implementOntology(ontology, { egress: { typo: ["time"] } })).toThrow(/imports/);
});

it("infers the public surface of a disjoint composition without copying action implementations", () => {
    const project = { id: s.string(), name: s.string() };
    const projects = s.ontology({
        id: "projects",
        objectTypes: { Project: s.objectType({ primaryKey: "id", properties: project }) },
        actionTypes: ({ createObject }) => ({
            create: s.actionType({ parameters: project, program: (args) => [createObject("Project", args)] }),
        }),
    });
    const events = s.ontology({
        id: "events",
        objectTypes: { Event: s.objectType({ primaryKey: "id", properties: { id: s.integer() } }) },
    });
    const source = { ontology: projects, range: "1.0.0" };
    const app = compose({ id: "app", imports: { projects: source, events } });
    type O = typeof app.ontology.Type;
    expectTypeOf<keyof O["objectTypes"]>().toEqualTypeOf<"Event" | "Project">();
    expectTypeOf<O["objectTypes"]["Event"]["properties"]["id"]>().toEqualTypeOf<number>();
    expectTypeOf<O["actionTypes"]["create"]>().toEqualTypeOf<typeof projects.Type.actionTypes.create>();
    expect(app.ontology.actionTypes[0]!.program).toBeUndefined();
    expect(projects.actionTypes[0]!.program!.edits.length).toBe(1);
    expect(app.ontology).toEqual(compose({ id: "app", imports: { events, projects } }).ontology);
    expect(() => compose({ id: "bad", imports: { a: projects, b: projects } })).toThrow(/Ambiguous/);
    const tenant = s.ontology({ id: "tenant", context: { type: s.struct({ tenant: s.string() }) } });
    expect(compose({ id: "both", imports: { home, tenant } }).ontology.context).toEqual(home.context);
    expect(compose({ id: "both", imports: { home, events } }).ontology.context).toEqual(home.context);
    expect(compose({ id: "both", imports: { app: home, events } }).ontology.context).toEqual(home.context);
    const other = s.ontology({ id: "other", context: { type: s.struct({ tenant: s.integer() }) } });
    expect(() => compose({ id: "bad", imports: { home, other } })).toThrow(/context/);
    expect(() => compose({ id: "bad", imports: {} })).toThrow(/import/);
});

it("disambiguates imported names without changing the versioned provider contract", () => {
    const id = s.string();
    const source = s.ontology({
        id: "people",
        objectTypes: { User: s.objectType({ primaryKey: "id", properties: { id } }) },
        actionTypes: ({ objectReference }) => ({
            greet: s.actionType({ parameters: { target: objectReference("User") } }),
        }),
        functions: { hello: s.functionSignature({ parameters: {}, returnType: id }) },
    });
    const versioned = { ontology: source, range: "1.0.0" };
    const crm = alias(versioned, {
        objectTypes: { User: "Customer" },
        actionTypes: { greet: "greetBuyer" },
        functions: { hello: "welcome" },
    });
    const combined = compose({ id: "app", imports: { crm, employees: source } });
    type Model = typeof combined.ontology.Type;
    expectTypeOf<keyof Model["objectTypes"]>().toEqualTypeOf<"User" | "Customer">();
    expectTypeOf<keyof Model["actionTypes"]>().toEqualTypeOf<"greet" | "greetBuyer">();
    expectTypeOf<keyof Model["functions"]>().toEqualTypeOf<"hello" | "welcome">();
    expect(combined.imports.crm).toEqual(versioned);
    expect(
        combined.ontology.actionTypes.find((a) => a.name === "greetBuyer")?.parameters[0]?.type
    ).toMatchObject({ kind: "objectReference", value: { objectType: "Customer" } });
    expect(source.objectTypes[0]!.name).toBe("User");
    // @ts-expect-error An alias must name a real member of the imported contract.
    const missing = alias(source, { objectTypes: { Unknown: "Account" } });
    expect(() => compose({ id: "invalid", imports: { missing } })).toThrow(/Unknown/);
    expect(() =>
        compose({
            id: "invalid",
            imports: { app: alias(combined.ontology, { objectTypes: { User: "Customer" } }) },
        })
    ).toThrow(/Ambiguous/);
    expect(() =>
        compose({ id: "invalid", imports: { tasks: alias(board, { objectTypes: { Task: "Ticket" } }) } })
    ).toThrow(/handles/);
    const work = compose({
        id: "work",
        imports: { board: alias(board, { objectTypes: { User: "Agent" } }) },
    });
    expect(work.ontology.linkTypes[0]?.target.objectType).toBe("Agent");
    expect(
        work.ontology.objectTypes.find((o) => o.name === "Task")?.properties.find((p) => p.name === "owner")
            ?.type
    ).toMatchObject({ kind: "objectReference", value: { objectType: "Agent" } });
});

it("binds a dynamic adapter to each export independently", () => {
    const source = { javascript: "export default () => {}" };
    const options = { imports: { api: s.egressReference() } };
    const template = adapter({ imports: options.imports, run: source });
    expectTypeOf(template.parameters).toEqualTypeOf<Readonly<typeof options.imports>>();
    expect(packageExport("primary", template)).toEqual(
        adapter("primary", { imports: options.imports, run: source })
    );
    expect(packageExport("secondary", template)).toEqual(
        adapter("secondary", { imports: options.imports, run: source })
    );
    expect(template).not.toHaveProperty("ontology");
    expect(() => packageExport(" ", template)).toThrow(/ontology ID/);
    // @ts-expect-error Adapter options require a record of imports.
    expect(() => adapter(source, { egress: ["api"] })).toThrow(/imports/);
});

it("adapters distinguish fixed imports from typed inputs to a future instance", () => {
    const service = egress("https://contacts.example", { methods: ["GET"], pathPrefix: "/customers" });
    const remote = provide(adapter(home, { imports: { service: s.egressReference() }, run: "directory" }), {
        service,
    });
    expect(remote.bindings.service).toEqual(service);
    expect(requirements(remote)).toEqual([]);
    const template = adapter(home, { imports: { service: s.egressReference() }, run: "directory" });
    expect(template.bindings).toEqual({});
    expect(template.parameters).toEqual({ service: s.egressReference() });
    expect(remote).not.toHaveProperty("egress");
    expect(remote).not.toHaveProperty("parameters");
    // @ts-expect-error A binding must be declared on this adapter.
    expect(() => provide(template, { extra: service })).toThrow(/Unknown import/);
    const mixed = adapter(home, {
        imports: { catalog: s.string(), api: s.egressReference(), events: s.egressReference() },
        run: "directory",
    });
    const partial = provide(mixed, { api: service });
    expect(partial.parameters).toEqual({ catalog: s.string(), events: s.egressReference() });
    expect(provide(partial, { events: service }).parameters).toEqual({ catalog: s.string() });
    expect(provide(partial, { catalog: "people" }).parameters).toEqual({ events: s.egressReference() });
    if (false) {
        // @ts-expect-error A scalar input does not accept a network grant.
        provide(partial, { catalog: service });
    }
    // @ts-expect-error A list of names is not an import.
    expect(() => adapter(home, "directory", { egress: ["service"] })).toThrow(/imports/);
    // @ts-expect-error Supplying a second grant cannot replace the concrete import.
    expect(() => provide(remote, { service: egress("https://other.example") })).toThrow();
});

it("binds dynamic references to providers at assembly and handles at instance creation", () => {
    const imports = { data: s.ontologyReference() };
    expectTypeOf<ModuleArguments<typeof imports>["data"]>().toEqualTypeOf<ModuleProvider>();
    expectTypeOf<ModuleInputs<typeof imports>["data"]>().toEqualTypeOf<ModuleProvider>();
    const provider = adapter(home, { imports: imports, run: "remote" });
    const handle = { ontology: "directory", id: "1" };
    const data = { name: "data", value: Expression.literal({ value: handle }) };
    expect(createOntology(provider, { data: handle })[exprIr]).toEqual(
        Expression.createOntology({ ontology: "home", inputs: Expression.struct([data]) })
    );
    // @ts-expect-error A dynamic handle must identify its ontology.
    createOntology(provider, { data: { id: "1" } });
});

it("instance arguments follow the adapter through a cache and exclude fixed bindings", () => {
    const remote = provide(
        adapter(home, {
            imports: { api: s.egressReference(), server: s.string(), status: s.egressReference() },
            run: "remote",
        }),
        { status: egress("https://public.example") }
    );
    const data = provide(cachedProxy(home), { upstream: remote });
    const api = { egress: "account" } as const;
    const ref = createOntology(data, { api, server: "test" });
    expect(ref[exprIr]).toEqual(createOntology(remote, { api, server: "test" })[exprIr]);
    expect(ref[exprIr]).toMatchObject({
        kind: "createOntology",
        value: { ontology: "home", inputs: { kind: "struct" } },
    });
    const plain = createOntology(home);
    const fixed = createOntology(adapter(home, "fixed"));
    expectTypeOf(fixed).toEqualTypeOf(plain);
    expect(fixed[exprIr]).toEqual(plain[exprIr]);
    // @ts-expect-error A routing name alone does not describe an allocation.
    expect(() => createOntology("home")).toThrow(/schema or provider/);
    // @ts-expect-error The provider requires instance inputs even through a proxy.
    createOntology(data);
    // @ts-expect-error A bare definition does not describe the provider's imports.
    expect(() => createOntology(home, { api, server: "test" })).toThrow(/provider/);
    // @ts-expect-error A missing grant cannot be silently supplied by the platform.
    createOntology(remote, { server: "test" });
    // @ts-expect-error The configured upstream is part of the release.
    createOntology(data, { api, server: "test", status: api });
    // @ts-expect-error Plain data still uses the declared value type.
    createOntology(data, { api, server: 7 });
    // @ts-expect-error An arbitrary URL grants no access.
    createOntology(remote, { api: "https://public.example", server: "test" });
});

it("functions and actions receive only their declared runtime grants", () => {
    const calendar = s.ontology({
        id: "calendar",
        functions: { next: s.functionSignature({ parameters: {}, returnType: s.string() }) },
        actionTypes: { sync: s.actionType({ parameters: {} }) },
    });
    const supplied = egress("https://example.org");
    const handler = provide(
        implementOntology(calendar, {
            functions: {
                next: {
                    imports: { api: s.egressReference(), clock: s.egressReference() },
                    run: () => "soon",
                },
            },
            actionTypes: {
                sync: {
                    mode: "effect",
                    imports: { submit: s.egressReference() },
                    run: () => {},
                },
            },
        }),
        { clock: supplied }
    );
    const api = { egress: "source" } as const;
    const submit = { egress: "target" } as const;
    expect(handler.bindings).toEqual({ clock: supplied });
    expect(Object.keys(handler.parameters).sort()).toEqual(["api", "submit"]);
    expect(requirements(handler)).toEqual([]);
    expectTypeOf(createOntology(handler, { api, submit })).toEqualTypeOf(createOntology(calendar));
    // @ts-expect-error The action requires the submit grant.
    createOntology(handler, { api });
    // @ts-expect-error The function requires the api grant.
    createOntology(handler, { submit });
    // @ts-expect-error The clock is fixed at build time.
    createOntology(handler, { api, submit, clock: api });
    expect(() =>
        implementOntology(calendar, {
            // @ts-expect-error A declaration cannot install an outbound destination.
            functions: { next: { imports: { api: supplied }, run: () => "soon" } },
            actionTypes: { sync: { mode: "effect", imports: { api: s.egressReference() }, run: () => {} } },
        })
    ).toThrow(/provide/);
});
