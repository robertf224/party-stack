import {
    and,
    caseWhen,
    coalesce,
    concat,
    count,
    divide,
    eq,
    gt,
    ilike,
    inArray,
    length,
    ne,
    not,
    or,
    related,
    sum,
} from "@party-stack/ontology-spec/query";
/**
 * The project tracker, written only as documents. Each screen declares its queries over the
 * tracker and local ontologies, its view state, and a view from the standard catalog.
 */
import {
    actionForm,
    app,
    avatar,
    badge,
    barChart,
    bind,
    boundary,
    button,
    card,
    choiceField,
    closeSheet,
    empty,
    grid,
    hero,
    inOntology,
    required,
    island,
    list,
    listItem,
    navigate,
    now,
    openSheet,
    progress,
    row,
    runAction,
    scroll,
    section,
    segmented,
    setState,
    sheet,
    stack,
    stat,
    swipeAction,
    t,
    template,
    text,
    textField,
    textInput,
    uiBuilder,
    when,
} from "@party-stack/ontology-ui";
import { CURRENT_USER } from "./scenario.js";
import type { IssueStatus, LocalOntology, TrackerOntology } from "./ontology.js";
import type { Expr, ExprScope } from "@party-stack/ontology-spec/query";
import type { Tone } from "@party-stack/ontology-ui";

const ui = uiBuilder<TrackerOntology, LocalOntology>();
type E<T> = Expr<T, ExprScope, unknown>;

// Shared view expressions: plain IR, evaluated by the host.

const statusLabel = (status: E<string | undefined>) =>
    caseWhen(
        { when: eq(status, "backlog"), then: "Backlog" },
        { when: eq(status, "todo"), then: "Todo" },
        { when: eq(status, "in_progress"), then: "In progress" },
        { when: eq(status, "in_review"), then: "In review" },
        { when: eq(status, "done"), then: "Done" },
        { when: eq(status, "canceled"), then: "Canceled" },
        { else: "—" }
    );
const statusTone = (status: E<string | undefined>) =>
    caseWhen(
        { when: eq(status, "in_progress"), then: "accent" as Tone },
        { when: eq(status, "in_review"), then: "warning" as Tone },
        { when: eq(status, "done"), then: "success" as Tone },
        { else: "neutral" as Tone }
    );
const priorityLabel = (priority: E<number | undefined>) =>
    caseWhen(
        { when: eq(priority, 1), then: "Urgent" },
        { when: eq(priority, 2), then: "High" },
        { when: eq(priority, 3), then: "Medium" },
        { when: eq(priority, 4), then: "Low" },
        { else: "No priority" }
    );
const priorityTone = (priority: E<number | undefined>) =>
    caseWhen(
        { when: eq(priority, 1), then: "danger" as Tone },
        { when: eq(priority, 2), then: "warning" as Tone },
        { else: "neutral" as Tone }
    );
const openStatuses: IssueStatus[] = ["backlog", "todo", "in_progress", "in_review"];
const issueKey = (issue: { key: E<string | undefined> }) => coalesce(issue.key, "New");

// Dashboard.

