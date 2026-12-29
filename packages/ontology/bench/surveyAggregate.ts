import { schema as s } from "@party-stack/ontology-spec";
import {
    compileQuery,
    count,
    sum,
    avg,
    max,
    min,
    percentile,
    queryBuilder,
} from "@party-stack/ontology-spec/query";
export const ir = s.ontology({
    id: "field-survey",
    objectTypes: {
        Reading: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                location: s.string(),
                operator: s.string(),
                score: s.integer(),
                notes: s.string(),
            },
        }),
    },
});
export const { document } = compileQuery({
    sites: queryBuilder<typeof ir.Type>()
        .from({ r: "Reading" })
        .groupBy(({ r }) => ({ site: r.location }))
        .select(({ site, r }) => ({
            site,
            n: count(),
            operators: count(r.operator, { distinct: true }),
            total: sum(r.score),
            average: avg(r.score),
            min: min(r.score),
            max: max(r.score),
            p95: percentile(r.score, 0.95),
        })),
});
export const row = (n: number, changed = false) => ({
    id: String(n),
    location: "site-" + ((n + Number(changed)) % 25),
    operator: "team-" + (n % 18),
    score: ((n * 31) % 1000) + Number(changed),
    notes: "survey-" + n + "-".repeat(100 + (n % 512)),
});
