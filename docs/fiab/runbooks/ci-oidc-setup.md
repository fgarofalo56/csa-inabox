# Azure sign-in for GitHub Actions (OIDC)

Every workflow that signs in to Azure uses OpenID Connect. GitHub issues a
token for the job, Entra ID checks it against a federated credential, and `az`
gets an access token. No client secret is stored in GitHub. Entra checks which
GitHub environment the job runs in, so the protection rules of the environment
decide who can use the deploy identity.

This page is the setup outside the repository. Until it is done, every Azure
sign-in fails with `AADSTS700213` (no matching federated identity) or
`AADSTS70025` (the app has no federated credential).

Do the steps in this order: environments, federated credentials, one test run
per cloud, then delete the old secrets.

## Create the environments

An environment that does not exist is created by GitHub on first use with no
protection at all. Create them first, in **Settings > Environments**.

| Environment | App registration | Used by |
|---|---|---|
| `commercial-deploy` | Commercial deploy | Most Commercial deploy, build, roll, grant and probe jobs. The GCC lane uses it with the GCC app. |
| `gcc-high-deploy` | Gov deploy | All `gov-*` workflows, `deploy-fiab-gcch.yml`, and the GCC-High option of shared workflows |
| `il5-deploy` | Gov deploy | `deploy-fiab-il5.yml` and the IL5 option of shared workflows |
| `copilot-function-prod` | Commercial deploy | `deploy-copilot-function.yml` |
| `health-pdp-publish` | Commercial deploy | `health-pdp-bundle-publish.yml` |
| `test`, `staging`, `prod` | Commercial deploy | The environment input of `deploy.yml`, `rollback.yml`, `deploy-portal.yml`, `deploy-dbt.yml` and `dr-drill.yml` |
| `scratch` | Commercial deploy, or Gov deploy when the drill targets Gov | `dr-drill.yml`; its scheduled run uses this one |
| `gov-dev`, `gov-staging`, `gov-prod`, `gov-tribal-health` | Gov deploy | `deploy-gov.yml` |
| `dev` | A separate read-only app | Pull request checks: `bicep-whatif.yml` and `copilot-quality-evals.yml` |

For every environment except `dev`:

1. Under **Deployment branches and tags**, choose **Protected branches only**.
   `main` has to be a protected branch.
2. Add a required reviewer.
3. Clear **Allow administrators to bypass configured protection rules**.

Two effects to plan for. A run dispatched from any other branch no longer signs
in to Azure. And a required reviewer holds every job in that environment,
including scheduled ones: a nightly probe waits for approval, and fails after 30 days
without one. If the scheduled lanes have to run unattended, keep the
branch rule on `commercial-deploy` and `gcc-high-deploy` and leave the reviewer
off those two. The branch rule is what stops a workflow on another branch from
using the identity. The reviewer is a second check on changes already merged to
`main`.

`dev` is different because pull requests reach it, so it can't be limited to
protected branches. Treat its identity as one that anyone who can push a branch
can use. Give it its own app registration, as described below, and never add a
`dev` credential to the deploy app. The `dev` option of `deploy.yml`,
`rollback.yml`, `deploy-portal.yml` and `deploy-dbt.yml` then signs in as that
app too and can't change anything until you give it a sandbox subscription of
its own.

List what exists with:

```bash
gh api repos/<owner>/<repo>/environments --jq '.environments[].name'
```

## Create the app registrations

Use a separate app per cloud. A Gov app has to live in the Azure Government
tenant, and a credential for one cloud should be useless in the other.

| App | Tenant | Roles |
|---|---|---|
| Commercial deploy | Commercial | Contributor on the subscriptions it deploys to. To write role assignments, Role Based Access Control Administrator with a condition that limits which roles it can assign. |
| Gov deploy | Azure Government | The same, on the Gov subscriptions |
| GCC deploy | The GCC tenant | The same. The lane is switched off today, so this can wait. |
| Pull request checks | Commercial | A custom role with `*/read`, `Microsoft.Resources/deployments/validate/action` and `Microsoft.Resources/deployments/whatIf/action`, on the subscription that What-If reads. `copilot-quality-evals.yml` also starts the evaluator job: give the app Container Apps Jobs Operator on that one job, or the evaluation is skipped on pull requests. |

Some workflows also use rights inside a service: Synapse Administrator for the
role grants, and workspace admin in Databricks for the SCIM and SQL grants. The
deploy app already has these on an existing estate if they ran before. The
Databricks and Synapse grant jobs run in a Container Apps job inside the VNet.
That job gets one access token for the one service it calls, valid for about an
hour, and is deleted at the end of the run.

## Add the federated credentials

Entra matches the subject exactly, so each app needs one credential per
environment that uses it:

- issuer `https://token.actions.githubusercontent.com`
- subject `repo:<owner>/<repo>:environment:<name>`
- audience `api://AzureADTokenExchange`

The three values are the same in Azure Government. An app can hold 20 federated
credentials.

```bash
# Commercial. For Gov, first run: az cloud set --name AzureUSGovernment && az login
APP_ID=<application-id>
REPO=<owner>/<repo>
for ENV in commercial-deploy copilot-function-prod health-pdp-publish test staging prod scratch; do
  az ad app federated-credential create --id "$APP_ID" --parameters "{
    \"name\": \"github-$ENV\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"repo:$REPO:environment:$ENV\",
    \"audiences\": [\"api://AzureADTokenExchange\"]
  }"
done
```

