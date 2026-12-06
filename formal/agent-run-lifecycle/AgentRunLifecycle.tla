---- MODULE AgentRunLifecycle ----
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Producers, Workers, MaxAttempts, BugMode

VARIABLES
  dbStatus,
  errorKind,
  startedAt,
  pendingFinish,
  sandboxId,
  jobState,
  attempts,
  bullmqStalled,
  pState,
  pUsed,
  pAddedOrSawActive,
  pRetriedAdd,
  pMarkedFailed,
  wState,
  wOutcome,
  wRetryable,
  wAttempts,
  activeExec,
  rState,
  rSnapSandbox,
  rSnapPending,
  terminalOnStartedCount,
  startedTerminalStatus,
  overwrotePendingFinish,
  cancelRequested,
  reconciledAsLost

vars == <<
  dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
  jobState, attempts, bullmqStalled,
  pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
  wState, wOutcome, wRetryable, wAttempts, activeExec,
  rState, rSnapSandbox, rSnapPending,
  terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
  cancelRequested, reconciledAsLost
>>

TerminalStatuses == {"succeeded", "failed", "cancelled"}
ActiveJobStates == {"waiting", "active"}
GoneJobStates == {"none", "completed", "failed"}

IsNeverStartedFailure ==
  dbStatus = "failed" /\ errorKind = "infra" /\ ~startedAt

TerminalFinal ==
  dbStatus \in TerminalStatuses /\ ~IsNeverStartedFailure

TypeOK ==
  /\ dbStatus \in {"queued", "running", "succeeded", "failed", "cancelled"}
  /\ errorKind \in {"none", "infra", "runtime"}
  /\ startedAt \in BOOLEAN
  /\ pendingFinish \in {"none", "succeeded", "failed"}
  /\ sandboxId \in BOOLEAN
  /\ jobState \in {"none", "waiting", "active", "completed", "failed"}
  /\ attempts \in 0..MaxAttempts
  /\ bullmqStalled \in BOOLEAN
  /\ pState \in [Producers -> {
       "idle", "get_job", "remove_stale", "recheck_after_remove",
       "add_job", "verify_after_add", "check_active_1", "mark_failed_then_recheck",
       "recheck_active_2", "mark_failed", "recover", "done_ok", "done_err"
     }]
  /\ pUsed \in [Producers -> BOOLEAN]
  /\ pAddedOrSawActive \in [Producers -> BOOLEAN]
  /\ pRetriedAdd \in [Producers -> BOOLEAN]
  /\ pMarkedFailed \in [Producers -> BOOLEAN]
  /\ wState \in [Workers -> {
       "idle", "initial_read", "claim_tx", "publish_started",
       "attach_sandbox", "run_sandbox", "will_retry_requeue",
       "handoff_pending", "finalize"
     }]
  /\ wOutcome \in [Workers -> {"none", "succeeded", "failed", "cancelled"}]
  /\ wRetryable \in [Workers -> BOOLEAN]
  /\ wAttempts \in [Workers -> 0..MaxAttempts]
  /\ activeExec \subseteq Workers
  /\ rState \in {"idle", "running_read", "running_cleanup", "running_finalize", "queued_finalize"}
  /\ rSnapSandbox \in BOOLEAN
  /\ rSnapPending \in {"none", "succeeded", "failed"}
  /\ terminalOnStartedCount \in 0..3
  /\ startedTerminalStatus \in {"none", "succeeded", "failed", "cancelled"}
  /\ overwrotePendingFinish \in BOOLEAN
  /\ cancelRequested \in BOOLEAN
  /\ reconciledAsLost \in BOOLEAN

Init ==
  /\ dbStatus = "queued"
  /\ errorKind = "none"
  /\ startedAt = FALSE
  /\ pendingFinish = "none"
  /\ sandboxId = FALSE
  /\ jobState = "none"
  /\ attempts = 0
  /\ bullmqStalled = FALSE
  /\ pState = [p \in Producers |-> IF p = "P1" THEN "get_job" ELSE "idle"]
  /\ pUsed = [p \in Producers |-> (p = "P1")]
  /\ pAddedOrSawActive = [p \in Producers |-> FALSE]
  /\ pRetriedAdd = [p \in Producers |-> FALSE]
  /\ pMarkedFailed = [p \in Producers |-> FALSE]
  /\ wState = [w \in Workers |-> "idle"]
  /\ wOutcome = [w \in Workers |-> "none"]
  /\ wRetryable = [w \in Workers |-> FALSE]
  /\ wAttempts = [w \in Workers |-> 0]
  /\ activeExec = {}
  /\ rState = "idle"
  /\ rSnapSandbox = FALSE
  /\ rSnapPending = "none"
  /\ terminalOnStartedCount = 0
  /\ startedTerminalStatus = "none"
  /\ overwrotePendingFinish = FALSE
  /\ cancelRequested = FALSE
  /\ reconciledAsLost = FALSE

