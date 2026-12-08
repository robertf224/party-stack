import { Config, Context, Effect, Layer, Option, Redacted, Ref, Schema } from "effect";
import { GraphQL, GraphQLClient, GraphQLGroup, GraphQLMiddleware, GraphQLProtocol } from "effect/graphql";
import type { HttpClient } from "effect/http";

export class CommentError extends Schema.TaggedError<CommentError>()("CommentError", {
    message: Schema.String,
}) {}

/** A pull request on a hosted repository. */
export interface PullRequestRef {
    readonly owner: string;
    readonly name: string;
    readonly number: number;
}

export interface Comment {
    readonly id: string;
    readonly body: string;
}

// The operations below are written as `graphqlgen` from `@effect/graphql-generator` would generate them
// from these documents.

const PageInfo = Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) });

const IssueCommentNode = Schema.Struct({
    id: Schema.String,
    body: Schema.String,
    viewerDidAuthor: Schema.Boolean,
});

const PullRequestNode = Schema.Struct({
    id: Schema.String,
    comments: Schema.Struct({
        pageInfo: PageInfo,
        nodes: Schema.NullOr(Schema.Array(Schema.NullOr(IssueCommentNode))),
    }),
});

const PullRequestCommentsQuery = GraphQL.query("PullRequestComments", {
    document:
        "query PullRequestComments($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){id comments(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{id body viewerDidAuthor}}}}}",
    variables: {
        owner: Schema.String,
        name: Schema.String,
        number: Schema.Int,
        after: Schema.optional(Schema.NullOr(Schema.String)),
    },
    result: Schema.Struct({
        repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(PullRequestNode) })),
    }),
});

const AddComment = GraphQL.mutation("AddComment", {
    document:
        "mutation AddComment($subjectId:ID!,$body:String!){addComment(input:{subjectId:$subjectId,body:$body}){commentEdge{node{id}}}}",
    variables: { subjectId: Schema.String, body: Schema.String },
    result: Schema.Struct({
        addComment: Schema.NullOr(
            Schema.Struct({
                commentEdge: Schema.NullOr(
                    Schema.Struct({ node: Schema.NullOr(Schema.Struct({ id: Schema.String })) })
                ),
            })
        ),
    }),
});

const UpdateIssueComment = GraphQL.mutation("UpdateIssueComment", {
    document:
        "mutation UpdateIssueComment($id:ID!,$body:String!){updateIssueComment(input:{id:$id,body:$body}){issueComment{id}}}",
    variables: { id: Schema.String, body: Schema.String },
    result: Schema.Struct({
        updateIssueComment: Schema.NullOr(
            Schema.Struct({ issueComment: Schema.NullOr(Schema.Struct({ id: Schema.String })) })
        ),
    }),
});

class GitHubAuth extends GraphQLMiddleware.Service<GitHubAuth>()(
    "@party-stack/pr-preview-comment/GitHubAuth"
) {
    // The token is read per request, so code that never calls GitHub, such as a run outside a pull
    // request, doesn't need one.
    static readonly layer = Layer.succeed(
        GitHubAuth,
        GraphQLMiddleware.mapRequest((request) =>
            Config.Redacted("GITHUB_TOKEN").pipe(
                Effect.map((token) => ({
                    ...request,
                    headers: {
                        ...request.headers,
                        authorization: `Bearer ${Redacted.value(token)}`,
                        // GitHub refuses API requests without one.
                        "user-agent": "party-stack-pr-preview-comment",
                    },
                })),
                Effect.orDie
            )
        )
    );
}

const GitHubGroup = GraphQLGroup.make(PullRequestCommentsQuery, AddComment, UpdateIssueComment).middleware(
    GitHubAuth
);

/** The GitHub GraphQL operations this package uses. */
export class GitHub extends Context.Service<GitHub, GraphQLClient.FromGroup<typeof GitHubGroup>>()(
    "@party-stack/pr-preview-comment/GitHub"
) {
    static readonly layer = Layer.effect(GitHub, GraphQLClient.make(GitHubGroup)).pipe(
        Layer.provide(GitHubAuth.layer)
    );
    static readonly layerTest = GraphQLClient.layerTest(GitHub, GitHubGroup);
}

const fail = (message: string) => (error: { readonly message: string }) =>
    new CommentError({ message: `${message}: ${error.message}` });

