Сюда кладутся только обезличенные образцы ответов (`*.sanitized.json`): без токенов, почты, id аккаунта и организации. Всё остальное в этой папке игнорируется git.

`cliproxy-usage-queue.sanitized.json` is synthetic, not a capture: four records in the shape of `GET /v0/management/usage-queue` (field names from CLIProxyAPI's `internal/redisqueue/plugin.go`), with made-up addresses on example.com only, fake keys and invented token counts.
