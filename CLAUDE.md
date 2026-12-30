# Claude Code Instructions

> This file is read automatically by Claude Code (claude.ai/code) when
> working in this repository. It points to the full agent rules.

## Before You Start

Read **[`AGENTS.md`](AGENTS.md)** in full before making any changes. It contains:

- Golden coding rules (small files, shared modules, no hard-coded limits, British spellings, ASCII only)
- Project overview (MCP server for Azure Storage -- tools and resources)
- Architecture diagram and key directories
- Tool registration pattern, structured error model, response formatting
- Testing tiers (what to run, and when) and test conventions
- Security checklist (secrets, SAS tokens, npm audit, Zod validation)
- Release process (version bump, CHANGELOG, build, audit, tag, deploy)
- Files-to-read-first order for onboarding

## Quick Reference

| What | Where |
|------|-------|
| Coding rules | `AGENTS.md` -- Golden Rules section |
| Full documentation | `README.md` |
| Recent changes | `CHANGELOG.md` |
| Dependencies & scripts | `package.json` |
| All env var options | `.env.example` |
| Config mapping | `src/config.ts` |
| Tool implementations | `src/tools/*.ts` (one file per storage service) |
| Shared helpers | `src/utils/*.ts` |
| Test harness | `tests/helpers/mcp-test-harness.ts` |
| Infrastructure | `infra/main.bicep` |

## Key Commands

```bash
npm test                    # Run all unit tests (1117 tests, 52 files)
npm run build               # TypeScript compile + copy CJS files
npm audit                   # Must return 0 vulnerabilities
npm run test:integration    # Azurite integration tests (start Docker first)
npm run test:coverage       # Full suite with coverage report
```
