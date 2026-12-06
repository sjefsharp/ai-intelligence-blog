# Git, validation, and releases

Read this when preparing a branch, commit, push, PR, CI change, or release. The [repository instructions](../../AGENTS.md) apply throughout.

## Branches and worktrees

- Use the shared sibling container `../ai-intelligence-blog.worktrees/` as specified in [CONTRIBUTING.md](../../CONTRIBUTING.md#worktree-usage). Put each short-lived branch from `main` in a topic directory under that container. Reuse an existing task worktree when safe; verify its branch, baseline, status, and ownership first. Do not remove or rewrite unrelated worktrees.
- Inspect [.github/commit-check.toml](../../.github/commit-check.toml), [Lefthook](../../lefthook.yml), CI, and effective GitHub rules before choosing a branch prefix. Known shared prefixes include `feat/`, `fix/`, `chore/`, and `ai/`. Use lowercase kebab case; use a compatible agent prefix such as `ai/` when choosing an agent-authored branch name.
- Keep branches short-lived; sync with `main` by merge within two days. Fetch the trunk before merging `origin/main` into the feature branch. After a normal merge, push normally when authorized.
- Rebase or amend only with explicit authorization. Inspect authorship first; if another author contributed commits in the rewrite range, stop and ask. Use `--force-with-lease` only for an authorized rewrite of an eligible feature branch. If the lease fails, stop for human review; never refresh and retry. Never force-push to trunk or release branches.
- Read both sides of a conflict before resolving it. Never take one side wholesale on source files. For the lockfile, start from `origin/main`'s version and let pnpm regenerate it to match the merged manifests. Escalate conflicts involving migrations, authentication, billing, or more than five heavily overlapping files.

## Commits and pull requests

Commit a tested logical increment when requested. Stage explicit paths, review `git diff --cached`, and let existing hooks run. Follow the [commit convention](../commit-convention.md) and [commitlint configuration](../../commitlint.config.cjs): Gitmoji first, then Conventional Commit type, scope, and subject. Some older examples in [CONTRIBUTING.md](../../CONTRIBUTING.md) place Gitmoji differently and allow routine rebasing; follow the configured grammar and the merge-first policy here.

Do not commit to `main` or merge into it outside a reviewed PR. Verify effective GitHub rulesets, review/approval requirements, squash merge settings, and required CI on the exact candidate SHA. Open or update the PR only when requested. After merge, remove only the task's worktree and branch, after checking for uncommitted or unmerged work.

Use `gh stack` only for genuinely dependent PRs and only if supported by the installed version. Check `gh stack --help`. Each layer needs its own passing required checks; a lone GitGuardian check is not sufficient. Do not automatically merge or run destructive stack sync.

## Validation

- For edited files, run the applicable formatter, linter, and smallest affected test. Report pre-existing failures separately from regressions.
- Keep Lefthook's `pre-commit`, `commit-msg`, and `pre-push` checks enabled. The actual jobs are in [lefthook.yml](../../lefthook.yml), not an illustrative hook list. Stop and investigate if a check fails or cannot start.
- Use the relevant commands in [package.json](../../package.json) and [.github/workflows/ci.yml](../../.github/workflows/ci.yml). Before merge, verify the required lint/type checks, coverage, production build, accessibility, and dependency audit; inspect the actual CI run for the candidate SHA.
- For a release, audit production and development dependencies. High and critical production findings block release; the dev audit is advisory under the current workflow. See [SECURITY.md](../../SECURITY.md) for security handling.
- Before claiming success, report the baseline SHA, changed paths, commands and exit codes, expected and observed behavior, remaining risks, and PR/CI state.
