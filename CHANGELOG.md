# Changelog

## Unreleased — source after npm 0.1.0

- Reconcile reviewed Feishu alert receipts before dispatch. Skip terminal cases even when an older queue flag still says pending.

- Reconcile Feishu personal inbox items against later replies, prepare drafts for unresolved messages and reuse verified query patterns within existing permissions.

- Preview Feishu routing and scoped access in the local Workbench. Read a bounded message window with macOS authentication, simulate grant decisions and expiry, and export a redacted report without starting a model or posting replies.

- Remove the unused group case classifier and its conversation cache. Case notices now point to `/takeover`. Private follow-ups still use the original case. The collaboration Runner accepts group protocol 2 only.

- Allow trusted Feishu members to request use of the host agent for an individual topic or ordinary chat. Existing temporary grants migrate to ordinary chat only. Back up the group grant database before upgrading Bridge and Runner together.

- Send ordinary Feishu group messages from the host owner directly to the current agent or alert thread. Use `/group-policy` for grants and `/takeover` for case handoff.

- Verify natural-language replies from Feishu alert approvers against the original message before handing them to the agent. Keep read-only investigation available when verification fails.

- Combine personal Feishu reminders in one daily private card. Keep local inbox decisions separate from business approvals. Recheck alert sources without replaying an operation and route ordinary quoted group questions without requiring a technical case.

- Separate personal draft review from permission to send. Check message and comment grants independently, support signed local CLI requests with labeled identifiers, and verify the result after approving a group read.

- Track in-flight group checks and original approvals in the personal inbox. Verify quoted and multi-mention read requests separately from reply and operation permissions. Keep assistant scheduling independent of Web. Direct previews can require private confirmation for a single request.

- Keep managed Web updates online, verify old and new assets, and reuse eligible test results from the previously published Web version. Recheck all backend tests for shared or security-sensitive changes and verify scoped results for eligible read-only Bridge updates.
- Retain a verified Runner for compatible Bridge updates, wait for in-flight messages and tasks, and report service availability separately from final release verification. Preserve rollback timing and recovery checks.
- Reduce repeated session migration work. Existing installations require independent controller installation and a reviewed session database upgrade. See the [deployment guide](docs/zh-CN/safe-deployment.md).

- Preserve administrator-only Codex CLI upgrades on configured hosts and verify historical database approvals before switching or rolling back. Review new private journals as a separate scope. Keep completed runs that require a result check paused without labelling them interrupted.
- Add 14 local ACP launch presets including Google Antigravity (AGY) and an opt-in private bot manager for Feishu, Telegram, Slack, Weixin, WeCom, DingTalk and Discord. Use separate account bindings, queues and delivery receipts. Show named sessions on the dashboard and require compatible readers before switching releases. Platform delivery still needs live verification.
- Add locally approved ACP instances, optional Slack Socket Mode for a single paired user, and per-instance scheduling checks. Keep credential and permission decisions local.
- Show related follow-ups and reviewed operations. Require native channel provenance for delivery and support explicit processing requests before private approval.

- Reorganize the English and Chinese READMEs around a first session, with screenshots and separate command references. Keep the website and films outside the npm archive.

- Show the running Bridge version, its short release commit when available, and the saved Web startup preference in the read-only host panel.

- Surface a reassigned Feishu task again after it automatically left the open list. Preserve explicit decisions and clear obsolete reminders.
- Keep the Workbench usable while independent status checks load, distinguish optional agents from failures, and refresh Pi availability after provider changes.
- Separate partial delivery from an unknown receipt. An operator can acknowledge either after checking the destination. Block expired follow-up notifications and recheck permission availability separately.
- Avoid rewriting unchanged session history on startup. Verify reciprocal turn bindings before skipping recovery. Index runs by session and creation time.
- Add a standalone [bilingual product tour](site/README.md) with original films, an interactive sample case and source setup instructions. No Workbench connection is required.

- Link the Workbench mascot to editing, attachments, progress, approval and recovery. Restore the status indicator and honor reduced motion.
- Keep project paths, user-edited titles, task links and pending counts across navigation. Reuse the same session on overlapping project creation retries. Show host-pinned Pi models and skip a Pi history turn only when its saved output matches. Update the Pi SDK to 1.12.0.
- Verify ambiguous delivery receipts against the original reply target, retain verified operation receipts after manual follow-up and hand automatic checks back to the owner when settings change.
- Add an opt-in [personal Feishu assistant](docs/zh-CN/personal-assistant.md) with a dedicated tool-free model, reviewed checks per contact, group investigation handoff, follow-ups and a daily digest. Require a single-use private owner card for each optional operation and separate approval for each personal reply. Recheck commitments without resubmitting work. Separately approve verified app answers per group and capability. Support CLI message reads without reaction enrichment.

Not published to npm. Source metadata still reports 0.1.0; record the Git commit as well. See [release availability](docs/release-status.md).

