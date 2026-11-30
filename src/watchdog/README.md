# M4 hub watchdog (lead-installed)

Status: uninstalled. Real M4 recovery proof is NOT RUN and belongs to the lead,
after merge in an orc-approved window (restarting VPN interrupts all M4 Claude sessions).
No credentials, keychain, hub or Claude configuration are accessed.
Runtime requires macOS, an explicit deployment home matching the current user,
and the hub URL and peer from the private deployment brief. Policy tests default
to a reserved synthetic target; the runtime requires explicit target configuration.

The serial loop checks about every 30 seconds (plus bounded command time).
Either an HTTP response, including 401, or TSMP success means recovered.
Both must fail continuously for 60 seconds before deciding to restart.
Before restarting, match the configured peer against DNSName or HostName in
Tailscale status (case-insensitive, ignoring a trailing DNS dot). An offline
peer, or a nonzero LastSeen older than five minutes, logs `hub_peer_offline`
and sends one informational alert per outage, without BLOCKED or VPN actions.
An absent or incomplete peer logs `hub_peer_unknown` without restarting.
Peer diagnosis precedes backoff/give-up decisions; probe recovery resets alerts.
Tailscale is resolved at its app executable, never through PATH.
NeedsLogin, expired keys, invalid status and missing/ambiguous VPN service IDs
produce BLOCKED alerts instead. No login command is launched automatically.

Each restart finds the current macsys VPN ID, reserves its attempt in an atomic
state file, stops it, waits for Disconnected for up to 10 seconds, then starts it
even if stop failed or the disconnect wait throws.
A failed stop or start alerts after the start attempt.
Every subprocess has a 12-second hard timeout. Attempts, including failed stops
and starts, are at least five minutes apart, even across process restarts and
recoveries. Three attempts in 30 minutes without recovery latch a BLOCKED state;
recovery clears that latch and the outage's attempt history. A corrupt state
file fails closed: preserve and inspect it rather than resetting the budget.

Files on the M4:

- `~/Library/Logs/tokenlayer/m4-hub-watchdog.jsonl`: probe changes, decisions,
  actions and recovery duration; rotates at 3 MiB to `.1` (one backup).
- `~/Library/Application Support/tokenlayer/m4-hub-watchdog-state.json`:
  atomic state, including `lastRestart` epoch milliseconds for a future dashboard.
- Existing orc outbox (absolute path supplied at installation):
  dated diagnostic lines, plus macOS notifications (BLOCKED only when action is
  needed). Missing outbox is an error;
  the watchdog never creates a substitute outbox. Launchd stderr reports fatal failures.

Recovery records include outage duration and time since the most recent attempt
in that outage (null if none). These are first-observed probe timings, accurate
to a loop interval; they are not server-side availability measurements.
The launchd stdout/stderr file is only for startup/fatal diagnostics; routine
telemetry goes to the bounded JSONL file. Only launchd should run this daemon;
do not start a second manual copy alongside it.

## Prepare locally; install on M4 only as the lead

```sh
mkdir -p docs.local/watchdog
bun test tests/watchdog
bun build --target=bun src/watchdog/runtime.ts --outfile docs.local/watchdog/m4-hub-watchdog.js
```

The lead copies that bundle to the M4's
`~/.config/tokenlayer/bin/m4-hub-watchdog.js` and substitutes
`__HOME__` with the M4 logged-in user's home, `__ORC_OUTBOX__` with the
existing outbox path from the private deployment brief, and `__BUN__` with the
absolute Bun path. Supply `__HUB_URL__` (HTTPS `/v1/models` endpoint) and
`__TAILSCALE_PEER__` from the private deployment brief in
`launchd/com.tokenlayer.m4-hub-watchdog.plist.template`, installing the result as
`~/Library/LaunchAgents/com.tokenlayer.m4-hub-watchdog.plist`.
Create `~/Library/Logs/tokenlayer` before loading the agent.
The Bun path was verified read-only from the M4's existing usage agent
during implementation: `$HOME/.local/share/vite-plus/bin/bun` (resolve `$HOME` before substitution).
Load in the logged-in user's GUI domain, without sudo. KeepAlive makes launchd
restart a failed loop with a 60-second throttle; the state preserves its budget.
To disable, the lead boots out this agent from that GUI domain, preserving logs/state.

## Lead-owned live acceptance

In the coordinated window, record preflight transport success and current state,
manually stop the dynamically discovered Tailscale VPN service, then observe
60 seconds of joint probe failure and the watchdog's stop/wait/start sequence.
Verify transport recovery and the JSONL outage/restart timings; inspect the
persisted last restart and confirm no extra attempts within five minutes.
Record exact installed commit, commands and timings in the incident collab.
Fake-runner tests establish policy only; they do not prove macOS recovery.
