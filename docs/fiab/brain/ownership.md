# Loom Brain: ownership and approvable recommendations

**Issues:** #4255, #3922, #4241, #4242. **PRP:** `PRPs/backlog/loom-brain/brain-ownership.md`.
**Code:** `apps/fiab-console/app/admin/brain/**`, `apps/fiab-console/lib/brain-actions/**`.

## What ownership decides

The Brain sees every resource in the subscriptions it reads, and most of them
are not Loom's. A recommendation can be approved or performed only when the
resource carries this estate's `loom-estate-id` tag. The tag is stamped by the
deploy (#4274) and backfilled onto existing resources
(`/api/admin/brain/ownership-backfill`, #4267).

Each node carries a server-computed verdict, and the recommendations list reads
it rather than re-deriving it:

| Verdict | Meaning | Approve | Perform | Batch select |
|---|---|---|---|---|
| owned | tag present and equal to this estate | yes | yes, if the class has an executor | yes |
| observed | tags read, no Loom tag | no | no | no |
| not determined | tags could not be read, or no node for the subject | no | no | no |

"Not determined" is never shown as "observed": an unreadable tag bag does not
establish that a resource belongs to someone else.

## What the recommendations tab shows

- The header says `N of M can be approved` followed by the split: how many are
  Loom-owned, observed, and not determined.
- Filter tabs: All, Loom-owned, Observed (and Not determined when any exist).
- An observed card shows a neutral "observed, not Loom-owned" badge and an
  informational notice. It has no Approve, Dismiss, Perform or checkbox.

## Approve is enforced by the server

`POST /api/admin/brain/proposals` with `decision: approved` re-reads a fresh,
estate-scoped, complete snapshot (`lib/brain-actions/approval.ts`) and answers
409 unless the finding is present and owned. The refusal is audited as
`denied`. If the estate id cannot be resolved or the pull is incomplete it also
refuses. A dismissal is a false-positive label and is still accepted for any
finding.

## Batch select and execute

Findings whose Perform control is offered and that have exactly one subject get
a checkbox. "Execute selected (N)" runs the existing two-step flow for each
selected finding: it stages every item (no Azure change), lists them by resource
name in one dialog, and requires typing N before it sends each item's own token.
Each item is a separate `POST /api/admin/brain/perform`, so every guard runs per
item and every item writes its own audit row. A refusal at staging drops that
item only; a failure on one item does not stop the others. Multi-subject
findings stay on their own card.

## Receipts per boundary

| Boundary | State |
|---|---|
| Commercial | supported in code; live approvable count, backfill apply and the browser walk are owed |
| GCC-High | supported in code, receipts come from a GitHub Actions run only (`brain-gov-parity`) |
| GCC | supported in code, never exercised |

Merged is not done: report each of these as "merged, not deployed" until the
estate build marker carries the merge and the behaviour is observed live.
