--------------------------- MODULE HubRouting ---------------------------
EXTENDS Naturals, FiniteSets, Sequences
CONSTANTS Target, Scenario, ReleaseEnabled
VARIABLE s
vars == <<s>>
A == {1,2}
K == {"Fable","Other"}
M == {"7d","7d_oi"}
Relevant(k) == IF k="Fable" THEN M ELSE {"7d"}
Allowed(a,k) == \A m \in Relevant(k): s.quota[a][m] # "rejected"
Fresh(a,k) == \A m \in Relevant(k): s.age[a][m]=0 /\ s.obs[a][m] # "unknown"
Believed(a,k) == Fresh(a,k) /\ ~s.cool[a][k] /\ ~s.disabled[a] /\
                 \A m \in Relevant(k): s.obs[a][m] # "rejected"
AllFresh == \A a \in A: Fresh(a,"Fable")
ReplanLimit == 2
ReloadLimit == 5
RankFor(status, age, reset, clock) ==
 IF age=0 /\ status="rejected" /\ reset>clock THEN 1 ELSE 0
Projected(reset, clock) == IF reset>clock THEN reset ELSE reset+7
Rank(a) == RankFor(s.obs[a]["7d"],s.age[a]["7d"],s.seenReset[a]["7d"],s.clock)
Less(a,b) == Rank(a)<Rank(b) \/ (Rank(a)=Rank(b) /\
 (Projected(s.seenReset[a]["7d"],s.clock)<Projected(s.seenReset[b]["7d"],s.clock) \/
 (Projected(s.seenReset[a]["7d"],s.clock)=Projected(s.seenReset[b]["7d"],s.clock) /\ a<=b)))
Soon == CHOOSE a \in A: \A b \in A: Less(a,b)
\* Shared executable ordering cases: status A, age A, reset A, status B, age B, reset B, clock, winner.
OrderingCases == <<
 <<"allowed_warning",0,2,"unknown",1,1,0,2>>,
 <<"unknown",1,2,"allowed_warning",0,1,0,2>>,
 <<"rejected",0,1,"allowed_warning",0,2,0,2>>,
 <<"rejected",1,1,"allowed_warning",0,2,0,1>>,
 <<"unknown",1,2,"unknown",1,1,0,2>>,
 <<"allowed_warning",1,1,"allowed_warning",1,2,1,2>>,
 <<"rejected",0,1,"allowed_warning",0,2,1,2>>,
 <<"unknown",1,1,"unknown",1,1,0,1>> >>
OrderingTableCorrect == \A i \in 1..Len(OrderingCases):
 LET r == OrderingCases[i]
     x == RankFor(r[1],r[2],r[3],r[7])
     y == RankFor(r[4],r[5],r[6],r[7])
     winner == IF x<y \/ (x=y /\ Projected(r[3],r[7])<=Projected(r[6],r[7])) THEN 1 ELSE 2
 IN winner=r[8]
ASSUME OrderingTableCorrect
Desired(k) == Soon
Candidates == {a \in A: ~s.disabled[a] /\ s.kind \notin s.excluded[a] /\
                        ~s.cool[a][s.kind] /\ a \notin s.tried}
Pick == IF s.binding[s.kind] \in Candidates /\ s.ttl[s.kind]>0
 THEN s.binding[s.kind]
 ELSE IF Candidates={} THEN 0 ELSE CHOOSE a \in Candidates:
  \A b \in Candidates: s.priority[a]>s.priority[b] \/
                       (s.priority[a]=s.priority[b] /\ a<=b)
DisplayCandidates == {a \in A: (IF Target THEN Fresh(a,"Other") ELSE TRUE) /\
  s.obs[a]["7d"] \notin {"rejected","unknown"}}
DisplayWinner == IF DisplayCandidates={} THEN 0 ELSE
 CHOOSE a \in DisplayCandidates: \A b \in DisplayCandidates:
  s.priority[a]>s.priority[b] \/ (s.priority[a]=s.priority[b] /\
   (s.seenReset[a]["7d"]<s.seenReset[b]["7d"] \/
    (s.seenReset[a]["7d"]=s.seenReset[b]["7d"] /\ a<=b)))