ProducerStartReplay(p) ==
  /\ p = "P2"
  /\ ~pUsed[p]
  /\ pState[p] = "idle"
  /\ dbStatus = "queued" \/ IsNeverStartedFailure
  /\ IF IsNeverStartedFailure
     THEN /\ dbStatus' = "queued"
          /\ errorKind' = "none"
          /\ reconciledAsLost' = FALSE
     ELSE UNCHANGED <<dbStatus, errorKind, reconciledAsLost>>
  /\ pState' = [pState EXCEPT ![p] = "get_job"]
  /\ pUsed' = [pUsed EXCEPT ![p] = TRUE]
  /\ pRetriedAdd' = [pRetriedAdd EXCEPT ![p] = FALSE]
  /\ pMarkedFailed' = [pMarkedFailed EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<
       startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pAddedOrSawActive,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested
     >>

ProducerGetJobOk(p) ==
  /\ pState[p] = "get_job"
  /\ \/ /\ jobState = "none"
        /\ pState' = [pState EXCEPT ![p] = "add_job"]
        /\ UNCHANGED pAddedOrSawActive
     \/ /\ jobState \in ActiveJobStates
        /\ pAddedOrSawActive' = [pAddedOrSawActive EXCEPT ![p] = TRUE]
        /\ pState' = [pState EXCEPT ![p] = "recover"]
     \/ /\ jobState \in {"completed", "failed"}
        /\ IF BugMode # "stuck_enqueue_failure" /\ BugMode # "enqueue_terminal_dedup"
              /\ jobState = "completed" /\ TerminalFinal
           THEN pState' = [pState EXCEPT ![p] = "done_ok"]
           ELSE pState' = [pState EXCEPT ![p] = "remove_stale"]
        /\ UNCHANGED pAddedOrSawActive
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerGetJobErr(p) ==
  /\ pState[p] = "get_job"
  /\ pState' = [pState EXCEPT ![p] = IF BugMode = "stuck_enqueue_failure" THEN "mark_failed" ELSE "done_err"]
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerRemoveStaleOk(p) ==
  /\ pState[p] = "remove_stale"
  /\ IF jobState \in {"completed", "failed"}
     THEN jobState' = "none"
     ELSE UNCHANGED jobState
  /\ pState' = [pState EXCEPT ![p] = "add_job"]
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       attempts, bullmqStalled,
       pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerRemoveStaleErr(p) ==
  /\ pState[p] = "remove_stale"
  /\ pState' = [pState EXCEPT ![p] = "recheck_after_remove"]
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerRecheckAfterRemove(p) ==
  /\ pState[p] = "recheck_after_remove"
  /\ \/ /\ jobState \in ActiveJobStates
        /\ pAddedOrSawActive' = [pAddedOrSawActive EXCEPT ![p] = TRUE]
        /\ pState' = [pState EXCEPT ![p] = "recover"]
     \/ /\ BugMode # "stuck_enqueue_failure" /\ BugMode # "enqueue_terminal_dedup"
        /\ jobState = "none"
        /\ pState' = [pState EXCEPT ![p] = "add_job"]
        /\ UNCHANGED pAddedOrSawActive
     \/ /\ BugMode # "stuck_enqueue_failure" /\ BugMode # "enqueue_terminal_dedup"
        /\ jobState = "completed" /\ TerminalFinal
        /\ pState' = [pState EXCEPT ![p] = "done_ok"]
        /\ UNCHANGED pAddedOrSawActive
     \/ /\ ~(jobState \in ActiveJobStates)
        /\ ~(BugMode # "stuck_enqueue_failure" /\ BugMode # "enqueue_terminal_dedup"
             /\ (jobState = "none" \/ (jobState = "completed" /\ TerminalFinal)))
        /\ pState' = [pState EXCEPT ![p] = IF BugMode = "stuck_enqueue_failure" THEN "mark_failed" ELSE "done_err"]
        /\ UNCHANGED pAddedOrSawActive
     \/ /\ pState' = [pState EXCEPT ![p] = IF BugMode = "stuck_enqueue_failure" THEN "mark_failed" ELSE "done_err"]
        /\ UNCHANGED pAddedOrSawActive
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerAddJobOk(p) ==
  /\ pState[p] = "add_job"
  /\ IF jobState = "none"
     THEN /\ jobState' = "waiting"
          /\ attempts' = 0
          /\ pAddedOrSawActive' = [pAddedOrSawActive EXCEPT ![p] = (BugMode = "enqueue_terminal_dedup")]
     ELSE IF jobState \in ActiveJobStates
     THEN /\ UNCHANGED <<jobState, attempts>>
          /\ pAddedOrSawActive' = [pAddedOrSawActive EXCEPT ![p] = (BugMode = "enqueue_terminal_dedup")]
     ELSE /\ UNCHANGED <<jobState, attempts, pAddedOrSawActive>>
  /\ pState' = [pState EXCEPT ![p] = IF BugMode = "enqueue_terminal_dedup" THEN "recover" ELSE "verify_after_add"]
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       bullmqStalled, pUsed, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerVerifyAfterAdd(p) ==
  /\ pState[p] = "verify_after_add"
  /\ \/ /\ jobState \in ActiveJobStates
        /\ pAddedOrSawActive' = [pAddedOrSawActive EXCEPT ![p] = TRUE]
        /\ pState' = [pState EXCEPT ![p] = "recover"]
        /\ UNCHANGED pRetriedAdd
     \/ /\ jobState = "completed" /\ TerminalFinal
        /\ pState' = [pState EXCEPT ![p] = "done_ok"]
        /\ UNCHANGED <<pAddedOrSawActive, pRetriedAdd>>
     \/ /\ jobState \in {"completed", "failed"}
        /\ ~(jobState = "completed" /\ TerminalFinal)
        /\ ~pRetriedAdd[p]
        /\ pRetriedAdd' = [pRetriedAdd EXCEPT ![p] = TRUE]
        /\ pState' = [pState EXCEPT ![p] = "remove_stale"]
        /\ UNCHANGED pAddedOrSawActive
     \/ /\ jobState \in {"completed", "failed"}
        /\ ~(jobState = "completed" /\ TerminalFinal)
        /\ pRetriedAdd[p]
        /\ pState' = [pState EXCEPT ![p] = "check_active_1"]
        /\ UNCHANGED <<pAddedOrSawActive, pRetriedAdd>>
     \/ /\ jobState = "none"
        /\ pState' = [pState EXCEPT ![p] = "check_active_1"]
        /\ UNCHANGED <<pAddedOrSawActive, pRetriedAdd>>
     \/ /\ pState' = [pState EXCEPT ![p] = "check_active_1"]
        /\ UNCHANGED <<pAddedOrSawActive, pRetriedAdd>>
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerAddJobErr(p) ==
  /\ pState[p] = "add_job"
  /\ \/ /\ jobState = "none"
        /\ jobState' = "waiting"
        /\ attempts' = 0
     \/ UNCHANGED <<jobState, attempts>>
  /\ pState' = [pState EXCEPT ![p] = "check_active_1"]
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       bullmqStalled, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerCheckActive1(p) ==
  /\ pState[p] = "check_active_1"
  /\ IF BugMode = "stuck_enqueue_failure"
     THEN \/ /\ jobState \in ActiveJobStates
             /\ pAddedOrSawActive' = [pAddedOrSawActive EXCEPT ![p] = TRUE]
             /\ pState' = [pState EXCEPT ![p] = "recover"]
          \/ /\ jobState \notin ActiveJobStates
             /\ pState' = [pState EXCEPT ![p] = "mark_failed_then_recheck"]
             /\ UNCHANGED pAddedOrSawActive
          \/ /\ pState' = [pState EXCEPT ![p] = "mark_failed"]
             /\ UNCHANGED pAddedOrSawActive
     ELSE \/ /\ jobState \in ActiveJobStates
             /\ pAddedOrSawActive' = [pAddedOrSawActive EXCEPT ![p] = TRUE]
             /\ pState' = [pState EXCEPT ![p] = "recover"]
          \/ /\ jobState = "completed"
             /\ pState' = [pState EXCEPT ![p] = IF TerminalFinal THEN "done_ok" ELSE "done_err"]
             /\ UNCHANGED pAddedOrSawActive
          \/ /\ jobState \in {"none", "failed"}
             /\ pState' = [pState EXCEPT ![p] = "mark_failed_then_recheck"]
             /\ UNCHANGED pAddedOrSawActive
          \/ /\ pState' = [pState EXCEPT ![p] = "done_err"]
             /\ UNCHANGED pAddedOrSawActive
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerMarkFailedThenRecheck(p) ==
  /\ pState[p] = "mark_failed_then_recheck"
  /\ IF dbStatus = "queued"
     THEN /\ dbStatus' = "failed"
          /\ errorKind' = "infra"
          /\ pMarkedFailed' = [pMarkedFailed EXCEPT ![p] = TRUE]
     ELSE UNCHANGED <<dbStatus, errorKind, pMarkedFailed>>
  /\ pState' = [pState EXCEPT ![p] = "recheck_active_2"]
  /\ UNCHANGED <<
       startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pAddedOrSawActive, pRetriedAdd,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerRecheckActive2(p) ==
  /\ pState[p] = "recheck_active_2"
  /\ IF BugMode = "stuck_enqueue_failure"
     THEN /\ \/ /\ jobState \in ActiveJobStates
                /\ pAddedOrSawActive' = [pAddedOrSawActive EXCEPT ![p] = TRUE]
                /\ pState' = [pState EXCEPT ![p] = "recover"]
             \/ /\ jobState \notin ActiveJobStates
                /\ pState' = [pState EXCEPT ![p] = "done_err"]
                /\ UNCHANGED pAddedOrSawActive
             \/ /\ pState' = [pState EXCEPT ![p] = "done_err"]
                /\ UNCHANGED pAddedOrSawActive
          /\ UNCHANGED <<dbStatus, errorKind, reconciledAsLost>>
     ELSE /\ \/ /\ jobState \in ActiveJobStates
                /\ pAddedOrSawActive' = [pAddedOrSawActive EXCEPT ![p] = TRUE]
                /\ pState' = [pState EXCEPT ![p] = "recover"]
                /\ UNCHANGED <<dbStatus, errorKind, reconciledAsLost>>
             \/ /\ jobState = "completed"
                /\ IF pMarkedFailed[p] /\ IsNeverStartedFailure
                   THEN /\ dbStatus' = "queued"
                        /\ errorKind' = "none"
                        /\ reconciledAsLost' = FALSE
                   ELSE UNCHANGED <<dbStatus, errorKind, reconciledAsLost>>
                /\ pState' = [pState EXCEPT ![p] = "done_err"]
                /\ UNCHANGED pAddedOrSawActive
             \/ /\ jobState \in {"none", "failed"}
                /\ pState' = [pState EXCEPT ![p] = "done_err"]
                /\ UNCHANGED <<dbStatus, errorKind, reconciledAsLost, pAddedOrSawActive>>
             \/ /\ IF pMarkedFailed[p] /\ IsNeverStartedFailure
                   THEN /\ dbStatus' = "queued"
                        /\ errorKind' = "none"
                        /\ reconciledAsLost' = FALSE
                   ELSE UNCHANGED <<dbStatus, errorKind, reconciledAsLost>>
                /\ pState' = [pState EXCEPT ![p] = "done_err"]
                /\ UNCHANGED pAddedOrSawActive
  /\ UNCHANGED <<
       startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested
     >>

