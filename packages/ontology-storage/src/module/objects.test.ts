import { schema as s, implementation, projected } from "@party-stack/ontology-spec";
import { deleteObject } from "@party-stack/ontology-spec/program";
import { literal } from "@party-stack/ontology-spec/query";
import { expect, test } from "vite-plus/test";
import { planObjectAction } from "./objects.js";
import { buildModule } from "./index.js";

const fields = { id: s.string(), label: s.string() };
const define = (lifecycle?: { create?: string; update?: string; delete?: string }) =>
    s.ontology({
        id: "settings",
        objectTypes: { Setting: s.objectType({ primaryKey: "id", properties: fields, lifecycle }) },
        actionTypes: ({ objectReference, createObject }) => ({
            newSetting: s.actionType({
                parameters: fields,
                program: (args) => [createObject("Setting", args)],
            }),
            add: s.actionType({
                parameters: { ...fields },
                program: (args) => [createObject("Setting", args)],
            }),
            remove: s.actionType({
                parameters: { setting: objectReference("Setting") },
                program: ({ setting }) => [deleteObject(setting)],
            }),
            rename: s.actionType({ parameters: { target: objectReference("Setting"), label: s.string() } }),
        }),
    });
const target = { objectType: "Setting", key: "language" };
const properties = { id: target.key, label: "english" };

test("an explicit lifecycle disambiguates writes and forbids undeclared operations", () => {
    const ambiguous = buildModule(implementation({ ontology: define() })).manifest;
    expect(() => planObjectAction(ambiguous, target, "createObject", properties)).toThrow("compatible");
    const { manifest } = buildModule(
        implementation({ ontology: define({ create: "add", update: "rename" }) })
    );
    expect(planObjectAction(manifest, target, "createObject", properties)).toEqual({
        name: "add",
        parameters: properties,
    });
    expect(planObjectAction(manifest, target, "updateObject", { label: "spanish" })).toEqual({
        name: "rename",
        parameters: { target: target.key, label: "spanish" },
    });
    expect(() => planObjectAction(manifest, target, "updateObject", { unbound: true })).toThrow("compatible");
    expect(() => planObjectAction(manifest, target, "deleteObject")).toThrow("No delete");
    expect(() => define({ create: "absent" })).toThrow();
});
test("public lifecycle metadata names only exported actions", () => {
    const ir = define({ create: "add", delete: "remove" });
    const visible = projected(ir, { objectTypes: ["Setting"], actionTypes: ["remove"] });
    expect(visible.objectTypes[0]?.lifecycle).toEqual({ delete: "remove" });
    expect(projected(ir, { objectTypes: ["Setting"] }).objectTypes[0]?.lifecycle).toEqual({});
});

test("only optional direct fields without action defaults can be omitted from a creation", () => {
    const fields = { id: s.string(), label: s.optional(s.string()) };
    const contract = (withDefault: boolean) =>
        s.ontology({
            id: "options",
            objectTypes: { Setting: s.objectType({ primaryKey: "id", properties: fields }) },
            actionTypes: (scope) => ({
                create: s.actionType({
                    parameters: {
                        id: fields.id,
                        label: {
                            type: fields.label,
                            ...(withDefault ? { defaultValue: literal("applied") } : {}),
                        },
                    },
                    program: (args) => [scope.createObject("Setting", args)],
                }),
            }),
        });
    const plain = buildModule(implementation({ ontology: contract(false) })).manifest;
    const minimal = { id: target.key };
    expect(planObjectAction(plain, target, "createObject", minimal)).toEqual({
        name: "create",
        parameters: minimal,
    });
    expect(() => planObjectAction(plain, target, "createObject", {})).toThrow("compatible");
    expect(() =>
        planObjectAction(
            buildModule(implementation({ ontology: contract(true) })).manifest,
            target,
            "createObject",
            minimal
        )
    ).toThrow("compatible");
});
