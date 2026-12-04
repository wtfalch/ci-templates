# ci-templates

Reusable GitHub Actions workflows for wtfalch projects: a release pipeline in
three pinned pieces, called from one `release.yml` the caller commits.

## What a release does

A push of a tag matching `v*` is what starts a release (`workflow_dispatch`
runs the same pipeline too, for exercising it ahead of a tag). The gate job
checks the caller's `release.yml` against this repo's shape rules, then runs
the caller's check command. Every other job -- the caller's own build, test,
and so on -- runs once the gate passes. The ship job publishes or deploys,
and runs only on the tag push: `workflow_dispatch` never ships.

## The caller file

A caller commits exactly one workflow, `.github/workflows/release.yml`, built
from this shape:

```yaml release
name: Release

on:
  push:
    tags:
      - 'v*'
  workflow_dispatch:

permissions:
  contents: read

jobs:
  gate:
    uses: wtfalch/ci-templates/.github/workflows/release-gate.yml@<sha>

  build:
    needs: gate
    runs-on: puzl-ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: wtfalch/ci-templates/.github/actions/release-setup@<sha>
      - run: pnpm build

  ship:
    needs:
      - gate
      - build
    if: startsWith(github.ref, 'refs/tags/') && github.event_name != 'workflow_dispatch'
    permissions:
      contents: read
      id-token: write
    uses: wtfalch/ci-templates/.github/workflows/release-npm.yml@<sha>
    with:
      packages: |
        v packages/example
```

A repo that deploys instead of publishing to npm swaps the `ship` job for
this one -- dropping the npm job's `permissions:` override (a deploy job
needs none of its own) and passing the deploy command and, if the deploy
needs one, the token exactly this way:

```yaml release-deploy-ship
  ship:
    needs:
      - gate
      - build
    if: startsWith(github.ref, 'refs/tags/') && github.event_name != 'workflow_dispatch'
    uses: wtfalch/ci-templates/.github/workflows/release-deploy.yml@<sha>
    with:
      deploy-command: 'curl -fsS -X POST "$APP_DEPLOY_URL" -H "Authorization: Bearer $DEPLOY_TOKEN"'
    secrets:
      DEPLOY_TOKEN: ${{ secrets.DEPLOY_TOKEN }}
```

## Pinning `<sha>`

Every `@<sha>` above is a 40-character commit SHA, never a branch name such
as `main` and never a tag. A caller pins a commit SHA, not `main`, so a
change here never changes a release already in flight. Find the current one
with:

```sh
git ls-remote https://github.com/wtfalch/ci-templates main
```

and copy the first column into each `@<sha>` placeholder. Bump it by hand
when this repo's templates change; Renovate's `github-actions` manager also
picks up a pinned SHA here like any other action.

Every caller pins this repo's reusable workflows and actions the same way,
`@<sha>` or a release tag such as `@v1`, never `@main`: a push to `main`
here would otherwise change CI in every caller on its next run.

## Inputs

### `release-gate.yml`

| Input | Default |
| --- | --- |
| `runner` | `puzl-ubuntu-latest` |
| `node-version` | `22` |
| `check-command` | `pnpm check` |
| `postgres` | `false` |
| `postgres-image` | `postgres:17-alpine` |
| `database-url-var` | `TEST_DATABASE_URL` |
| `extra-command` | `''` |
| `workflow-path` | `.github/workflows/release.yml` |
| `timeout-minutes` | `20` |

Set `postgres: true` to run `gate-postgres` (a Postgres service, plus
`extra-command` after the check command) instead of the plain `gate` job.
`check-command` and `extra-command` both run with the database URL, in the
env var `database-url-var` names.

### `release-npm.yml`

| Input | Default |
| --- | --- |
| `runner` | `puzl-ubuntu-latest` |
| `node-version` | `22` |
| `packages` | `required` |
| `build-command` | `pnpm build` |

`packages` is one `<tag-prefix> <package-dir>` line per package this repo
publishes. The job picks the line whose prefix the pushed tag starts with
(the longest one, when more than one matches), and builds, checks and
publishes that directory.

`release-npm.yml` packs the package with `pnpm pack`, checks that tarball, and publishes that file.

### `release-deploy.yml`

| Input | Default |
| --- | --- |
| `runner` | `puzl-ubuntu-latest` |
| `deploy-command` | `required` |

`release-deploy.yml` also takes an optional secret, `DEPLOY_TOKEN`, passed
through to the deploy step's own env and nowhere else.

## How to add a real job

A real job is any job in `release.yml` with no `uses:` -- it runs its own
steps instead of calling one of this repo's template workflows. Every real
job:

- needs `gate` (`needs: gate`, or `needs: [gate, ...]` beside other real jobs);
- runs on `puzl-ubuntu-latest` with a `timeout-minutes` from 1 to 30;
- starts with the pinned `release-setup` action, then nothing but plain
  `pnpm` run steps.

A step that needs a secret gets its own `id: real-<name>` and reads the
secret from that one step's `env`, never from the job's `env` or from `with`:

```yaml
  test:
    needs: gate
    runs-on: puzl-ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: wtfalch/ci-templates/.github/actions/release-setup@<sha>
      - id: real-tests
        run: pnpm test:secrets
        env:
          NPM_TOKEN: ${{ secrets.NPM_TOKEN }}
```

Then add the new job's id to the `ship` job's `needs:` list -- `ship` must
need every other job in the file, or the gate's shape check refuses it.

## One-time npm setup

Before the first publish, set this GitHub repository and the workflow
filename `release.yml` as the package's trusted publisher on npmjs.com.
`release-npm.yml` publishes over OIDC with no stored token, and the filename
is half of what npm trusts: renaming `release.yml` breaks publishing until
the trusted publisher on npmjs.com is updated to match.