ProducerMarkFailed(p) ==
  /\ pState[p] = "mark_failed"
  /\ IF dbStatus = "queued"
     THEN /\ dbStatus' = "failed"
          /\ errorKind' = "infra"
     ELSE UNCHANGED <<dbStatus, errorKind>>
  /\ pState' = [pState EXCEPT ![p] = "done_err"]
  /\ UNCHANGED <<
       startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ProducerRecover(p) ==
  /\ pState[p] = "recover"
  /\ IF IsNeverStartedFailure
     THEN /\ dbStatus' = "queued"
          /\ errorKind' = "none"
          /\ reconciledAsLost' = FALSE
     ELSE UNCHANGED <<dbStatus, errorKind, reconciledAsLost>>
  /\ pState' = [pState EXCEPT ![p] = "done_ok"]
  /\ UNCHANGED <<
       startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested
     >>

CancelQueued ==
  /\ dbStatus = "queued"
  /\ dbStatus' = "cancelled"
  /\ errorKind' = "none"
  /\ UNCHANGED <<
       startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

CancelRemoveQueuedJob ==
  /\ dbStatus = "cancelled"
  /\ jobState = "waiting"
  /\ jobState' = "none"
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

CancelRunning ==
  /\ dbStatus = "running"
  /\ ~cancelRequested
  /\ cancelRequested' = TRUE
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       reconciledAsLost
     >>

