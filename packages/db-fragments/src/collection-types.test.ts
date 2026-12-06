import { collectionOptions, DbClient, localOnlyCollectionOptions } from "@tanstack/db";
import { expectTypeOf, test } from "vite-plus/test";

type Input = { id: string; n: string };
type Output = { id: string; n: number };
const schema = {
    "~standard": {
        version: 1,
        vendor: "test",
        validate: (value: unknown) => ({ value: value as Output }),
        types: undefined as { readonly input: Input; readonly output: Output } | undefined,
    },
} as const;
const withSchema = collectionOptions(
    localOnlyCollectionOptions({ id: "schema", schema, getKey: (row) => row.id })
);
const plain = collectionOptions(
    localOnlyCollectionOptions<{ id: string; title: string }>({ id: "plain", getKey: (row) => row.id })
);

// The dependency patch lists DbClient.collection's schema-less overloads first. Otherwise
// TypeScript 7.1 matches plain descriptors to the schema overloads and types their rows as `never`.
test("DbClient.collection keeps the row types of plain and schema descriptors", async () => {
    const client = new DbClient();
    try {
        const schemaRows = client.collection(withSchema).toArray;
        const plainRows = client.collection(plain).toArray;
        expectTypeOf<(typeof schemaRows)[number]["n"]>().toEqualTypeOf<number>();
        expectTypeOf<(typeof plainRows)[number]["title"]>().toEqualTypeOf<string>();
        // @ts-expect-error The schema's output type is a number.
        expectTypeOf<(typeof schemaRows)[number]["n"]>().toEqualTypeOf<string>();
    } finally {
        await client.cleanup();
    }
});
