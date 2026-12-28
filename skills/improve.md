# /improve lessons
- 2026-12-28 | remove-the-real-untrusted-to-exec-risk-in-apps-w | root 0ba4492c->192c2ceb | Fix false-positive `process-exec` sinks at the source in `src/lattice/lower.ts` by excluding `RegExp.prototype.exec` calls rather than rewriting application code from `.exec()` to `.match()`.