const dashboard = ui.screen("dashboard", {
    title: "Dashboard",
    data: ({ query, local }) => ({
        totals: query.from({ issue: "Issue" }).aggregate(({ issue }) => ({
            open: count({ where: inArray(issue.status, openStatuses) }),
            inProgress: count({ where: eq(issue.status, "in_progress") }),
            urgent: count({ where: and(eq(issue.priority, 1), inArray(issue.status, openStatuses)) }),
            done: count({ where: eq(issue.status, "done") }),
            mine: count({
                where: and(eq(issue.assigneeId, CURRENT_USER), inArray(issue.status, openStatuses)),
            }),
            points: sum(issue.estimate, { where: inArray(issue.status, openStatuses) }),
        })),
        byStatus: query
            .from({ issue: "Issue" })
            .groupBy(({ issue }) => ({ status: issue.status }))
            .orderBy(() => count(), "desc")
            .select(({ status }) => ({ status, issues: count() })),
        byPriority: query
            .from({ issue: "Issue" })
            .where(({ issue }) => inArray(issue.status, openStatuses))
            .groupBy(({ issue }) => ({ priority: issue.priority }))
            .orderBy(({ priority }) => priority)
            .select(({ priority }) => ({ priority, issues: count() })),
        projects: query
            .from({ project: "Project" })
            .orderBy(({ project }) => project.name)
            .select(({ project }) => ({
                projectId: project.projectId,
                name: project.name,
                stats: query.from({ issue: related(project, "issues") }).aggregate(({ issue }) => ({
                    open: count({ where: inArray(issue.status, openStatuses) }),
                })),
            })),
        favorites: inOntology(
            "local",
            local
                .from({ favorite: "Favorite" })
                .orderBy(({ favorite }) => favorite.createdAt, "desc")
                .select(({ favorite }) => ({
                    issueId: favorite.issueId,
                    title: favorite.title,
                    key: favorite.key,
                }))
        ),
    }),
    view: ({ data }) =>
        scroll([
            grid(
                [
                    stat("Open issues", data.totals.open, { press: navigate("issues") }),
                    stat("In progress", data.totals.inProgress, { tone: "accent" }),
                    stat("Urgent and open", data.totals.urgent, { tone: "danger" }),
                    stat("Assigned to me", data.totals.mine, {
                        caption: template(coalesce(data.totals.points, 0), " points open overall"),
                        press: navigate("person", { personId: CURRENT_USER }),
                    }),
                ],
                { minColumnWidth: 160 }
            ),
            grid(
                [
                    section("Issues by status", [
                        card(
                            [
                                barChart(data.byStatus, (row) => ({
                                    label: statusLabel(row.status),
                                    value: row.issues,
                                    tone: statusTone(row.status),
                                })),
                            ],
                            { padding: 16 }
                        ),
                    ]),
                    section("Open issues by project", [
                        card(
                            [
                                barChart(data.projects, (row) => ({
                                    label: row.name,
                                    value: row.stats.open,
                                    press: navigate("project", { projectId: row.projectId }),
                                })),
                            ],
                            { padding: 16 }
                        ),
                    ]),
                    section("Open issues by priority", [
                        card(
                            [
                                barChart(data.byPriority, (row) => ({
                                    label: priorityLabel(row.priority),
                                    value: row.issues,
                                    tone: priorityTone(row.priority),
                                })),
                            ],
                            { padding: 16 }
                        ),
                    ]),
                ],
                { minColumnWidth: 320, gap: 20 }
            ),
            section("Favorites", [
                card([
                    list(
                        data.favorites,
                        {
                            key: "issueId",
                            empty: empty("No favorites yet", {
                                message: "Swipe an issue right to keep it here.",
                            }),
                        },
                        (favorite) =>
                            listItem({
                                title: favorite.title,
                                subtitle: favorite.key,
                                press: navigate("issue", { issueId: favorite.issueId }),
                                swipe: {
                                    trailing: [
                                        swipeAction(
                                            "Remove",
                                            runAction(
                                                "removeFavorite",
                                                { favorite: favorite.issueId },
                                                { ontology: "local" }
                                            ),
                                            {
                                                tone: "danger",
                                            }
                                        ),
                                    ],
                                },
                            })
                    ),
                ]),
            ]),
            section("Burndown", [
                island({
                    src: "https://islands.example/burndown",
                    title: "Burndown chart",
                    height: 140,
                    inputs: { projectId: "all" },
                }),
            ]),
        ]),
});

// Issues.

/**
 * An issue row, as a component: it declares the fields it reads, and every screen that lists
 * issues spreads them into its own query. Its view sees only these fields.
 */
const issueRow = ui.component("issueRow", {
    on: "Issue",
    select: (issue, query) => ({
        issueId: issue.issueId,
        key: issue.key,
        title: issue.title,
        status: issue.status,
        priority: issue.priority,
        project: query
            .from({ project: related(issue, "project") })
            .select(({ project }) => ({ name: project.name }))
            .first(),
        assignee: query
            .from({ person: related(issue, "assignee") })
            .select(({ person }) => ({ name: person.name }))
            .first(),
    }),
    view: (issue) =>
        listItem({
            title: issue.title,
            subtitle: template(
                issueKey(issue),
                " · ",
                coalesce(issue.project.name, "No project"),
                " · ",
                priorityLabel(issue.priority)
            ),
            leading: avatar(coalesce(issue.assignee.name, "?"), { size: "small" }),
            trailing: row([badge(statusLabel(issue.status), { tone: statusTone(issue.status) })]),
            press: navigate(
                "issue",
                { issueId: issue.issueId },
                { transition: { name: "issue", key: issue.issueId } }
            ),
            transition: { name: "issue", key: issue.issueId },
            swipe: {
                leading: [
                    swipeAction(
                        "Favorite",
                        runAction(
                            "addFavorite",
                            { issueId: issue.issueId, title: issue.title, key: issueKey(issue), at: now() },
                            { ontology: "local" }
                        ),
                        { tone: "accent" }
                    ),
                ],
                trailing: [
                    swipeAction(
                        "Done",
                        runAction("setIssueStatus", { issue: issue.issueId, status: "done", at: now() }),
                        {
                            tone: "success",
                        }
                    ),
                ],
            },
        }),
});

