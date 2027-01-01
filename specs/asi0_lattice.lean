/-
  ASI/0: Minimal Lattice-Native Async Background SI Algorithm
  Pure Lean 4 core (zero external imports, zero sorry).

  Fixes for disco- RSI:
  1. No hung single-slot lock: epoch-indexed monotone join (Lex Phase) + TTL zombie reclaim;
     late writes from dead workers at epoch e < cur.epoch are algebraically absorbed.
  2. No stacked open PRs (Autorun -> Close): single-slot dispatch refuses new starts while
     Queued | Leased | Verifying; finalize always transitions Verifying -> Merged | Closed.
  3. Fail-closed conflicts: Merged ⊔ Closed = Conflict (⊤), blocking gate & dispatch.
  4. Real-time H2A steering: Lex Mode (steerEpoch, Run ⊑ Hold ⊑ Cancel).
-/

namespace ASI0

inductive Phase where
  | idle
  | queued
  | leased
  | verifying
  | merged
  | closed
  | conflict
  deriving DecidableEq, Repr

def Phase.join : Phase → Phase → Phase
  | .conflict, _ => .conflict
  | _, .conflict => .conflict
  | .merged, .closed => .conflict
  | .closed, .merged => .conflict
  | .merged, _ => .merged
  | _, .merged => .merged
  | .closed, _ => .closed
  | _, .closed => .closed
  | .verifying, _ => .verifying
  | _, .verifying => .verifying
  | .leased, _ => .leased
  | _, .leased => .leased
  | .queued, _ => .queued
  | _, .queued => .queued
  | .idle, .idle => .idle

theorem Phase.join_idem (a : Phase) : Phase.join a a = a := by
  cases a <;> rfl

theorem Phase.join_comm (a b : Phase) : Phase.join a b = Phase.join b a := by
  cases a <;> cases b <;> rfl

theorem Phase.join_assoc (a b c : Phase) :
    Phase.join (Phase.join a b) c = Phase.join a (Phase.join b c) := by
  cases a <;> cases b <;> cases c <;> rfl

inductive Mode where
  | run
  | hold
  | cancel
  deriving DecidableEq, Repr

def Mode.join : Mode → Mode → Mode
  | .cancel, _ => .cancel
  | _, .cancel => .cancel
  | .hold, _ => .hold
  | _, .hold => .hold
  | .run, .run => .run

theorem Mode.join_idem (a : Mode) : Mode.join a a = a := by
  cases a <;> rfl

theorem Mode.join_comm (a b : Mode) : Mode.join a b = Mode.join b a := by
  cases a <;> cases b <;> rfl

theorem Mode.join_assoc (a b c : Mode) :
    Mode.join (Mode.join a b) c = Mode.join a (Mode.join b c) := by
  cases a <;> cases b <;> cases c <;> rfl

structure Lex (α : Type) where
  epoch : Nat
  val   : α
  deriving DecidableEq, Repr

def Lex.join {α : Type} (j : α → α → α) (x y : Lex α) : Lex α :=
  if x.epoch < y.epoch then y
  else if y.epoch < x.epoch then x
  else { epoch := x.epoch, val := j x.val y.val }

theorem Lex.join_idem {α : Type} (j : α → α → α) (hi : ∀ a, j a a = a) (x : Lex α) :
    Lex.join j x x = x := by
  cases x with
  | mk e v =>
    unfold Lex.join
    have h : ¬ (e < e) := Nat.lt_irrefl e
    simp [h, hi]

theorem Lex.join_comm {α : Type} (j : α → α → α) (hc : ∀ a b, j a b = j b a) (x y : Lex α) :
    Lex.join j x y = Lex.join j y x := by
  cases x with
  | mk ex vx =>
    cases y with
    | mk ey vy =>
      unfold Lex.join
      by_cases h1 : ex < ey
      · have h2 : ¬ (ey < ex) := Nat.lt_asymm h1
        simp [h1, h2]
      · by_cases h2 : ey < ex
        · simp [h1, h2]
        · have heq : ex = ey := Nat.le_antisymm (Nat.not_lt.mp h2) (Nat.not_lt.mp h1)
          subst heq
          simp [h1, hc]