BullMQStall ==
  /\ ~bullmqStalled
  /\ jobState = "active"
  /\ bullmqStalled' = TRUE
  /\ jobState' = "waiting"
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       attempts,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerPickJob(w) ==
  /\ wState[w] = "idle"
  /\ jobState = "waiting"
  /\ jobState' = "active"
  /\ wState' = [wState EXCEPT ![w] = "initial_read"]
  /\ wAttempts' = [wAttempts EXCEPT ![w] = attempts]
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wOutcome, wRetryable, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerInitialRead(w) ==
  /\ wState[w] = "initial_read"
  /\ IF dbStatus \in {"queued", "running"} \/ IsNeverStartedFailure
     THEN /\ wState' = [wState EXCEPT ![w] = "claim_tx"]
          /\ UNCHANGED jobState
     ELSE /\ wState' = [wState EXCEPT ![w] = "idle"]
          /\ IF jobState = "active" THEN jobState' = "completed" ELSE UNCHANGED jobState
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerClaimTx(w) ==
  /\ wState[w] = "claim_tx"
  /\ IF (IF BugMode = "worker_claim_running"
         THEN dbStatus \in {"queued", "running"}
         ELSE dbStatus = "queued") \/ IsNeverStartedFailure
     THEN /\ dbStatus' = "running"
          /\ startedAt' = TRUE
          /\ errorKind' = "none"
          /\ wState' = [wState EXCEPT ![w] = "publish_started"]
          /\ activeExec' = activeExec \cup {w}
          /\ UNCHANGED jobState
     ELSE /\ wState' = [wState EXCEPT ![w] = "idle"]
          /\ IF jobState = "active" THEN jobState' = "completed" ELSE UNCHANGED jobState
          /\ UNCHANGED <<dbStatus, errorKind, startedAt, activeExec>>
  /\ UNCHANGED <<
       pendingFinish, sandboxId,
       attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wOutcome, wRetryable, wAttempts,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerPublishStartedOk(w) ==
  /\ wState[w] = "publish_started"
  /\ wState' = [wState EXCEPT ![w] = "attach_sandbox"]
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerPublishStartedFail(w) ==
  /\ wState[w] = "publish_started"
  /\ IF dbStatus = "running"
     THEN /\ dbStatus' = "queued"
          /\ startedAt' = FALSE
     ELSE UNCHANGED <<dbStatus, startedAt>>
  /\ activeExec' = activeExec \ {w}
  /\ wState' = [wState EXCEPT ![w] = "idle"]
  /\ IF jobState = "active"
     THEN IF wAttempts[w] + 1 < MaxAttempts
          THEN /\ attempts' = wAttempts[w] + 1
               /\ jobState' = "waiting"
          ELSE /\ UNCHANGED attempts
               /\ jobState' = "failed"
     ELSE UNCHANGED <<jobState, attempts>>
  /\ UNCHANGED <<
       errorKind, pendingFinish, sandboxId,
       bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wOutcome, wRetryable, wAttempts,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerAttachSandbox(w) ==
  /\ wState[w] = "attach_sandbox"
  /\ sandboxId' = TRUE
  /\ wState' = [wState EXCEPT ![w] = "run_sandbox"]
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wOutcome, wRetryable, wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerSandboxOutcome(w) ==
  /\ wState[w] = "run_sandbox"
  /\ \/ /\ wOutcome' = [wOutcome EXCEPT ![w] = "succeeded"]
        /\ wRetryable' = [wRetryable EXCEPT ![w] = FALSE]
        /\ wState' = [wState EXCEPT ![w] = "finalize"]
     \/ /\ cancelRequested
        /\ wOutcome' = [wOutcome EXCEPT ![w] = "cancelled"]
        /\ wRetryable' = [wRetryable EXCEPT ![w] = FALSE]
        /\ wState' = [wState EXCEPT ![w] = "finalize"]
     \/ /\ wOutcome' = [wOutcome EXCEPT ![w] = "failed"]
        /\ wRetryable' = [wRetryable EXCEPT ![w] = FALSE]
        /\ wState' = [wState EXCEPT ![w] = "finalize"]
     \/ /\ wOutcome' = [wOutcome EXCEPT ![w] = "failed"]
        /\ wRetryable' = [wRetryable EXCEPT ![w] = TRUE]
        /\ IF wAttempts[w] + 1 < MaxAttempts
           THEN wState' = [wState EXCEPT ![w] = "will_retry_requeue"]
           ELSE wState' = [wState EXCEPT ![w] = "finalize"]
     \/ /\ wOutcome' = [wOutcome EXCEPT ![w] = "succeeded"]
        /\ wRetryable' = [wRetryable EXCEPT ![w] = FALSE]
        /\ wState' = [wState EXCEPT ![w] = "handoff_pending"]
     \/ /\ wOutcome' = [wOutcome EXCEPT ![w] = "failed"]
        /\ wRetryable' = [wRetryable EXCEPT ![w] = FALSE]
        /\ wState' = [wState EXCEPT ![w] = "handoff_pending"]
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wAttempts, activeExec,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerWillRetryRequeue(w) ==
  /\ wState[w] = "will_retry_requeue"
  /\ IF dbStatus = "running"
     THEN /\ dbStatus' = "queued"
          /\ startedAt' = FALSE
     ELSE UNCHANGED <<dbStatus, startedAt>>
  /\ activeExec' = activeExec \ {w}
  /\ wState' = [wState EXCEPT ![w] = "idle"]
  /\ wOutcome' = [wOutcome EXCEPT ![w] = "none"]
  /\ wRetryable' = [wRetryable EXCEPT ![w] = FALSE]
  /\ IF jobState = "active"
     THEN /\ attempts' = wAttempts[w] + 1
          /\ jobState' = "waiting"
     ELSE UNCHANGED <<jobState, attempts>>
  /\ UNCHANGED <<
       errorKind, pendingFinish, sandboxId,
       bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wAttempts,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerHandoffPending(w) ==
  /\ wState[w] = "handoff_pending"
  /\ IF dbStatus = "running"
     THEN pendingFinish' = wOutcome[w]
     ELSE UNCHANGED pendingFinish
  /\ activeExec' = activeExec \ {w}
  /\ wState' = [wState EXCEPT ![w] = "idle"]
  /\ wOutcome' = [wOutcome EXCEPT ![w] = "none"]
  /\ wRetryable' = [wRetryable EXCEPT ![w] = FALSE]
  /\ IF jobState = "active"
     THEN jobState' = "completed"
     ELSE UNCHANGED jobState
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, sandboxId,
       attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wAttempts,
       rState, rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