const issues = ui.screen("issues", {
    title: "Issues",
    state: {
        filter: t.enum(["open", "active", "done", "all"]).withDefault("open"),
        search: t.string().withDefault(""),
        sort: t.enum(["updated", "priority"]).withDefault("updated"),
    },
    data: ({ state, query }) => {
        const matching = query
            .from({ issue: "Issue" })
            .where(({ issue }) =>
                and(
                    or(
                        eq(state.filter, "all"),
                        and(eq(state.filter, "open"), inArray(issue.status, openStatuses)),
                        and(eq(state.filter, "active"), inArray(issue.status, ["in_progress", "in_review"])),
                        and(eq(state.filter, "done"), eq(issue.status, "done"))
                    ),
                    or(eq(state.search, ""), ilike(issue.title, concat("%", state.search, "%")))
                )
            );
        return {
            issues: matching
                .orderBy(({ issue }) =>
                    caseWhen({ when: eq(state.sort, "priority"), then: issue.priority }, { else: 0 })
                )
                .orderBy(({ issue }) => issue.updatedAt, "desc")
                .limit(60)
                .select(({ issue }) => ({ ...issueRow.fields(issue) })),
            total: matching.aggregate(() => ({ count: count() })),
            projects: query
                .from({ project: "Project" })
                .orderBy(({ project }) => project.name)
                .select(({ project }) => ({ projectId: project.projectId, name: project.name })),
            people: query
                .from({ person: "Person" })
                .orderBy(({ person }) => person.name)
                .select(({ person }) => ({ personId: person.personId, name: person.name })),
        };
    },
    view: ({ state, data }) =>
        stack(
            [
                stack(
                    [
                        row(
                            [
                                segmented({
                                    bind: bind(state.filter),
                                    options: [
                                        { value: "open", label: "Open" },
                                        { value: "active", label: "Active" },
                                        { value: "done", label: "Done" },
                                        { value: "all", label: "All" },
                                    ],
                                }),
                                segmented({
                                    bind: bind(state.sort),
                                    options: [
                                        { value: "updated", label: "Recent" },
                                        { value: "priority", label: "Priority" },
                                    ],
                                }),
                                textInput({ bind: bind(state.search), placeholder: "Search titles" }),
                            ],
                            { wrap: true, gap: 10 }
                        ),
                        row(
                            [
                                text(template(coalesce(data.total.count, 0), " issues"), {
                                    variant: "caption",
                                }),
                                button("New issue", openSheet("newIssue"), { variant: "primary" }),
                            ],
                            { justify: "between" }
                        ),
                    ],
                    { padding: 16, gap: 10 }
                ),
                list(
                    data.issues,
                    {
                        key: "issueId",
                        pageSize: 60,
                        rowHeight: 60,
                        empty: empty("No issues match", { message: "Try another filter." }),
                    },
                    (row) => issueRow.render(row)
                ),
                sheet("newIssue", { title: "New issue" }, [
                    actionForm(
                        {
                            action: "createIssue",
                            parameters: { at: now() },
                            submitLabel: "Create issue",
                            after: [closeSheet(), setState(state.filter, "open")],
                        },
                        [
                            textField("title", { label: "Title", placeholder: "What needs doing?" }),
                            textField("description", { label: "Description", multiline: true }),
                            choiceField("projectId", {
                                label: "Project",
                                from: data.projects,
                                option: (project) => ({ value: project.projectId, label: project.name }),
                            }),
                            choiceField("assigneeId", {
                                label: "Assignee",
                                from: data.people,
                                option: (person) => ({ value: person.personId, label: person.name }),
                            }),
                            choiceField("priority", {
                                label: "Priority",
                                options: [
                                    { value: 1 as never, label: "Urgent" },
                                    { value: 2 as never, label: "High" },
                                    { value: 3 as never, label: "Medium" },
                                    { value: 4 as never, label: "Low" },
                                ],
                            }),
                        ]
                    ),
                ]),
            ],
            { gap: 0 }
        ),
});

