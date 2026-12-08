import { Option, Schema } from "effect";
import { textQrCode } from "./QrCode.js";

/** Where a preview stands: declared but not deployed yet, being deployed, deployed, or failed. */
export const Status = Schema.Literals(["pending", "building", "ready", "failed"]);
export type Status = typeof Status.Type;

export const Preview = Schema.Struct({
    /** Stable id the deploy reports under, such as `studio`. */
    id: Schema.String,
    label: Schema.String,
    status: Status,
    /** The commit this status is for. */
    commit: Schema.optional(Schema.String),
    url: Schema.optional(Schema.String),
    /** The commit `url` was deployed from, which can be older than `commit` while a new deploy runs. */
    linkCommit: Schema.optional(Schema.String),
    /** A QR code image to show instead of generating one from `url`. */
    qrImage: Schema.optional(Schema.String),
    /** What went wrong, for a failed preview. */
    error: Schema.optional(Schema.String),
});
export type Preview = typeof Preview.Type;

/** An earlier deploy of a preview, kept so its link stays easy to find. */
export const Earlier = Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    commit: Schema.String,
    url: Schema.String,
});
export type Earlier = typeof Earlier.Type;

/** Everything the comment shows. It's embedded in the comment, so the comment is its own store. */
export const State = Schema.Struct({
    /** The commit the latest run is for. */
    commit: Schema.optional(Schema.String),
    /** The repository's web address, such as https://github.com/acme/app, for links to commits. */
    repositoryUrl: Schema.optional(Schema.String),
    /** The CI run that last changed the comment, where its deploys' logs are. */
    runUrl: Schema.optional(Schema.String),
    previews: Schema.Array(Preview),
    earlier: Schema.Array(Earlier),
});
export type State = typeof State.Type;

export const empty: State = { previews: [], earlier: [] };

/** How many earlier deploys the comment keeps. */
export const earlierLimit = 20;

/** What a deploy reports about its preview. */
export interface Report {
    readonly status: Exclude<Status, "pending">;
    readonly url?: string | undefined;
    readonly qrImage?: string | undefined;
    readonly error?: string | undefined;
}

/**
 * Begin a run: list `targets`, adding the ones the comment doesn't list yet at the end, in order. Each keeps
 * its last status until this run reports one, since its last preview is still up. Rows that `targets` leaves
 * out stay, so deploys can each list themselves.
 */
export const start = (
    state: State,
    targets: ReadonlyArray<{ readonly id: string; readonly label: string }>
): State => {
    const labels = new Map(targets.map(({ id, label }) => [id, label]));
    const listed = new Set(state.previews.map(({ id }) => id));
    return {
        ...state,
        previews: [
            ...state.previews.map((preview) => ({
                ...preview,
                label: labels.get(preview.id) ?? preview.label,
            })),
            ...targets
                .filter(({ id }) => !listed.has(id))
                .map(({ id, label }) => ({ id, label, status: "pending" as const })),
        ],
    };
};

/**
 * Record what the deploy of `id` at `commit` reports. A new ready link moves the old one to `earlier`.
 * The comment's own commit is the run's, which whoever writes the comment sets.
 */
export const report = (
    state: State,
    id: string,
    commit: string,
    update: Report,
    /** The row's label, if start didn't list it. */
    label: string = id
): State => {
    const index = state.previews.findIndex((preview) => preview.id === id);
    const previous = state.previews[index];
    // A deploy that start didn't declare still gets a row, after the declared ones.
    const current: Preview = previous ?? { id, label, status: "pending" };
    const next: Preview = {
        id,
        label: current.label,
        status: update.status,
        commit,
        // A preview being rebuilt keeps its last link until the new one is ready.
        ...(update.status === "ready"
            ? { url: update.url, linkCommit: commit, qrImage: update.qrImage }
            : { url: current.url, linkCommit: current.linkCommit, qrImage: current.qrImage }),
        error: update.status === "failed" ? update.error : undefined,
    };
    // A ready link from an earlier commit moves to `earlier`, unless the new one is the same link.
    const replaced =
        update.status === "ready" &&
        current.url &&
        current.linkCommit &&
        current.linkCommit !== commit &&
        current.url !== update.url
            ? [{ id, label: current.label, commit: current.linkCommit, url: current.url }]
            : [];
    const earlier = [...replaced, ...state.earlier].slice(0, earlierLimit);
    const previews = previous
        ? state.previews.map((preview, i) => (i === index ? next : preview))
        : [...state.previews, next];
    return { ...state, previews, earlier };
};

