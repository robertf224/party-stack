import { it } from "@effect/vitest";
import { queryData, readObjects } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import {
    implementOntology,
    moduleReference,
    provide,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { instantiate } from "@party-stack/ontology-spec/program";
import { build, moduleSignature, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { authenticatedHost, session } from "./installation.fixture.js";

const notes = s.ontology({
    id: "notes",
    user: s.string(),
    objectTypes: { Note: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: (args) => [createObject("Note", args)],
        }),
    }),
});
const editor = moduleSignature({ exports: { store: notes } });
const workspace = s.ontology({
    id: "workspace",
    user: s.string(),
    objectTypes: {
        Document: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), notes: s.ontologyReference(notes) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        create: s.actionType({
            parameters: { provider: moduleReference(editor) },
            program: ({ provider }) => [
                createObject("Document", { id: "doc", notes: instantiate(provider).store }),
            ],
        }),
    }),
});
const app = moduleSignature({ exports: { workspace } });
const directory = s.ontology({
    id: "directory",
    user: s.string(),
    objectTypes: {
        Team: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), workspace: s.ontologyReference(workspace) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        register: s.actionType({
            parameters: { provider: moduleReference(app) },
            program: ({ provider }) => [
                createObject("Team", { id: "team", workspace: instantiate(provider).workspace }),
            ],
        }),
    }),
});
const root = (version: string) =>
    build(provide(implementOntology(directory, { version }), { workspace: app }));
const middle = decodeGraph(
    encodeGraph(build({ exports: { workspace: provide(implementOntology(workspace), { notes: editor }) } }))
);
const leaf = build({ exports: { store: implementOntology(notes) } });
const admin = session("admin");
const platform = Platform.layer(MemoryRuntime.layer, {
    executor: {
        inspect: () => Effect.succeed([]),
        invoke: () => Effect.die("no code to execute"),
        stream: () => Stream.die("no stream to execute"),
    },
});
const pin = ({ name, release, generation }: { name: string; release: string; generation: number }) => ({
    name,
    release,
    generation,
});

it.effect("each nested installation requires its own approval, fenced by every ancestor", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* authenticatedHost();
        yield* host.deploy("directory", root("1.0.0"), admin);
        const target = { ...admin, for: { deployment: "directory" } };
        const child = { ...admin, for: { deployment: "app" } };
        const installed = yield* host.deploy("app", middle, target);
        expect((yield* Effect.flip(host.plan("editor", leaf, target))).kind).toBe("InvalidConfiguration");
        expect(
            (yield* Effect.flip(host.plan("editor", leaf, { ...session("other"), for: child.for }))).kind
        ).toBe("Forbidden");
        const editorInstall = yield* host.deploy("editor", leaf, child);
        const view = yield* (yield* host.bind("directory", directory)).get({ user: "alice" });
        yield* view.backend.applyAction({
            id: "register",
            name: "register",
            parameters: { provider: pin(installed) },
        });
        const result = yield* queryData(view.backend, objectDocument(objectSubset("Team"), ["workspace"]));
        const team = yield* view.open(
            (result.rows as readonly { workspace: OntologyReference }[])[0]!.workspace
        );
        const create = (provider: typeof editorInstall) =>
            team.backend.applyAction({
                id: "create",
                name: "create",
                parameters: { provider: pin(provider) },
            });
        expect(yield* Effect.isFailure(create(installed))).toBe(true);
        yield* create(editorInstall);
        const docs = yield* queryData(team.backend, objectDocument(objectSubset("Document"), ["notes"]));
        const doc = yield* team.open((docs.rows as readonly { notes: OntologyReference }[])[0]!.notes);
        yield* doc.backend.applyAction({ id: "add", name: "add", parameters: { id: "hello" } });
        expect((yield* readObjects(doc.backend, objectSubset("Note"))).rows).toHaveLength(1);

        const pending = yield* host.plan("second", leaf, child);
        yield* host.deploy("directory", root("1.0.1"), admin);
        expect((yield* Effect.flip(host.deploy(pending, admin))).kind).toBe("ViewReplaced");
        expect((yield* Effect.flip(host.plan("second", leaf, child))).kind).toBe("ViewReplaced");
        expect(yield* Effect.isFailure(readObjects(doc.backend, objectSubset("Note")))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(platform))
);
