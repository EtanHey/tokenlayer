# tokenlayer-steer (read-only)

Steer now fetches, ranks and optionally emits snapshots only. Neither `tick` nor
`HubClient.setPriority` can write priority. `--dry-run` remains accepted; every
run is read-only. The launchd template is Disabled with RunAtLoad and KeepAlive
false. Existing installations must be booted out by the deploying lead; changing
a template does not stop a loaded daemon. Even an older loaded template running
the new binary cannot write.

The single writer is `tokenlayer fable drain --account <email>`; see
[src/fable/README.md](../src/fable/README.md). This change has not been deployed.
