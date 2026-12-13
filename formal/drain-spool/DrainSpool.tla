---------------------------- MODULE DrainSpool ----------------------------
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS Evict, Probe
VARIABLE s

\* Two full pages, one valid row each. Page id also identifies its stable token.
Init == s = [phase |-> "pre", popped |-> 0, disk |-> <<>>, sent |-> 0,
             reply |-> FALSE, written |-> {}, confirmed |-> {},
             stored |-> {}, remembered |-> {}, duplicate |-> FALSE,
             healthy |-> FALSE]

\* drainOnce: pre-flush, destructive GETs, post-flush. Empty GETs are folded.
Pop ==
    /\ s.phase = "get"
    /\ s.popped < 2
    /\ s' = [s EXCEPT !.popped = @ + 1, !.phase = "append"]
Persist ==
    /\ s.phase = "append"
    /\ s' = [s EXCEPT !.disk = Append(@, s.popped),
                       !.written = @ \cup {s.popped},
                       !.phase = IF s.popped = 2 THEN "post" ELSE "get"]

Flushing == s.phase \in {"pre", "post"}
Batch == s.disk[s.sent + 1]
Commit ==
    /\ Flushing /\ ~s.reply /\ s.sent < Len(s.disk)
    /\ s' = [s EXCEPT !.reply = TRUE,
                       !.duplicate = @ \/ (Batch \in (s.stored \ s.remembered)),
                       !.stored = @ \cup {Batch}, !.remembered = @ \cup {Batch}]
Ack ==
    /\ s.reply
    /\ s' = [s EXCEPT !.reply = FALSE, !.sent = @ + 1,
                       !.confirmed = @ \cup {Batch}]

\* flush's finally rewrites the entire acknowledged prefix only on loop exit.
\* Failure before commit OR loss of the response leaves the current batch.
Finish ==
    /\ Flushing
    /\ s' = [s EXCEPT !.disk = SubSeq(@, s.sent + 1, Len(@)),
                       !.sent = 0, !.reply = FALSE,
                       !.phase = IF s.phase = "pre" /\ s.popped < 2
                                 THEN "get" ELSE "pre"]
Drive == Pop \/ Persist \/ Commit \/ Ack \/ (s.sent = Len(s.disk) /\ Finish)
Fail == ~s.healthy /\ s.sent < Len(s.disk) /\ Finish

\* A process exit before rename retains even the already confirmed prefix.
Crash ==
    /\ ~s.healthy
    /\ s' = [s EXCEPT !.phase = "pre", !.sent = 0, !.reply = FALSE]
Forget ==
    /\ Evict
    /\ \E b \in s.remembered : s' = [s EXCEPT !.remembered = @ \ {b}]
Recover == ~s.healthy /\ s' = [s EXCEPT !.healthy = TRUE]
Next == Drive \/ Fail \/ Crash \/ Forget \/ Recover
Spec == Init /\ [][Next]_s
RetrySpec == Spec /\ WF_s(Drive)
FairSpec == RetrySpec /\ WF_s(Recover)

OnDisk == {s.disk[i] : i \in DOMAIN s.disk}
InHand == IF s.phase = "append" THEN {s.popped} ELSE {}
NoLoss == (1..s.popped) \subseteq InHand \cup OnDisk \cup s.stored
Durable == s.written \subseteq OnDisk \cup s.stored
AckBeforeRemoval == (s.written \ OnDisk) \subseteq s.confirmed
InsertOrder == s.confirmed \subseteq s.stored /\ s.stored \subseteq s.written
NoDuplicate == ~s.duplicate
Drained == <>[](s.popped = 2 /\ InHand = {} /\ s.disk = <<>> /\ s.written = s.stored)

\* Bun checks the same cuts: name, destructive pops, recoverable batches, commits.
Cuts == {<<"pop", 1, 0, 0>>, <<"commit", 2, 2, 1>>,
         <<"ack", 2, 2, 1>>, <<"error", 2, 1, 2>>}
AtCut == CASE Probe = "pop" -> s.phase = "append"
           [] Probe = "commit" -> s.reply /\ s.sent = 0
           [] Probe = "ack" -> ~s.reply /\ s.sent = 1
           [] OTHER -> s.phase = "pre" /\ s.disk = <<2>> /\ s.confirmed = {1}
MissingCut == ~(AtCut /\ <<Probe, s.popped, Len(s.disk), Cardinality(s.stored)>> \in Cuts)
=============================================================================