- Add a responsive project tree, workspace folders, favorites, per-conversation drafts and an aligned conversation header. Keep the original working directory when reorganizing. Recheck new project paths with Runner.
- Refresh the overview with accessible activity indicators, real channel counts and a full-screen topology. Add a settings index, channel overview and confirmation for schedule changes. Browser dictation only fills a draft after opt-in.

- Add a collaboration workspace with named groups, effective permissions, owner-reviewed changes and capability details. Add recoverable session and scheduled task removal with separate permanent deletion checks.
- Preserve native channel turns during startup migration. Check completed follow-up sources against original delivery receipts and skip CardKit conversion for verified group posts.
- Add scoped, opt-in context retrieval, local runtime diagnostics, change-triggered monitoring, per-source coverage and background capacity controls. Add optional Feishu private reply preferences, clarification buttons, observation cards and read-only reconnect checks.

- Check scheduled Agent dependencies, preserve bounded observation checkpoints, surface coverage gaps and allow reviewed recovery without replaying uncertain work.
- Use horizontal navigation, a projected 3D network view with motion controls, and an on-demand session picker. Add direct navigation to pending items, return to the original list position, a mobile management sheet, task category shortcuts and connection summaries.
- Redesign the Web Workbench with a channel and Agent overview, searchable navigation, responsive session and management views, and a [configuration center](docs/zh-CN/system-settings.md) with revision checks and change previews. Preserve independent Feishu group restrictions and paused alert monitoring when other settings change.

- Fix spurious configuration revision conflicts when authenticated Feishu runs issue deployment commands or check release status. Management writes still require a matching revision.

- Restyle Feishu approvals, access grants and group reply previews with scoped fields, inline actions and button-free outcomes. Keep private operation details out of receipts and soften the successful reply footer.

- Add conversational handoffs, private case selection, scoped Feishu escalations, owner-only investigation and single-use private proposals with independent read and execute credentials. Add local experience summaries, draft generation, offline contract tests and package diffs.
- Route owner-accepted Feishu cases without a matching specialist package to the owner's personal DM agent. It receives untrusted clues and instructions to investigate read-only and seek private confirmation before writes or external messages.
- Use recent Feishu topic context for owner handoffs. Add private reply previews, one-time confirmation, delivery receipts and silent closure for personal-agent cases.
- Shorten the final Feishu streaming card footer to distinguish a finished reply from a closed case.
- Add time-limited, owner-confirmed Feishu group access to the personal agent. Review the additive `temporary_agents` table in `group-grants.sqlite` and upgrade Bridge and Runner together.
- Persist group approval decisions and pending public receipts in SQLite. Add local grant inspection and write controls, Feishu OnIt feedback and an explicit owner `/group-run` entry. Review the group grants database migration before rollout.
- Add a local capability catalog, versioned Feishu group grants, private approval cards, access diagnostics and Workbench status. Existing policies stay active until explicitly migrated.
- Add opt-in Feishu group policies, scoped skills, reviewed HTTPS and local CLI operations and local revocation controls. Existing per-project grants remain separate.
- Feishu group requests use independent conversations; quoting a bot reply resumes its conversation and group replies mention the current requester (`fb5fb49`).
- Preserve idle Feishu group reply sessions and restore archived Codex sessions before resuming (`8e3a0a0`).
- Bound projection queries, reclaim active leases, and drain already-ready startup responses before declaring a timeout (`c6d763d`, `fae0cdc`).
- Fix Feishu image/delivery behavior and add boolean ACP configuration plus source-only Codex network integration checks (`35d6fcb`). A compatible network-option adapter is still required.
- Align bilingual documentation, configuration examples, and published/source/planned capability labels. Distinguish the local management candidate from public main and npm.

Local feature candidate (not merged to public main, not deployed or published):

- Include the reference-only credential storage candidate as `c830331` (replayed from `fd306b0`).
- Add Channels and Tasks to Workbench for channel access, group members, existing launchd plans, fixed publisher destinations and Feishu alert settings.
- Maintain external Skill rules in place, with file revisions and encrypted recovery copies; preserve existing incident state and apply current group approvers to new responses.
- Persist configuration atomically and retain the previous in-memory authorization state on save failure.

## 0.1.0 — 2026-10-10

First npm distribution release.

- Ships the Bridge, host Runner, internal modules and Workbench static assets in one installable package.
- Adds interactive initialization with credential verification, Telegram allowlists, keychain references and safe cancellation.
- Generates a private config with a random Runner token for non-interactive setup, without replacing an existing file.
- Preserves secret references during config updates and redacts credentials from Feishu SDK logs.
- Adds configurable context/idle session rotation and scopes deployment instructions to CodeBridge maintenance tasks.
- Provides a shared package-derived version, version consistency checks and isolated package-install verification.

Runtime requirements: Node.js 22.19 or newer. macOS is the supported host setup; this candidate does not add Linux service management. Agent CLI installation and provider authentication remain separate setup steps.
