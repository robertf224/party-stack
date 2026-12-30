import { Schema } from "effect";
import { expect, expectTypeOf, test } from "vitest";
import { compileEffectSchemas } from "../codecs/compiler.js";
import { analyzeRecord, compileRecord, recordExpression, schema as s, type Expression } from "../index.js";
import irSchema from "../ir/schema.js";
import { certain, uncertain } from "../utils/uncertain.js";
import * as q from "./ir.js";
import { add, compileQuery, elementAt, queryBuilder, type QueryResult } from "./index.js";

const ir = s.ontology({
    objectTypes: {
        Playlist: s.objectType({
            properties: { id: s.string(), tracks: s.optional(s.list(s.string())), position: s.integer() },
            primaryKey: "id",
        }),
    },
});

test("a zero-based index preserves the list item type and round trips with both row dependencies", () => {
    const query = queryBuilder<typeof ir.Type>().from({ p: "Playlist" });
    const read = query.select(({ p }) => ({
        current: elementAt(p.tracks, p.position),
        following: elementAt(p.tracks, add(p.position, 1)),
    }));
    expectTypeOf<QueryResult<typeof read>>().toEqualTypeOf<
        { current: string | undefined; following: string | undefined }[]
    >();
    const { document } = compileQuery(read);
    const codec = Schema.fromJsonString(
        Schema.toCodecJson(compileEffectSchemas(irSchema).namedSchemas.QueryDocument!)
    );
    expect(Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(document))).toEqual(document);
    expect(q.validateQueryDocument(ir, document)).toEqual([]);
    // @ts-expect-error A string is not a list.
    query.select(({ p }) => ({ invalid: elementAt(p.id, 0) }));
    // @ts-expect-error The index must be numeric.
    query.select(({ p }) => ({ invalid: elementAt(p.tracks, p.id) }));
});

test("compiled records can select an item using an earlier result and omit missing values", () => {
    const fields = ir.objectTypes[0]!.properties;
    const tracks = q.input("tracks");
    const position = q.input("position");
    const record = recordExpression({ value: q.elementAt(tracks, position) });
    const analysis = analyzeRecord(ir, fields, record);
    expect(analysis.issues).toEqual([]);
    expect(analysis.types.get("value")).toEqual(s.optional(s.string()).ir);
    const read = compileRecord(record);
    expect(read.inputs).toEqual(new Set(["tracks", "position"]));
    expect(read({ tracks: ["a", "b"], position: 0 })).toEqual({ value: "a" });
    expect(read({ tracks: ["a", "b"], position: 1 })).toEqual({ value: "b" });
    for (const index of [-1, 2]) expect(read({ tracks: ["a", "b"], position: index })).toEqual({});
    expect(read({ position: 0 })).toEqual({});
    expect(q.evaluateOperator("elementAt", [certain([]), uncertain()])).toEqual(uncertain());
    expect(q.evaluateOperator("elementAt", [uncertain(), certain(0)])).toEqual(uncertain());
});

test("elementAt rejects non-list values and nonintegral indexes", () => {
    const issues = (list: Expression, index: Expression) =>
        analyzeRecord(
            ir,
            ir.objectTypes[0]!.properties,
            recordExpression({ value: q.elementAt(list, index) })
        ).issues;
    const tracks = q.input("tracks");
    expect(issues(tracks, q.literal(0))).toEqual([]);
    expect(issues(q.input("id"), q.literal(0))).toMatchObject([{ message: "elementAt requires a list." }]);
    for (const index of [q.literal(1.5), q.input("id"), q.add(q.input("position"), q.literal(0.5))])
        expect(issues(tracks, index)).toMatchObject([{ message: "elementAt requires an integer index." }]);
    expect(() => q.evaluateOperator("elementAt", [certain(["a"]), certain(0.5)])).toThrow(/integer index/);
    expect(() => q.evaluateOperator("elementAt", [certain("text"), certain(0)])).toThrow(/list/);
});
