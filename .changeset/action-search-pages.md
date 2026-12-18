---
"@party-stack/foundry-ontology": minor
"@party-stack/ontology-replica": minor
---

Use `readFoundryActionTypePage` from `@party-stack/foundry-ontology/meta` to preview action types while a catalog downloads. Each cancellable request reads one page with optional text and object filters. Live action queries ordered by display name can also use the name tie-breaker without losing the leading-window optimization.

On a backend-owning replica, opt in with `demand.canLoadWindowIndependently` to let a cold ordered window load alongside a broader download. Approve only requests the source can bound, including headroom and any cursor extension. Existing scheduling remains the default.
