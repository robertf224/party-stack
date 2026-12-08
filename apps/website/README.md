# Party Stack website

TanStack Start landing page and embedded Fumadocs at `/docs`. Built with the
workspace's shared Vite+ configuration and Cloudflare's Vite plugin.

```sh
pnpm install --filter @party-stack/website
pnpm exec vp run @party-stack/website#build
pnpm exec vp run @party-stack/website#dev
```

## Deploy to Cloudflare

Every push to `main` deploys the site. The Publish workflow runs `vp run deploy`
at the workspace root, which runs the whole CI graph first and then this
package's `deploy` task: `cf deploy` of the Build Output that `vp build` writes
to `.cloudflare/output`. The workflow authenticates with the
`CLOUDFLARE_API_TOKEN` repository secret, a Workers-edit token for the account
that owns `partystack.dev`.

`cloudflare.config.ts` configures the Worker, its account, and the
`partystack.dev` custom domain. Cloudflare manages the domain's DNS and
certificate. The live client demo runs in the visitor's browser and
SharedWorker; it needs no server database.

Each pull request from this repository also gets a Workers Preview named
`pr-<number>`: CI runs this package's `deploy-preview` task when the pull
request changes the site, and its link and QR code show up in the pull
request's preview comment (`@party-stack/pr-preview-comment`). The Preview
keeps its URL across the pull request's commits.

To deploy by hand, sign in to that account with the Cloudflare CLI, then run the
task:

```sh
pnpm --dir apps/website exec cf auth login
pnpm exec vp run @party-stack/website#deploy
```

MDX pages live in `content/docs`. The documentation separates implemented APIs
from design proposals. `src/lib/source.ts` defines the content collection;
`/api/search` serves its search index.

The site uses Fumadocs' exported precompiled stylesheet so it does not need to
upgrade the workspace Tailwind compiler to match Fumadocs' own build toolchain.
