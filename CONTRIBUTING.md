# Contributing

Setup, commands and architecture are in the [README](README.md) (section 13) and [CLAUDE.md](CLAUDE.md). You need Node 24, pnpm 11.9 and Docker.

## Making a change

1. Check [STATUS.md](STATUS.md) and [ROADMAP.md](ROADMAP.md) so the work fits the current milestone. Open an issue first for anything large.
2. Branch from `main` and keep the change to one topic.
3. Add a test that fails without your change. An endpoint change also needs a case in `tests/integration/tenant-isolation.test.ts`.
4. Never edit a migration that has been merged. Add a new numbered file in `packages/db/migrations`.
5. If you change the `/v1` contract (`packages/shared/src/contract.ts`), run `pnpm openapi` and commit the document. Only additive changes pass CI.
6. Update the documents your change makes untrue.

## Before you open a pull request

```bash
pnpm typecheck
pnpm exec vitest run tests/unit
pnpm test:integration   # PostgreSQL and Redis; uses only databases ending in _test
pnpm test:e2e           # Google Chrome
```

CI runs the same checks, plus a dependency audit, a secret scan and a container build. Tests that call a live model provider spend tokens and never run in CI.

In the description, say what you ran and what you did not. Do not present simulator output as a measurement.

## Security problems

Do not open a public issue. Follow [SECURITY.md](SECURITY.md).

## Licence

AgentFlow is licensed under the [Apache License 2.0](LICENSE). As section 5 of the licence says, a contribution you submit is under the same terms unless you state otherwise. If you add files from another project, record them in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