theorem Lex.join_assoc {α : Type} (j : α → α → α)
    (ha : ∀ a b c, j (j a b) c = j a (j b c)) (x y z : Lex α) :
    Lex.join j (Lex.join j x y) z = Lex.join j x (Lex.join j y z) := by
  cases x with
  | mk ex vx =>
    cases y with
    | mk ey vy =>
      cases z with
      | mk ez vz =>
        unfold Lex.join
        by_cases hxy : ex < ey
        · by_cases hyz : ey < ez
          · have hxz : ex < ez := Nat.lt_trans hxy hyz
            simp [hxy, hyz, hxz]
          · by_cases hzy : ez < ey
            · simp [hxy, hyz, hzy]
            · have heq : ey = ez := Nat.le_antisymm (Nat.not_lt.mp hzy) (Nat.not_lt.mp hyz)
              subst heq
              simp [hxy, hyz, hzy]
        · by_cases hyx : ey < ex
          · by_cases hxz : ex < ez
            · have hyz : ey < ez := Nat.lt_trans hyx hxz
              simp [hxy, hyx, hxz, hyz]
            · by_cases hzx : ez < ex
              · by_cases hyz : ey < ez
                · simp [hxy, hyx, hxz, hzx, hyz]
                · by_cases hzy : ez < ey
                  · simp [hxy, hyx, hxz, hzx, hyz, hzy]
                  · have heq : ey = ez := Nat.le_antisymm (Nat.not_lt.mp hzy) (Nat.not_lt.mp hyz)
                    subst heq
                    simp [hxy, hyx, hxz, hzx, hyz, hzy]
              · have heq : ex = ez := Nat.le_antisymm (Nat.not_lt.mp hzx) (Nat.not_lt.mp hxz)
                subst heq
                simp [hxy, hyx, hxz, hzx]
          · have heqxy : ex = ey := Nat.le_antisymm (Nat.not_lt.mp hyx) (Nat.not_lt.mp hxy)
            subst heqxy
            by_cases hxz : ex < ez
            · simp [hxy, hxz]
            · by_cases hzx : ez < ex
              · simp [hxy, hxz, hzx]
              · have heqxz : ex = ez := Nat.le_antisymm (Nat.not_lt.mp hzx) (Nat.not_lt.mp hxz)
                subst heqxz
                simp [hxy, hxz, ha]

theorem Lex.stale_write_absorbed {α : Type} (j : α → α → α) (cur stale : Lex α)
    (h : stale.epoch < cur.epoch) : Lex.join j cur stale = cur := by
  unfold Lex.join
  have hnot : ¬ (cur.epoch < stale.epoch) := Nat.lt_asymm h
  simp [h, hnot]

abbrev RunState := Lex Phase
abbrev Control  := Lex Mode

structure ASIState where
  run     : RunState
  control : Control
  deriving DecidableEq, Repr

def ASIState.join (a b : ASIState) : ASIState :=
  { run := Lex.join Phase.join a.run b.run
    control := Lex.join Mode.join a.control b.control }

theorem ASIState.join_idem (a : ASIState) : ASIState.join a a = a := by
  cases a
  simp [ASIState.join, Lex.join_idem Phase.join Phase.join_idem, Lex.join_idem Mode.join Mode.join_idem]

theorem ASIState.join_comm (a b : ASIState) : ASIState.join a b = ASIState.join b a := by
  cases a
  cases b
  simp [ASIState.join, Lex.join_comm Phase.join Phase.join_comm, Lex.join_comm Mode.join Mode.join_comm]

theorem ASIState.join_assoc (a b c : ASIState) :
    ASIState.join (ASIState.join a b) c = ASIState.join a (ASIState.join b c) := by
  cases a
  cases b
  cases c
  simp [ASIState.join, Lex.join_assoc Phase.join Phase.join_assoc, Lex.join_assoc Mode.join Mode.join_assoc]

def Phase.isActive : Phase → Bool
  | .queued => true
  | .leased => true
  | .verifying => true
  | _ => false

def Phase.isClosed : Phase → Bool
  | .merged => true
  | .closed => true
  | _ => false

def canStartNew (s : ASIState) : Bool :=
  match s.control.val, s.run.val with
  | .run, .idle => true
  | .run, .merged => true
  | .run, .closed => true
  | _, _ => false

theorem no_stacking (s : ASIState) (h : s.run.val.isActive = true) : canStartNew s = false := by
  cases s with
  | mk r c =>
    cases r with
    | mk e p =>
      cases c with
      | mk se m =>
        cases p <;> cases m <;> simp [Phase.isActive, canStartNew] at h ⊢

