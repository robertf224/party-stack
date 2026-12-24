import { expect, expectTypeOf, it } from "vitest";
import { board } from "./generate/parityFixture.js";
import {
    defineModule,
    exportedOntology,
    provide,
    replicated,
    requirements,
    schema as s,
    shared,
    type ContractParams,
} from "./index.js";

const home = s.ontology({
    id: "home",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
});
const contract = { ontology: board, params: { match: s.integer() } };
const game = defineModule({ ontology: home, key: ["tenant"], imports: { score: board, play: contract } });

it("retains outstanding imports through nested and partial provision", () => {
    const cache = replicated(contract);
    const partial = provide(game, { play: cache });
    expect(requirements(partial)).toEqual([["play", "upstream"], ["score"]]);
    const editor = defineModule({ ontology: s.ontology({ id: "editor" }) });
    const score = shared("leaderboard", defineModule({ ontology: board, references: [editor] }));
    expect(requirements(provide(partial, { score }))).toEqual([["play", "upstream"]]);
    expect(requirements(game)).toEqual([["play"], ["score"]]);
    expectTypeOf<ContractParams<typeof game.imports.play>>().toEqualTypeOf<{ readonly match: number }>();
    // @ts-expect-error Typo in a binding name.
    expect(() => provide(game, { scores: score })).toThrow(/Unknown import/);
    // @ts-expect-error A resolved requirement cannot be provided twice.
    expect(() => provide(partial, { play: score })).toThrow(/Already provided/);
    // @ts-expect-error Unknown context path.
    defineModule({ ontology: home, key: ["group"] });
    // @ts-expect-error Unknown member.
    defineModule({ ontology: board, exports: { objectTypes: { Task: ["secret"] } } });
    // @ts-expect-error A provider needs a pinned version.
    defineModule({ ontology: home, provider: { name: "gateway" } });
    // @ts-expect-error Only an owned implementation can manage local indexes.
    defineModule({ ontology: home, provider: { name: "gateway", version: "1" }, indexes: [] });
    // @ts-expect-error Unknown call.
    defineModule({ ontology: board, exports: { actionTypes: ["publish"] } });
});

it("exports a closed signature, including referenced value types without implicit object exports", () => {
    const api = exportedOntology(board, { objectTypes: { Task: ["id", "address"] } });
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
