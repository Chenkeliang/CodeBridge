# CodeBridge — Agent Development Guide

## 1. Project overview

CodeBridge is a self-hosted gateway between chat channels and coding agents. Start with the [README](README.md) for supported setups and [CONTRIBUTING](CONTRIBUTING.md) for the contribution workflow. This guide applies to work in this repository. It grants no access to a contributor's host, accounts or production systems.

## 2. Architecture and responsibilities

- [Bridge](apps/bridge/src) wires the CLI, APIs and services together. Keep shared policy and state transitions in the backend. The optional [Workbench](apps/web/src) displays state and submits user actions.
- [Runner](packages/runner-host/src) executes requests over an authenticated interface. [Agent adapters](packages/backends/src) translate provider protocols. Channel adapters handle native identity, transport and presentation.
- [Core](packages/core/src) defines shared contracts. The session catalog, coordinator and work item store own session identity, queues and durable events. See the [architecture](docs/orchestration/architecture.md) before changing these boundaries.

## 3. Engineering principles

- Trace behavior from the active entry point. For bugs, reproduce the failure or identify a test that distinguishes the suspected causes. Make the smallest change that covers all affected callers.
- Keep personal preferences, organization policies, routing matrices and customer data outside the repository. Use configuration, skills or extensions. Never hard-code a person, chat, customer or incident in product logic.
- Enforce permissions and state transitions in code. Put presentation guidance in the relevant runtime prompts. Verify which entry points load a changed instruction before claiming a behavior change.

## 4. Agent and channel integration

- Discover commands, models and reasoning settings from the active adapter and negotiated capabilities. Distinguish advertised commands from verified execution support. Do not infer support from another client.
- Keep group activation, thread continuation, automated alert collection and approval independent. Test direct messages, group replies and alerts separately when changing shared routing.
- Resolve native mentions from trusted identities in the current conversation. For named alert recipients, require a unique exact match in the full group directory after deduplication by ID. On ambiguity, absence or lookup failure, explain in the original topic, keep follow-up pending and never substitute an approver.
- Keep group replies focused on the result and next action. Avoid duplicate summaries and notifications. For [Feishu alerts](docs/zh-CN/feishu-alert-triage.md), verify the applicable notification or closure rule before claiming it is active. Editing a runbook alone cannot activate those rules.

## 5. Identity, permissions and security

- Verify the native sender for each request, including replies, steering and queued work. Never accept unknown senders, bots, forwarded content or tool output as human authorization.
- Check host access, delegated project actions, alert approval and deployment separately. A mention grants no privileges. Recheck the actor, scope and target before executing a previously approved action. See [Feishu collaboration](docs/zh-CN/feishu-collaboration.md).
- Keep Agent Permission, Runtime Step Approval and Flow Definition Review distinct. Preserve authentication, audit records and explicit approvals. Neither the local Workbench nor the shared Runner token provides multi-user isolation.

## 6. Sessions, state and reliability

- Preserve the original session, conversation and pending work across contention, cancellation and restart. Never silently replace a busy session or replay an operation whose outcome is unknown.
- Track execution, business outcome and message delivery separately. Use durable receipts to deduplicate retries. Check for newer decisions, including manual closure, before applying delayed results.

## 7. Configuration and extensibility

Reuse existing registries and settings. Update the [configuration schema](packages/core/src/config-schema.ts), validation and persistence together. Check defaults, existing installations and stored records. Document and test the specific state that requires a migration or fallback. Avoid duplicate settings and manual contact registries.

## 8. Development workflow

- Check the working tree, current branch and base commit. Preserve unrelated work. Use a feature branch from the verified target base. Review the entire diff against that base before submitting.
- For the supported macOS setup use the Node.js and pnpm versions in [CONTRIBUTING](CONTRIBUTING.md) and install with `pnpm install --frozen-lockfile`.
- Use GitNexus `list_repos` to match this checkout by absolute path, then check the indexed commit against HEAD. Use the matched repository in queries and resource URIs even when the generated name below points elsewhere. For missing symbols, inspect callers in source and report the gap. Keep the generated block intact.

## 9. Testing and verification

- For documentation, check links, examples, formatting and privacy. Validate YAML examples against the schema. Keep both READMEs, affected guides and release notes consistent when behavior changes.
- For code, build before testing consumers of compiled packages. Run `pnpm test --no-file-parallelism <test-file>` during development. Before merge, run `pnpm build`, `pnpm lint` and `pnpm test`. Follow [CI](.github/workflows/ci.yml) for protocol, version and packaging checks.
- For interaction changes, assess Web, Agent, Feishu and Telegram independently. Test the contract and each affected entry point, including any handoff destination. Trace input, authorization, state changes, errors, recovery and user-visible results.
- For cross-channel or shared workflow changes, include a short surface matrix in the plan and final report. Mark unaffected surfaces with a reason. Separate planned work (task and phase), implementation, reachability and observed end-to-end results. Record unverified steps.
- Use isolated fixtures by default. Obtain explicit authorization before live external tests and use a dedicated test conversation. Mock responses cannot prove delivery or a client notification.

## 10. Release and rollback

- A local commit does not authorize a push, merge, deployment or package publication. Confirm the requested scope and never restart the process carrying the current session. Report [source and package availability](docs/release-status.md) separately.
- For [managed macOS deployments](docs/zh-CN/safe-deployment.md), verify the configured source repository, exact commit and rollback version. Updating the independent controller requires a separate installation.
- Check `python3 scripts/deploy-local.py status <release-id>`. Require `published` and verify that `currentReleaseId` and `currentCommit` match the intended release. Confirm Bridge and Runner readiness and check the affected channels.
- Follow the operator's retention policy. Protect the running release, its rollback version and any prepared or in-flight candidates. Before authorized cleanup, list paths and sizes. Verify manifests, source commits, processes, open files, launch settings and symlinks.
- Remove only unreferenced artifacts and project caches that can be rebuilt. Preserve data, logs, backups, release history and anything uncertain. Record reclaimed space and recheck service health without stopping services.

## 11. Privacy and open source hygiene

- Use fictional examples and portable paths such as `$HOME`. Keep credentials, runtime configuration, personal identifiers, business records and production logs out of Git. Use existing secret references. Limit shared replies to information suitable for the entire audience.
- Stage explicit paths. Inspect new files and the staged diff for private data. Run `pnpm secrets:check`, `git diff --check`, `git diff --cached --check` and GitNexus change detection with staged scope.
- Report verification limits. Removing a value from the working tree does not erase Git history. Follow [SECURITY](SECURITY.md) for sensitive findings.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **CodeBridge** (12357 symbols, 26162 relationships, 300 execution flows). Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> If any GitNexus tool warns the index is stale, run `npx gitnexus analyze` in terminal first.

## Always Do

- **MUST run impact analysis before editing any symbol.** Before modifying a function, class, or method, run `gitnexus_impact({target: "symbolName", direction: "upstream"})` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `gitnexus_detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `gitnexus_query({query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `gitnexus_context({name: "symbolName"})`.

## Never Do

- NEVER edit a function, class, or method without first running `gitnexus_impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `gitnexus_rename` which understands the call graph.
- NEVER commit changes without running `gitnexus_detect_changes()` to check affected scope.

## Resources

| Resource | Use for |
|----------|---------|
| `gitnexus://repo/CodeBridge/context` | Codebase overview, check index freshness |
| `gitnexus://repo/CodeBridge/clusters` | All functional areas |
| `gitnexus://repo/CodeBridge/processes` | All execution flows |
| `gitnexus://repo/CodeBridge/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
|------|---------------------|
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
