import { schema as s } from "@party-stack/ontology-spec";
import { implementation } from "@party-stack/ontology/module";

// The package declares what it needs. Only a caller who can read the
// selected account in the parent can provide this grant at runtime.
const profile = s.ontology({
    id: "profile",
    functions: {
        read: s.functionSignature({ parameters: { path: s.string() }, returnType: s.string() }),
    },
});
export default implementation(profile, {
    functions: {
        read: {
            imports: { api: s.egressReference({ methods: ["GET"], pathPrefix: "/users" }) },
            run: async ({ path }, { env, ontology }) => {
                const client = await ontology.egress.open(env.api);
                return (await client.fetch(path)).text();
            },
        },
    },
});