// Issue detail.

const issue = ui.screen("issue", {
    params: { issueId: t.string() },
    title: ({ params }) => params.issueId,
    data: ({ params, query, local }) => ({
        issue: required(
            query
                .from({ issue: "Issue" })
                .where(({ issue }) => eq(issue.issueId, params.issueId))
                .select(({ issue }) => ({
                    issueId: issue.issueId,
                    key: issue.key,
                    title: issue.title,
                    description: issue.description,
                    status: issue.status,
                    priority: issue.priority,
                    estimate: issue.estimate,
                    createdAt: issue.createdAt,
                    updatedAt: issue.updatedAt,
                    project: query
                        .from({ project: related(issue, "project") })
                        .select(({ project }) => ({ projectId: project.projectId, name: project.name }))
                        .first(),
                    assignee: query
                        .from({ person: related(issue, "assignee") })
                        .select(({ person }) => ({
                            personId: person.personId,
                            name: person.name,
                            team: person.team,
                        }))
                        .first(),
                    label: query
                        .from({ label: related(issue, "label") })
                        .select(({ label }) => ({ name: label.name, tone: label.tone }))
                        .first(),
                }))
                .first()
        ),
        comments: query
            .from({ comment: "Comment" })
            .where(({ comment }) => eq(comment.issueId, params.issueId))
            .orderBy(({ comment }) => comment.createdAt)
            .select(({ comment }) => ({
                commentId: comment.commentId,
                body: comment.body,
                createdAt: comment.createdAt,
                author: query
                    .from({ person: related(comment, "author") })
                    .select(({ person }) => ({ name: person.name }))
                    .first(),
            })),
        favorite: inOntology(
            "local",
            local
                .from({ favorite: "Favorite" })
                .where(({ favorite }) => eq(favorite.issueId, params.issueId))
                .select(({ favorite }) => ({ issueId: favorite.issueId }))
                .first()
        ),
    }),
    view: ({ params, data }) =>
        // The screen's issue must exist: if it's deleted (here or elsewhere), say so.
        boundary(
            [
                scroll([
                    hero({
                        title: data.issue.title,
                        subtitle: template(
                            issueKey(data.issue),
                            " · ",
                            coalesce(data.issue.project.name, "No project")
                        ),
                        leading: avatar(coalesce(data.issue.assignee.name, "?"), { size: "large" }),
                        transition: { name: "issue", key: params.issueId },
                    }),
                    row(
                        [
                            badge(statusLabel(data.issue.status), { tone: statusTone(data.issue.status) }),
                            badge(priorityLabel(data.issue.priority), {
                                tone: priorityTone(data.issue.priority),
                            }),
                            badge(data.issue.label.name, {
                                tone: coalesce(data.issue.label.tone, "neutral") as E<Tone>,
                            }),
                            badge(template(coalesce(data.issue.estimate, 0), " pts")),
                        ],
                        { wrap: true }
                    ),
                    row(
                        [
                            when(
                                inArray(data.issue.status, ["backlog", "todo"]),
                                button(
                                    "Start",
                                    runAction("setIssueStatus", {
                                        issue: params.issueId,
                                        status: "in_progress",
                                        at: now(),
                                    }),
                                    {
                                        variant: "primary",
                                    }
                                )
                            ),
                            when(
                                eq(data.issue.status, "in_progress"),
                                button(
                                    "Request review",
                                    runAction("setIssueStatus", {
                                        issue: params.issueId,
                                        status: "in_review",
                                        at: now(),
                                    }),
                                    {
                                        variant: "primary",
                                    }
                                )
                            ),
                            when(
                                inArray(data.issue.status, openStatuses),
                                button(
                                    "Mark done",
                                    runAction("setIssueStatus", {
                                        issue: params.issueId,
                                        status: "done",
                                        at: now(),
                                    })
                                )
                            ),
                            when(
                                inArray(data.issue.status, ["done", "canceled"]),
                                button(
                                    "Reopen",
                                    runAction("setIssueStatus", {
                                        issue: params.issueId,
                                        status: "todo",
                                        at: now(),
                                    })
                                )
                            ),
                            when(
                                not(ne(data.favorite.issueId, undefined)),
                                button(
                                    "☆ Favorite",
                                    runAction(
                                        "addFavorite",
                                        {
                                            issueId: params.issueId,
                                            title: data.issue.title,
                                            key: issueKey(data.issue),
                                            at: now(),
                                        },
                                        { ontology: "local" }
                                    ),
                                    { variant: "plain" }
                                )
                            ),
                            when(
                                ne(data.favorite.issueId, undefined),
                                button(
                                    "★ Favorited",
                                    runAction(
                                        "removeFavorite",
                                        { favorite: params.issueId },
                                        { ontology: "local" }
                                    ),
                                    {
                                        variant: "plain",
                                    }
                                )
                            ),
                        ],
                        { wrap: true }
                    ),
                    section("Description", [text(data.issue.description)]),
                    section("Details", [
                        card(
                            [
                                stack(
                                    [
                                        row(
                                            [
                                                text("Project", { variant: "caption" }),
                                                text(data.issue.project.name),
                                            ],
                                            { justify: "between" }
                                        ),
                                        row(
                                            [
                                                text("Assignee", { variant: "caption" }),
                                                text(coalesce(data.issue.assignee.name, "Unassigned")),
                                            ],
                                            {
                                                justify: "between",
                                            }
                                        ),
                                        row(
                                            [
                                                text("Team", { variant: "caption" }),
                                                text(data.issue.assignee.team),
                                            ],
                                            {
                                                justify: "between",
                                            }
                                        ),
                                        row(
                                            [
                                                text("Updated", { variant: "caption" }),
                                                text(data.issue.updatedAt, { format: "datetime" }),
                                            ],
                                            {
                                                justify: "between",
                                            }
                                        ),
                                    ],
                                    { gap: 10 }
                                ),
                            ],
                            { padding: 16 }
                        ),
                    ]),
                    boundary(
                        [
                            section(template("Comments (", length(data.comments), ")"), [
                                card([
                                    list(
                                        data.comments,
                                        { key: "commentId", empty: empty("No comments") },
                                        (comment) =>
                                            listItem({
                                                title: comment.body,
                                                subtitle: coalesce(comment.author.name, "Someone"),
                                                leading: avatar(comment.author.name, { size: "small" }),
                                                trailing: text(comment.createdAt, {
                                                    variant: "caption",
                                                    format: "date",
                                                }),
                                            })
                                    ),
                                ]),
                                actionForm(
                                    {
                                        action: "addComment",
                                        parameters: {
                                            issueId: params.issueId,
                                            authorId: CURRENT_USER,
                                            at: now(),
                                        },
                                        submitLabel: "Comment",
                                    },
                                    [textField("body", { label: "Add a comment", multiline: true })]
                                ),
                            ]),
                        ],
                        { loading: text("Loading comments…", { variant: "caption" }) }
                    ),
                ]),
            ],
            {
                catch: {
                    NotFound: empty("This issue was deleted", {
                        message: "Someone removed it, or it was never created.",
                    }),
                },
            }
        ),
});

