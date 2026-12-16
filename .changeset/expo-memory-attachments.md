---
"@party-stack/expo-runtime": patch
---

Read cached attachments in Expo's memory runtime once per playback and emit bounded chunks. This avoids copying the full attachment for each chunk on Hermes.