Init == \E k \in K, b \in {0,1,2},
 weeks \in (IF Scenario \in {"selection","selection-aged"} THEN [A -> {"allowed_warning","rejected","unknown"}]
              ELSE {[a \in A |-> "allowed_warning"]}),
 ois \in (IF Scenario="selection" THEN [A -> {"allowed_warning","rejected"}]
            ELSE {[a \in A |-> IF Scenario \in {"cooling","midretry"} \/ (Scenario="model-quota" /\ a=1)
                  THEN "rejected" ELSE "allowed_warning"]}),
 resets \in (IF Scenario \in {"selection","selection-aged"} THEN [A -> {1,2}]
               ELSE {[a \in A |-> IF Scenario="model-quota" THEN a ELSE IF a=1 THEN 2 ELSE 1]}),
 cooling \in (IF Scenario="selection" THEN [A -> [K -> BOOLEAN]]
                ELSE {[a \in A |-> [j \in K |-> Scenario="model-quota" /\ a=1 /\ j="Fable"]]}):
 s=[quota |-> [a \in A |-> [m \in M |-> IF m="7d" THEN weeks[a] ELSE ois[a]]],
    reset |-> [a \in A |-> [m \in M |-> resets[a]]],
    obs |-> [a \in A |-> [m \in M |-> IF m="7d" THEN weeks[a] ELSE ois[a]]],
    seenReset |-> [a \in A |-> [m \in M |-> resets[a]]],
    age |-> [a \in A |-> [m \in M |-> 0]],
    priority |-> [a \in A |-> 0], excluded |-> [a \in A |-> {}],
    disabled |-> [a \in A |-> FALSE], cool |-> cooling,
    binding |-> [j \in K |-> IF j=k THEN b ELSE 0],
    ttl |-> [j \in K |-> IF j=k /\ b#0 THEN 1 ELSE 0],
    kind |-> k, pc |-> IF Scenario="convergence" THEN "idle" ELSE "pending",
    flight |-> 0, tries |-> 0, tried |-> {}, mode |-> "OFF", spill |-> "off",
    confirmed |-> FALSE, fable |-> FALSE, steer |-> TRUE, owner |-> "old",
    steerSeen |-> FALSE, ready |-> FALSE, lag |-> 0, inferred |-> [j \in K |-> 0], patch |-> "idle", releasing |-> 0, changed |-> 0,
    external |-> FALSE, resetDone |-> FALSE, expired |-> FALSE,
    restarted |-> FALSE, reloaded |-> FALSE, manual |-> FALSE,
    nextRequest |-> FALSE, clock |-> 0, routingTtl |-> 3600,
    top |-> 1, reloadPending |-> FALSE, releaseFrom |-> 1, rate |-> 0,
    budget |-> [a \in A |-> 0], badRelease |-> FALSE, badRate |-> FALSE,
    midRetry |-> FALSE, failedReload |-> FALSE,
    badChoice |-> FALSE, hadLiveBindingAtDispatch |-> FALSE, dispatchAllowed |-> FALSE, badFail |-> FALSE, badKnown |-> FALSE, badFable |-> FALSE, badSoon |-> FALSE,
    shownCurrent |-> [a \in A |-> [m \in M |-> FALSE]], shownAge |-> [a \in A |-> [m \in M |-> 0]],
    active |-> 0, badActive |-> FALSE, incident |-> FALSE,
    releaseFlight |-> FALSE, reloadFlight |-> FALSE, restartFlight |-> FALSE]
Handover == /\ Target /\ s.owner="old"
 /\ s'=[s EXCEPT !.fable=FALSE, !.steer=FALSE, !.owner="new"]
NewController == Target /\ s.owner="new"
Replan ==
 /\ NewController \/ (s.fable /\ s.mode#"AUTO")
 /\ LET healthy == (\A a \in A: Fresh(a,"Other"))
        top == Soon
        restrict == Believed(1,"Fable") \/
          (~Target /\ Fresh(1,"Fable") /\ s.obs[1]["7d_oi"]="rejected" /\
           (s.spill="off" \/ (s.spill="auto" /\ ~s.confirmed)))
    IN s'=[s EXCEPT
      !.ready=TRUE, !.lag=0,
      !.reloadPending=IF top#s.top THEN TRUE ELSE @,
      !.releaseFrom=IF top#s.top THEN s.top ELSE @, !.top=top,
      !.priority=[a \in A |-> IF NewController THEN (IF a=top THEN 100 ELSE 50)
        ELSE IF ~healthy \/ s.mode="OFF" THEN 0
        ELSE IF a=2 THEN 100 ELSE 50],
      !.excluded=[a \in A |->
        IF NewController THEN {}
        ELSE IF ~healthy \/ s.mode="OFF" THEN {}
        ELSE IF a=2 /\ restrict THEN {"Fable"} ELSE {}]]
SteerStart == /\ FALSE /\ ~s.steer /\ ~s.manual
 /\ s'=[s EXCEPT !.steer=TRUE]
SteerWrite == /\ FALSE /\ s.steer
 /\ s'=[s EXCEPT !.priority=[a \in A |-> IF a=Soon THEN 100 ELSE 50]]
ModeChange == /\ ~Target /\ s.changed<2
 /\ \E m \in {"OFF","ON","AUTO"}, p \in {"off","on","auto"}:
    s'=[s EXCEPT !.mode=m, !.spill=p, !.changed=@+1]
StopAndManual == /\ ~Target /\ ~s.manual
 /\ s'=[s EXCEPT !.fable=FALSE, !.steer=FALSE, !.manual=TRUE,
                  !.priority=[a \in A |-> IF a=1 THEN 100 ELSE 0]]