// Projects.

const projects = ui.screen("projects", {
    title: "Projects",
    data: ({ query }) => ({
        projects: query
            .from({ project: "Project" })
            .orderBy(({ project }) => project.name)
            .select(({ project }) => ({
                projectId: project.projectId,
                name: project.name,
                key: project.key,
                summary: project.summary,
                state: project.state,
                lead: query
                    .from({ person: related(project, "lead") })
                    .select(({ person }) => ({ name: person.name }))
                    .first(),
                stats: query.from({ issue: related(project, "issues") }).aggregate(({ issue }) => ({
                    total: count(),
                    done: count({ where: eq(issue.status, "done") }),
                    open: count({ where: inArray(issue.status, openStatuses) }),
                })),
            })),
    }),
    view: ({ data }) =>
        stack([
            list(data.projects, { key: "projectId", rowHeight: 84 }, (project) =>
                listItem({
                    title: template(project.name, "  ·  ", project.key),
                    subtitle: template(
                        coalesce(project.stats.open, 0),
                        " open · ",
                        coalesce(project.stats.done, 0),
                        " of ",
                        coalesce(project.stats.total, 0),
                        " done · lead ",
                        coalesce(project.lead.name, "none")
                    ),
                    leading: avatar(project.name, { size: "medium" }),
                    trailing: row([
                        badge(project.state, {
                            tone: caseWhen(
                                { when: eq(project.state, "active"), then: "success" as Tone },
                                { else: "neutral" as Tone }
                            ),
                        }),
                    ]),
                    press: navigate(
                        "project",
                        { projectId: project.projectId },
                        { transition: { name: "project", key: project.projectId } }
                    ),
                    transition: { name: "project", key: project.projectId },
                })
            ),
        ]),
});

