# SKILL: video

Video generation is a pure specification: the agent programs the runtime on each use from this text rather than maintaining a compiled video pipeline in the harness.

## Protocol

1. **Parse request**: extract `prompt` and optional `style` (`photoreal`, `pseudoreal`, `anime`). Default style is chosen from the subject if omitted.
2. **Guard**: enforce per-user cooldown and fleet-wide daily render limit before invoking an external model.
3. **Route**:
   - `anime`: Kling 4.5
   - `pseudoreal`: HappyWan
   - `photoreal`: Muse
4. **Generate & publish**: produce short clips from the prompt, publish oversized assets via the clip page / apps URL instead of failing Discord upload limits (`40005` / `413`).
5. **Record**: keep the prompt and style choice as a reproducible spec; never fabricate render results.
