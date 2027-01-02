# What the hub says when no account can serve, and what happens next

## What you see

| Message | Cause | What to do |
|---|---|---|
| `API Error: Request rejected (429) · … cooling down … (retry after 14h9m31s)` | Every account is used up. The time is the earliest one that comes back. | Nothing. T3 parks the thread, and it goes on when an account serves again, also when that is earlier. |
| `Failed to authenticate. API Error: 401 … cooling down …` | An account needs a new sign-in, and the others are used up. The time in the text is not the point: the sign-in brings an account back sooner. | Sign the account in on the hub: `~/Gits/tokenlayer/scripts/signin <email>`. Not `claude auth login`, which T3's own text suggests: that signs in the Mac, and the hub does not use it. |
| `API Error: 503 auth_unavailable: no auth available …` | As above, but the lost account's token no longer works at all. The hub answers this whatever its setting says. | The same sign-in. |

T3 parks a thread only for a 429. After a 401 or a 503 the thread has failed, and the wake job below continues it.
Only Claude goes through the hub, so Codex and the other agents never see these messages.

## How the hub knows which one to say

The hub gives one status when every account is cooling down: `routing.cooldown.status-code`, where 0 means 429. The Fable
controller on the M1 (`src/fable/answer.ts`) sets it to 401 while an enabled Claude account needs a sign-in, and back to
0 when none does. It does this as soon as the sign-in is lost (it looks every second), not at the first refusal, because
one early 429 with a long wait makes T3 hold every delegated child until that time. The rule for "needs a sign-in" is the
account check's own, so the alarm and the hub agree. An account that is disabled in the hub does not count.

The write changes the hub's config file, and an upgrade compares that file. So the controller takes the upgrade's run lock
first, and leaves the setting alone while an upgrade runs, is unfinished, or cannot be judged. It also leaves it alone when
the accounts cannot be read. It writes only on a change, reads the setting back, and never prints the hub's reply.

What reads the hub's status codes is not affected: the usage queue records the provider's own 429 with either setting, and
never records the hub's own refusals. That covers the recorder (`src/drain/record.ts`), the dashboard's 429 count
(`src/dashboard/server.ts`), the controller's history (`src/fable/history.ts`) and the account check. The probe after a hub
upgrade only asks whether a request succeeded.

## The wake job

`com.tokenlayer.wake` runs on both Macs every 45 s, without a model (`src/wake`). When an account serves a model again it
sends `Continue where you left off.` to the threads the hub's refusal stopped, once per return, and at most three messages in
one pass (those after a relaunch of T3 included). "Serves again" is a real sign from the controller
(`~/.config/tokenlayer/hub-serving.json` on the M1): the account is active, out of its cooldown, and a usage reading taken
after the outage began and after the account's last refusal shows room. A cooldown or a reset time that ran out is not enough,
so a return can be seen up to about five minutes late: the controller reads each account's usage that often, also while
none serves. A window that nobody has used since its reset reads as 0% with no reset time; that is room. A full session counts
also when only the reading's list of limits shows it. Only "serves again" looks at these two: what clears a cooldown or spends
a reset does not.