const project = ui.screen("project", {
    params: { projectId: t.string() },
    title: "Project",
    state: { filter: t.enum(["open", "done"]).withDefault("open") },
    data: ({ params, state, query }) => {
        const issuesOf = query
            .from({ issue: "Issue" })
            .where(({ issue }) => eq(issue.projectId, params.projectId));
        return {
            project: required(
                query
                    .from({ project: "Project" })
                    .where(({ project }) => eq(project.projectId, params.projectId))
                    .select(({ project }) => ({
                        name: project.name,
                        key: project.key,
                        summary: project.summary,
                        lead: query
                            .from({ person: related(project, "lead") })
                            .select(({ person }) => ({ name: person.name }))
                            .first(),
                    }))
                    .first()
            ),
            stats: issuesOf.aggregate(({ issue }) => ({
                total: count(),
                done: count({ where: eq(issue.status, "done") }),
                open: count({ where: inArray(issue.status, openStatuses) }),
                points: sum(issue.estimate, { where: inArray(issue.status, openStatuses) }),
            })),
            byStatus: issuesOf
                .groupBy(({ issue }) => ({ status: issue.status }))
                .orderBy(() => count(), "desc")
                .select(({ status }) => ({ status, issues: count() })),
            issues: issuesOf
                .where(({ issue }) =>
                    or(
                        and(eq(state.filter, "open"), inArray(issue.status, openStatuses)),
                        and(eq(state.filter, "done"), not(inArray(issue.status, openStatuses)))
                    )
                )
                .orderBy(({ issue }) => issue.priority)
                .orderBy(({ issue }) => issue.updatedAt, "desc")
                .limit(25)
                .select(({ issue }) => ({ ...issueRow.fields(issue) })),
        };
    },
    view: ({ params, state, data }) =>
        scroll([
            hero({
                title: data.project.name,
                subtitle: template(
                    coalesce(data.project.summary, ""),
                    " · lead ",
                    coalesce(data.project.lead.name, "none")
                ),
                leading: avatar(data.project.name, { size: "large" }),
                transition: { name: "project", key: params.projectId },
            }),
            grid(
                [
                    stat("Open", data.stats.open),
                    stat("Done", data.stats.done, { tone: "success" }),
                    stat("Open points", coalesce(data.stats.points, 0)),
                    card(
                        [
                            progress(divide(coalesce(data.stats.done, 0), coalesce(data.stats.total, 1)), {
                                label: template(
                                    coalesce(data.stats.done, 0),
                                    " of ",
                                    coalesce(data.stats.total, 0),
                                    " issues done"
                                ),
                            }),
                        ],
                        { padding: 16 }
                    ),
                ],
                { minColumnWidth: 150 }
            ),
            section("By status", [
                card(
                    [
                        barChart(data.byStatus, (row) => ({
                            label: statusLabel(row.status),
                            value: row.issues,
                            tone: statusTone(row.status),
                        })),
                    ],
                    { padding: 16 }
                ),
            ]),
            section(
                "Issues",
                [
                    card([
                        list(data.issues, { key: "issueId", empty: empty("Nothing here") }, (row) =>
                            issueRow.render(row)
                        ),
                    ]),
                ],
                {
                    trailing: segmented({
                        bind: bind(state.filter),
                        options: [
                            { value: "open", label: "Open" },
                            { value: "done", label: "Closed" },
                        ],
                    }),
                }
            ),
        ]),
});

// People.

