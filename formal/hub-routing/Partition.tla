-------------------------- MODULE Partition --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Spill, Broken, ExcludedFable
VARIABLE s
vars == <<s>>
Accounts == {1,2}
\* Equal account ranks. Rows give A/B weekly resets, A/B five-hour resets
\* and the expected first account. Zero means no reset evidence.
TimedCases == {
  <<1,2,2,1,1>>, <<2,1,1,2,2>>, <<1,1,1,2,1>>, <<1,1,2,1,2>>,
  <<1,1,1,1,1>>, <<0,0,1,2,1>>, <<0,0,2,1,2>> }
Untimed == <<0,0,0,0,0>>
Timed == s.clocks # Untimed
First == IF s.clocks[1] # s.clocks[2]
         THEN IF s.clocks[1] < s.clocks[2] THEN 1 ELSE 2
         ELSE IF s.clocks[3] <= s.clocks[4] THEN 1 ELSE 2
\* Timed accounts have equal weekly rank through allowed_warning. For the
\* representative model, timed caps mean a cooldown or Fable rejection only.
\* Untimed caps include the legacy thresholds. Known caps hold for the epoch,
\* but upstream can also refuse a candidate before the controller learns it.
Init == s=[aCap |-> FALSE, bCap |-> FALSE, clocks |-> Untimed, kind |-> "Fable",
 listed |-> Accounts, allowed |-> Accounts, excluded |-> {}, binding |-> 0, phase |-> "policy",
 pc |-> "idle", tried |-> {}, previousTop |-> 1]
Top == IF Timed THEN First ELSE IF s.kind="Fable" /\ s.aCap THEN 2 ELSE 1
\* The original split releases on recovery to A. With clocks either direction counts.
ReleaseOnChange == s.previousTop # Top /\ (Timed \/ Top=1)
ModelRefusals == {a \in Accounts: IF a=1 THEN s.aCap ELSE s.bCap}
Exclusion == ~(Spill /\ s.bCap)
PolicyExclusions ==
 IF Timed THEN IF ModelRefusals={First} THEN {First} ELSE {}
 ELSE IF s.kind="Other" /\ 2 \in s.listed /\ Exclusion THEN {1} ELSE {}
\* Inject a hard Fable block without changing the independent allowance oracle.
Fault == IF s.kind="Fable" /\ ExcludedFable \in Accounts THEN {ExcludedFable} ELSE {}
Policy == /\ s.phase="policy"
 /\ s'=[s EXCEPT !.excluded=PolicyExclusions \cup Fault, !.phase="release"]
Release == /\ s.phase="release"
 /\ s'=[s EXCEPT !.binding=IF ~Broken /\ (ReleaseOnChange \/ @ \in s.excluded) THEN 0 ELSE @,
    !.phase="ready"]
Start == /\ s.phase="ready" /\ s.pc="idle"
 /\ s'=[s EXCEPT !.pc="retry", !.tried={}]
Candidates == s.listed \ (s.excluded \cup s.tried)
UntimedPick == IF Candidates={} THEN 0 ELSE IF 1 \in Candidates /\ ~s.aCap THEN 1
 ELSE IF 2 \in Candidates THEN 2 ELSE 1
Pick == IF ~Timed THEN UntimedPick
        ELSE IF First \in Candidates THEN First
        ELSE IF Candidates={} THEN 0 ELSE 3-First
Retry == /\ s.pc="retry"
 /\ s'=IF Pick=0 THEN [s EXCEPT !.pc="failed"]
 ELSE IF Pick \in s.allowed THEN
   [s EXCEPT !.pc="served", !.binding=Pick]
 ELSE [s EXCEPT !.tried=@ \cup {Pick}]
\* Keep the session binding and remember the old priority before changing clocks.
Epoch == /\ s.phase="ready" /\ s.pc#"retry"
 /\ \E caps \in SUBSET Accounts, clocks \in TimedCases \cup {Untimed},
       kind \in {"Fable","Other"}:
    \E listed \in (IF clocks=Untimed /\ kind="Other" THEN {Accounts,{1}} ELSE {Accounts}):
    \E allowed \in SUBSET (listed \ caps):
    s'=[s EXCEPT !.previousTop=Top, !.aCap=(1 \in caps), !.bCap=(2 \in caps), !.clocks=clocks,
        !.kind=kind, !.listed=listed, !.allowed=allowed, !.phase="policy", !.pc="idle", !.tried={}]
Next == Policy \/ Release \/ Start \/ Retry \/ Epoch
Spec == Init /\ [][Next]_vars
NoFailWhileOtherAllowed == (Timed \/ s.kind="Fable" \/ 2 \notin s.listed \/ (Spill /\ s.bCap))
  => ~(s.pc="failed" /\ s.allowed#{})
TimedChoiceCorrect == Timed /\ s.phase="ready" =>
  LET top == s.clocks[5] IN
    /\ s.excluded = (IF ModelRefusals={top} THEN {top} ELSE {})
    /\ (s.pc="retry" /\ s.tried={} => Pick=(IF top \in s.excluded THEN 3-top ELSE top))
\* Timed priority legitimately sends non-Fable to A before B is capped.
NonFableOnlyAtCap == ~Timed /\ s.kind="Other" /\ s.phase="ready" /\ s.binding=1 =>
  2 \notin s.listed \/ (s.bCap /\ Spill)
RecoveredAfterRelease == s.phase="ready" =>
  /\ s.binding \notin s.excluded
  /\ (Timed /\ s.previousTop # s.clocks[5] /\ s.pc="idle" => s.binding=0)
=============================================================================
