---
"@party-stack/vite-plus-affected": patch
---

`vp-affected` runs a task only in the affected packages that define it, and runs nothing, successfully, when none does. Before, a change that reached no package with the task made `vp run` fail with "Task not found". It reads dependents from Vite+'s task graph, takes one task and passes the arguments after it to the task, as `vp run` does, and `--list` prints dependents too.
