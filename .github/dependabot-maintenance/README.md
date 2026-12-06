# Dependabot bundle maintenance

This pilot keeps committed JavaScript up to date on npm/pnpm Dependabot PRs.
It uses the same GitHub App for bundle commits, Dependabot commands, and
auto-merge. No personal access token is required.

## Enable the pilot

1. Create a GitHub App and install it **only on opted-in repositories**. Grant
   repository **Contents: write**, **Pull requests: write**, **Issues: write**,
   and **Actions: read**. No branch protection bypass, administration permission,
   webhook server, or externally hosted service is needed.
2. Set the repository Actions variable `DEPENDABOT_MAINTENANCE_APP_CLIENT_ID` and
   Actions secret `DEPENDABOT_MAINTENANCE_APP_PRIVATE_KEY`. Use the App's client
   ID and PEM private key. Do **not** expose the key as a Dependabot secret.
   Organization-owned repositories can share selected organization secrets;
   personal-account repositories need their own Actions secret configuration.
3. Enable repository auto-merge. Keep required checks and the up-to-date branch
   requirement. In this repository, retain `build`, `check-dist`, `test`, and
   the CodeQL rules. The App must not bypass them.
4. Merge these workflow changes into the default branch. `workflow_run` and
   scheduled workflows must exist there before they operate. Existing npm PRs
   without a preparation run need a Dependabot update/rebase or a manual rerun
   of their preparation workflow after installation.
5. Verify a real npm PR: preparation succeeds, the App adds a dist-only commit,
   ordinary PR CI runs on that new head, `check-dist` passes, and the existing
   merge policy enables auto-merge. Verify a github-actions PR receives no
   bundle commit.

Until the App is installed and secrets are configured, privileged maintenance
fails explicitly; installing these files alone does not activate a service.
Azure-backed CI remains a separate merge prerequisite, not a requirement for
building the bundle artifact.

## Lifecycle and trust boundary

`dependabot-dist.yml` calls `reusable-dependabot-dist.yml` using the read-only
`pull_request` event on PR creation,
reopening, and head updates, including App-authored updates. Dependabot metadata
must identify npm (reported as `npm_and_yarn` by fetch-metadata) before it builds.
It checks out the exact PR head, uses locked npm or version-pinned pnpm installs,
and uploads the complete generated directory. The job has only read permissions,
no App key, no OIDC, no Azure credentials, and no shared privileged cache.
GitHub Actions dependency updates run only the metadata step: no PR checkout,
package installation, bundle generation, or artifact upload is needed. Their
successful workflow completion still triggers maintenance.

`dependabot-automerge.yml` calls `reusable-dependabot-maintenance.yml`. Its trusted
controller comes from the default branch, never from the PR. It runs on
`workflow_run` completion, default-branch pushes, the hourly schedule, and manual
dispatch; no PR event runs with the App credentials. On a successful
preparation run it checks workflow identity, repository, originating PR,
attempt, live head, and verified Dependabot commits. It rejects human or
unrecognized commits rather than overwriting them. For every Dependabot and
generated commit, it resolves the exact SHA and requires the expected bot author
and a valid GitHub signature by `web-flow`. GitHub documents that bot signature
verification requires a request authenticated as that bot without custom author,
committer, or signature fields. The commit message and trailer alone do not
establish provenance.

The publisher downloads only the matching run's artifact. The ZIP is untrusted:
only regular files under validated relative paths are accepted; links,
traversal, duplicate entries, encrypted archives, and oversized payloads fail.
Limits are 50 MiB compressed, 100 MiB uncompressed, and 5,000 archive entries.
Validation uses PowerShell 7.4+ and .NET ZIP APIs, with explicit CRC and length
checks before writing any payload. Python is not required. GitHub-hosted Ubuntu
runners include PowerShell; custom runners must provide `pwsh`.
It prepares changes without Git filters, hooks, a PR checkout, or running
package scripts. A complete dist-tree replacement includes additions, binary and
hidden files, and deletions; identical output creates no commit. Existing dist
files must be ordinary non-executable files. Unsupported modes and API failures
stop publication rather than producing a partial replacement.