WorkerFinalize(w) ==
  /\ wState[w] = "finalize"
  /\ IF BugMode = "double_terminal_claim" \/ dbStatus = "running"
     THEN /\ dbStatus' = wOutcome[w]
          /\ errorKind' = IF wOutcome[w] = "failed" THEN "runtime" ELSE "none"
          /\ IF startedAt
             THEN /\ terminalOnStartedCount' = terminalOnStartedCount + 1
                  /\ IF startedTerminalStatus = "none"
                     THEN startedTerminalStatus' = wOutcome[w]
                     ELSE UNCHANGED startedTerminalStatus
             ELSE UNCHANGED <<terminalOnStartedCount, startedTerminalStatus>>
          /\ IF wRetryable[w] /\ jobState = "active"
             THEN jobState' = "failed"
             ELSE IF jobState = "active"
             THEN jobState' = "completed"
             ELSE UNCHANGED jobState
     ELSE /\ UNCHANGED <<dbStatus, errorKind, terminalOnStartedCount, startedTerminalStatus>>
          /\ IF jobState = "active"
             THEN jobState' = "completed"
             ELSE UNCHANGED jobState
  /\ activeExec' = activeExec \ {w}
  /\ wState' = [wState EXCEPT ![w] = "idle"]
  /\ wOutcome' = [wOutcome EXCEPT ![w] = "none"]
  /\ wRetryable' = [wRetryable EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<
       startedAt, pendingFinish, sandboxId,
       attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wAttempts,
       rState, rSnapSandbox, rSnapPending,
       overwrotePendingFinish, cancelRequested, reconciledAsLost
     >>

