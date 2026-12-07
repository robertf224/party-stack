# party-stack build cache

The [Vite+ remote task cache](https://viteplus.dev/guide/remote-caching) that party-stack's CI shares, at `https://build-cache.partystack.dev/projects/party-stack`. `src/worker.ts` declares it with `@party-stack/vite-plus-remote-cache`'s Alchemy resource. `alchemy.run.ts` deploys it as the `party-stack-build` stack.

- **Reads** are public, like the repository.
- **Uploads** come only from GitHub Actions runs on `main`, by OIDC. Pull requests read with `VP_REMOTE_CACHE=read`.
- **Retention:** entries stay for 30 days.

The Publish workflow deploys the `production` stage on every push to `main`, through the root `deploy` task, with the same Cloudflare token as the website and the `CLOUDFLARE_ACCOUNT_ID` Actions variable. It runs in the account that serves `partystack.dev`, and Alchemy keeps the stack's state in that account. To deploy by hand, create the profile once with `alchemy profile create party-stack`, logged in to that account, then run `vp run @party-stack/build-cache#deploy`. The task always uses the `party-stack` profile, so your default Alchemy login, which may belong to another account, is never used.
