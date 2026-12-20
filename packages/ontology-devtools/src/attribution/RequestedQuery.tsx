import { IR } from "@tanstack/db";
import { OperandToken, QuerySubject, nullOrderLabel } from "../QueryPills.js";
import type { ReplicationDemand } from "../replicationActivity.js";
import type { ObjectTypeDef } from "@party-stack/ontology";
import type { CollectionDemandDiagnostic } from "@party-stack/ontology/tanstack";
const operators: Readonly<Record<string, string>> = {
    eq: "=",
    gt: ">",
    gte: "≥",
    lt: "<",
    lte: "≤",
    like: "matches",
    ilike: "matches (ignore case)",
    in: "in",
};
function Expression({
    expression,
    object,
    pattern = false,
}: {
    expression: IR.BasicExpression;
    object?: ObjectTypeDef;
    pattern?: boolean;
}) {
    if (expression.type === "ref")
        return (
            <OperandToken
                value={{ _tag: "Field", path: IR.getPropRefPropertyPath(expression) }}
                object={object}
            />
        );
    if (expression.type === "val") {
        if (Array.isArray(expression.value))
            return (
                <span className="ps-query-values">
                    [
                    {expression.value.map((value, index) => (
                        <Expression key={index} expression={new IR.Value(value)} object={object} />
                    ))}
                    ]
                </span>
            );
        if (
            expression.value === null ||
            expression.value === undefined ||
            ["string", "number", "boolean", "bigint"].includes(typeof expression.value)
        )
            return <OperandToken value={expression.value} object={object} pattern={pattern} />;
        return <code>{JSON.stringify(expression.value)}</code>;
    }
    if (expression.type !== "func") return <span>Unknown expression</span>;
    const { name, args } = expression;
    if (name === "and" || name === "or" || name === "not")
        return (
            <div className="ps-query-group">
                <span className="ps-query-connector">{name.toUpperCase()}</span>
                <div className="ps-query-branches">
                    {args.map((arg, index) => (
                        <Expression key={index} expression={arg} object={object} />
                    ))}
                </div>
            </div>
        );
    return (
        <div className="ps-query-comparison">
            {operators[name] && args.length === 2 ? (
                <>
                    <Expression expression={args[0]!} object={object} />
                    <span className="ps-query-operator">{operators[name]}</span>
                    <Expression
                        expression={args[1]!}
                        object={object}
                        pattern={name === "like" || name === "ilike"}
                    />
                </>
            ) : (
                <>
                    <span className="ps-query-operator">{name}(</span>
                    {args.map((arg, index) => (
                        <span key={index}>
                            {index > 0 && ", "}
                            <Expression expression={arg} object={object} />
                        </span>
                    ))}
                    <span className="ps-query-operator">)</span>
                </>
            )}
        </div>
    );
}

export function RequestedQuery({
    request,
    demand,
    object,
}: {
    request: CollectionDemandDiagnostic;
    demand: ReplicationDemand;
    object?: ObjectTypeDef;
}) {
    const query = request.requested;
    return (
        <div className="ps-query-expression" aria-label="Requested query">
            <div className="ps-query-sentence">
                <QuerySubject object={object} objectType={demand.objectType} />
                {query?.where ? (
                    <>
                        <span className="ps-query-keyword">where</span>
                        <Expression expression={query.where} object={object} />
                    </>
                ) : (
                    <span className="ps-query-keyword">— all rows</span>
                )}
            </div>
            {query?.orderBy?.map((order, index) => (
                <div className="ps-query-clause" key={index}>
                    <span className="ps-query-keyword">order by</span>
                    <Expression expression={order.expression} object={object} />
                    <span className="ps-query-operator">
                        {order.compareOptions.direction === "desc" ? "descending" : "ascending"}
                        {nullOrderLabel(order.compareOptions)}
                    </span>
                </div>
            ))}
            {query?.limit !== undefined && (
                <div className="ps-query-clause">
                    <span className="ps-query-keyword">limit</span>
                    <OperandToken value={query.limit} />
                </div>
            )}
            {query?.offset !== undefined && (
                <div className="ps-query-clause">
                    <span className="ps-query-keyword">offset</span>
                    <OperandToken value={query.offset} />
                </div>
            )}
            {query?.cursor && (
                <div className="ps-query-clause">
                    <span className="ps-query-keyword">cursor</span>
                    <Expression
                        expression={new IR.Func("or", [query.cursor.whereFrom, query.cursor.whereCurrent])}
                        object={object}
                    />
                </div>
            )}
        </div>
    );
}
