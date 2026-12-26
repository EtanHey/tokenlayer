# tokenlayer-steer (read-only)

Steer fetches and ranks the accounts, and can print snapshots. It never writes a priority. `--dry-run` is still accepted
and changes nothing. The launchd template is Disabled, with RunAtLoad and KeepAlive false.

The only writer of priorities is the Fable controller ([how it chooses](../src/fable/README.md)). To turn it on and look
at it, on the M1:

```sh
bin/tokenlayer fable partition
bin/tokenlayer fable status --json
```

The old recipe, `fable drain --account <email>`, is `partition` under another name and ignores the address. The Fable
account is `TOKENLAYER_FABLE_ACCOUNT`, else the saved one.