| App | Environments |
|---|---|
| Commercial deploy | `commercial-deploy`, `copilot-function-prod`, `health-pdp-publish`, `test`, `staging`, `prod`, `scratch` |
| Gov deploy | `gcc-high-deploy`, `il5-deploy`, `gov-dev`, `gov-staging`, `gov-prod`, `gov-tribal-health`, `scratch` |
| GCC deploy | `commercial-deploy` |
| Pull request checks | `dev` |

If the repository or an environment is renamed, the subject changes and the
credential has to be created again. Repositories can also be set to use a
customized OIDC subject; these credentials expect the default format.

Remove any older credential on the deploy apps whose subject ends in
`ref:refs/heads/main` or `pull_request`. No workflow needs them, and they skip
the environment rules.

## Set the ids

The workflows read these repository secrets. They are identifiers, not
passwords, but the repository is public and the workflows mask them.

- Commercial: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`
- Gov: `AZURE_GOV_CLIENT_ID`, `AZURE_GOV_TENANT_ID`, `AZURE_GOV_SUBSCRIPTION_ID`
- GCC: `AZURE_GCC_CLIENT_ID`, `AZURE_GCC_TENANT_ID`, `AZURE_GCC_SUBSCRIPTION_ID`

For the `dev` environment, set an **environment** secret named `AZURE_CLIENT_ID`
with the id of the pull request app. It overrides the repository secret in that
environment only.

```bash
gh secret set AZURE_CLIENT_ID --env dev   # prompts for the value
```

## Test, then delete the old secrets

Run one read-only lane per cloud from `main`:

```bash
gh workflow run deploy-fiab-commercial.yml -f run_mode=whatif-only -f region=<region>
gh workflow run deploy-fiab-gcch.yml -f run_mode=whatif-only
```

Also run one of the in-VNet grants, `csa-loom-grant-synapse-rbac.yml` or
`gov-synapse-rbac-grant.yml`, since they use the token hand-off described above.

When both clouds work, delete the client secrets in Entra first, then in GitHub:

```bash
az ad app credential list --id "$APP_ID" --query '[].{id:keyId,name:displayName,end:endDateTime}' -o table
az ad app credential delete --id "$APP_ID" --key-id <key-id>
gh secret delete AZURE_CLIENT_SECRET
gh secret delete AZURE_GCC_CLIENT_SECRET
```

Keep the Gov secret for now. `gov-provision-dbx-sql-invnet.yml` still passes
`AZURE_GOV_CLIENT_SECRET` to `apps/loom-dbx-init/init.sh`, which needs two
tokens (Resource Manager and Databricks) inside the VNet. Once that script is
changed to resolve the Azure resources on the runner, delete the secret the
same way and remove the row from `EXCEPTIONS` in
`scripts/ci/check-workflow-azure-login.mjs`.

`LOOM_GOV_MSAL_CLIENT_SECRET` is the Console's own sign-in secret. It is not
part of this and stays.

## How long jobs stay signed in

A GitHub token is valid for about five minutes. `az` keeps it and sends it again
whenever it needs a token for another service, so a job that signs in once would
fail a few minutes later with `AADSTS700024`. After each sign-in the workflows
run `scripts/ci/azure-signin-refresh.sh`, which replaces the stored token every
two minutes until the job ends. `scripts/ci/az-login-retry.sh` starts it itself.

One limit is left. A single `az` command holds the access token it started with,
which lasts 60 to 90 minutes. An `az deployment sub create` that runs longer
than that can fail while it polls, even though the deployment goes on in Azure.
Check the deployment in the portal, then re-run the job.

## Writing a new workflow

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: commercial-deploy
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@<sha>
      - uses: azure/login@<the SHA the other workflows use>
        with:
          client-id: ${{ secrets.AZURE_CLIENT_ID }}
          tenant-id: ${{ secrets.AZURE_TENANT_ID }}
          subscription-id: ${{ secrets.AZURE_SUBSCRIPTION_ID }}
          # Gov only: environment: AzureUSGovernment
      - name: Keep the Azure sign-in fresh
        run: bash scripts/ci/azure-signin-refresh.sh
```

Pass workflow inputs to a `run:` block through `env:`, never by pasting the
expression into the script. If the job is in a reusable workflow, the caller has
to grant `id-token: write` too. `scripts/ci/check-workflow-azure-login.mjs`
checks all of this on every pull request.

## When a sign-in fails

| Message | Cause |
|---|---|
| `AADSTS700213` or `AADSTS70021` | No federated credential has this subject. The error quotes the subject that GitHub sent: compare it with the credential, including letter case. |
| `AADSTS700024` | The GitHub token expired. The refresh step is missing or failed; its log is `azure-signin-refresh.log` in the runner's temp folder. |
| `AADSTS700016` | The app id is not in that tenant. Check that Gov jobs use the `AZURE_GOV_*` ids. |
| `Unable to get ACTIONS_ID_TOKEN_REQUEST_URL` | The job, or the workflow that calls it, does not grant `id-token: write`. |
| `Branch "..." is not allowed to deploy` | The run was started from a branch that the environment does not accept. Start it from `main`. |
