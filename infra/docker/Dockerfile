FROM node:24-bookworm-slim

RUN corepack enable
WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
# Every workspace package's manifest must be present, or the frozen install sees a different workspace
# than pnpm-lock.yaml describes.
COPY apps/api/package.json apps/api/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/demo/package.json apps/demo/package.json
COPY apps/site/package.json apps/site/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/evaluation/package.json packages/evaluation/package.json
COPY packages/harness/package.json packages/harness/package.json
COPY packages/plugins/package.json packages/plugins/package.json
COPY packages/research/package.json packages/research/package.json
COPY packages/runtime/package.json packages/runtime/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/telemetry/package.json packages/telemetry/package.json
COPY packages/ui/package.json packages/ui/package.json
# Runtime dependencies of the two services only: no test runner, evaluation or web packages.
RUN pnpm install --frozen-lockfile --prod --filter "@agentflow/api..." --filter "@agentflow/worker..."

COPY apps/api ./apps/api
COPY apps/worker ./apps/worker
COPY packages ./packages

ENV NODE_ENV=production
USER node
# Both services start the same way; the worker runs from /workspace/apps/worker.
WORKDIR /workspace/apps/api
CMD ["node", "--import", "tsx", "src/main.ts"]