/** Pull request comments over the `GitHub` client. */
export const makeGitHub = Effect.gen(function* () {
    const github = yield* GitHub;

    /** One page of the pull request's comments, from the cursor `after`. */
    const page = (
        pullRequest: PullRequestRef,
        after: string | null
    ): Effect.Effect<typeof PullRequestNode.Type, CommentError> =>
        github
            .PullRequestComments({
                owner: pullRequest.owner,
                name: pullRequest.name,
                number: pullRequest.number,
                after,
            })
            .pipe(
                Effect.mapError(fail("Could not read the pull request's comments")),
                Effect.flatMap(({ repository }) =>
                    repository?.pullRequest
                        ? Effect.succeed(repository.pullRequest)
                        : Effect.fail(
                              new CommentError({
                                  message: `${pullRequest.owner}/${pullRequest.name}#${pullRequest.number} isn't a pull request this token can read.`,
                              })
                          )
                )
            );

    /** The pull request's node id and all its comments, page by page. */
    const pullRequestComments = Effect.fnUntraced(function* (pullRequest: PullRequestRef) {
        const comments: Array<typeof IssueCommentNode.Type> = [];
        let current = yield* page(pullRequest, null);
        for (;;) {
            for (const node of current.comments.nodes ?? []) if (node) comments.push(node);
            const { hasNextPage, endCursor } = current.comments.pageInfo;
            if (!hasNextPage || endCursor === null) break;
            current = yield* page(pullRequest, endCursor);
        }
        return { id: current.id, comments };
    });

    return PullRequestComments.of({
        find: (pullRequest, marker) =>
            pullRequestComments(pullRequest).pipe(
                Effect.map(({ comments }) =>
                    Option.fromNullishOr(
                        comments.find((comment) => comment.viewerDidAuthor && comment.body.includes(marker))
                    ).pipe(Option.map(({ id, body }) => ({ id, body })))
                )
            ),
        create: (pullRequest, body) =>
            Effect.gen(function* () {
                const { id: subjectId } = yield* page(pullRequest, null);
                const { addComment } = yield* github
                    .AddComment({ subjectId, body })
                    .pipe(Effect.mapError(fail("Could not comment on the pull request")));
                const id = addComment?.commentEdge?.node?.id;
                if (!id) return yield* new CommentError({ message: "GitHub didn't return the new comment." });
                return { id, body };
            }),
        update: (id, body) =>
            github
                .UpdateIssueComment({ id, body })
                .pipe(Effect.mapError(fail("Could not update the comment")), Effect.asVoid),
    });
});

/** Comments on pull requests, limited to the ones this credential wrote. */
export class PullRequestComments extends Context.Service<
    PullRequestComments,
    {
        /** The first comment on `pullRequest` that this credential wrote and that contains `marker`. */
        readonly find: (
            pullRequest: PullRequestRef,
            marker: string
        ) => Effect.Effect<Option.Option<Comment>, CommentError>;
        readonly create: (pullRequest: PullRequestRef, body: string) => Effect.Effect<Comment, CommentError>;
        readonly update: (id: string, body: string) => Effect.Effect<void, CommentError>;
    }
>()("@party-stack/pr-preview-comment/PullRequestComments") {
    /** GitHub's GraphQL API, authenticated with the `GITHUB_TOKEN` config value. */
    static readonly layerGitHub: Layer.Layer<PullRequestComments, never, HttpClient.HttpClient> =
        Layer.unwrap(
            Config.String("GITHUB_GRAPHQL_URL").pipe(
                Config.withDefault("https://api.github.com/graphql"),
                Effect.map((url) =>
                    Layer.effect(PullRequestComments, makeGitHub).pipe(
                        Layer.provide(GitHub.layer),
                        Layer.provide(GraphQLProtocol.layerHttp({ url }))
                    )
                ),
                Effect.orDie
            )
        );

    /** Comments kept in memory, all written by this credential, for tests. */
    static readonly layerMemory = Layer.effect(
        PullRequestComments,
        Effect.gen(function* () {
            const comments = yield* Ref.make<ReadonlyArray<Comment & { readonly pullRequest: string }>>([]);
            const ids = yield* Ref.make(0);
            const key = (pullRequest: PullRequestRef) =>
                `${pullRequest.owner}/${pullRequest.name}#${pullRequest.number}`;
            return PullRequestComments.of({
                // Like a request to GitHub, a read lets other fibers run before the caller writes back.
                find: (pullRequest, marker) =>
                    Ref.get(comments).pipe(
                        Effect.tap(() => Effect.yieldNow),
                        Effect.map((all) =>
                            Option.fromNullishOr(
                                all.find(
                                    (comment) =>
                                        comment.pullRequest === key(pullRequest) &&
                                        comment.body.includes(marker)
                                )
                            ).pipe(Option.map(({ id, body }) => ({ id, body })))
                        )
                    ),
                create: (pullRequest, body) =>
                    Ref.updateAndGet(ids, (n) => n + 1).pipe(
                        Effect.map((n) => ({ id: `comment-${n}`, body })),
                        Effect.tap((comment) =>
                            Ref.update(comments, (all) => [
                                ...all,
                                { ...comment, pullRequest: key(pullRequest) },
                            ])
                        )
                    ),
                update: (id, body) =>
                    Ref.update(comments, (all) =>
                        all.map((comment) => (comment.id === id ? { ...comment, body } : comment))
                    ),
            });
        })
    );
}
