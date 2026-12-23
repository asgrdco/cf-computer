---
"@cloudflare/computer": minor
---

Read-only passthrough mounts are now visible to commands in a container: computerd serves their files on demand from the durable object, without copying them into the workspace store.
