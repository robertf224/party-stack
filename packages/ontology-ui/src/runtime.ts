import {
    isBindValue,
    isCommandsValue,
    isElementsValue,
    isExpressionValue,
    screenQueries,
} from "./document.js";
/**
 * The interpreter: a screen instance's state, and the commands its events run. It knows nothing
 * of React or of any catalog, so every renderer shares it.
 */
import { evaluate } from "./expression.js";
import type { Command, ComponentDocument, ScreenDocument, UiValue } from "./document.js";
import type { ViewScope } from "./expression.js";
import type { Query, QueryDocument } from "@party-stack/ontology-spec";

/** What the host does for a screen: everything with an effect outside it. */
export interface ScreenHost {
    readonly navigate: (
        screen: string,
        params: Record<string, unknown>,
        transition?: { readonly name: string; readonly key: unknown }
    ) => void;
    readonly back: () => void;
    readonly runAction: (
        ontology: string | undefined,
        action: string,
        parameters: Record<string, unknown>
    ) => Promise<void>;
    /** Asks the user to confirm; absent means yes. */
    readonly confirm?: (message: string) => Promise<boolean>;
    /** Starts loading a screen's data before it opens (a press began on what opens it). */
    readonly preload?: (screen: string, params: Record<string, unknown>) => void;
    readonly now: () => unknown;
    readonly context?: Readonly<Record<string, unknown>>;
}

export interface ScreenSnapshot {
    readonly state: Readonly<Record<string, unknown>>;
    /** Page limits raised by `loadMore`, by query name. */
    readonly limits: Readonly<Record<string, number>>;
    readonly sheet?: string;
    /** Actions in flight, for pending UI. */
    readonly running: number;
    readonly error?: string;
}

/** An action form's draft parameters, owned by the host while the user edits them. */
export interface FormDraft {
    readonly action: string;
    readonly ontology?: string;
    readonly fixed: Readonly<Record<string, unknown>>;
    readonly values: Readonly<Record<string, unknown>>;
    readonly after: readonly Command[];
}

/**
 * The locals a component's view gets for one row: its binding, holding only the fields its
 * fragment selects. The parent's other fields, data and the screen's locals stay out of scope.
 */
export function componentLocals(
    component: ComponentDocument,
    row: Readonly<Record<string, unknown>>
): Record<string, unknown> {
    return { [component.binding]: Object.fromEntries(component.fields.map((field) => [field, row[field]])) };
}

export class ScreenInstance {
    readonly document: ScreenDocument;
    readonly params: Readonly<Record<string, unknown>>;
    private snapshot: ScreenSnapshot;
    private readonly listeners = new Set<() => void>();

    constructor(
        document: ScreenDocument,
        params: Readonly<Record<string, unknown>>,
        readonly host: ScreenHost
    ) {
        this.document = document;
        this.params = params;
        // Defaults read params only.
        const scope = this.scope({}, { state: {}, limits: {}, running: 0 });
        this.snapshot = {
            state: Object.fromEntries(
                document.state.map((cell) => [
                    cell.name,
                    cell.default ? evaluate(cell.default, scope) : undefined,
                ])
            ),
            limits: {},
            running: 0,
        };
    }

