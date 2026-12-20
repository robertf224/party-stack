import { createContext } from "react";
import type { LiveQuery } from "@party-stack/ontology";

type Query = LiveQuery<unknown>;
type Slot = object;
interface Pending {
    readonly wake: Promise<void>;
    readonly resume: () => void;
    readonly users: Set<Slot>;
    /** Before the first commit React may allocate a fresh slot on every retry. */
    initial: boolean;
    stop: () => void;
    timer?: ReturnType<typeof setTimeout>;
}

/** A descendant that suspends cannot subscribe in an effect yet. Its already
 * committed provider owns a temporary subscription until React takes over.
 * Readers that render loading states use no temporary subscription at all. */
export class QueryResources {
    private readonly pending = new Map<Query, Pending>();
    private readonly mounted = new WeakSet<Slot>();
    private readonly requests = new WeakMap<Slot, Query>();
    private closed = false;

    mount(slot: Slot) {
        this.mounted.add(slot);
        return () => {
            this.mounted.delete(slot);
            this.abandon(slot);
        };
    }

    private release(query: Query) {
        const entry = this.pending.get(query);
        if (!entry) return;
        this.pending.delete(query);
        for (const slot of entry.users) this.requests.delete(slot);
        clearTimeout(entry.timer);
        entry.stop();
        entry.resume();
    }

    private abandon(slot: Slot) {
        const previous = this.requests.get(slot);
        if (!previous) return;
        this.requests.delete(slot);
        const entry = this.pending.get(previous);
        if (!entry) return;
        entry.users.delete(slot);
        if (!entry.initial && !entry.users.size) this.release(previous);
    }

    /** Install the committed listener first. There is no gap even if the
     * query changes while the Suspense boundary is revealing its children. */
    claim(slot: Slot, query: Query) {
        this.release(query);
        this.abandon(slot);
    }

    wait(slot: Slot, query: Query) {
        if (this.closed) throw new Error("The ontology view has closed.");
        if (this.requests.get(slot) !== query) this.abandon(slot);
        let entry = this.pending.get(query);
        if (!entry) {
            let resume!: () => void;
            const wake = new Promise<void>((resolve) => {
                resume = resolve;
            });
            const pending: Pending = { wake, resume, initial: false, users: new Set(), stop: () => {} };
            entry = pending;
            this.pending.set(query, pending);
            let settled = false;
            const changed = () => {
                if (
                    settled ||
                    query.getSnapshot().status === "loading" ||
                    this.pending.get(query) !== pending
                )
                    return;
                settled = true;
                clearTimeout(pending.timer);
                // A suspended tree can be discarded even after data arrives.
                // Give a delayed React transition time to attach its listener.
                pending.timer = setTimeout(() => this.release(query), 5000);
                resume();
            };
            // There is no React unmount event for an abandoned first render.
            // Release orphaned work and let any still-pending reader retry.
            pending.timer = setTimeout(() => this.release(query), 60_000);
            pending.stop = query.subscribe(changed);
            changed();
        }
        if (this.mounted.has(slot)) {
            this.requests.set(slot, query);
            entry.users.add(slot);
        } else entry.initial = true;
        return entry.wake;
    }

    dispose() {
        this.closed = true;
        for (const query of this.pending.keys()) this.release(query);
    }
}

export const QueryResourcesContext = createContext<QueryResources | undefined>(undefined);