It only touches a thread that an agent made, whose last run ended in the hub's own refusal, that is not settled, archived
or going on, that nobody stopped, and that nobody snoozed (T3's own snooze for the refusal does not count as one). A delegated
child is continued like any other thread, unless its parent was stopped or is finished, or any thread above it is excluded.
Every other thread is named in the line below, never touched. Good to know:

- **A snooze that has ended counts for nothing.** An agent's stopped thread that you snoozed to 15:00 may go on at 15:01.
- **A snoozed parent does not hold its children.** Leads snooze themselves while they wait for a child, so the child is
  continued, and its result starts a turn in the parent.
- **T3's own settle does not count for a delegated child.** T3 settles a child by itself within a minute after its parent has
  the result, also when that result is "failed". A child that somebody settled stays settled.
- **A stopped thread stays stopped**, also one of the owner's: the line below does not name it.
- **A thread started with the `t3` command line or another app is not woken, but named.** T3 keeps the same marks whether the
  owner or an agent typed the command. The same goes for a thread that was moved here from the other Mac, and for one from
  before T3 that was imported into it. T3 has marked the threads that an agent launched since its nightly of 22 December;
  older ones are named too.
- **An agent's thread refused before the controller's record begins is left alone**, as nobody can say when its account came
  back. It is counted (`unsure` in the status, and in the line below).
- **Near its own time, a thread stopped by a 429 is left to T3**, from two minutes before the announced time (or the end of the
  snooze) until one minute after it, so that it does not get two messages. What is left is the moment, under a second, between
  the job's last look and its message: T3 has no "send only if nobody else has", so then a thread can get a second turn.
- **If the job retries a hub refusal and that turn is refused again in under 15 minutes**, threads waiting on the same
  return of that model wait for its next return. Threads on other returns of that model and turns cut by a restart
  wait only until the model returns again or 15 minutes have passed since the repeat refusal, whichever comes first.

The dry run says of every thread who started it. Of a parent on the other Mac only the title is known, so the exclude list finds it by title, not by project.

After a real 429, T3 itself starts no delegated child on that account until the announced time, not even one that got the
message. Restarting T3 frees such a child within a second. The job counts these children apart (`held`), so they are no
fault in the live check; one that has not started when the announced time is over is.

The M4 checks Codex and both Antigravity pools (Gemini and Claude/GPT) for idle weeks. Direct Claude accounts are excluded.
Two fresh weekly readings at least four minutes apart at 0% trigger a “reset landed, clock not started”
inbox line if both lack a reset or the reset moves with the readings about seven days ahead.
The job remembers each pool in `wake-clocks.json` and reminds orc every two hours while the week remains idle, leaving the first message to orc.

### The "account is back" line

The M4 adds one line for both Macs to the orc inbox at every return, also when there was nothing to wake:

```
ACCOUNT IS BACK since 11:34. The owner must open these 2 threads and type "continue" in each: on the M4 “Fix the door”; on
the M1 “Garden”. T3 itself continues 1 more thread at the announced time. Agents' threads sent the continue line: 3 on the
M4, 0 on the M1. 2 delegated children on the M4 are still held by T3 until 21:00; restarting T3 there frees them.
```

It names every stopped thread that nothing else will continue: the owner's own, and those that no mark of T3 gives to an agent
(above). So not every named thread is the owner's; some are leads that were started by command line. The rules are the same
for all: nobody has continued, stopped, settled, archived or snoozed it since the refusal. The exclude list says only what the
job may wake, so coach and usage threads are named too. A 429 thread is named when T3 will not go on with it by itself, or did
not at the announced time. With none to name it says so. A thread whose model no account serves yet is only counted; the line
of a later return names it. An agent's thread that the job leaves alone for a reason above is not named.

The line goes out when both Macs have looked, usually within two minutes, and at the latest 5 minutes after the return; a
Mac that could not be read by then is named as missing. (An M4 that slept through the return looks for 2 minutes first.)
Returns less than 5 minutes after the one that was told count as the same one, and a return from before the job's first run
is not told.

Titles are typed text, so the job cuts them to one line of 80 characters and defuses what the inbox could act on (`@name`, a
leading `#`, backticks). They are only in that line and in `wake-back.json` (mode 600), which the M4 reads from the M1.

Settings, `~/.config/tokenlayer/wake.json` on each Mac (every field may be left out, except `inbox` on the M4):

```json
{ "exclude": [{ "project": "coach" }, { "title": "coach" }, { "title": "usage" }], "inbox": "/absolute/path/of/the/orc/inbox" }
```

`exclude` matches a project's name or how a title starts, in any case; those three are the default, and a list here
replaces them. To see what the job would do and why, without sending or writing anything:

```sh
cd ~/.config/tokenlayer/app/current && TOKENLAYER_MACHINE=m1 bun src/wake/main.ts --dry-run   # m4 on the M4
```

### After a relaunch of T3

The job also notices when T3's server started anew, the app or the server alone, from the `pid` and `startedAt` in T3's
`server-runtime.json`. The M4 then adds one line to the orc inbox, for either Mac: `T3 RELAUNCHED on M1 at 11:34. Any hold
on new delegated children is gone.` and how many turns were cut, continued and left out. It reads the M1's record
(`wake-relaunch.json`: counts and times only) over ssh, because the M1's own relay to the inbox runs once an hour.

T3 continues most cut turns itself. Five minutes after the start the job continues the agents' threads that T3 left, if an
account serves. That wait is for cut turns only: a thread the hub refused goes on at the next pass once its account serves.
T3 marks a turn it cut as cancelled, with the note "Server shut down" or "Server restarted". A stop leaves a
request on the turn, even when the relaunch then cut it, so a thread that somebody stopped is never continued. Left alone
too: a turn that was finished, one that was waiting for a person's answer, and one that was cut again soon after it was
continued, which may be what takes the server down.

Each new server gets five minutes to resume older cuts too. The job keeps each open cut for up to 48 hours from
the original interruption and checks the thread again before sending. Older cuts, new cuts and account returns
share the same three messages per pass. If T3 starts anew during a pass, that pass sends nothing more and the next one
goes on. The inbox counts older open cuts separately. If T3's state is unreadable,
the job retries the missed interval on the next readable pass, even across another restart.

The job records the attempt before sending. If the sender starts but fails, the job keeps the original problem time
in `wake-status.json` and sends no second message for that turn. A later run or a decision to stop, settle or archive
the thread clears the problem. Reporting also ends when the cut leaves the 48-hour window or the refusal leaves
the eight-day window. The attempt stays in local `wake-memory.json`. A dry run identifies an unanswered send
by thread ID alone.

If the job reports `relaunch record unreadable`, it has kept `wake-relaunch.json` in `~/.config/tokenlayer` as it is and
continues no cut turn until the file is right again. Correct the text of that file; do not delete it. Without the file the
job takes the next look for its first one, and the turns that were cut before stay cut. Do it before T3 starts anew a second time
and within 48 hours of the cut. If the text cannot be corrected or it is too late, continue the cut threads by hand first
and delete the file after that. While the record is damaged, no `T3 RELAUNCHED` line comes for that Mac.

### Install

The controller first (it writes the file the job reads), then the M1, then the M4 with its `wake.json`:

```sh
scripts/deploy/setup.sh wake   # on each Mac, from the pinned release; ship.env says which Mac it is
```

The job runs the pinned release, so a new pin needs no reinstall; `setup.sh drift` shows when its plist changed. The live
ratchet row `hub_tells_the_truth` ([ratchet](ratchet.md)) watches all of this, and is red until the job runs on both Macs.
