---
"@party-stack/runtime": minor
---

Runtime.make now requires a Scope and supplies a shared Scheduler for managing typed schedule instances and a SchedulerHost for scoped handler registration and dispatch. Platforms can supply a native Alarm or both services through RuntimeOptions.scheduling.

The default uses a process timer and the runtime's tables with a single owner per partition. Persist one-shot or fixed-delay schedules, save a schedule and application data in one transaction, and start the host after registering handlers. Scope closure preserves durable wakes. Bounded dispatch passes track occurrence identity and attempts and protect newer schedule changes from stale completions.
