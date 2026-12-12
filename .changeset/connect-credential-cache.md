---
"@party-stack/connect": patch
---

An acquired connection decrypts its saved credential once and reuses it until the credential changes, instead of decrypting it again for every request. Each request still reads the saved connection, so a disconnect, renewal or rotation takes effect on the next request. Decryption took 0.6–2.2 s per request on a mobile JS engine.
