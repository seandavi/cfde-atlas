<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# cfde-atlas

A conversational interface to CFDE evaluation data (grants, publications, code, web analytics).
[BLUEPRINT.md](BLUEPRINT.md) states the scope, [CONTRIBUTING.md](CONTRIBUTING.md) the style.

## Layout

- `app/`: the Next.js app; `app/lib/tools/` is the LLM tool surface, `app/lib/prompts/system.ts` the
  system prompt, `app/api/` the routes. Tests are `app/**/*.test.ts` (vitest).
- `agent/`: the next-generation agent on Cloudflare Durable Objects, its own pnpm package
  ([agent/README.md](agent/README.md)).
- `docs/decisions/`: ADRs. `deploy/`: deployment files.

## Checks

```sh
npm ci && (cd agent && pnpm install --frozen-lockfile)   # once
just check   # app: typecheck, lint, test, build; agent/: typecheck, test, build
```

These are the steps of `.github/workflows/ci.yml` and `agent.yml`.

## Rules

- The tool and prompt text are production strings. A system prompt change updates
  [ADR 0004](docs/decisions/0004-system-prompt-contract.md).
- The turn-log shape (`app/lib/turn-log.ts`) is a contract with a downstream ingest
  ([ADR 0003](docs/decisions/0003-turn-log-schema.md)): adding a nullable field is safe, renaming or
  removing one is not.
- Never put real, unpublished metrics in mock data.

## Git and PRs

Branch from `main`, reference the issue (`Closes #N`) and follow the PR template. Never rebase or
force-push; merge `origin/main` instead. Commit subjects are plain imperative sentences.
