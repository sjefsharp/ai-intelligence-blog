# Engineering conventions

Read this before changing implementation, dependencies, tests, or UI. Start with the [repository instructions](../../AGENTS.md) and the `AGENTS.md` files along the path you are changing.

## Code and architecture

- Keep the solution as simple as possible (KISS). Do not build for hypothetical requirements (YAGNI). When the same logic appears three times, give it one well-named home (DRY).
- Prefer composition for extensions. Use focused interfaces, keep substitutions compatible with existing callers, and inject dependencies through abstractions where needed (SOLID).
- Give each function or module one responsibility and one level of abstraction. Keep related behavior together by feature. Prefer zero to two arguments; use a named options object when arguments form a group.
- Name things for their intent and actual behavior. Avoid abbreviations, Hungarian notation, and single-letter names except loop indices. Avoid hidden mutations and magic globals.
- Validate inputs at the boundary, fail fast, and use early returns. Keep calculations pure by default. Put filesystem, network, clock, randomness, and other side effects in adapters or orchestrators and make them explicit.
- Explain non-obvious decisions in comments, not what the code already says. Delete dead code. Improve the area you touch without unrelated cleanup. Follow the repository's Prettier, ESLint, and markdownlint settings.
- Keep domain rules in `src/lib/`, CLI I/O in `scripts/`, and presentation in Astro components. Use the existing CSS custom properties, local Atkinson fonts, and static HTML by default. Do not add a client framework without justification and approval for any dependency change.
- Astro content collections validate Markdown/MDX frontmatter with Zod before layouts and pages render. Use the configured RSS, sitemap, and build-time image integrations rather than adding parallel paths.

## Toolchain and dependencies

Use the Node.js version constraint and exact pnpm version in [package.json](../../package.json). Install with `pnpm install --frozen-lockfile`; use the declared `pnpm run dev`, `pnpm run build`, and `pnpm run preview` scripts. Use `pnpm exec` for local tools. Do not edit `pnpm-lock.yaml` by hand, hard-code a `node_modules/.bin` path, or use symlink or peer dependency hacks.

Keep runtime dependencies in `dependencies` and test, build-tooling, and CLI-only dependencies in `devDependencies`. In particular, keep the Supabase CLI out of production dependencies. The existing policy calls for exact Astro ecosystem pins and caret ranges elsewhere only where semver is trusted. The manifest contains Astro ecosystem caret ranges today; do not change them as part of unrelated work. Obtain approval before adding dependencies and use `pnpm add` for approved additions.

## Tests and accessibility

Write a regression test that fails for the expected reason before changing behavior. Make the smallest fix, then refactor with the test passing. Use colocated Vitest tests for domain behavior and Playwright specs in `tests/` for integration, visual, and accessibility behavior. Do not lower existing coverage thresholds in [vitest.config.ts](../../vitest.config.ts); the coverage target remains 80% for statements, branches, functions, and lines. See [delivery checks](delivery.md#validation) for the full gates.

For UI work, follow [DESIGN.md](../../DESIGN.md) and the [component instructions](../../src/components/AGENTS.md). WCAG 2.2 AA is the minimum. Verify semantic landmarks, one `h1` and no skipped heading levels, keyboard operation, visible focus, accessible names, form labels and errors, and meaningful image alternatives (empty `alt` for decorative images). Use native controls rather than click handlers on non-interactive elements. Check contrast against the actual CSS tokens: at least 4.5:1 for normal text and 3:1 for large text and applicable UI. Verify reduced motion and reflow at 200% zoom. Run `pnpm exec playwright test --project=accessibility` and manually check keyboard navigation, focus, zoom, reduced motion, and a screen-reader spot check for relevant changes.

## Verify external technical documentation

Before relying on a language, runtime, CLI, framework, or library behavior, resolve its official name in Context7 and query one concept at a time (no more than three queries per question). Use the installed or locked version where it matters. Cross-check with the official documentation, specification, or release notes found through web search and fetch. For platform behavior, start with the platform's official documentation. Prefer official sources if Context7 disagrees or lacks coverage and note the discrepancy. Cite the source and version in the change or PR when the lookup affects an implementation decision. Never include secrets or private code in a query.

For agent context specifically, see [Hermes context files](https://hermes-agent.nousresearch.com/docs/user-guide/features/context-files). Verify the actual checkout/root and context loaded by the session; a higher-priority file or a detached job can change what loads. Keep global rules in the root file, path-specific rules in scoped files, and longer topic guidance in linked docs. Follow the links explicitly when the task matches; do not assume the harness loads their contents.
