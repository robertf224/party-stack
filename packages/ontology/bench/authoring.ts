/// <reference types="node" />
/** node bench/authoring.ts [objectCount=500] [fields=25], after building the SDK. */
import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateOntology, generateTypes } from "@party-stack/ontology-spec/generate";
import type { OntologyIR } from "@party-stack/ontology-spec";

const [count = 500, width = 25] = process.argv.slice(2).map(Number);
ok(Number.isSafeInteger(count) && count > 0 && Number.isSafeInteger(width) && width > 0);
const root = fileURLToPath(new URL("../", import.meta.url));
const temp = mkdtempSync(join(root, ".bench-authoring-"));
const write = (path: string, contents: string) => writeFileSync(join(temp, path), contents);
const measure = <A>(operation: string, run: () => A) => {
    const start = performance.now();
    const output = run();
    console.log(operation, Math.round(performance.now() - start) + "ms");
    return output;
};
try {
    console.log(count, "object types,", width, "properties each");
    const names = Array.from({ length: count }, (_, n) => "Item" + n);
    const fields = Array.from({ length: width }, (_, n) =>
        n === 0 ? "id:s.string()" : "f" + n + ":s." + (n % 2 ? "integer()" : "optional(s.string())")
    ).join(",");
    write(
        "schema.ts",
        [
            'import { schema as s } from "@party-stack/ontology";',
            "export default s.ontology({objectTypes:{",
            ...names.map((name) => name + ":s.objectType({properties:{" + fields + '},primaryKey:"id"}),'),
            "}});",
        ].join("\n")
    );
    const load = async (file: string) =>
        ((await import(pathToFileURL(join(temp, file)).href)) as { default: OntologyIR }).default;
    const ir = await load("schema.ts");
    write(
        "ir.ts",
        measure("emit IR", () =>
            generateOntology(ir, { ontologyImportPath: "@party-stack/ontology", includeIds: true })
        )
    );
    write(
        "types.ts",
        measure("emit types", () =>
            generateTypes(ir, {
                outputTypeName: "Inventory",
                valuesImportPath: "@party-stack/ontology/values",
            })
        )
    );
    deepStrictEqual(await load("ir.ts"), ir);
    const check = (file: string) =>
        execFileSync(
            process.execPath,
            [
                join(root, "node_modules/typescript/bin/tsc"),
                "--ignoreConfig",
                "--noEmit",
                "--strict",
                "--skipLibCheck",
                "--module",
                "nodenext",
                "--target",
                "es2023",
                "--extendedDiagnostics",
                file,
            ],
            { cwd: temp, encoding: "utf8" }
        );
    for (const mode of ["authored", "generated"]) {
        write(
            "sample.ts",
            [
                mode === "authored"
                    ? 'import ir from "./schema.js"; type O = typeof ir.Type;'
                    : 'import ir from "./ir.js"; import type { Inventory as O } from "./types.js";',
                'import { queryBuilder } from "@party-stack/ontology/query";',
                'import type { OntologyReplica } from "@party-stack/ontology";',
                "declare const replica: OntologyReplica<O>;",
                "const q = queryBuilder<O>();",
                "void ir;",
                ...names.map(
                    (name, n) =>
                        "const r" +
                        n +
                        ': Promise<{id:string}[]> = replica.query(q.from({it:"' +
                        name +
                        '"}).select(({it})=>({id:it.id})));'
                ),
                "// @ts-expect-error the schema has no such property",
                'q.from({it:"Item0"}).select(({it})=>({unknown:it.missing}));',
            ].join("\n")
        );
        const diagnostics = measure("type-check " + mode, () => check("sample.ts"));
        console.log(
            diagnostics
                .split("\n")
                .filter((s) => /^(Types|Instantiations|Memory used|Check time|Total time):/u.test(s))
                .join("\n")
        );
    }
} finally {
    rmSync(temp, { recursive: true, force: true });
}
