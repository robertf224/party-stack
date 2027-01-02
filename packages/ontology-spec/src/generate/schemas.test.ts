import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { formatGeneratedFile, projectFormatter } from "../cli/format.js";
import { stringChoices, patternCheck } from "../ir/choices.js";
import { TypeDef as Type, AttachmentContentConstraint, Expression } from "../ir/generated/builders.js";
import selfSchema from "../ir/schema.js";
import { generateOntology } from "./ontology.js";
import { generateEffectSchemas } from "./schemas.js";
import { generateTypes } from "./types.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const directories: string[] = [];
afterEach(async () => {
    await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const field = (name: string, type: TypeDef) => ({ name, displayName: name, type });
const empty: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
};

// Execute and typecheck the emitted files as a consumer would, including recursive annotations.
async function checkGenerated(ir: OntologyIR, script: string) {
    const root = fileURLToPath(new URL("../../temp", import.meta.url));
    await mkdir(root, { recursive: true });
    const cwd = await mkdtemp(join(root, "effect-codegen-"));
    directories.push(cwd);
    for (const [name, source] of Object.entries({
        "types.ts": generateTypes(ir),
        "definition.ts": generateOntology(ir, {
            declarations: { path: "./types.js", typeName: "GeneratedOntology" },
        }),
        "effect.ts": generateEffectSchemas(ir),
        "effect-types.ts": generateTypes(ir, {
            valuesImportPath: "@party-stack/ontology-spec/effect/values",
        }),
        "consumer.ts": script,
    }))
        await writeFile(
            join(cwd, name),
            await formatGeneratedFile(name, source, {
                formatter: await projectFormatter(import.meta.dirname),
            })
        );
    await writeFile(join(cwd, "ontology.json"), JSON.stringify(ir));
    try {
        await execute(
            process.execPath,
            [
                join(dirname(require.resolve("typescript/package.json")), "bin/tsc"),
                "--ignoreConfig",
                "--noEmit",
                "--strict",
                "--skipLibCheck",
                "--types",
                "node",
                "--target",
                "es2022",
                "--module",
                "nodenext",
                "consumer.ts",
            ],
            { cwd }
        );
        const vpx = join(dirname(require.resolve("vite-plus/package.json")), "bin/vpx");
        await execute(process.execPath, [vpx, "consumer.ts"], { cwd });
    } catch (error) {
        const output = error as Error & { stdout?: string; stderr?: string };
        throw new Error(`${output.message}\n${output.stdout ?? ""}\n${output.stderr ?? ""}`, {
            cause: error,
        });
    }
    return readFile(join(cwd, "effect.ts"), "utf8");
}

describe("Effect schema generation", () => {
    it("validates plain ontology objects and derives nested Temporal JSON codecs", async () => {
        const ir: OntologyIR = {
            ...empty,
            types: [
                {
                    name: "NestedOutcome",
                    type: Type.result({
                        okType: Type.result({ okType: Type.date({}), errType: Type.integer({}) }),
                        errType: Type.timestamp({}),
                    }),
                },
                {
                    name: "Node",
                    type: Type.struct({
                        fields: [
                            field("label", Type.string({})),
                            field("children", Type.list({ elementType: Type.reference({ name: "Node" }) })),
                        ],
                    }),
                },
                {
                    name: "Status",
                    type: Type.string({
                        ...stringChoices([{ value: "open" }, { value: 'closed"\\\n' }]),
                    }),
                },
            ],
            objectTypes: [
                {
                    name: "Entry",
                    displayName: "Entry",
                    pluralDisplayName: "Entries",
                    primaryKey: "id",
                    properties: [
                        field("id", Type.integer({})),
                        field("parent", Type.objectReference({ objectType: "Entry" })),
                        field("status", Type.reference({ name: "Status" })),
                        field("name", Type.string({ checks: [patternCheck("^[a-z]+$")] })),
                        field("createdAt", Type.timestamp({})),
                        field("dates", Type.map({ keyType: Type.string({}), valueType: Type.date({}) })),
                        field("tree", Type.reference({ name: "Node" })),
                        field(
                            "result",
                            Type.result({ okType: Type.timestamp({}), errType: Type.string({}) })
                        ),
                        field(
                            "photo",
                            Type.attachment({
                                constraint: {
                                    content: AttachmentContentConstraint.image({
                                        mediaTypes: ["image/png"],
                                    }),
                                },
                            })
                        ),
                        field("note", Type.optional({ type: Type.string({}) })),
                        field("editor", Type.ontologyReference({ ontology: "editor" })),
                        field("target", Type.ontologyReference()),
                        field("access", Type.egressReference("saved")),
                        field("position", Type.geopoint({})),
                        field("score", Type.float({})),
                        field("rating", Type.double({})),
                        field("active", Type.boolean({})),
                        field("metadata", Type.unknown({})),
                        field(
                            "secret",
                            Type.encrypted({
                                type: Type.result({ okType: Type.timestamp({}), errType: Type.string({}) }),
                            })
                        ),
                        field("__proto__", Type.optional({ type: Type.string({}) })),
                    ],
                },
            ],
            actionTypes: [
                {
                    name: "updateEntry",
                    displayName: "Update Entry",

                    returnType: Type.timestamp({}),
                    parameters: [
                        field("at", Type.optional({ type: Type.timestamp({}) })),
                        { ...field("id", Type.string({})), defaultValue: Expression.uuid({}) },
                    ],
                },
            ],
            functions: [
                {
                    name: "search",
                    displayName: "Search",
                    parameters: [field("at", Type.optional({ type: Type.timestamp({}) }))],
                    returnType: Type.list({ elementType: Type.reference({ name: "Entry" }) }),
                },
            ],
        };
        await checkGenerated(
            ir,
            `
            import assert from "node:assert/strict";
            import { Result, Schema } from "effect";
            import { Temporal } from "temporal-polyfill";
            import { readFileSync } from "node:fs";
            import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
            import * as s from "./effect.js";
            import type { Entry } from "./effect.js";
            const value: Entry = {
                id: 42, parent: 99, status: "open", name: "hello",
                editor: { ontology: "editor", id: "a" },
                target: { ontology: "directory", id: "b", source: { objectType: "Entry", primaryKey: 42, property: "target" } },
                access: { egress: "saved", grant: "approval-1", source: { objectType: "Entry", primaryKey: 42, property: "access" } },
                createdAt: Temporal.Instant.from("2026-10-19T12:00:00.123456789Z"),
                dates: { birthday: Temporal.PlainDate.from("2000-02-29") },
                tree: { label: "root", children: [{ label: "leaf", children: [] }] },
                result: Result.succeed(Temporal.Instant.from("2026-10-19T00:00Z")),
                photo: { id: "image", type: "image/png", source: { objectType: "Entry", primaryKey: 42, property: "photo" } },
                position: { lat: 10, lon: 20 }, score: 1.25, rating: 9, active: true, metadata: { custom: true }, secret: { ciphertext: "encrypted-value" },
            };
            const parsed: Entry = Schema.decodeUnknownSync(Schema.toType(s.EntrySchema))(value);
            const runtime = compileEffectSchemas(JSON.parse(readFileSync(new URL("./ontology.json", import.meta.url), "utf8")));
            const runtimeEntry = runtime.objectSchemas.Entry!;
            assert.deepEqual(Schema.encodeSync(runtimeEntry)(value), Schema.encodeSync(s.EntrySchema)(value));
            assert.deepEqual(Schema.decodeUnknownSync(runtimeEntry)(Schema.encodeSync(s.EntrySchema)(value)), parsed);
            assert.equal(Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(runtimeEntry)))(value), Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(s.EntrySchema)))(value));
            assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
            assert.deepEqual(parsed.secret, { ciphertext: "encrypted-value" });
            assert.equal(parsed.parent, 99);
            const portable = Schema.encodeSync(s.EntrySchema)(value);
            assert.equal(portable.result.kind, "ok");
            assert(Result.isSuccess(Schema.decodeUnknownSync(s.EntrySchema)(portable).result));
            const failed = { ...value, result: Result.fail("bad") };
            assert.deepEqual(Schema.encodeSync(s.EntrySchema)(failed).result, { kind: "err", value: "bad" });
            assert(Result.isFailure(Schema.decodeUnknownSync(s.EntrySchema)(Schema.encodeSync(s.EntrySchema)(failed)).result));
            const json = Schema.toCodecJson(s.EntrySchema);
            const text = Schema.encodeSync(Schema.fromJsonString(json))(value);
            assert.equal(JSON.parse(text).createdAt, "2026-10-19T12:00:00.123456789Z");
            assert.equal(JSON.parse(text).dates.birthday, "2000-02-29");
            assert.equal(JSON.parse(text).result.value, "2026-10-19T00:00:00Z");
            const decoded: Entry = Schema.decodeUnknownSync(Schema.fromJsonString(json))(text);
            assert(decoded.createdAt instanceof Temporal.Instant);
            assert(decoded.dates.birthday instanceof Temporal.PlainDate);
            assert.equal(decoded.createdAt.epochNanoseconds, value.createdAt.epochNanoseconds);
            assert.deepEqual(decoded.tree, value.tree);
            assert.deepEqual(decoded.access, value.access);
            for (const change of [
                { id: 2147483648 }, { id: 1.5 }, { id: 1n }, { parent: "wrong" },
                { status: "wrong" }, { name: "!" }, { photo: { id: "bad", type: "image/jpeg" } },
                { editor: value.target }, { target: { id: "b" } }, { target: { ontology: "directory" } },
                { target: { ontology: "", id: "b" } }, { target: { ontology: "directory", id: "" } },
                { target: { ontology: " directory ", id: "b" } }, { target: { ...value.target, source: {} } },
                { access: { ...value.access, grant: "" } }, { access: { ...value.access, egress: "other" } },
                { score: Infinity }, { active: "yes" }, { position: { lat: "wrong", lon: 1 } },
                { tree: { label: "root", children: [{ label: 7, children: [] }] } },
                { result: { kind: "other", value: "bad" } }, { createdAt: value.createdAt.toString() },
            ]) for (const schema of [s.EntrySchema, runtimeEntry]) assert.throws(() => Schema.decodeUnknownSync(Schema.toType(schema))({ ...value, ...change }));
            for (const bad of ["2026-02-30", "garbage"]) {
                assert.throws(() => Schema.decodeUnknownSync(json)({ ...JSON.parse(text), dates: { birthday: bad } }));
            }
            assert.throws(() => Schema.decodeUnknownSync(json)({ ...JSON.parse(text), createdAt: "2026-01-01T00:00" }));
            assert.deepEqual(Schema.decodeUnknownSync(s.UpdateEntryParametersSchema)({ at: null }), { at: null });
            assert.deepEqual(Schema.decodeUnknownSync(s.UpdateEntryParametersSchema)({}), {});
            assert.throws(() => Schema.decodeUnknownSync(s.UpdateEntryParametersSchema)({ id: null }));
            assert.deepEqual(Schema.decodeUnknownSync(s.SearchParametersSchema)({}), {});
            assert.throws(() => Schema.decodeUnknownSync(s.SearchParametersSchema)({ at: null }));
            assert.deepEqual(Schema.decodeUnknownSync(Schema.toType(s.SearchReturnSchema))([value]), [parsed]);
            assert.equal(s.objectSchemas.Entry, s.EntrySchema);
            assert.equal(s.actionParameterSchemas.updateEntry, s.UpdateEntryParametersSchema);
            assert.equal(s.actionReturnSchemas.updateEntry, s.UpdateEntryReturnSchema);
            assert.equal(Schema.encodeSync(Schema.toCodecJson(s.UpdateEntryReturnSchema))(value.createdAt), value.createdAt.toString());
            assert(Schema.decodeUnknownSync(Schema.toCodecJson(s.UpdateEntryReturnSchema))(value.createdAt.toString()) instanceof Temporal.Instant);
            assert.equal(s.functionParameterSchemas.search, s.SearchParametersSchema);
            assert.equal(s.functionReturnSchemas.search, s.SearchReturnSchema);
            assert.equal(s.namedSchemas.Node, s.NodeSchema);
            const nestedCodec = Schema.fromJsonString(Schema.toCodecJson(s.NestedOutcomeSchema));
            for (const nested of [Result.succeed(Result.succeed(Temporal.PlainDate.from("2000-02-29"))), Result.succeed(Result.fail(-1)), Result.fail(value.createdAt)]) {
                const decoded = Schema.decodeUnknownSync(nestedCodec)(Schema.encodeSync(nestedCodec)(nested));
                assert.deepEqual(decoded, nested);
            }
            assert.throws(() => Schema.decodeUnknownSync(Schema.toType(s.EntrySchema))({ ...value, ["__proto__"]: 4 }));
        `
        );
    }, 30000);

    it("handles the complete self-describing ontology and its mutually recursive types", async () => {
        const schemaPath = fileURLToPath(new URL("../../lib/ir/schema.js", import.meta.url));
        await checkGenerated(
            selfSchema,
            `
            import assert from "node:assert/strict";
            import { Schema } from "effect";
            import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
            import ir from ${JSON.stringify(schemaPath)};
            import { OntologyIRSchema } from "./effect.js";
            assert.deepEqual(Schema.decodeUnknownSync(OntologyIRSchema)(ir), ir);
            const codec = Schema.fromJsonString(Schema.toCodecJson(OntologyIRSchema));
            assert.deepEqual(Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(ir)), ir);
            const runtime = compileEffectSchemas(ir).namedSchemas.OntologyIR!;
            assert.deepEqual(Schema.decodeUnknownSync(runtime)(ir), ir);
            const runtimeJson = Schema.fromJsonString(Schema.toCodecJson(runtime));
            assert.deepEqual(Schema.decodeUnknownSync(runtimeJson)(Schema.encodeSync(runtimeJson)(ir)), ir);
        `
        );
    }, 30000);

    it("keeps object, value, action and function names separate in models and codecs", async () => {
        await checkGenerated(
            {
                ...empty,
                types: [
                    { name: "ScanParameters", type: Type.string() },
                    { name: "Record", type: Type.integer() },
                ],
                objectTypes: [
                    {
                        name: "ScanParameters",
                        displayName: "Scans",
                        pluralDisplayName: "Scans",
                        primaryKey: "id",
                        properties: [
                            field("id", Type.reference("Record")),
                            field("name", Type.reference("ScanParameters")),
                        ],
                    },
                    {
                        name: "scan-event",
                        displayName: "Scan",
                        pluralDisplayName: "Scans",
                        primaryKey: "id",
                        properties: [field("id", Type.string())],
                    },
                ],
                actionTypes: [
                    {
                        name: "scan",
                        displayName: "Scan",
                        parameters: [field("id", Type.string())],

                        returnType: Type.integer(),
                    },
                ],
                functions: [
                    {
                        name: "scan",
                        displayName: "Scan",
                        parameters: [field("id", Type.integer())],
                        returnType: Type.string(),
                    },
                ],
            },
            `
            import assert from "node:assert/strict";
            import * as Schema from "effect/Schema";
            import * as s from "./effect.js";
            import type {GeneratedOntology as O} from "./types.js";
            const object: O["objectTypes"]["ScanParameters"]["properties"] = {id:1, name:"test"};
            assert.deepEqual(Schema.decodeUnknownSync(s.objectSchemas.ScanParameters)(object), object);
            assert.equal(Schema.decodeUnknownSync(s.namedSchemas.ScanParameters)("test"),"test");
            const action: O["actionTypes"]["scan"]["parameters"] = {id:"test"};
            const fn: O["functions"]["scan"]["parameters"] = {id:1};
            assert.deepEqual(Schema.decodeUnknownSync(s.actionParameterSchemas.scan)(action),action);
            assert.deepEqual(Schema.decodeUnknownSync(s.functionParameterSchemas.scan)(fn),fn);
            assert.throws(() => Schema.decodeUnknownSync(s.functionParameterSchemas.scan)(action));
            assert.deepEqual(Schema.decodeUnknownSync(s.objectSchemas["scan-event"])({id:"ok"}),{id:"ok"});
        `
        );
    });
    it("rejects unresolved references, invalid names, bad regexes, and generated name collisions", () => {
        expect(() =>
            generateEffectSchemas({
                ...empty,
                types: [{ name: "Missing", type: Type.reference({ name: "Nope" }) }],
            })
        ).toThrow("Unknown ontology type");
        expect(() =>
            generateEffectSchemas({ ...empty, types: [{ name: "Bad;code", type: Type.string({}) }] })
        ).toThrow("invalid TypeScript type name");
        expect(() =>
            generateEffectSchemas({
                ...empty,
                types: [
                    {
                        name: "Bad",
                        type: Type.string({ checks: [patternCheck("[")] }),
                    },
                ],
            })
        ).toThrow(/regular expression/i);
        expect(() =>
            generateEffectSchemas({
                ...empty,
                types: [{ name: "Missing", type: Type.objectReference({ objectType: "Nope" }) }],
            })
        ).toThrow("Cannot resolve primary key");
        expect(() =>
            generateEffectSchemas({
                ...empty,
                types: [
                    { name: "Duplicate", type: Type.string({}) },
                    { name: "Duplicate", type: Type.integer({}) },
                ],
            })
        ).toThrow("Duplicate generated Effect schema");
    });
});

it("generates the author's complete model in both directions, including links and primary keys", async () => {
    const { board } = await import("./parityFixture.js");
    await checkGenerated(
        board,
        `
        import type { board } from "../../lib/generate/parityFixture.js";
        import pulled from "./definition.js";
        import { checkType } from "@party-stack/ontology-spec/effect";
        import type { GeneratedOntology as Pulled } from "./types.js";
        import { Schema } from "effect";
        import { namedSchemas } from "./effect.js";
        import assert from "node:assert/strict";
        type Authored = typeof board.Type;
        import type { ActionTransaction } from "@party-stack/ontology-spec";
        async function unprojected(tx: ActionTransaction<Authored>, generated: ActionTransaction<Pulled>) {
            const first: string = (await tx.get("Task", 1))!.status;
            const second: number = (await generated.query("Task", {}))[0].priority;
            // @ts-expect-error unprojected rows retain optional properties
            const thumbnail: object = (await generated.get("Task", 1))!.thumbnail;
        }
        type Id = Authored["objectTypes"]["User"]["properties"]["id"];
        const parse = Schema.decodeUnknownSync(namedSchemas.UserId);
        const user: Id = parse("user-12");
        assert.equal(user, "user-12");
        assert.throws(() => parse("bad"));
        // @ts-expect-error a raw string has not passed the named check
        const unverified: Id = "user-12";
        // @ts-expect-error an action object reference also retains its nominal identity
        const raw: Pulled["actionTypes"]["add"]["parameters"]["owner"] = "user-12";
        type Assert<T extends true> = T;
        type SameKeys<A, B> = [keyof A, keyof B] extends [keyof B, keyof A] ? true : false;
        type Check<A extends B, B> = A;
        assert.equal(pulled.id, "example.board");
        const checked: typeof board.Types.UserId = checkType(pulled, "UserId", "user-12");
        assert.equal(checked, user);
        // The aliases and the protocol model must agree even when generated from ID-stripped IR.
        type UserIdentity = import("@party-stack/ontology-spec/values").Nominal<string, "example.board", "UserId">;
        const original: UserIdentity = checked;
        // @ts-expect-error a matching short name in another contract is a different type
        const unrelated: import("@party-stack/ontology-spec/values").Nominal<string, "example.other", "UserId"> = checked;
        type ValuesToGenerated = Check<typeof board.Types, typeof pulled.Types>;
        type ValuesToAuthored = Check<typeof pulled.Types, typeof board.Types>;
        type ValueKeys = Assert<SameKeys<typeof pulled.Types, typeof board.Types>>;
        type ToGenerated = Check<Authored, Pulled>;
        type ToAuthored = Check<Pulled, Authored>;
        type Links = Assert<SameKeys<Authored["linkTypes"],Pulled["linkTypes"]>>;
        type Fields = Assert<SameKeys<Authored["objectTypes"]["Task"]["properties"],Pulled["objectTypes"]["Task"]["properties"]>>;
        type Params = Assert<SameKeys<Authored["actionTypes"]["edit"]["parameters"],Pulled["actionTypes"]["edit"]["parameters"]>>;
        type Key = Assert<Pulled["objectTypes"]["Unlinked"]["primaryKey"] extends "key" ? true : false>;
        // @ts-expect-error replacing the key must violate the generated contract
        type WrongKey = Check<{primaryKey:"id",properties:{key:number}}, Pulled["objectTypes"]["Unlinked"]>;
    `
    );
});

it("agrees on the minimum transaction projection across branches and extra action grants", async () => {
    const { issues } = await import("./parityFixture.js");
    await checkGenerated(
        issues,
        `
        import type { ActionTransaction } from "@party-stack/ontology-spec";
        import type { issues } from "../../lib/generate/parityFixture.js";
        import type { GeneratedOntology as Pulled } from "./types.js";
        type Authored = typeof issues.Type;
        type Check<A extends B, B> = A;
        type ToGenerated = Check<Authored, Pulled>;
        type ToAuthored = Check<Pulled, Authored>;
        async function projected(tx: ActionTransaction<Authored>, generated: ActionTransaction<Pulled>) {
            const row = await tx.get("Issue", 1);
            if (!row) return;
            const key: number = row.id;
            const title: string = row.title;
            const other: string = (await generated.query("Issue", {}))[0].title;
            // @ts-expect-error optional even when granted
            const note: string = row.note;
            // @ts-expect-error one branch hides this field
            const secret: string = row.secret;
            // @ts-expect-error an additional action grant exposes rows without the owner
            const owner: string = (await generated.get("Issue", 1))!.owner;
        }
        `
    );
});
