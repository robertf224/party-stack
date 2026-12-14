---
"@party-stack/runtime": minor
"@party-stack/ontology-storage": minor
---

Runtime.make now requires a Scope. It provides Scheduler for pending one-shot jobs and SchedulerHost for binding handlers and starting dispatch. Platforms can bind a native alarm at startup or supply their own scheduling services. Scheduler.periodic builds fixed-delay maintenance on one-shots.

The table-backed scheduler joins existing Tables and owned ontology storage transactions. The new afterCommit helper coalesces notifications for the successful transaction attempt so a rolled-back schedule cannot change the platform alarm.
