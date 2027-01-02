import { implementOntology, provide, schema as s } from "@party-stack/ontology-spec";
import { deleteObject, deriveEgress, updateObject } from "@party-stack/ontology-spec/program";
import * as q from "@party-stack/ontology-spec/query/ir";
import { module } from "@party-stack/ontology-storage/module";

/** Install once per tenant and destination. A caller requests access for
 * themselves. Reviewers can see and decide requests without receiving the
 * grant. Revocation removes the request so another approval needs a new one. */
export const egressAccessModule = module({
    imports: { reviewers: s.list(s.string()), destination: s.egressAuthorityReference() },
    build({ reviewers, destination }) {
        if (!reviewers.length) throw new TypeError("Provide at least one egress reviewer.");
        const reviewer = q.inArray(q.user(), q.literal(reviewers));
        const canApprove = q.and(reviewer, q.not(q.inArray(q.input("recipient"), q.literal(reviewers))));
        const from = { source: { objectType: "EgressRequest" }, binding: "r" };
        const recipient = q.field("r", "recipient");
        const summary = [
            q.selectField("recipient", recipient),
            q.selectField("approved", q.field("r", "approved")),
        ];
        const ontology = s.ontology({
            id: "party-stack.egress-access",
            user: s.string(),
            objectTypes: {
                EgressRequest: s.objectType({
                    primaryKey: "recipient",
                    properties: {
                        recipient: s.string(),
                        approved: s.boolean(),
                        access: s.optional(s.egressReference("destination")),
                    },
                }),
            },
            actionTypes: ({ createObject, objectReference, user }) => ({
                request: s.actionType({
                    parameters: {},
                    program: () => [createObject("EgressRequest", { recipient: user(), approved: false })],
                }),
                approve: s.actionType({
                    parameters: { recipient: objectReference("EgressRequest") },
                    program: ({ recipient }) => [
                        updateObject(recipient, { approved: true, access: deriveEgress("destination") }),
                    ],
                }),
                revoke: s.actionType({
                    parameters: { recipient: objectReference("EgressRequest") },
                    program: ({ recipient }) => [deleteObject(recipient)],
                }),
            }),
            policy: {
                objects: {
                    select: [
                        q.sub("requests", { from, where: reviewer, select: summary }),
                        q.sub("mine", {
                            from,
                            where: q.and(q.not(reviewer), q.eq(recipient, q.user())),
                            select: [...summary, q.selectField("access", q.field("r", "access"))],
                        }),
                    ],
                },
                actions: [
                    { actionType: "request", check: q.not(reviewer) },
                    { actionType: "approve", check: canApprove },
                    { actionType: "revoke", check: reviewer },
                ],
            },
        });
        return { access: provide(implementOntology(ontology), { destination }) };
    },
});
