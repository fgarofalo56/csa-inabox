---
name: ib-13-git-pat-key-vault-secret
status: backlog
priority: P2
order: 113
depends_on: []
review: required
orchestrator_model: opus
implementer_model: sonnet
created: 2026-12-19
issues: [5841, 4816]
branch: fix/ib-13-git-pat-key-vault-secret
---

# PRP: ib-13 Git PAT as a Key Vault secret, with a git host policy

## Goal
Stop the browser from holding a raw Git PAT. The workspace Git pane mints the PAT into a `loom-git-*` Key Vault secret, stores only the reference on the binding, and refuses PATs aimed at a git host the platform does not allow. This is the half of #4816 that ib-03 (#5833) deferred.

## Why
Operator decision 2026-12-19: PAT-as-Key-Vault-reference with a destination (git host) policy. Today `lib/panes/git-integration.tsx` keeps the PAT in `useState` (`pat`, :369), sends it in a query string to `.../git/meta` (:403) and in the connect payload (:460). A secret in a URL lands in logs. Per `auto-bind-by-default.md` the user should not paste secrets into a free box; per `no-vaporware.md` the secret must really reach Key Vault.

## Scope / Non-goals
In scope: the PAT field in the Git pane, a mint route that writes the secret, the git routes under `app/api/admin/workspaces/[id]/git/` accepting a `patSecretRef`, a git-host allow policy, tests. Non-goals: SPN auth (`authMethod: 'spn'`), the Power BI picker and dead GitSection (done in #5833), other `kv-secret-purpose` purposes.
Cloud scope: Commercial and GCC-High (cloud-aware Key Vault DNS suffix via the existing helpers; no hard-coded `vault.azure.net`). GCC supported-in-code, never exercised; IL5 not exercised. Receipts: Commercial live browser walk; GCC-High via GitHub Actions, not local `az`.

## Acceptance criteria
- [ ] Connecting with a PAT writes a Key Vault secret named `loom-git-<workspaceId>-<authMethod>` (the `git-credential` purpose, `lib/azure/kv-secret-purpose.ts:89`) and stores only the reference. Fails if the binding document, a query string or a log line contains the PAT value.
- [ ] `.../git/meta` and the connect route take `patSecretRef`; the PAT never travels in a URL. Fails if any request URL built in `git-integration.tsx` carries `pat=`.
- [ ] The guard in `kv-secret-purpose.ts` rejects a ref outside the `loom-git-` / `loom-app-git-` namespaces for this purpose (test with `loom-github-mcp-pat`, which must be refused).
- [ ] Host policy: a PAT may only be sent to an allowed git host (github.com, dev.azure.com, and the GHES hosts the operator lists); any other host is refused with a message naming the allowed list. Fails if a PAT can be sent to `evil.example`. Compare parsed hosts exactly, never a substring.
- [ ] The legacy body (`pat` in the connect payload) is still accepted for stored bindings, so nothing existing breaks.
- [ ] G1: a live in-browser connect on a fresh workspace with a real PAT, showing the secret exists in Key Vault (name and metadata only; never read the value) and the sync works.

## Read first
- `apps/fiab-console/lib/panes/git-integration.tsx`, `lib/azure/kv-secret-purpose.ts`, `lib/azure/git-binding-store.ts`, `lib/azure/git-integration-client.ts`
- `apps/fiab-console/app/api/admin/workspaces/[id]/git/` (route.ts, meta, status, sync, branch-out)
- `.claude/rules/auto-bind-by-default.md`, `scripts/ci/check-no-freeform.mjs` (the PAT site must not return to the baseline)

## Owns
- `apps/fiab-console/lib/panes/git-integration.tsx`
- `apps/fiab-console/lib/azure/kv-secret-purpose.ts`
- `apps/fiab-console/lib/azure/git-binding-store.ts`
- `apps/fiab-console/lib/azure/git-integration-client.ts`
- `apps/fiab-console/app/api/admin/workspaces/[id]/git/**`
- tests next to each of the above (new)

## Must NOT touch
- `lib/components/azure/keyvault-secret-picker.tsx`, `azure-backed-field.tsx` (shared)
- `apps/fiab-console/lib/gates/registry/**`
- `scripts/ci/check-no-freeform.mjs` and its baseline (ib-04 owns them)

## Steps
1. Add the host policy as a small pure function with exact-host comparison; unit tests first.
2. Add the mint route (session check, `{ok,data,error}` JSON, real Key Vault set, secret name from the existing builder); the PAT is accepted once in the POST body and never echoed.
3. Switch the Git pane to mint, then pass `patSecretRef` to meta and connect; keep the legacy body path.
4. Mutation receipts in a sandbox copy: remove the host check (host test RED), put `pat=` back in the meta URL (URL test RED), loosen the namespace guard (guard test RED).

## Validation
- `pnpm --dir apps/fiab-console vitest run lib/azure lib/panes app/api/admin/workspaces`
- `npx tsc --noEmit -p apps/fiab-console`
- Live: connect walk per Acceptance. Report "merged, not deployed" until the console is rolled and the walk is repeated live.

## Rollback
Revert the PR. The legacy `pat` body is still accepted, so stored bindings keep working.

## Docs to update
The Git integration parity doc under `docs/fiab/parity/` if one exists; the allowed git host list where operators set it.

## Wave / Blocked-by / Branch / Worktree
Wave: 1 (batch lane) · Blocked-by: none · Branch: fix/ib-13-git-pat-key-vault-secret

## Hot files
None of the registry hot files. `touches_bicep: no` unless the host allow list needs a new env var; then add it as a separate bicep-queue PR.

## Execution state
| Item | Status | Branch | Model | Evidence | Updated |
|------|--------|--------|-------|----------|---------|
| #5841 host policy + tests | todo | | sonnet | | |
| #5841 mint route + patSecretRef on git routes | todo | | sonnet | | |
| #5841 Git pane uses the reference | todo | | sonnet | | |

## Kickoff prompt
Read PRPs/backlog/issue-batches/ib-13-git-pat-key-vault-secret.md, apps/fiab-console/lib/azure/kv-secret-purpose.ts and lib/panes/git-integration.tsx. Branch fix/ib-13-git-pat-key-vault-secret. Do the host policy first, then the mint route, then the pane. Never put the PAT in a URL, log or binding document. Proof of done: the vitest command above is green, the three mutation receipts are shown RED, and a live connect walk is attached. Open the PR with review required.
