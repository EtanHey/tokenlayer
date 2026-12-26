# tokenlayer-steer (read-only)

Steer fetches and ranks the accounts, and can print snapshots. It never writes a priority. `--dry-run` is still accepted
and changes nothing. The launchd template is Disabled, with RunAtLoad and KeepAlive false.

The only writer of priorities is the Fable controller ([how it chooses](../src/fable/README.md)). To turn it on and look
at it, on the M1:

```sh
bin/tokenlayer fable partition
bin/tokenlayer fable status --json
```

By default the earliest weekly reset goes first. A saved `--fable-on-a` split stays until `fable partition --reset-first`.
The Fable account is `TOKENLAYER_FABLE_ACCOUNT`, else the saved one, else the baseline account on the owner's own domain
if there is exactly one. The old recipe, `fable drain --account <email>`, is `partition` under another name and ignores
the address.
