-------------------------- MODULE Partition --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Spill, Broken, ExcludedFable
VARIABLE s
vars == <<s>>
Accounts == {1,2}
\* Epochs keep upstream allowance stable during one request/retry, as the
\* hub retry-reset race is an existing counterexample in HubRouting.tla.
\* Bindings survive epochs. Policy writes precede the rate-limited release.
Init == s=[aCap |-> FALSE, bCap |-> FALSE, excluded |-> TRUE,
 fableExcluded |-> [a \in Accounts |-> FALSE], binding |-> 0, phase |-> "policy", released |-> FALSE,
 pc |-> "idle", tried |-> {}, result |-> 0]
Exclusion == ~(Spill /\ s.bCap)
\* Policy never excludes Fable; ExcludedFable injects an F1 fault on A or B.
FableExclusion(a) == a=ExcludedFable
Allowed == {a \in Accounts: IF a=1 THEN ~s.aCap ELSE ~s.bCap}
Policy == /\ s.phase="policy"
 /\ s'=[s EXCEPT !.excluded=Exclusion,
   !.fableExcluded=[a \in Accounts |-> FableExclusion(a)], !.phase="release", !.released=FALSE]
Release == /\ s.phase="release"
 /\ s'=[s EXCEPT !.binding=IF s.excluded /\ ~Broken THEN 0 ELSE @,
   !.phase="ready", !.released=TRUE]
BindOther == /\ s.phase="ready" /\ s.pc="idle"
 /\ s'=[s EXCEPT !.binding=IF ~s.bCap THEN 2
    ELSE IF Spill /\ ~s.aCap /\ ~s.excluded THEN 1 ELSE 0]
StartFable == /\ s.phase="ready" /\ s.pc="idle"
 /\ s'=[s EXCEPT !.pc="retry", !.tried={}, !.result=0]
Candidates == {a \in Accounts: ~s.fableExcluded[a]} \ s.tried
Pick == IF Candidates={} THEN 0 ELSE IF 1 \in Candidates /\ ~s.aCap THEN 1
 ELSE IF 2 \in Candidates THEN 2 ELSE 1
Retry == /\ s.pc="retry"
 /\ s'=IF Pick=0 THEN [s EXCEPT !.pc="failed"]
 ELSE IF Pick \in Allowed THEN [s EXCEPT !.pc="served", !.result=Pick]
 ELSE [s EXCEPT !.tried=@ \cup {Pick}]
Epoch == /\ s.phase="ready" /\ s.pc#"retry"
 /\ \E a,b \in BOOLEAN: s'=[s EXCEPT !.aCap=a, !.bCap=b,
    !.phase="policy", !.released=FALSE, !.pc="idle"]
Next == Policy \/ Release \/ BindOther \/ StartFable \/ Retry \/ Epoch
Spec == Init /\ [][Next]_vars
NoFailWhileOtherAllowed == ~(s.pc="failed" /\ Allowed#{})
NonFableOnlyAtCap == s.phase="ready" /\ s.binding=1 => s.bCap /\ Spill
RecoveredAfterRelease == s.released /\ ~s.bCap => s.binding#1
=============================================================================
