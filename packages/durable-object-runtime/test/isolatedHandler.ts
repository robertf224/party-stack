import { schema as s } from "@party-stack/ontology-spec";
import { implementOntology } from "@party-stack/ontology/module";

// The package declares what it needs. Only a caller who can read the
// selected account in the parent can provide this grant at runtime.
const profile = s.ontology({
    id: "profile",
    functions: {
        read: s.functionSignature({ parameters: { path: s.string() }, returnType: s.string() }),
    },
});
export default implementOntology(profile, {
    functions: {
        read: {
            imports: { api: s.egressReference() },
            run: async ({ path }, { env, egress }) => {
                const client = await egress.open(env.api);
                return (await client.fetch(path)).text();
            },
        },
    },
});