The generated child commit has this message:

```text
chore: rebuild dist [dependabot skip]

Dependabot-Dist-Run: <run-id>/<attempt>
```

The App creates one GitHub-signed child commit using `createCommitOnBranch`.
The live head is rechecked first, and `expectedHeadOid` makes the branch update
atomic and conditional on that exact head. The returned commit's bot author
and GitHub signature are verified before auto-merge is considered.
Stale artifacts and concurrent pushes, including resets to an ancestor, cannot
overwrite newer work. Per-PR
concurrency and no-op tree comparisons make repeat deliveries harmless.
App tokens ensure normal PR workflows run automatically after the push,
unlike `GITHUB_TOKEN` automation, which can suppress events or require approval.

The maintenance workflow creates a temporary **API-derived** PR event file for
fetch-metadata on non-PR events. It runs the pinned action's bundled entry point
in a Node 24 subprocess with that event path and its normal input/output
environment. This avoids the runner overwriting reserved `GITHUB_*` variables
on Node action steps. No dependency installation or PR code is involved.
Signature verification stays enabled; metadata
comes from the first Dependabot commit, not the generated commit or
the bundle artifact. Missing metadata is a failure, not merge eligibility.

Existing unsigned generated commits are refused. Request a fresh Dependabot
update or rebase, or handle the PR manually; there is no unsigned-commit
exception. GitHub installations without the expected verified bot signing
behavior also fail closed and need separate validation before use.

## Rebase, recreation, and recovery

GitHub documents that `[dependabot skip]` allows Dependabot to discard the
generated commit and continue rebasing. Each replacement head gets rebuilt.
A temporary failing check-dist during that interval is expected and must remain
merge-blocking.

Default-branch pushes and the hourly watchdog inspect open Dependabot npm PRs.
There is a 15-minute grace period for automatic rebasing. Behind/conflicting
PRs receive `@dependabot rebase`. Only a subsequent explicit Dependabot failure
response, continuing conflict, and expired grace period permit
`@dependabot recreate`. A conflict flag alone does not prove rebasing failed.

Commands are deduplicated by head/base revisions, and at most six automation
commands are posted per PR. Unknown mergeability, pending commands, missing
preparation runs, and retry limits produce workflow warnings. These states do
not authorize merging or recreation. A successful current-head preparation run
can be recovered by the watchdog if its workflow_run delivery was missed.

Run **Dependabot maintenance** through workflow_dispatch to reconcile manually.
If Dependabot does not respond or its response format is unrecognized, inspect
the PR rather than repeatedly recreating it. After reviewing any human changes,
a maintainer can issue `@dependabot rebase` or `@dependabot recreate` manually.
Recreate overwrites edits; automation refuses PRs with unrecognized commits.
At the retry limit, resolve the PR manually or close it and request a fresh
Dependabot update. Rerunning the watchdog does not reset the safety limit.

App-comment acceptance, skip-marker rebasing, recreation behavior, and automatic
CI triggering must be verified live during rollout. They cannot be demonstrated
by offline unit tests.

## Auto-merge authentication and policy

For repositories previously using:

```yaml
env:
  GH_TOKEN: ${{ secrets.AUTO_MERGE_TOKEN }}
```

use an installation token from the same App in the **trusted metadata-only job**:

```yaml
- name: Create repository-scoped App token
  id: app-token
  uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc # v3
  with:
    client-id: ${{ vars.DEPENDABOT_MAINTENANCE_APP_CLIENT_ID }}
    private-key: ${{ secrets.DEPENDABOT_MAINTENANCE_APP_PRIVATE_KEY }}
    permission-contents: write
    permission-pull-requests: write
- name: Enable eligible auto-merge
  run: gh pr merge --auto --merge "$PR_URL"
  env:
    PR_URL: ${{ github.event.pull_request.html_url }}
    GH_TOKEN: ${{ steps.app-token.outputs.token }}
```