theorem conflict_blocks_start (s : ASIState) (h : s.run.val = .conflict) : canStartNew s = false := by
  cases s with
  | mk r c =>
    cases r with
    | mk e p =>
      cases c with
      | mk se m =>
        dsimp at h
        subst h
        cases m <;> rfl

theorem brake_blocks_start (s : ASIState) (h : s.control.val ≠ .run) : canStartNew s = false := by
  cases s with
  | mk r c =>
    cases r with
    | mk e p =>
      cases c with
      | mk se m =>
        cases m <;> cases p <;> simp [canStartNew] at h ⊢

structure GateChecks where
  typecheckOk   : Bool
  testsOk       : Bool
  newCyclesZero : Bool
  newTaintZero  : Bool
  lossBelowMax  : Bool
  deriving DecidableEq, Repr

def gatePasses (g : GateChecks) (p : Phase) : Bool :=
  decide (p = .verifying) &&
  g.typecheckOk && g.testsOk && g.newCyclesZero && g.newTaintZero && g.lossBelowMax

def finalize (r : RunState) (g : GateChecks) : RunState :=
  if r.val = .verifying then
    if gatePasses g r.val then Lex.join Phase.join r { epoch := r.epoch, val := .merged }
    else Lex.join Phase.join r { epoch := r.epoch, val := .closed }
  else r

theorem finalize_closes_verifying (r : RunState) (g : GateChecks) (h : r.val = .verifying) :
    (finalize r g).val.isClosed = true ∧ (finalize r g).val.isActive = false := by
  cases r with
  | mk e p =>
    dsimp at h
    subst h
    unfold finalize
    by_cases hg : gatePasses g .verifying = true
    · simp [hg, Lex.join, Phase.join, Phase.isClosed, Phase.isActive]
    · simp [hg, Lex.join, Phase.join, Phase.isClosed, Phase.isActive]

def reclaimZombie (r : RunState) (maxAttempts : Nat) : RunState :=
  if r.val = .leased then
    let nextPhase := if r.epoch + 1 < maxAttempts then Phase.queued else Phase.closed
    Lex.join Phase.join r { epoch := r.epoch + 1, val := nextPhase }
  else r

theorem reclaimZombie_advances_epoch (r : RunState) (m : Nat) (h : r.val = .leased) :
    (reclaimZombie r m).epoch = r.epoch + 1 := by
  cases r with
  | mk e p =>
    dsimp at h
    subst h
    simp only [reclaimZombie, Lex.join]
    have hlt : e < e + 1 := Nat.lt_succ_self e
    simp [hlt]

theorem reclaimZombie_absorbs_old_worker (r : RunState) (m : Nat) (stalePhase : Phase)
    (h : r.val = .leased) :
    Lex.join Phase.join (reclaimZombie r m) { epoch := r.epoch, val := stalePhase } = reclaimZombie r m := by
  apply Lex.stale_write_absorbed
  rw [reclaimZombie_advances_epoch r m h]
  exact Nat.lt_succ_self r.epoch

theorem reclaimZombie_terminates_at_budget (r : RunState) (m : Nat)
    (h : r.val = .leased) (hbudget : ¬ (r.epoch + 1 < m)) :
    (reclaimZombie r m).val = .closed := by
  cases r with
  | mk e p =>
    dsimp at h hbudget
    subst h
    simp only [reclaimZombie, Lex.join]
    have hlt : e < e + 1 := Nat.lt_succ_self e
    simp [hlt, hbudget]

def Phase.distToClose : Phase → Nat
  | .idle => 4
  | .queued => 3
  | .leased => 2
  | .verifying => 1
  | .merged => 0
  | .closed => 0
  | .conflict => 0

theorem step_enqueue_decreases : Phase.distToClose .queued < Phase.distToClose .idle := by decide
theorem step_claim_decreases   : Phase.distToClose .leased < Phase.distToClose .queued := by decide
theorem step_openpr_decreases  : Phase.distToClose .verifying < Phase.distToClose .leased := by decide
theorem step_merge_decreases   : Phase.distToClose .merged < Phase.distToClose .verifying := by decide
theorem step_close_decreases   : Phase.distToClose .closed < Phase.distToClose .verifying := by decide

end ASI0