CleanWeekly == (\A a \in A: Fresh(a,"Other") /\ s.obs[a]["7d"]=s.quota[a]["7d"] /\
 s.seenReset[a]["7d"]=s.reset[a]["7d"])
EligibleWeekly == {a \in A: s.quota[a]["7d"]#"rejected" /\ ~s.cool[a][s.kind] /\ ~s.disabled[a]}
Dispatch == /\ s.pc="pending" /\ s.ready
 /\ LET a == Pick
        rebound == s.binding[s.kind]=0 \/ s.ttl[s.kind]=0 \/ s.binding[s.kind]#a
    IN IF a=0 THEN s'=[s EXCEPT !.pc="rejected",
      !.hadLiveBindingAtDispatch=IF s.tries=0 THEN (s.binding[s.kind]#0 /\ s.ttl[s.kind]>0) ELSE @,
      !.dispatchAllowed=IF s.tries=0 THEN (\E b \in A: Allowed(b,s.kind)) ELSE @,
      !.badFail=@ \/ (\E b \in A: Allowed(b,s.kind))]
    ELSE s'=[s EXCEPT !.pc="inFlight", !.flight=a, !.tries=@+1,
      !.hadLiveBindingAtDispatch=IF s.tries=0 THEN (s.binding[s.kind]#0 /\ s.ttl[s.kind]>0) ELSE @,
      !.dispatchAllowed=IF s.tries=0 THEN (\E b \in A: Allowed(b,s.kind)) ELSE @,
      !.badChoice=@ \/ (s.tries=0 /\ s.lag=0 /\
        ~(s.binding[s.kind]#0 /\ s.ttl[s.kind]>0) /\ Candidates#{} /\
        (\E b \in Candidates: ~Less(a,b))),
      !.binding[s.kind]=a, !.ttl[s.kind]=1,
      !.badKnown=@ \/ (s.lag=0 /\ s.tries=0 /\ Fresh(a,s.kind) /\
                        \E m \in Relevant(s.kind): s.obs[a][m]="rejected"),
      !.badFable=@ \/ (s.lag=0 /\ rebound /\ s.kind="Fable" /\ AllFresh /\
                       Soon=1 /\ a#1),
      !.badSoon=@ \/ (s.lag=0 /\ rebound /\ s.kind="Other" /\ AllFresh /\ a#Soon),
      !.incident=@ \/ (~Target /\ s.kind="Other" /\ rebound /\ s.expired /\ s.binding[s.kind]#0 /\ s.ttl[s.kind]=0 /\
        s.priority[1]=s.priority[2] /\ Allowed(a,"Other") /\
        (\E b \in A: Allowed(b,"Other") /\ s.reset[b]["7d"]<s.reset[a]["7d"]) /\
        s.active#0 /\ s.active#a /\ s.shownCurrent[s.active]["7d"] /\
        s.age[s.active]["7d"]>0)]
Finish == /\ Scenario \notin {"selection","selection-aged","model-quota"} /\ s.pc="inFlight"
 /\ LET a == s.flight IN s'=[s EXCEPT
    !.pc=IF Allowed(a,s.kind) THEN "served" ELSE IF s.tries=4 THEN "rejected" ELSE "pending",
    !.badFail=@ \/ (~Allowed(a,s.kind) /\ s.tries=4 /\ \E b \in A: Allowed(b,s.kind)),
    !.lag=ReplanLimit,
    !.budget[a]=IF s.kind="Fable" /\ ~Allowed(a,s.kind) THEN @+1 ELSE @,
    !.tried=IF Allowed(a,s.kind) THEN @ ELSE @ \cup {a},
    !.binding[s.kind]=IF Allowed(a,s.kind) THEN @ ELSE 0,
    !.cool[a][s.kind]=IF Allowed(a,s.kind) THEN @ ELSE TRUE,
    !.obs[a]=[m \in M |-> IF m \in Relevant(s.kind) THEN s.quota[a][m] ELSE s.obs[a][m]],
    !.seenReset[a]=[m \in M |-> IF m \in Relevant(s.kind) THEN s.reset[a][m] ELSE s.seenReset[a][m]],
    !.age[a]=[m \in M |-> IF m \in Relevant(s.kind) THEN 0 ELSE s.age[a][m]],
    !.quota[a]=[m \in M |-> IF Allowed(a,s.kind) /\ m \in Relevant(s.kind)
      THEN IF s.quota[a][m]="allowed" THEN "allowed_warning" ELSE "rejected"
      ELSE s.quota[a][m]]]
NextRequest == /\ s.pc \in {"served","rejected","killed"} /\ ~s.nextRequest
 /\ \E k \in K: s'=[s EXCEPT !.kind=k, !.pc="pending", !.tries=0,
                               !.tried={}, !.nextRequest=TRUE]
Age(a,m) == /\ s.age[a][m]=0 /\ s'=[s EXCEPT !.age[a][m]=1, !.lag=ReplanLimit]
ResetClock == /\ s.clock<2 /\ s'=[s EXCEPT !.clock=@+1, !.lag=ReplanLimit]
Reset(a,m) == /\ ~s.resetDone /\ s.reset[a][m]<=s.clock
 /\ s'=[s EXCEPT !.resetDone=TRUE, !.quota[a][m]="allowed", !.reset[a][m]=@+7, !.budget[a]=0]
Expire == /\ ~s.expired /\ (\E k \in K: s.ttl[k]>0)
 /\ s'=[s EXCEPT !.expired=TRUE, !.ttl=[k \in K |-> 0]]
ExternalUse(a,m) == /\ ~s.external /\ s.quota[a][m]#"rejected"
 /\ s'=[s EXCEPT !.external=TRUE, !.quota[a][m]="rejected"]
CooldownEnds(a,k) == /\ s.cool[a][k] /\ s'=[s EXCEPT !.cool[a][k]=FALSE, !.lag=ReplanLimit, !.budget[a]=IF k="Fable" THEN 0 ELSE @]
Publish == s'=[s EXCEPT
 !.shownAge=s.age,
 !.shownCurrent=[a \in A |-> [m \in M |->
   IF Target THEN s.age[a][m]=0 /\ s.obs[a][m]#"unknown" ELSE TRUE]],
 !.active=DisplayWinner,
 !.badActive=@ \/ (DisplayWinner#0 /\ ~Fresh(DisplayWinner,"Other") /\
                   \A k \in K: s.binding[k]#DisplayWinner)]
ReloadRelease(ok) == /\ Target /\ ReleaseEnabled /\ s.ready /\ s.reloadPending /\ s.rate=0
 /\ (\E a \in A: a#s.releaseFrom /\ Fresh(a,"Other") /\ s.obs[a]["7d"]#"rejected" /\ ~s.disabled[a])
 /\ LET next == [s EXCEPT
      !.routingTtl=IF ok THEN (IF @=3600 THEN 3599 ELSE 3600) ELSE @,
      !.binding=IF ok /\ (IF s.routingTtl=3600 THEN 3599 ELSE 3600)#s.routingTtl THEN [k \in K |-> 0] ELSE @,
      !.reloadPending=IF ok THEN FALSE ELSE @, !.rate=ReloadLimit,
      !.failedReload=@ \/ ~ok,
      !.releaseFlight=@ \/ (s.pc="inFlight"),
      !.midRetry=@ \/ (s.pc="pending" /\ s.tries>0),
      !.pc=@]
    IN s'=[next EXCEPT
      !.badRelease=s.badRelease \/ next.pc#s.pc \/ next.flight#s.flight \/ next.tried#s.tried \/ next.cool#s.cool,
      !.badRate=s.badRate \/ s.rate>0]
RateTick == /\ s.rate>0 /\ s'=[s EXCEPT !.rate=@-1]
ConfigReload == /\ ~s.reloaded
 /\ s'=[s EXCEPT !.reloaded=TRUE, !.binding=[k \in K |-> 0],
                  !.reloadFlight=(s.pc="inFlight")]
Restart == /\ ~s.restarted
 /\ s'=[s EXCEPT !.restarted=TRUE, !.binding=[k \in K |-> 0],
   !.pc=IF s.pc="inFlight" THEN "killed" ELSE @,
   !.obs=[a \in A |-> [m \in M |-> "unknown"]],
   !.age=[a \in A |-> [m \in M |-> 1]], !.restartFlight=(s.pc="inFlight")]
Environment == (\E a \in A,m \in M: Age(a,m)) \/ ResetClock \/
 (\E a \in A,m \in M: Reset(a,m) \/ ExternalUse(a,m)) \/ Expire \/
 (\E a \in A,k \in K: CooldownEnds(a,k))
Release == \E ok \in BOOLEAN: ReloadRelease(ok)
SteerRead == /\ s.steer /\ s'= [s EXCEPT !.steerSeen=TRUE]
InferBindings == s'= [s EXCEPT !.inferred=s.binding]
LagTick == /\ s.lag>0 /\ IF s.lag=1 THEN Replan ELSE s'=[s EXCEPT !.lag=@-1]
Next == RateTick \/ SteerRead \/ LagTick \/ SteerStart \/ Dispatch \/ Finish \/ (IF Scenario="telemetry" THEN Publish ELSE FALSE) \/ Handover \/ Replan \/
 IF Scenario \in {"convergence","convergence-reliable","selection","selection-aged","model-quota"} THEN Release \/ (IF Scenario="selection-aged" THEN (\E a \in A: Age(a,"7d")) \/ ResetClock ELSE FALSE)
 ELSE IF Scenario \in {"cooling","midretry"} THEN Release \/ NextRequest \/ (\E a \in A,k \in K: CooldownEnds(a,k))
 ELSE IF Scenario="handover" THEN SteerWrite
 ELSE IF Scenario \in {"release","release-no-restart"} THEN Release \/ ConfigReload \/
   (IF Scenario="release" THEN Restart ELSE FALSE)
 ELSE IF Scenario="restart" THEN Restart
 ELSE IF Scenario="known" THEN NextRequest \/
   (\E a \in A,m \in M: ExternalUse(a,m)) \/
   (\E a \in A,k \in K: CooldownEnds(a,k))
 ELSE IF Scenario="release-race" THEN Release \/ (\E a \in A,m \in M: ExternalUse(a,m))
 ELSE IF Scenario="reset-race" THEN Release \/ NextRequest \/ ResetClock \/ (\E a \in A,m \in M: Reset(a,m) \/ ExternalUse(a,m))
 ELSE IF Scenario="dispatch-race" THEN Release \/ NextRequest \/ (\E a \in A,m \in M: ExternalUse(a,m))
 ELSE IF Scenario="progress" THEN Release \/ ConfigReload \/
   (\E a \in A,m \in M: ExternalUse(a,m))
 ELSE IF Scenario="telemetry" THEN (\E a \in A,m \in M: Age(a,m))
 ELSE Release \/ Environment \/ NextRequest \/ ModeChange \/ StopAndManual \/ SteerWrite
Spec == Init /\ [][Next]_vars /\ WF_vars(Dispatch) /\ WF_vars(Finish) /\
        WF_vars(Handover) /\ WF_vars(Replan) /\ WF_vars(Release)  /\
        SF_vars(ReloadRelease(TRUE)) /\ WF_vars(RateTick) /\ WF_vars(LagTick)
\* Monitors can read true quota. The controller's Rank/Replan never do.
FreshChoiceCorrect == ~s.badChoice
FableCoolingAdmission == \A a \in A: s.budget[a]<=1
ReleaseSafety == ~s.badRelease
ReloadRateLimit == ~s.badRate /\ s.rate \in 0..ReloadLimit
WitnessMidRetryReload == ~s.midRetry
WitnessReloadFailure == ~s.failedReload
BoundSessionFollowsBinding == ~(s.pc="inFlight" /\ s.tries=1 /\ s.hadLiveBindingAtDispatch /\ s.flight#Soon)
NeverBlocks == \A a \in A: ~s.disabled[a] /\ s.excluded[a]={}
NeverWaits == s.pc#"wait"
BoundedReplanLag == s.lag \in 0..ReplanLimit
ReplansWhenStable == (s.lag>0) ~> (s.lag=0)
NoFailOrWaitFromPreference == ~(s.pc="rejected" /\ s.dispatchAllowed)
NoFailWhileOtherAllowed == ~s.badFail
NoKnownRejectedFirstTry == ~s.badKnown
FablePreference == ~s.badFable
SoonestResetFirst == ~s.badSoon
RenderedCurrent(a,m) == s.shownCurrent[a][m] /\
                       (IF Target THEN s.age[a][m]=0 ELSE TRUE)
RenderedActive(a) == s.active=a /\ (IF Target THEN Fresh(a,"Other") ELSE TRUE)
NoStaleAsCurrent == \A a \in A,m \in M: s.age[a][m]>0 => ~RenderedCurrent(a,m)
NoFalseActive == ~s.badActive /\ (\A a \in A: RenderedActive(a) =>
 Fresh(a,"Other") \/ (\E k \in K: s.binding[k]=a))
SingleWriter == (IF s.fable THEN 1 ELSE 0) + (IF s.steer THEN 1 ELSE 0) +
                (IF s.owner="new" THEN 1 ELSE 0) <= 1
NoStrand == ((s.pc \in {"pending","inFlight"}) ~> (s.pc \in {"served","rejected"})) /\ []NoFailOrWaitFromPreference
ConvergesWhenFresh == (<>[]AllFresh) =>
 \A k \in K: (AllFresh /\ s.binding[k]#0 /\ s.binding[k]#Desired(k)) ~>
                  (s.binding[k]=0 \/ s.binding[k]=Desired(k))
NeverLeftDisabled == \A a \in A: s.disabled[a] ~> ~s.disabled[a]
WitnessSteerRunning == ~s.steerSeen
WitnessIncident == ~s.incident
WitnessReleaseInFlight == ~s.releaseFlight
WitnessReleaseCompleted == ~(s.releaseFlight /\ s.pc="served")
WitnessReloadInFlight == ~s.reloadFlight
WitnessRestartInFlight == ~s.restartFlight
WitnessEnableFailure == s.patch#"enableFailed"
WitnessDisableFailure == s.patch#"disableFailed"
WitnessCapFailure == ~(s.badFail /\ s.mode="ON" /\ s.obs[1]["7d_oi"]="rejected" /\
                        "Fable" \in s.excluded[2])
WitnessAutoRetains == ~(s.mode="AUTO" /\ "Fable" \in s.excluded[2])
WitnessStoppedExclusions == ~(s.manual /\ "Fable" \in s.excluded[2])
WitnessResetBound == ~(s.resetDone /\ \E k \in K: s.binding[k]#0 /\ s.ttl[k]>0)
=============================================================================