Keep the repository's existing eligibility condition on the merge step. Do not
add App secrets to a job that checks out/runs PR code, and do not enable npm
auto-merge before verified bundle publication. Remove `AUTO_MERGE_TOKEN` wiring
after migration; delete/revoke the PAT only once no other workflow uses it.

This pilot retains patch/minor eligibility, its existing named-action major
allowlist, and merge-commit method. The shared controller accepts
`allowed-update-types`, `allowed-major-dependencies`, and `merge-method` from
the caller. Its dependency-name matching intentionally retains the original
substring matching semantics, including grouped updates. Repositories with
more complex predicates should retain their trusted policy step rather than
translate it to a broader allowlist. Non-npm PRs never receive a dist commit.

The CLI uses `--match-head-commit` and never `--admin`; required checks,
approvals, and repository rules still control merging.

## Reuse in another Action repository

Copy the two thin caller workflows, adjusting the default-branch push filter,
Node version, and merge eligibility to that repository. Extract the two reusable
workflows and this script directory into a dedicated public shared repository
when ready.

In each caller replace the local reusable-workflow reference with
`OWNER/SHARED_REPO/.github/workflows/reusable-dependabot-dist.yml@FULL_COMMIT_SHA`
or `reusable-dependabot-maintenance.yml@FULL_COMMIT_SHA`. Replace these placeholders
with the actual published repository and reviewed full revision.

The maintenance caller must also set:

```yaml
with:
  implementation-repository: OWNER/SHARED_REPO
  implementation-ref: FULL_COMMIT_SHA
  preparation-workflow: dependabot-dist.yml
  client-id: ${{ vars.DEPENDABOT_MAINTENANCE_APP_CLIENT_ID }}
secrets:
  app-private-key: ${{ secrets.DEPENDABOT_MAINTENANCE_APP_PRIVATE_KEY }}
```

Pin the reusable workflows and controller to the **same** reviewed revision.
The checkout defaults are convenient for this local pilot only; without the
implementation inputs a remote consumer would look for scripts in its own repo.
Forward only the named private-key secret, never `secrets: inherit`.

Build inputs are `node-version`, `working-directory`, `dist-directory`
(repository-relative), `build-script`, and `package-script`. Both callers must
use the same dist directory. npm uses `actions/setup-node` and `npm ci`;
pnpm 11+ uses the pinned `pnpm/setup@v3` action to install the package.json
`packageManager` version on PATH and set up Node. The action installs dependencies
with `require-lockfile: true` (`--frozen-lockfile`) and store caching disabled,
then the workflow runs the build and package scripts with plain `pnpm`. Node 24 is the
pilot setting; select the version compatible with each consuming repository.
Yarn, multiple independent bundle roots in one PR, private package credentials,
merge queues, and other package ecosystems are outside this pilot's scope.

## Offline verification

```bash
node --test .github/dependabot-maintenance/controller.test.cjs
pwsh -NoProfile -NonInteractive -Command \
  'Invoke-Pester -Path .github/dependabot-maintenance/validate-artifact.Tests.ps1 -CI'
actionlint .github/workflows/dependabot-dist.yml \
  .github/workflows/reusable-dependabot-dist.yml \
  .github/workflows/dependabot-automerge.yml \
  .github/workflows/reusable-dependabot-maintenance.yml
```

The PowerShell regression suite uses Pester 6; it is a development/test
dependency, not a requirement for the publisher.

Before deploying broadly, use a disposable repository to test base advancement,
failed rebasing followed by recreation, human-commit refusal, and CI/auto-merge
under its actual protection settings. No App installation, credentials, remote
commits, test PRs, or shared-repository publication are provisioned by this pilot.

References:

- [Dependabot skip marker and rebasing](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/manage-your-dependency-security/manage-dependabot-prs)
- [Dependabot comment commands](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-pull-request-comment-commands)
- [Workflow token event behavior](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
- [Privileged workflow trust boundaries](https://docs.github.com/en/actions/reference/security/secure-use)
- [Bot commit signature verification](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification#signature-verification-for-bots)
- [GitHub GraphQL commit creation](https://docs.github.com/en/graphql/reference/commits#createcommitonbranch)
