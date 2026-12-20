/** Reuse the same typed queries in a one-time read, live handle or React hook. */
import { concat, eq, exists, related } from "../query.js";
import { query } from "./generated/query.js";

const postCard = query.fragment("Post", (post) => ({
    postId: post.postId,
    title: post.title,
    status: post.status,
}));
export const postList = query.from({ post: "Post" }).select(({ post }) => postCard(post));
export const postListWithAuthor = query.from({ post: "Post" }).select(({ post }) => ({
    ...postCard(post),
    author: query
        .from({ author: related(post, "author") })
        .select(({ author }) => ({ name: author.name }))
        .first(),
}));
export const commentFeed = query
    .from({ comment: "Comment" })
    .where(({ comment }) =>
        exists(
            query.from({ post: related(comment, "post") }).where(({ post }) => eq(post.status, "published"))
        )
    )
    .select(({ comment }) => ({
        commentId: comment.commentId,
        body: comment.body,
        post: query
            .from({ post: related(comment, "post") })
            .select(({ post }) => ({ title: post.title }))
            .first(),
        author: query
            .from({ author: related(comment, "author") })
            .select(({ author }) => ({ display: concat(author.name, " <", author.email, ">") }))
            .first(),
    }));
