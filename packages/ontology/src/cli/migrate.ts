import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { OntologyIRSchema } from "@party-stack/ontology-spec/effect";
import { generateOntology, generateTypes, formatGeneratedFile } from "@party-stack/ontology-spec/generate";
import { decodeRelease, revisionOf, suggestMigration } from "@party-stack/ontology-storage/module";
import { Predicate, Schema } from "effect";
import { loadDefault, ONTOLOGY_IMPORT_PATH } from "./pull.js";
import type { Expression, RecordExpression } from "@party-stack/ontology-spec";

const quote = (v: string) => JSON.stringify(v);

function draft(sourceRevision: string, proposal: ReturnType<typeof suggestMigration>) {
    let casts = false;
    const render = (expr: Expression, path: string): string => {
        switch (expr.kind) {
            case "inputReference":
                return "row[" + quote(expr.value.name) + "]";
            case "cast":
                casts = true;
                return "cast(" + render(expr.value.expression, path) + ", " + quote(expr.value.target) + ")";
            case "literal":
                if (expr.value.value === undefined) return "review(" + quote("Supply " + path) + ")";
        }
        throw new TypeError("Unexpected migration suggestion for " + path);
    };
    const section = (kind: string, mappings: Record<string, RecordExpression | false>) => {
        if (Object.keys(mappings).length === 0) return "";
        const properties = Object.entries(mappings).map(([name, mapping]) => {
            const key = "[" + quote(name) + "]: ";
            if (!mapping) return key + "false";
            const fields = mapping.value.fields.map(
                ({ name: field, value }) => "[" + quote(field) + "]: " + render(value, name + "." + field)
            );
            const parameter = mapping.value.fields.some(({ value }) => value.kind !== "literal") ? "row" : "";
            return key + "(" + parameter + ") => ({" + fields.join(",\n") + "})";
        });
        return kind + ": {\n" + properties.join(",\n") + "\n},";
    };
    const objects = section("objects", proposal.objects);
    const actions = section("actions", proposal.actions);
    return [
        "// Edit the projections here. Keep the two schema snapshots with this migration.",
        'import { generateMigration } from "@party-stack/ontology/module";',
        ...(casts ? ['import { cast } from "@party-stack/ontology/query";'] : []),
        'import before from "./before.js";',
        'import after from "./after.js";',
        "",
        ...(proposal.review.length || proposal.missing.length
            ? [
                  "// Resolve each review call, then remove this helper.",
                  "function review(issue: string): never { throw new Error(issue); }",
                  ...proposal.review.map((reason) => "review(" + quote(reason) + ");"),
                  "",
              ]
            : []),
        "export default generateMigration(",
        "  { revision: " + quote(sourceRevision) + ", ontology: before },",
        "  after, {",
        objects,
        actions,
        "});",
    ].join("\n");
}

export async function writeMigration(options: { from: string; to: string; outDir: string }) {
    const { manifest } = decodeRelease(readFileSync(options.from, "utf8"));
    const loaded = await loadDefault(options.to);
    const after = Schema.decodeUnknownSync(OntologyIRSchema, { onExcessProperty: "error" })(
        Predicate.isObject(loaded) && Object.hasOwn(loaded, "ontology") ? loaded.ontology : loaded
    );
    if (revisionOf(after).revision === revisionOf(manifest.ontology).revision)
        throw new Error("The ontology definition is unchanged. This release needs no migration.");
    const proposal = suggestMigration(manifest, after);
    const directory = resolve(options.outDir);
    const files: [string, string][] = [["index.ts", draft(manifest.revision, proposal)]];
    for (const [name, type, ir] of [
        ["before", "BeforeOntology", manifest.ontology],
        ["after", "AfterOntology", after],
    ] as const) {
        files.push(
            [
                name + ".ts",
                generateOntology(ir, {
                    includeIds: true,
                    ontologyImportPath: ONTOLOGY_IMPORT_PATH,
                    declarations: { path: "./" + name + "-types.js", typeName: type },
                }),
            ],
            [
                name + "-types.ts",
                generateTypes(ir, {
                    outputTypeName: type,
                    valuesImportPath: ONTOLOGY_IMPORT_PATH + "/values",
                }),
            ]
        );
    }
    const formatted = await Promise.all(
        files.map(async ([name, text]) => {
            const file = resolve(directory, name);
            return [file, await formatGeneratedFile(file, text, { editable: name === "index.ts" })] as const;
        })
    );
    mkdirSync(dirname(directory), { recursive: true });
    // Exclusive directory creation keeps hand-edited drafts intact, even on concurrent runs.
    mkdirSync(directory);
    for (const [file, text] of formatted) writeFileSync(file, text, { flag: "wx" });
    return { path: resolve(directory, "index.ts"), review: proposal.review.length + proposal.missing.length };
}
