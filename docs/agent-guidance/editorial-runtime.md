# Editorial workflow and inference

Read this when changing sources, dates, evidence, publication, acceptance, or inference. Start with the [repository instructions](../../AGENTS.md) and the scoped instructions for the [domain](../../src/lib/AGENTS.md), [CLI](../../scripts/AGENTS.md), or [content](../../src/content/AGENTS.md).

## Editorial evidence and scheduling

- For source discovery, read [discovery rings](../discovery-rings.md), the [source registry](../../data/sources.yml), and the [research taxonomy](../../data/research-taxonomy.yml). For stage order, read the [workflow graph](../../src/lib/workflow-orchestrator/graph.ts). For a specific stage, inspect its schema, implementation, and tests.
- Keep evidence collection, claim verification, editorial selection, publication generation, acceptance, and deterministic validation separate. Preserve stable IDs, versioned schemas, hashes, source references, editorial decisions, bilingual equivalence, and provenance. Never promote demo or placeholder records to canonical editions.
- The intended edition window is `[previous local 05:00, current local 05:00)` in `Europe/Amsterdam`. Handle DST and use seven calendar days for historical comparison. Check [the date implementation](../../src/lib/editorial-window.ts) and [scheduler documentation](../scheduler.md). The [publication contract](../ai-intelligence-contract.md) still specifies 06:00 UTC for the daily brief. That mismatch is unresolved; this document does not establish that deployment occurs at local 05:00.
- Run the supported [publication acceptance operations](../publication-acceptance.md) for canonical publication. Verify the facts, date window, artifacts, and gates. Do not publish when evidence or acceptance is missing.

## Inference and cost

The blog's inference model and the model running the coding agent are separate. Read the [shared inference client](../../src/lib/free-llm-client.ts), its callers, and relevant workflow configuration before making a claim about runtime behavior. The shared client's default provider list contains only OpenRouter with `nvidia/nemotron-3-ultra-550b-a55b:free`. Older guidance listed Groq and other fallbacks; that list does not describe the shared client's defaults or authorize adding providers. Do not infer the Hermes session model from repository settings.

- Use the existing client and configured free routes. No paid inference, unconfigured endpoints, key sharing, training, fine-tuning, or data export. Do not add providers, fallbacks, endpoints, infrastructure, or cost without approval.
- Preserve the zero-cost budget, request and token limits, bounded retries with backoff and jitter, cache and checkpoint semantics, deterministic request options for structured work, and validation without inference calls. Check the code for exact limits, algorithms, and retryable statuses. Stop cleanly when configured free routes are exhausted.
- Keep inference out of the static site's client runtime. Do not add streaming inference to the static build. Keep reusable prompts versioned and validate model output with the applicable Zod schema before writing content.
- Use the existing gitignored local credential mechanism or CI secrets. Never log keys. Rotate the OpenRouter key quarterly and record the rotation in the private vault.

No paid service or recurring cost may be added without explicit written owner approval. That includes hosting and CI, analytics, fonts, CDN, image processing, and upgrades to third-party services. Existing free-tier choices do not authorize a new integration.
