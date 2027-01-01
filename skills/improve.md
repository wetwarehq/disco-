# /improve lessons
- 2027-01-01 | implement-lattice-native-steer-0-outbound-h2a2h | root 22a1f8fd->dbc2c98c | Add zero-dependency sink modules (`fanOut = 0`) for new state lattices and split oversized specs so downstream wiring, build summaries, and lattice diffs are never truncated.
- 2027-01-01 | remove-the-remaining-dead-roll-methods-handlers | root 8cc4109f->99219654 | Include referencing tests like `test/gateway.test.ts` when deleting exported helpers so `pnpm run typecheck`, not just `pnpm run build`, stays green.
