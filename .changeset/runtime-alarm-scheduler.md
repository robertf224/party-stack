---
"@party-stack/runtime": minor
---

Runtime.make now requires a Scope and supplies one shared scheduler per runtime. Scheduler.layer exposes the same instance. Platforms can provide a native Alarm or an acquired SchedulerService through RuntimeOptions.scheduling. The default uses a scoped process timer and the runtime's tables.

Register handlers, ensure initial deadlines, then call start after startup wiring. Scope closure detaches code while preserving durable wakes. Explicit schedule, cancel and forget operations control stored deadlines. Bounded wake passes tolerate repeated delivery and protect newer schedule changes from stale completions. The built-in scheduler requires a single owner per storage partition.
