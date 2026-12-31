# Task runner. `just --list` for recipes.

default:
    @just --list

# once per checkout
install:
    npm ci
    cd agent && pnpm install --frozen-lockfile

# what .github/workflows/ci.yml and agent.yml run
check:
    npm run typecheck
    npm run lint
    npm test
    GOOGLE_VERTEX_API_KEY=ci-noop npm run build
    cd agent && pnpm typecheck && pnpm test && pnpm build
