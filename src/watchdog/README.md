# M4 hub watchdog (lead-installed)

Status: installation stays OFF until the lead completes live acceptance below.
This fix has injected-command policy proof only; real M4 recovery is NOT RUN.
The lead owns installation and live proof after merge in an orc-approved window
(restarting VPN interrupts all M4 Claude sessions).
No credentials, keychain, hub or Claude configuration are accessed.
Runtime requires macOS, an explicit deployment home matching the current user,
and the hub URL and peer from the private deployment brief. Policy tests default
to a reserved synthetic target; the runtime requires explicit target configuration.

The serial loop checks about every 30 seconds (plus bounded command time).
Either an HTTP response, including 401, or TSMP success means recovered.
Both must fail continuously for 60 eligible seconds before deciding to restart.
A default route, primary interface address and successful HTTPS HEAD to a public
host are required when both hub probes fail. Healthy samples still track wake
and network changes, but send no public HEAD and log no offline/grace rows.
Offline samples log `offline` and clear the eligible outage clock. The public probe uses a three-second curl timeout and five-second process
limit; route, address and wake reads have three-second limits.

A change to `kern.waketime`, the primary interface or its address starts a
three-minute grace. Startup also starts this grace, even with persisted outage
state. The outage clock starts on the first failing sample after grace ends.
Missing route/address or invalid wake information fails closed. Dark wake is
not classified using display/user-activity heuristics (those are not reliable
sleep indicators): wake grace and the internet gate provide the fallback.
The environment is refreshed after VPN service lookup before reserving a restart.

Before restarting, match the configured peer against DNSName or HostName in
Tailscale status (case-insensitive, ignoring a trailing DNS dot). It must be
Online, with BackendState Running and Self Online, for at least 60 seconds of
failing probes. Status is checked on every eligible failure sample. LastSeen is
ignored when Online is true: zero, missing or old values are normal for online
peers. An offline peer (or stale LastSeen while not Online) logs `hub_peer_offline`
and sends one informational alert per outage, without BLOCKED or VPN actions.
An absent or incomplete peer logs
`hub_peer_unknown`. Either diagnosis or unavailable status resets qualification;
a single online sample afterwards cannot restart. Qualification is process-local,
so daemon restarts cannot inherit it. Probe recovery resets alerts and give-up.
Peer diagnosis precedes backoff/give-up decisions.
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

## Limitations

An exit node can make a wedged tunnel look like no internet: the public HEAD
also traverses Tailscale and fails, so the watchdog suppresses recovery. The
current M4 deployment uses no exit node.

Opening the lid during a dark wake does not update `kern.waketime`. Interface
and address changes plus the internet gate cover network transitions; a lid-open
promotion on the same network has no separate full-wake grace signal. This is
not reliable sleep classification and remains part of lead-owned live acceptance.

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
Use Homebrew Bun, `/opt/homebrew/bin/bun`, the same path the deploy renderer pins.
Never use `~/.local/share/vite-plus/bin/bun`: that is a vite-plus shim, not Bun, and
`setup.sh drift` reports a watchdog built on it as drift.
Load in the logged-in user's GUI domain, without sudo. KeepAlive makes launchd
restart a failed loop with a 60-second throttle; the state preserves its budget.
To disable, the lead boots out this agent from that GUI domain, preserving logs/state.

## Lead-owned live acceptance

Keep the install OFF until the lead runs both checks with Etan in a coordinated
window: a real lid-close → move → open cycle (or Wi-Fi off/on) must cause zero
watchdog restarts while VPN On Demand reconnects by itself. Then a firewall block
of both hub probes (Etan's sudo required) must show the eligible wedged-tunnel
case still restarting and recovering. A simple VPN stop is insufficient: On
Demand reconnects before the watchdog's threshold.

Record the installed commit, commands, timings, logs/state and the observed
five-minute backoff in the private incident collab. Fake-runner tests establish
policy only; they do not prove sleep detection or macOS recovery.