const people = ui.screen("people", {
    title: "People",
    state: { team: t.string().withDefault("all") },
    data: ({ state, query }) => ({
        teams: query
            .from({ person: "Person" })
            .groupBy(({ person }) => ({ team: person.team }))
            .orderBy(() => count(), "desc")
            .select(({ team }) => ({ team, people: count() })),
        people: query
            .from({ person: "Person" })
            .where(({ person }) => or(eq(state.team, "all"), eq(person.team, state.team)))
            .orderBy(({ person }) => person.name)
            .select(({ person }) => ({
                personId: person.personId,
                name: person.name,
                team: person.team,
                role: person.role,
                load: query.from({ issue: related(person, "assignedIssues") }).aggregate(({ issue }) => ({
                    open: count({ where: inArray(issue.status, openStatuses) }),
                })),
            })),
    }),
    view: ({ state, data }) =>
        stack(
            [
                stack(
                    [
                        row(
                            [
                                text("People by team · tap a team to filter", { variant: "caption" }),
                                when(
                                    ne(state.team, "all"),
                                    button("Show everyone", setState(state.team, "all"), { variant: "plain" })
                                ),
                            ],
                            { justify: "between" }
                        ),
                        card(
                            [
                                barChart(data.teams, (row) => ({
                                    label: row.team,
                                    value: row.people,
                                    tone: caseWhen(
                                        { when: eq(row.team, state.team), then: "accent" as Tone },
                                        { else: "neutral" as Tone }
                                    ),
                                    press: setState(state.team, coalesce(row.team, "all")),
                                })),
                            ],
                            { padding: 14 }
                        ),
                    ],
                    { padding: 16, gap: 8 }
                ),
                list(data.people, { key: "personId", rowHeight: 60 }, (person) =>
                    listItem({
                        title: person.name,
                        subtitle: template(coalesce(person.role, ""), " · ", coalesce(person.team, "")),
                        leading: avatar(person.name),
                        trailing: badge(template(coalesce(person.load.open, 0), " open"), {
                            tone: caseWhen(
                                { when: gt(person.load.open, 40), then: "warning" as Tone },
                                { else: "neutral" as Tone }
                            ),
                        }),
                        press: navigate("person", { personId: person.personId }),
                    })
                ),
            ],
            { gap: 0 }
        ),
});

const person = ui.screen("person", {
    params: { personId: t.string() },
    title: "Person",
    data: ({ params, query }) => {
        const assigned = query
            .from({ issue: "Issue" })
            .where(({ issue }) => eq(issue.assigneeId, params.personId));
        return {
            person: required(
                query
                    .from({ person: "Person" })
                    .where(({ person }) => eq(person.personId, params.personId))
                    .select(({ person }) => ({
                        name: person.name,
                        team: person.team,
                        role: person.role,
                        email: person.email,
                    }))
                    .first()
            ),
            byStatus: assigned
                .groupBy(({ issue }) => ({ status: issue.status }))
                .orderBy(() => count(), "desc")
                .select(({ status }) => ({ status, issues: count() })),
            issues: assigned
                .where(({ issue }) => inArray(issue.status, openStatuses))
                .orderBy(({ issue }) => issue.priority)
                .limit(30)
                .select(({ issue }) => ({ ...issueRow.fields(issue) })),
        };
    },
    view: ({ data }) =>
        scroll([
            hero({
                title: data.person.name,
                subtitle: template(
                    coalesce(data.person.role, ""),
                    " · ",
                    coalesce(data.person.team, ""),
                    " · ",
                    coalesce(data.person.email, "")
                ),
                leading: avatar(data.person.name, { size: "large" }),
            }),
            section("Assigned by status", [
                card(
                    [
                        barChart(data.byStatus, (row) => ({
                            label: statusLabel(row.status),
                            value: row.issues,
                            tone: statusTone(row.status),
                        })),
                    ],
                    {
                        padding: 16,
                    }
                ),
            ]),
            section("Open issues", [
                card([
                    list(data.issues, { key: "issueId", empty: empty("Nothing open") }, (row) =>
                        issueRow.render(row)
                    ),
                ]),
            ]),
        ]),
});

export const screens = { dashboard, issues, issue, projects, project, people, person };

export const trackerApp = app({
    id: "tracker",
    title: "Tracker",
    tabs: [
        { screen: "dashboard", label: "Dashboard", icon: "chart.bar.xaxis" },
        { screen: "issues", label: "Issues", icon: "checklist" },
        { screen: "projects", label: "Projects", icon: "folder" },
        { screen: "people", label: "People", icon: "person.2" },
    ],
    screens: Object.values(screens),
});
