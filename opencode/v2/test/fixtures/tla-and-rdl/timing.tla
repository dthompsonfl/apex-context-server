---- MODULE Timing ----------------
EXTENDS Naturals, Sequences
CONSTANTS N, deadline, clock
VARIABLES state, count
ASSUME count < N
Init == state = "idle" /\ count = 0
Start(step) == state = "idle" /\ count' = step
Tick == IF count < N THEN [count |-> count + 1] ELSE UNCHANGED count
Slow == INSTANCE TimingParams WITH N <- N
Fsm == [state |-> "run", count |-> count + 1]
====