ReconcileRunningProbe ==
  /\ rState = "idle"
  /\ dbStatus = "running"
  /\ pendingFinish # "none" \/ startedAt
  /\ jobState \in GoneJobStates
  /\ rSnapSandbox' = sandboxId
  /\ rSnapPending' = pendingFinish
  /\ rState' = "running_read"
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ReconcileRunningRead ==
  /\ rState = "running_read"
  /\ IF dbStatus = "running"
        /\ sandboxId = rSnapSandbox
        /\ (pendingFinish = "none") = (rSnapPending = "none")
     THEN rState' = IF sandboxId THEN "running_cleanup" ELSE "running_finalize"
     ELSE rState' = "idle"
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ReconcileRunningCleanupOk ==
  /\ rState = "running_cleanup"
  /\ rState' = "running_finalize"
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ReconcileRunningCleanupFail ==
  /\ rState = "running_cleanup"
  /\ rState' = "idle"
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ReconcileRunningFinalize ==
  /\ rState = "running_finalize"
  /\ IF dbStatus = "running"
        /\ (BugMode = "pending_finish_overwrite"
            \/ IF rSnapPending = "none"
               THEN pendingFinish = "none"
               ELSE pendingFinish # "none")
     THEN /\ dbStatus' = IF rSnapPending = "none" THEN "failed" ELSE rSnapPending
          /\ errorKind' = IF rSnapPending = "none" THEN "infra"
                          ELSE IF rSnapPending = "failed" THEN "runtime" ELSE "none"
          /\ IF rSnapPending = "none" /\ pendingFinish # "none"
             THEN overwrotePendingFinish' = TRUE
             ELSE UNCHANGED overwrotePendingFinish
          /\ IF rSnapPending # "none"
             THEN pendingFinish' = "none"
             ELSE UNCHANGED pendingFinish
          /\ IF startedAt
             THEN /\ terminalOnStartedCount' = terminalOnStartedCount + 1
                  /\ IF startedTerminalStatus = "none"
                     THEN startedTerminalStatus' = IF rSnapPending = "none" THEN "failed" ELSE rSnapPending
                     ELSE UNCHANGED startedTerminalStatus
             ELSE UNCHANGED <<terminalOnStartedCount, startedTerminalStatus>>
          /\ IF pendingFinish = "none"
             THEN activeExec' = {}
             ELSE UNCHANGED activeExec
     ELSE UNCHANGED <<dbStatus, errorKind, pendingFinish, terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish, activeExec>>
  /\ rState' = "idle"
  /\ UNCHANGED <<
       startedAt, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts,
       rSnapSandbox, rSnapPending,
       cancelRequested, reconciledAsLost
     >>

ReconcileQueuedProbe ==
  /\ rState = "idle"
  /\ dbStatus = "queued"
  /\ jobState \in GoneJobStates
  /\ rState' = "queued_finalize"
  /\ UNCHANGED <<
       dbStatus, errorKind, startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rSnapSandbox, rSnapPending,
       terminalOnStartedCount, startedTerminalStatus, overwrotePendingFinish,
       cancelRequested, reconciledAsLost
     >>

ReconcileQueuedFinalize ==
  /\ rState = "queued_finalize"
  /\ IF dbStatus = "queued"
     THEN /\ dbStatus' = "failed"
          /\ errorKind' = "infra"
          /\ reconciledAsLost' = TRUE
          /\ IF startedAt
             THEN terminalOnStartedCount' = terminalOnStartedCount + 1
             ELSE UNCHANGED terminalOnStartedCount
     ELSE UNCHANGED <<dbStatus, errorKind, reconciledAsLost, terminalOnStartedCount>>
  /\ rState' = "idle"
  /\ UNCHANGED <<
       startedAt, pendingFinish, sandboxId,
       jobState, attempts, bullmqStalled,
       pState, pUsed, pAddedOrSawActive, pRetriedAdd, pMarkedFailed,
       wState, wOutcome, wRetryable, wAttempts, activeExec,
       rSnapSandbox, rSnapPending,
       startedTerminalStatus, overwrotePendingFinish, cancelRequested
     >>

Settled ==
  /\ \A p \in Producers : pState[p] \in {"idle", "done_ok", "done_err"}
  /\ \A w \in Workers : wState[w] = "idle"
  /\ rState = "idle"
  /\ jobState \notin ActiveJobStates
  /\ dbStatus # "running"

Done ==
  /\ Settled
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Producers :
       \/ ProducerStartReplay(p)
       \/ ProducerGetJobOk(p)
       \/ ProducerGetJobErr(p)
       \/ ProducerRemoveStaleOk(p)
       \/ ProducerRemoveStaleErr(p)
       \/ ProducerRecheckAfterRemove(p)
       \/ ProducerAddJobOk(p)
       \/ ProducerVerifyAfterAdd(p)
       \/ ProducerAddJobErr(p)
       \/ ProducerCheckActive1(p)
       \/ ProducerMarkFailedThenRecheck(p)
       \/ ProducerRecheckActive2(p)
       \/ ProducerMarkFailed(p)
       \/ ProducerRecover(p)
  \/ CancelQueued
  \/ CancelRemoveQueuedJob
  \/ CancelRunning
  \/ BullMQStall
  \/ \E w \in Workers :
       \/ WorkerPickJob(w)
       \/ WorkerInitialRead(w)
       \/ WorkerClaimTx(w)
       \/ WorkerPublishStartedOk(w)
       \/ WorkerPublishStartedFail(w)
       \/ WorkerAttachSandbox(w)
       \/ WorkerSandboxOutcome(w)
       \/ WorkerWillRetryRequeue(w)
       \/ WorkerHandoffPending(w)
       \/ WorkerFinalize(w)
  \/ ReconcileRunningProbe
  \/ ReconcileRunningRead
  \/ ReconcileRunningCleanupOk
  \/ ReconcileRunningCleanupFail
  \/ ReconcileRunningFinalize
  \/ ReconcileQueuedProbe
  \/ ReconcileQueuedFinalize
  \/ Done

Symmetry == Permutations(Workers)

Spec == Init /\ [][Next]_vars

NoDoubleExecution ==
  Cardinality(activeExec) <= 1

NoTerminalWhileUnconfirmed ==
  pendingFinish # "none" => dbStatus = "running"

NoPendingFinishOverwrite ==
  ~overwrotePendingFinish

AtMostOneTerminalWinner ==
  terminalOnStartedCount <= 1

TerminalMonotonic ==
  startedTerminalStatus # "none" => (dbStatus = startedTerminalStatus /\ startedAt)

NoStuckEnqueueFailure ==
  ( (\A p \in Producers : pState[p] \in {"idle", "done_ok", "done_err"})
    /\ (\A w \in Workers : wState[w] = "idle")
    /\ rState = "idle"
    /\ (\E p \in Producers : pState[p] = "done_ok")
    /\ jobState = "completed"
    /\ ~reconciledAsLost
  ) => ~(dbStatus = "failed" /\ errorKind = "infra" /\ ~startedAt)

EnqueueOkImpliesJobWasActive ==
  \A p \in Producers :
    (pState[p] = "done_ok" /\ dbStatus = "queued") => pAddedOrSawActive[p]

TerminalFinalView ==
  dbStatus \in TerminalStatuses /\ ~IsNeverStartedFailure

MainView ==
  <<
    dbStatus,
    IF dbStatus = "failed" THEN errorKind ELSE "none",
    startedAt,
    pendingFinish,
    IF TerminalFinalView /\ rState = "idle" THEN FALSE ELSE sandboxId,
    jobState,
    IF jobState \in ActiveJobStates THEN attempts ELSE 0,
    IF jobState \notin ActiveJobStates /\ (\A p \in Producers : pState[p] \in {"done_ok", "done_err"})
      THEN FALSE
      ELSE bullmqStalled,
    [p \in Producers |-> IF pState[p] \in {"done_ok", "done_err"} THEN "done" ELSE pState[p]],
    pUsed["P2"],
    wState,
    wOutcome,
    wRetryable,
    [w \in Workers |-> IF wState[w] = "idle" THEN 0 ELSE wAttempts[w]],
    activeExec,
    rState,
    IF rState = "running_read" THEN rSnapSandbox ELSE FALSE,
    IF rState \in {"running_read", "running_cleanup", "running_finalize"} THEN rSnapPending ELSE "none",
    terminalOnStartedCount,
    startedTerminalStatus,
    overwrotePendingFinish,
    IF TerminalFinalView /\ (\A w \in Workers : wState[w] \notin {"publish_started", "attach_sandbox", "run_sandbox"})
      THEN FALSE
      ELSE cancelRequested
  >>

FindingView ==
  <<
    dbStatus,
    IF dbStatus = "failed" THEN errorKind ELSE "none",
    startedAt,
    pendingFinish,
    sandboxId,
    jobState,
    attempts,
    bullmqStalled,
    pState,
    pUsed["P2"],
    pAddedOrSawActive,
    [p \in Producers |-> IF pState[p] \in {"idle", "done_ok", "done_err"} THEN FALSE ELSE pRetriedAdd[p]],
    [p \in Producers |-> IF pState[p] \in {"idle", "done_ok", "done_err"} THEN FALSE ELSE pMarkedFailed[p]],
    wState,
    wOutcome,
    wRetryable,
    [w \in Workers |-> IF wState[w] = "idle" THEN 0 ELSE wAttempts[w]],
    activeExec,
    rState,
    IF rState = "running_read" THEN rSnapSandbox ELSE FALSE,
    IF rState \in {"running_read", "running_cleanup", "running_finalize"} THEN rSnapPending ELSE "none",
    terminalOnStartedCount,
    startedTerminalStatus,
    overwrotePendingFinish,
    cancelRequested,
    reconciledAsLost
  >>

LifecycleView ==
  <<
    dbStatus,
    IF dbStatus = "failed" THEN errorKind ELSE "none",
    startedAt,
    pendingFinish,
    IF TerminalFinalView /\ rState = "idle" THEN FALSE ELSE sandboxId,
    jobState,
    IF jobState \in ActiveJobStates THEN attempts ELSE 0,
    IF jobState \notin ActiveJobStates /\ (\A p \in Producers : pState[p] \in {"done_ok", "done_err"})
      THEN FALSE
      ELSE bullmqStalled,
    pState,
    pUsed["P2"],
    [p \in Producers |->
      IF pState[p] = "done_err" \/ TerminalFinalView
      THEN FALSE
      ELSE pAddedOrSawActive[p]],
    [p \in Producers |-> IF pState[p] \in {"idle", "done_ok", "done_err"} THEN FALSE ELSE pRetriedAdd[p]],
    [p \in Producers |-> IF pState[p] \in {"idle", "done_ok", "done_err"} THEN FALSE ELSE pMarkedFailed[p]],
    wState,
    wOutcome,
    wRetryable,
    [w \in Workers |-> IF wState[w] = "idle" THEN 0 ELSE wAttempts[w]],
    activeExec,
    rState,
    IF rState = "running_read" THEN rSnapSandbox ELSE FALSE,
    IF rState \in {"running_read", "running_cleanup", "running_finalize"} THEN rSnapPending ELSE "none",
    terminalOnStartedCount,
    startedTerminalStatus,
    overwrotePendingFinish,
    IF TerminalFinalView /\ (\A w \in Workers : wState[w] \notin {"publish_started", "attach_sandbox", "run_sandbox"})
      THEN FALSE
      ELSE cancelRequested,
    IF IsNeverStartedFailure THEN reconciledAsLost ELSE FALSE
  >>

====
