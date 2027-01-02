import { queryData } from "@party-stack/ontology-backend";
import { checkedIngress, implementOntology, ingress, schema as s } from "@party-stack/ontology-spec";
import { deleteObject, updateObject } from "@party-stack/ontology-spec/program";
import { uuid } from "@party-stack/ontology-spec/query";
import * as q from "@party-stack/ontology-spec/query/ir";
import { module, moduleFingerprint } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import type { OpenOntology } from "@party-stack/ontology-host";
import type { IngressReference } from "@party-stack/ontology-spec";

const from = { source: { objectType: "Publication" }, binding: "p" };
const field = (name: string) => q.field("p", name);
const mine = q.eq(field("publisher"), q.user());

/** Review one release and one listener grant at a time. The publisher
 * cannot select a broader destination, write an approval or reuse a revoked
 * request ID. Moving a route or widening its audience requires fresh review. */
export const ingressAccessModule = module({
    imports: { reviewers: s.list(s.string()), listener: s.ingressAuthorityReference() },
    build({ reviewers, listener }) {
        if (!reviewers.length) throw new TypeError("Provide at least one ingress reviewer.");
        const site = ingress(listener);
        const scope = moduleFingerprint(site);
        const reviewer = q.inArray(q.user(), q.literal(reviewers));
        const properties = {
            id: s.string(),
            publisher: s.string(),
            release: s.string(),
            scope: s.string(),
            url: s.string(),
            methods: s.list(s.string()),
            webSocket: s.boolean(),
            countries: s.list(s.string()),
            approved: s.boolean(),
        };
        const ontology = s.ontology({
            id: "party-stack.ingress-access",
            user: s.string(),
            objectTypes: { Publication: s.objectType({ primaryKey: "id", properties }) },
            actionTypes: ({ createObject, objectReference, user }) => ({
                request: s.actionType({
                    parameters: { release: s.string() },
                    program: ({ release }) => [
                        createObject("Publication", {
                            id: uuid(),
                            publisher: user(),
                            release,
                            scope,
                            url: site.origin + site.pathPrefix,
                            methods: [...site.methods],
                            webSocket: !!site.webSocket,
                            countries: site.countries ? [...site.countries] : [],
                            approved: false,
                        }),
                    ],
                }),
                approve: s.actionType({
                    parameters: { request: objectReference("Publication") },
                    program: ({ request }) => [updateObject(request, { approved: true })],
                }),
                revoke: s.actionType({
                    parameters: { request: objectReference("Publication") },
                    program: ({ request }) => [deleteObject(request)],
                }),
            }),
            policy: {
                objects: {
                    select: [
                        q.sub("publications", {
                            from,
                            where: q.or(reviewer, mine),
                            select: Object.keys(properties).map((key) => q.selectField(key, field(key))),
                        }),
                    ],
                },
                actions: [
                    {
                        actionType: "request",
                        check: q.and(q.not(reviewer), q.not(q.eq(q.input("release"), q.literal("")))),
                    },
                    {
                        actionType: "approve",
                        check: q.and(
                            reviewer,
                            q.exists({
                                from,
                                where: q.and(
                                    q.eq(field("id"), q.input("request")),
                                    q.eq(field("scope"), q.literal(scope)),
                                    q.not(q.inArray(field("publisher"), q.literal(reviewers)))
                                ),
                            })
                        ),
                    },
                    { actionType: "revoke", check: reviewer },
                ],
            },
        });
        return { access: implementOntology(ontology), site };
    },
});

/** Pass this query to mount or the handler's publication field. The listener
 * supplies the actual release and the publisher's authenticated view. Caller
 * credentials and the requested URL never choose the publication. */
export function publishedIngress(
    publisher: OpenOntology,
    input: { readonly site: IngressReference; readonly request: string; readonly release: string }
) {
    const site = checkedIngress(input.site);
    const select = [
        q.sub("approved", {
            from,
            where: q.and(
                mine,
                field("approved"),
                q.eq(field("scope"), q.literal(moduleFingerprint(site))),
                q.eq(field("id"), q.literal(input.request)),
                q.eq(field("release"), q.literal(input.release))
            ),
            select: [q.selectField("id", field("id"))],
        }),
    ];
    return Effect.gen(function* () {
        const view = yield* publisher;
        if (view.ir.id !== "party-stack.ingress-access") return;
        const { approved } = yield* queryData(view.backend, { select });
        return Array.isArray(approved) && approved.length === 1 ? site : undefined;
    });
}
