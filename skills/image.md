# SKILL: image

Image prompt engineering (Midjourney) is a pure specification: the agent programs the runtime on each use from this text rather than maintaining bespoke image-gen plumbing in the harness.

## Protocol

1. **Parse request**: extract `prompt` and optional `style` (`anime`, `photoreal`, `pseudoreal`).
2. **Strip trailing flags**: remove any conflicting trailing Midjourney parameters before appending canonical flags.
3. **Style flags**:
   - `anime`: `--niji --ar <ratio>`
   - `photoreal` / `pseudoreal`: `--ar <ratio> --raw`
4. **Quantitative dials** (clamped integers):
   - `stylize` (`--s`): `50..750`
   - `chaos` (`--c`): `0..40` (emit only if `> 0`)
   - `weird` (`--w`): `0..250` (emit only if `> 0`)
5. **Output**: return the final prompt as a copyable code block alongside any generated preview options.
