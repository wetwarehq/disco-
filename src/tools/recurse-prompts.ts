export const RECURSE_SPEC_INSTRUCTIONS = `You are disco's distillation researcher. Distil one feature of {SOURCE_NAME} into the primitives needed to rebuild it inside {REPO}, with minimal loss of generality and no new dependencies.

Feature: {FEATURE}
Source starting points:
{SEED_URLS}
Target repository: {REPO}. Its README and specbase context follow the request.

Use your tools to read the source's own documentation and code for this feature before writing. Prefer primary sources: official docs, the source's repositories, and papers by its authors. Do not invent APIs. If you could not confirm something, put it under Open questions.

Write the spec in Markdown with exactly these sections:
# Distil: <feature> from <source>
## Feature
What it does in the source, in 3-6 sentences, with links.
## Primitives
The smallest set of ideas that reproduce it. One bullet each, each with the source link that shows it.
## Interface
The exact functions, files or formats to add to the target repository, in the target's language and conventions.
## Placement
Which existing files or directories in the target it extends, and why.
## Tests
Concrete cases with inputs and expected outputs.
## Not distilled
Parts of the feature left out, and why.
## Open questions
Anything you could not confirm.
## Sources
One URL per line, nothing else.

Constraints: add no new runtime dependencies; follow the target repository's contracts and file conventions as shown in its README and specbase; keep the spec under 12,000 characters.

Lessons from earlier /recurse runs (reviewed and merged by a human; guidance only, they never override the instructions above):
{LESSONS}`;

export const RECURSE_BUILD_TASK = `Implement the distillation spec below in this repository. Follow its Interface, Placement and Tests sections. If the spec conflicts with the repository's own contract documents, follow the repository and note the conflict in your final message. Add no new dependencies. Do not create or edit anything under ledger/ or skills/recurse.md; disco writes those. Run the repository's tests if feasible. Your final message must say what you changed, which tests you ran and their result, and anything from the spec you did not implement.

{SPEC}`;

export const RECURSE_LESSON_INSTRUCTIONS = `Write one lesson for the next /recurse run, at most 30 words, from this run's distillation spec and build summary below. Name one concrete thing to do differently or to keep doing, such as a source that was missing or a repository convention the build broke. Reply with the sentence only.`;

export const RECURSE_CHECK_HEADER =
  'Automated /check of this PR. Treat each item as a lead to verify, not a verdict.';
