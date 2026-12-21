# Blue-green console rolls (retired)

`console-bluegreen-roll.yml` (BR-BLUEGREEN) was retired on 2026-12-21 by
operator decision. The workflow file is deleted. There is no blue-green roll
for the console in any boundary.

## Why

The lane needed the `loom-console` Container App in Multiple-revision mode.
`admin-plane/main.bicep` moved the console to Single-revision mode on
2026-09-20, after Multiple mode piled up active revisions (251 at the worst measurement; every
`az containerapp update --image` created a revision and deactivated none, and
a failed roll's rollback added another). The lane had been `disabled_manually`
since that date, and it last ran on 2026-07-31 with 4 failures in 4 runs.

Re-enabling it would have flipped the live console back to Multiple mode with
no revision-retirement step, which is the leak that froze the estate. Retiring
it removes that option instead of leaving it behind a manual disable.

## What to use instead

Single-revision rolls:

| Boundary | Lane |
|---|---|
| Commercial, from scratch or full app deploy | `full-app-deploy-commercial.yml` |
| Commercial, roll and validate | `loom-roll-and-validate.yml` |
| GCC-High, IL5 and other Gov console rolls | `gov-console-roll.yml` |

## Per-cloud status

The retired lane took a `cloud` input (`commercial` or `gov`), so it had a Gov
path on paper. No Gov boundary ever ran it. Only the Commercial console was
verified in Single-revision mode (43 active revisions to 1, healthy throughout). GCC, GCC-High and
IL5 are untested for that change.