/** End a run: anything still building didn't finish, so it failed. */
export const finish = (state: State): State => ({
    ...state,
    previews: state.previews.map((preview) =>
        preview.status === "building"
            ? { ...preview, status: "failed", error: "The deploy didn't finish." }
            : preview
    ),
});

/** Marks the comment as this package's, so it can be found again. */
export const marker = "<!-- pr-preview-comment -->";
const statePrefix = "<!-- pr-preview-comment:state ";

const StateJson = Schema.fromJsonString(State);
const encodeState = Schema.encodeSync(StateJson);
const decodeState = Schema.decodeUnknownOption(StateJson);

/** The state a comment body embeds, if it's one of ours. */
export const parse = (body: string): Option.Option<State> => {
    if (!body.includes(marker)) return Option.none();
    const start = body.indexOf(statePrefix);
    if (start < 0) return Option.none();
    const end = body.indexOf(" -->", start);
    if (end < 0) return Option.none();
    const encoded = body.slice(start + statePrefix.length, end);
    return decodeState(Buffer.from(encoded, "base64url").toString("utf8"));
};

const escape = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const short = (commit: string) => commit.slice(0, 7);

/** A commit's short id, linked to the commit when the repository's address is known. */
const commitLink = (commit: string, repositoryUrl: string | undefined): string =>
    repositoryUrl
        ? `<a href="${escape(`${repositoryUrl}/commit/${commit}`)}"><code>${short(commit)}</code></a>`
        : `<code>${short(commit)}</code>`;

const statusCell = (preview: Preview, state: State): string => {
    const from =
        preview.commit && preview.commit !== state.commit
            ? `<br><sub>from ${commitLink(preview.commit, state.repositoryUrl)}</sub>`
            : "";
    switch (preview.status) {
        case "pending":
            return "⚪ Not deployed";
        case "building":
            return `⏳ Building${from}`;
        case "ready":
            return `✅ Ready${from}`;
        case "failed": {
            const error = preview.error ? `<br><sub>${escape(preview.error)}</sub>` : "";
            return `❌ Failed${from}${error}`;
        }
    }
};

const qrCell = (preview: Preview): string => {
    const image = preview.qrImage
        ? `<img src="${escape(preview.qrImage)}" alt="QR code for ${escape(preview.label)}" width="150">`
        : undefined;
    const text = !image && preview.url ? textQrCode(preview.url) : undefined;
    const code = image ?? (text ? `<pre>${escape(text)}</pre>` : undefined);
    return code ? `<details><summary>📱 View</summary>${code}</details>` : "";
};

/** What follows the heading: the commit this run is for, and the CI run where its deploys' logs are. */
const summary = (state: State): string => {
    const commit = state.commit ? [commitLink(state.commit, state.repositoryUrl)] : [];
    const run = state.runUrl ? [`🛠️ <a href="${escape(state.runUrl)}">Build logs</a>`] : [];
    return [...commit, ...run].join(" · ");
};

const packageUrl = "https://github.com/robertf224/party-stack/tree/main/packages/pr-preview-comment";

/** The comment body for `state`, with the state embedded for the next update. */
export const render = (state: State): string => {
    const rows = state.previews.map(
        (preview) =>
            `<tr><td><b>${escape(preview.label)}</b></td><td>${statusCell(preview, state)}</td><td>${
                preview.url ? `<a href="${escape(preview.url)}">Open</a>` : ""
            }</td><td>${qrCell(preview)}</td></tr>`
    );
    const line = summary(state);
    const lines = [
        marker,
        // A third-level heading, since GitHub rules a line under the first two.
        "### 🚀 Previews",
        "",
        ...(line ? [`<sub>${line}</sub>`, ""] : []),
        "<table>",
        "<tr><th>Application</th><th>Status</th><th>Link</th><th>QR code</th></tr>",
        ...rows,
        "</table>",
    ];
    if (state.earlier.length > 0) {
        lines.push(
            "",
            "<details><summary>🕰️ Earlier previews</summary>",
            "",
            "<table>",
            "<tr><th>Application</th><th>Commit</th><th>Link</th></tr>",
            ...state.earlier.map(
                (entry) =>
                    `<tr><td>${escape(entry.label)}</td><td>${commitLink(entry.commit, state.repositoryUrl)}</td><td><a href="${escape(entry.url)}">Open</a></td></tr>`
            ),
            "</table>",
            "</details>"
        );
    }
    lines.push(
        "",
        `<sub>Powered by <a href="${packageUrl}">@party-stack/pr-preview-comment</a></sub>`,
        "",
        `${statePrefix}${Buffer.from(encodeState(state), "utf8").toString("base64url")} -->`
    );
    return lines.join("\n");
};
