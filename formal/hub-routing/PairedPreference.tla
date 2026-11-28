------------------------ MODULE PairedPreference ------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS DrainEnabled, Mirror
VARIABLE s
vars == <<s>>
Accounts == {1,2}
Lanes == {"drain","baseline"}
\* A shared environment and lockstep attempt rounds. Quota is weekly for Other.
\* B's last successful Fable response was allowed_warning and exhausted its
\* weekly quota; this is reachable through Finish in HubRouting, not an oracle.
Init == s=[allowed |-> [a \in Accounts |-> a=(IF Mirror THEN 2 ELSE 1)],
 obs |-> [a \in Accounts |-> "allowed_warning"],
 reset |-> [a \in Accounts |-> IF a=1 THEN 2 ELSE 1],
 pc |-> [l \in Lanes |-> "pending"], flight |-> [l \in Lanes |-> 0],
 tried |-> [l \in Lanes |-> {}],
 admittedAllowed |-> [l \in Lanes |-> FALSE],
 firstRound |-> TRUE, completedRound |-> FALSE, externalUsed |-> FALSE,
 changed |-> FALSE]
Priority(l,a) == IF l="drain" /\ DrainEnabled THEN (IF a=2 THEN 100 ELSE 50) ELSE 0
Candidates(l) == Accounts \ s.tried[l]
Pick(l) == IF Candidates(l)={} THEN 0 ELSE CHOOSE a \in Candidates(l):
 \A b \in Candidates(l): Priority(l,a)>Priority(l,b) \/
  (Priority(l,a)=Priority(l,b) /\ a<=b)
DispatchRound == /\ \E l \in Lanes: s.pc[l]="pending"
 /\ s'=[s EXCEPT
   !.admittedAllowed=[l \in Lanes |-> IF s.firstRound THEN (\E a \in Accounts: s.allowed[a]) ELSE s.admittedAllowed[l]],
   !.pc=[l \in Lanes |-> IF s.pc[l]#"pending" THEN s.pc[l]
     ELSE IF Pick(l)=0 THEN "rejected" ELSE "inFlight"],
   !.flight=[l \in Lanes |-> IF s.pc[l]="pending" THEN Pick(l) ELSE s.flight[l]],
   !.changed=FALSE]
FinishRound == /\ \E l \in Lanes: s.pc[l]="inFlight"
 /\ s'=[s EXCEPT
   !.pc=[l \in Lanes |-> IF s.pc[l]#"inFlight" THEN s.pc[l]
     ELSE IF s.allowed[s.flight[l]] THEN "served" ELSE "pending"],
   !.tried=[l \in Lanes |-> IF s.pc[l]="inFlight" /\ ~s.allowed[s.flight[l]]
      THEN s.tried[l] \cup {s.flight[l]} ELSE s.tried[l]],
   !.firstRound=FALSE, !.completedRound=TRUE]
\* Same external rejection in BOTH lanes, after their first response and before
\* the next round. It never depends on which lane chose an account.
ExternalUse == /\ s.completedRound /\ ~s.externalUsed
 /\ s'=[s EXCEPT !.allowed[IF Mirror THEN 2 ELSE 1]=FALSE, !.externalUsed=TRUE]
Next == DispatchRound \/ FinishRound \/ ExternalUse
Spec == Init /\ [][Next]_vars /\ WF_vars(DispatchRound) /\ WF_vars(FinishRound)
NoFailOrWaitFromPreference == \A l \in {"drain"}:
 ~(s.admittedAllowed[l] /\ s.pc[l]="rejected")
BaselineNoWorseThanPreference == ~(s.pc["baseline"]="rejected" /\ s.pc["drain"]="served")
PreferenceNoWorseThanBaseline == ~(s.pc["drain"]="rejected" /\ s.pc["baseline"]="served")
=============================================================================
