---
"@party-stack/ontology-replica": patch
---

A delivery-fed replica that restarts within `demand.idleRetentionMs` holds its previous run's demand idle again before it subscribes. It resumes with the same view, so its parent doesn't report rows the app is about to ask for again as gone and then send them once more.
