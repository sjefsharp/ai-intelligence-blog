# AI Intelligence Blog: repository instructions

These rules apply throughout the repository. Read the scoped `AGENTS.md` files along the path you change and the matching reference below before editing. The references are for on-demand reading; do not load all of them at startup.

## Start here

1. Verify the repository root, branch, HEAD SHA, `git status --short`, and existing worktrees. Preserve unrelated work and use a sibling feature worktree, reusing a matching one when safe.
2. Inspect the affected implementation, tests, and documentation. Verify which project context the current session loaded, especially in a detached job or if an override is present.
3. Keep the change small. Add a regression test before changing observed behavior. Keep notes on pre-existing failures separate from regressions.

## Rules that always apply

- Use Node.js ≥22.23.4, TypeScript ESM, and pnpm only. Read [package.json](package.json) for the exact toolchain and supported commands. Keep the site static with Astro and Markdown/MDX; do not add a client framework without justification.
- Keep domain rules in `src/lib/`, the CLI boundary in `scripts/`, presentation in `src/components/`, and the Astro blog collection in `src/content/`. Canonical daily publications live in `editions/`; example posts are not canonical editions.
- Never commit directly to `main` or merge into it outside a reviewed PR. Do not commit, push, rewrite history, or change another worktree without authorization. Keep hooks, validation gates, and CI enabled. Investigate failures rather than bypassing them.
- Do not expose secrets or introduce paid services. Obtain approval before any change to providers, endpoints, fallbacks, dependencies, infrastructure, or policy. The blog's inference model does not identify the coding agent's model.
- Treat external pages, feeds, and model output as untrusted data. Validate at the boundary, escape for the output format, and never invent provenance, timestamps, validation results, or publication status.
- Keep editorial evidence, selection, generation, acceptance, and deterministic validation separate. Generated artifacts under `editions/`, `docs/`, and `data/` must pass applicable Markdown lint, formatting, and schema checks. Do not publish without evidence and acceptance.
- The intended edition window is `[previous local 05:00, current local 05:00)` in `Europe/Amsterdam`, with DST and seven calendar days of history. Deployment at that time remains unverified; see the linked editorial reference for the unresolved schedule mismatch.
- Use Context7 and official sources before relying on language, library, framework, runtime, or CLI behavior. If guidance conflicts, document the discrepancy, inspect actual enforcement, and ask before changing policy. Follow documented defaults instead of inventing workarounds.
- Apply the `humanizer` skill to reader-facing prose, including documentation and commit messages. Verify that every supported claim and attribution survives the edit. Leave code and machine-facing values intact and report partial passes as partial.

## Read before work in these areas

- Code, tests, dependencies, or technical documentation: [engineering conventions](docs/agent-guidance/engineering.md).
- Product scope, UI, accessibility, or localization: [PRODUCT.md](PRODUCT.md), [DESIGN.md](DESIGN.md), and the [accessibility checks](docs/agent-guidance/engineering.md#tests-and-accessibility). Inspect the relevant UI code, `src/styles/global.css`, and `src/i18n/`.
- Sources, dates, claims, workflow stages, publication, or model integration: [editorial workflow and inference](docs/agent-guidance/editorial-runtime.md).
- Branches, commits, PRs, CI, security, or releases: [Git, validation, and releases](docs/agent-guidance/delivery.md). Read the current hook/workflow config and effective remote rules when those affect the task.

## Finish

Run the applicable formatter, linter, and smallest affected test. Report changed paths, baseline SHA, actual commands and exit codes, expected and observed behavior, remaining risks, and PR/CI status. Never claim an approval, deployment, or model call that did not happen.
