import { expect, expectTypeOf, it } from "vitest";
import { board } from "./generate/parityFixture.js";
import {
    defineModule,
    exportedOntology,
    provide,
    projected,
    cachedProxy,
    requirements,
    egress,
    schema as s,
    share,
    type ContractIR,
} from "./index.js";

const home = s.ontology({
    id: "home",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
});
const contract = { ontology: board, version: "^1.0.0" };
const game = defineModule({ ontology: home, imports: { score: board, play: contract } });

it("retains outstanding imports through nested and partial provision", () => {
    const cache = cachedProxy(contract);
    const partial = provide(game, { play: cache });
    expect(requirements(partial)).toEqual([["play", "upstream"], ["score"]]);
    const scoreboard = defineModule({ ontology: board });
    // Both property-selected slots are implicit, even behind a private export.
    expect(requirements(provide(partial, { score: share("leaderboard", scoreboard) }))).toEqual([
        ["play", "upstream"],
        ["score", "directory"],
        ["score", "editor"],
    ]);
    const editor = defineModule({ ontology: s.ontology({ id: "editor" }) });
    const directory = egress("public");
    // @ts-expect-error A stored egress grants HTTP, never an ontology.
    expect(() => provide(scoreboard, { directory: editor })).toThrow(/binding kind/);
    // @ts-expect-error A declared ontology cannot be provided with an egress.
    expect(() => provide(game, { score: directory })).toThrow(/binding kind/);
    const score = share("leaderboard", provide(scoreboard, { editor, directory }));
    expect(requirements(provide(partial, { score }))).toEqual([["play", "upstream"]]);
    expect(requirements(game)).toEqual([["play"], ["score"]]);
    expectTypeOf<ContractIR<typeof game.imports.play>>().toEqualTypeOf<typeof board>();
    // @ts-expect-error Typo in a binding name.
    expect(() => provide(game, { scores: score })).toThrow(/Unknown import/);
    // @ts-expect-error A resolved requirement cannot be provided twice.
    expect(() => provide(partial, { play: score })).toThrow(/Already provided/);
    // @ts-expect-error Instance identity comes from the contract, never a second module key.
    defineModule({ ontology: home, key: ["group"] });
    // @ts-expect-error Unknown member.
    defineModule({ ontology: board, exports: { objectTypes: { Task: ["secret"] } } });
    // @ts-expect-error Physical providers belong to the host.
    defineModule({ ontology: home, provider: { name: "gateway" } });
    // @ts-expect-error Only an owned implementation can manage local indexes.
    defineModule({ ontology: home, external: true, indexes: [] });
    // @ts-expect-error Unknown call.
    defineModule({ ontology: board, exports: { actionTypes: ["publish"] } });
});

it("exports a closed signature, including referenced value types without implicit object exports", () => {
    const selection = { objectTypes: { Task: ["id", "address"] } } as const;
    // Narrowing the public API cannot change how the implementation is linked.
    expect(requirements(defineModule({ ontology: board, exports: selection }))).toEqual([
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
    expect(exportedOntology(board).actionTypes.every((t) => t.logic.length === 0)).toBe(true);
    expect(() => exportedOntology(board, { objectTypes: ["Task"] })).toThrow(/Private object reference/);
    expect(() => exportedOntology(board, { actionTypes: ["edit"] })).toThrow(/Private object reference/);
    expect(() => exportedOntology(board, { objectTypes: { Task: ["priority"] } })).toThrow(/primary key/);
    expect(() => exportedOntology(board, { linkTypes: ["Task.creator"] })).toThrow(/export/i);
    expect(() => exportedOntology(board, { objectTypes: ["Unknown"] })).toThrow(/Unknown/);
    expect(() => exportedOntology(board, { types: ["Address", "Address"] })).toThrow(/Duplicate/);
    const commands = exportedOntology(board, { actionTypes: ["add"], objectTypes: ["User"] });
    expect(commands.actionTypes[0]!.logic).toEqual([]);
    expect(board.actionTypes[0]!.logic.length).toBeGreaterThan(0);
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
    const example = defineModule({
        ontology,
        imports: { home },
        egress: { clock: ["time"] },
        functions: {
            clock: async (_, { env, ontology }) => {
                expectTypeOf<keyof typeof env>().toEqualTypeOf<"time" | "home">();
                const remote = await ontology.egress.open(env.time);
                return (await remote.fetch("/now")).text();
            },
            offline: (_, { env, ontology }) => {
                expectTypeOf<keyof typeof env>().toEqualTypeOf<"home">();
                // @ts-expect-error No outbound capabilities were declared for this implementation.
                void ontology.egress;
                return "offline";
            },
        },
    });
    expect(requirements(example)).toEqual([["home"], ["time"]]);
    // @ts-expect-error An unknown function cannot request outbound access.
    defineModule({ ontology, egress: { typo: ["time"] } });
});
