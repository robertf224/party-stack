import { useOntology, useLiveSuspenseQuery } from "@party-stack/ontology-react";
import { TriangleAlert } from "lucide-react";

export function OutboxWarning() {
    const ontology = useOntology();
    const { data } = useLiveSuspenseQuery(ontology.outbox.entries);
    const failed = data.find((entry) => entry.status === "blocked" || entry.lastError);
    return failed ? (
        <div className="error-banner" role="status">
            <TriangleAlert size={14} />
            Changes are waiting to sync. {failed.lastError?.message}
            <button onClick={() => void ontology.outbox.retry(failed.id).catch(() => {})}>Retry</button>
        </div>
    ) : null;
}