    readonly subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };
    readonly getSnapshot = () => this.snapshot;
    private update(change: Partial<ScreenSnapshot>) {
        this.snapshot = { ...this.snapshot, ...change };
        for (const listener of this.listeners) listener();
    }

    /** Params and state: what queries and views read as inputs. */
    inputs(snapshot = this.snapshot): Record<string, unknown> {
        return { ...this.params, ...snapshot.state };
    }
    scope(locals: Readonly<Record<string, unknown>>, snapshot = this.snapshot): ViewScope {
        return {
            inputs: this.inputs(snapshot),
            locals,
            ...(this.host.context ? { context: this.host.context } : {}),
            now: this.host.now,
        };
    }

    /** The screen's root queries, with page limits raised by scrolling. */
    queries(snapshot = this.snapshot): { name: string; query: Query; cardinality: "one" | "many" }[] {
        return screenQueries(this.document).map((root) => {
            const raised = snapshot.limits[root.name];
            return raised === undefined
                ? root
                : { ...root, query: { ...root.query, page: { ...root.query.page, limit: raised } } };
        });
    }

    /**
     * The screen's root queries as one query document per ontology they read, keyed by ontology
     * (`""` is the main one): what the host asks each view to keep live. Each document declares
     * the screen's inputs, and its roots read their own ontology (`source.ontology` is dropped).
     */
    documents(snapshot = this.snapshot): { ontology: string; document: QueryDocument }[] {
        const byOntology = new Map<string, QueryDocument["select"]>();
        for (const root of this.queries(snapshot)) {
            const { ontology = "", ...source } = root.query.from.source;
            if (!byOntology.has(ontology)) byOntology.set(ontology, []);
            byOntology.get(ontology)!.push({
                kind: "sub",
                value: {
                    name: root.name,
                    query: { ...root.query, from: { ...root.query.from, source } },
                    cardinality: root.cardinality,
                },
            });
        }
        return [...byOntology].map(([ontology, select]) => ({
            ontology,
            document: { ...(this.document.data.inputs ? { inputs: this.document.data.inputs } : {}), select },
        }));
    }

    /**
     * A prop's value in a scope. Expressions evaluate; bindings read their cell; commands and
     * element slots pass through for the renderer.
     */
    resolve(value: UiValue | undefined, locals: Readonly<Record<string, unknown>>): unknown {
        if (value === undefined || value === null) return value;
        if (isExpressionValue(value)) return evaluate(value.$expr, this.scope(locals));
        if (isBindValue(value)) return this.snapshot.state[value.$bind];
        if (isCommandsValue(value) || isElementsValue(value)) return value;
        if (Array.isArray(value)) return value.map((item) => this.resolve(item as UiValue, locals));
        if (typeof value === "object")
            return Object.fromEntries(
                Object.entries(value).map(([key, item]) => [key, this.resolve(item as UiValue, locals)])
            );
        return value;
    }

    setCell(cell: string, value: unknown) {
        this.update({ state: { ...this.snapshot.state, [cell]: value } });
    }
    loadMore(query: string, pageSize: number) {
        const root = screenQueries(this.document).find((q) => q.name === query);
        const current = this.snapshot.limits[query] ?? root?.query.page?.limit;
        if (current === undefined) return;
        this.update({ limits: { ...this.snapshot.limits, [query]: current + pageSize } });
    }
    clearError() {
        this.update({ error: undefined });
    }
    closeSheet() {
        this.update({ sheet: undefined });
    }

    /** Starts loading the data of the screens these commands would open, without running them:
     * a host calls it when a press begins, so the screen's rows are on their way before it opens. */
    preload(commands: readonly Command[], locals: Readonly<Record<string, unknown>>) {
        if (!this.host.preload) return;
        for (const command of commands) {
            if (command.kind !== "navigate") continue;
            const scope = this.scope(locals);
            const params = Object.fromEntries(
                Object.entries(command.params ?? {}).map(([key, e]) => [key, evaluate(e, scope)])
            );
            this.host.preload(command.screen, params);
        }
    }

    /** Runs commands in order. An action failure stops the rest and is reported in the snapshot. */
    async run(
        commands: readonly Command[],
        locals: Readonly<Record<string, unknown>>,
        form?: FormDraft
    ): Promise<void> {
        for (const command of commands) {
            const scope = this.scope(locals);
            const values = (
                record: Readonly<Record<string, import("@party-stack/ontology-spec").Expression>> = {}
            ) => Object.fromEntries(Object.entries(record).map(([key, e]) => [key, evaluate(e, scope)]));
            switch (command.kind) {
                case "navigate":
                    this.host.navigate(
                        command.screen,
                        values(command.params),
                        command.transition
                            ? { name: command.transition.name, key: evaluate(command.transition.key, scope) }
                            : undefined
                    );
                    break;
                case "back":
                    this.host.back();
                    break;
                case "setState":
                    this.setCell(command.cell, evaluate(command.value, scope));
                    break;
                case "openSheet":
                    this.update({ sheet: command.sheet });
                    break;
                case "closeSheet":
                    this.closeSheet();
                    break;
                case "loadMore":
                    this.loadMore(command.query, 50);
                    break;
                case "runAction":
                case "submitForm": {
                    const call =
                        command.kind === "runAction"
                            ? {
                                  ontology: command.ontology,
                                  action: command.action,
                                  parameters: values(command.parameters),
                              }
                            : form
                              ? {
                                    ontology: form.ontology,
                                    action: form.action,
                                    parameters: { ...form.fixed, ...form.values },
                                }
                              : undefined;
                    if (!call) throw new Error("submitForm runs inside an action form.");
                    if (command.kind === "runAction" && command.confirm && this.host.confirm)
                        if (!(await this.host.confirm(command.confirm))) return;
                    this.update({ running: this.snapshot.running + 1, error: undefined });
                    try {
                        await this.host.runAction(call.ontology, call.action, call.parameters);
                    } catch (cause) {
                        this.update({ error: cause instanceof Error ? cause.message : String(cause) });
                        return;
                    } finally {
                        this.update({ running: this.snapshot.running - 1 });
                    }
                    if (command.kind === "submitForm" && form?.after.length)
                        await this.run(form.after, locals);
                    break;
                }
            }
        }
    }
}
