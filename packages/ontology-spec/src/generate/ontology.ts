import { Temporal } from "temporal-polyfill";
import { CodeBlockWriter, type WriterFunction } from "ts-morph";
import { withoutDefinitionIds } from "../ir/ids.js";
import { checkTypeName, renderPropertyName } from "./utils/modelNames.js";
import type { OntologyIR } from "../ir/generated/types.js";

export interface GenerateOntologyOpts {
    ontologyImportPath?: string;
    /** Only retain stable IDs for a source whose identifiers may be published. */
    includeIds?: boolean;
    /** The separately emitted aggregate gives clients typed rows and keys
     * without inferring anything from the literal IR. */
    declarations?: { readonly path: string; readonly typeName: string };
}

function withWriter(fn: WriterFunction): string {
    const writer = new CodeBlockWriter();
    fn(writer);
    return writer.toString();
}

function writePropertyName(writer: CodeBlockWriter, name: string): void {
    if (name === "__proto__") {
        writer.write('["__proto__"]');
        return;
    }
    writer.write(renderPropertyName(name));
}

function writeArray(writer: CodeBlockWriter, values: string[]): void {
    if (values.length === 0) {
        writer.write("[]");
        return;
    }

    writer.write("[");
    writer.newLine();
    writer.indent(() => {
        for (const value of values) {
            writer.write(value);
            writer.write(",");
            writer.newLine();
        }
    });
    writer.write("]");
}

function writeObject(
    writer: CodeBlockWriter,
    entries: Array<{ name: string; value: string | undefined }>
): void {
    const definedEntries = entries.filter((entry) => entry.value !== undefined);
    if (definedEntries.length === 0) {
        writer.write("{}");
        return;
    }

    writer.write("{");
    writer.newLine();
    writer.indent(() => {
        for (const entry of definedEntries) {
            writePropertyName(writer, entry.name);
            writer.write(": ");
            writer.write(entry.value!);
            writer.write(",");
            writer.newLine();
        }
    });
    writer.write("}");
}

interface RenderContext {
    markTemporalUsed(): void;
}

function renderPlainValue(value: unknown, ctx?: RenderContext): string {
    return withWriter((writer) => writePlainValue(writer, value, ctx));
}

function writePlainValue(writer: CodeBlockWriter, value: unknown, ctx?: RenderContext): void {
    if (value === null) {
        writer.write("null");
        return;
    }

    if (value === undefined) {
        writer.write("undefined");
        return;
    }

    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        if (typeof value === "number" && !Number.isFinite(value))
            throw new TypeError("A definition cannot contain non-finite numbers.");
        writer.write(Object.is(value, -0) ? "-0" : JSON.stringify(value));
        return;
    }

    if (typeof value === "bigint") {
        writer.write(value.toString() + "n");
        return;
    }
    if (value instanceof Date) {
        if (!Number.isFinite(value.getTime())) throw new TypeError("Invalid date in a definition.");
        writer.write("new Date(" + value.getTime() + ")");
        return;
    }
    if (value instanceof Map || value instanceof Set) {
        writer.write(value instanceof Map ? "new Map<unknown,unknown>(" : "new Set<unknown>(");
        writePlainValue(writer, [...value], ctx);
        writer.write(")");
        return;
    }
    if (value instanceof Temporal.Instant) {
        ctx?.markTemporalUsed();
        writer.write(`Temporal.Instant.from(${JSON.stringify(value.toString())})`);
        return;
    }

    if (value instanceof Temporal.PlainDate) {
        ctx?.markTemporalUsed();
        writer.write(`Temporal.PlainDate.from(${JSON.stringify(value.toString())})`);
        return;
    }

    if (Array.isArray(value)) {
        writeArray(
            writer,
            value.map((entry) => renderPlainValue(entry, ctx))
        );
        return;
    }

    if (
        typeof value !== "object" ||
        ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
        Object.getOwnPropertySymbols(value).some((symbol) =>
            Object.prototype.propertyIsEnumerable.call(value, symbol)
        )
    )
        throw new TypeError("Unsupported value in an ontology definition.");
    writeObject(
        writer,
        Object.entries(value).map(([name, entryValue]) => ({
            name,
            value: renderPlainValue(entryValue, ctx),
        }))
    );
}

export function generateOntology(ir: OntologyIR, opts: GenerateOntologyOpts = {}): string {
    let temporal = false;
    const value = renderPlainValue(opts.includeIds ? ir : withoutDefinitionIds(ir), {
        markTemporalUsed() {
            temporal = true;
        },
    });
    // A wide annotation keeps large definitions out of declaration files. The
    // companion types come from generateTypes, without instantiating IR generics.
    const declarations = opts.declarations;
    if (declarations) checkTypeName(declarations.typeName);
    const keys = declarations
        ? ir.objectTypes
              .map((object) => {
                  const name = JSON.stringify(object.name);
                  return (
                      name +
                      ': Definition["objectTypes"][' +
                      name +
                      "][" +
                      JSON.stringify(object.primaryKey) +
                      "];"
                  );
              })
              .join("\n")
        : "";
    return [
        ...(declarations
            ? [
                  "import type { " +
                      declarations.typeName +
                      " as Definition } from " +
                      JSON.stringify(declarations.path) +
                      ";",
              ]
            : []),
        "import type { OntologyIR" +
            (declarations ? ", TypedOntology" : "") +
            " } from " +
            JSON.stringify(opts.ontologyImportPath ?? "@party-stack/ontology-spec") +
            ";",
        ...(temporal ? ['import { Temporal } from "temporal-polyfill";'] : []),
        "const ontology: OntologyIR = " + value + ";",
        ...(declarations
            ? [
                  "type Keys = {\n" + keys + "\n};",
                  "export default ontology as TypedOntology<Definition, Keys>;",
              ]
            : ["export default ontology;"]),
    ].join("\n");
}
