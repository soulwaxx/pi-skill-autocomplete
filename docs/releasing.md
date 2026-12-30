# Release operations

This repository contains a dedicated release coordinator, not semantic-release core or its plugins. The coordinator uses locked `conventional-commits-parser` and `semver` dependencies in `.github/release-tools/`; `npm run test:release` exercises it with fake adapters. These instructions describe automation and its prerequisites. They do not authorize creating tags, publishing, or changing GitHub/npm settings.

## Release version policy

A release is derived from Conventional Commit messages since the most recent stable tag:

- `feat` selects a minor bump.
- A `!` breaking marker or an uppercase `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer selects a major bump, including while the current version is `0.x`.
- Other supported releasable Conventional Commit types select a patch bump, including `ci` and `chore`.
- A new release requires a nonempty set of valid supported Conventional Commits. Empty, malformed, or unsupported commit input is rejected. Every supported type selects a patch, minor, or major bump; the selector does not provide a no-releasable-commit no-op case. If the source commit already has a reachable stable tag, the coordinator uses recovery for that existing release instead of calculating a new version.

The PR-title check requires one of `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, or `revert`, optionally scoped or marked breaking. Release eligibility relies on squash-only merges with a Conventional Commit subject. The live setting is `COMMIT_OR_PR_TITLE`: a single-commit PR takes the commit subject, which can bypass the validated PR title. Set the squash title to `PR_TITLE`, and until then check the title in the merge box every time.

Versions come from Git tags and are published to npm; the latest verified at the last documentation refresh was `0.1.6`, with provenance. The source `package.json` intentionally stays at `0.1.0`: do not bump it by hand. Release preparation copies the exact source files from `git show`, sets the version in the staged package and lockfile, and records the source commit as `gitHead`.

## Merge rules and skipped releases

The active GitHub ruleset `main` (checked live) requires `CI passed` and `PR title passed` with **strict up-to-date branches**, requires a pull request, allows only squash merges, and blocks deletion and force pushes. A PR behind `main` must be updated and pass checks again before merging. The ruleset has always-on bypass actors (the repository admin role and one user); do not use them, because a direct or unchecked commit cannot pass release source verification.

Recommended, not currently configured: a tag ruleset that blocks updating and deleting `v*` tags, and GitHub immutable releases.

A squash commit whose message contains `[skip ci]` skips the push-triggered release workflow. The squash message is built from the PR's commit messages or title, so check it before merging. Nothing is released until the next normal merge to `main`, and that release's version and contents include the skipped commits since the last tag. Do not dispatch **Release** to release a skipped commit: manual dispatch only recovers an existing tag.

## Pre-merge CI

`.github/workflows/test.yml` runs source, type, lint, runtime feasibility, packed-artifact, benchmark, and release regression checks on Linux/macOS with Node 22 and 24. Node 22 coverage matches the declared `>=22.19.0` runtime requirement. A separate Linux job audits both locked dependency trees and validates workflows with actionlint. Node setup checks for the latest matching patch; CI and release install the same Renovate-managed npm CLI version.

Code CI runs for PR creation, code updates, and reopening, with merge-group and manual diagnostic triggers. Title/body edits run only `.github/workflows/pr-title.yml`, which validates the Conventional Commit title without restarting the code matrix. Keep the required check names `CI passed` and `PR title passed` unchanged.

The aggregate CI job records successful PR source evidence only after the matrix and tooling job pass. Evidence is retained for 30 days; rerun stale PR checks before merging. Freshness is measured from the selected successful workflow-run attempt's `run_started_at`, not the run's original creation time, so a recent successful rerun counts. The proof format authorizes ordinary squash merges, not multi-PR merge-queue publication. The `merge_group` trigger alone does not authorize a release; keep merge-queue enforcement disabled unless source verification is extended for that topology.

## Automated release checks and publication

On `main`, the release workflow:

1. Verifies current trusted `main`. For an ordinary release it uses that commit as the source. It checks that source is an exact reachable commit and that it is a squash merge of a PR into this repository's `main`.
2. Finds a successful `test.yml` pull-request run for the exact PR head. It downloads the run/attempt-specific evidence and checks repository, PR, merge-ref head/base/parents/tree, timestamps, tested tree, and merged tree. Missing, stale, expired, future-dated, direct-push, mismatched, or malformed evidence fails closed. The release rechecks trusted current `main` before elevated writes. Tag recovery does not need this PR evidence (see below).
3. Reuses PR evidence rather than repeating the pre-merge suite and benchmarks. The read-only verification job installs locked dependencies, checks release configuration, and audits both dependency trees. It prepares the actual release version from immutable `git show <source>:<path>` bytes, checks the strict five-file pack allowlist, and runs source and runtime feasibility tests against a newly packed artifact (except in the verified recovery cases below). It retains the tarball and source/version/mode/SHA-512 metadata as a short-lived artifact.
4. Transfers that artifact to a separate publisher job with `contents: write` and `id-token: write`. The publisher verifies metadata and bytes, requires `main` to still be the trusted commit before starting, and revalidates source before each remote write. Until the tag exists, `main` must stay at the trusted commit; after that it may advance by fast-forward, and a rewrite stops publication. The publish job does not rerun the test suite.
5. Creates the immutable version tag first, publishes the tarball with provenance under the temporary npm dist-tag `pi-release-candidate`, waits for exact registry version/`gitHead`/integrity visibility, and creates the canonical GitHub Release (`vX.Y.Z` title, empty body, no assets). It rereads `latest` before promotion and only moves it forward. npm publication and dist-tag promotion use trusted publishing/OIDC only, with no npm-token fallback.

The workflow serializes its own release runs, but that does not coordinate with external writers. Because npm dist-tags have no compare-and-swap operation, operations must have one exclusive publisher: no other workflow or manual publisher may publish the same package or mutate `latest` concurrently with this release workflow. External actors can still race it, so maintainers must enforce this operational boundary. The source/artifact are validated before the first mutation. Existing immutable output must exactly match the source tag, source commit, version, and SHA-512 integrity; conflicts fail closed. Only an exact HTTP 404 is interpreted as absent. Authentication, network, malformed response, and other failures are errors, not evidence of absence.

## OIDC-only publishing and external configuration

npm publication and dist-tag changes use trusted publishing (OIDC) only, and packages are published with provenance. Do not add an npm token or secret fallback when troubleshooting. Publishing subprocesses use disposable homes and empty npm configs, exclude ambient npm credentials, and keep GitHub's OIDC environment. The unrelated `RENOVATE_TOKEN` is still needed for dependency PRs.

- npm trusted publishing binds `soulwaxx/pi-skill-autocomplete` to **`release.yml`** (filename only), with Environment name blank.
- CI and release install the same pinned npm CLI. `release:check` requires `^11.21.0 || >=12.2.0`, the versions with OIDC dist-tag support.
- If the binding is recreated, npm's [trusted-publisher documentation](https://docs.npmjs.com/trusted-publishers/) requires a first successful publish within **two days**.

Provenance records how a package was built; it does not replace publisher authorization. If publication fails, inspect the npm error and the publisher binding. Local checks publish nothing.

## Retrying a failed release

- **Re-run failed jobs** after a publish failure reuses the artifact uploaded by the successful `verify` job. That artifact is retained for one day; after it expires, re-run all jobs.
- Re-running all jobs of a push run repeats source verification, so the PR evidence must still be within 30 days.
- A publish rerun fails if `main` has moved past the run's trusted commit. If no tag was created, the newer commit's release run covers the changes, but only if that commit did not use `[skip ci]`; otherwise wait for the next normal merge. If a tag exists, recover it.
- Registry and API calls have no automatic retry. Read the error before retrying.

## Authorized recovery of an existing release

Recovery finishes an interrupted release of an existing canonical tag; it is not a new-release command. A previous incomplete release blocks newer ones until recovered. After inspecting the state, an authorized maintainer dispatches **Release** on current `main` with `recovery_tag` set to that tag:

```sh
gh workflow run release.yml --ref main -f recovery_tag=vX.Y.Z
```

Current `main` tooling performs the recovery and reads source bytes from the tagged commit with `git show`; never run old release tooling. The tagged commit must be on `main` and be a squash-merged PR. The 30-day PR evidence is not required.

- **Version already on npm:** the original tarball is downloaded from the HTTPS registry without credentials or redirects, checked against its recorded SHA-512 SRI and the source commit, unpacked with the fixed five-file allowlist (limits: 10 MiB download, 50 MiB unpacked files, 64 MiB tar stream), and compared with the tagged source. Today's runtime tests are not rerun on published bytes.
- **Version absent from npm (exact 404):** the tag must match the version selected from history, and a retained push release run for that commit must have a successful `verify` job. Otherwise review manually; an orphan tag has to be deleted by a maintainer so a new merge can release. No fixed retention period is assumed for that run. The package is built again without rerunning current behavior tests, because that commit already passed `verify`; pack, allowlist, source-byte and integrity checks still apply.

Only missing outputs are created; mismatches are never overwritten. `latest` only moves forward. A tagless partial output, such as an npm-only version, needs manual review; automation does not recreate its tag. Conflicts or failed preconditions are not reasons to republish, delete, or move tags without investigation.

`tests/fixtures/initial-release.tgz.base64` holds the exact public `0.1.0` package from run `40081540625`, kept because different Node/zlib versions can produce different gzip bytes. Recovery and release tests use it; the tests need full Git history (`fetch-depth: 0`). Test helpers apply the legacy prompt format only to that exact name, version, and source SHA.

## Dependency maintenance

`.github/workflows/renovate.yml` runs weekly on Saturday at 03:00 UTC and supports manual dispatch on `main`. It uses the existing `RENOVATE_TOKEN` repository secret with repository/workflow access so update PRs trigger CI. The workflow fails explicitly if the secret is missing. Do not enable an additional hosted Renovate runner for the same repository.

Renovate replaces Dependabot and maintains root npm dependencies, the separate release-tool manifest/lockfile, SHA-pinned GitHub Actions, and annotated npm/actionlint/Renovate runtime versions. It groups non-major development dependencies, release tools, CI tools, and Actions updates. PR titles use `chore`, at most three update PRs remain open, and merges are manual. `rebaseWhen: behind-base-branch` keeps update PRs current with the strict up-to-date rule; after one merge, the others are rebased on a later Renovate run and need checks again. Security alerts remain enabled. Inspect major updates separately.

`package.json` overrides Pi's development-only `minimatch` to `11.0.31` because the tested Pi release pins `11.0.13`. Remove the override once Pi pins `11.0.25` or newer, then regenerate the lockfile and rerun the audit.

Inline tool versions use `# renovate: datasource=... depName=...` annotations and one regex manager. actionlint validation downloads the archive and checksum manifest from the same selected upstream release, checks SHA-256 before extraction, and runs the verified executable. This trusts upstream release checksums rather than a separately committed archive digest. Keep checksum verification when changing download steps. Configuration regression tests allow routine version/action-digest updates while rejecting token fallback, missing manager coverage, and weakened guards.

## Maintenance and local validation

For repository development, use Node `>=22.19.0` and the locked dependency installs:

```sh
npm ci --ignore-scripts
npm ci --prefix .github/release-tools --ignore-scripts
npm run check
npm run test:feasibility
npm run test:artifact
npm run bench
npm run release:check
npm run test:release
npm audit --audit-level=high
npm audit --prefix .github/release-tools --audit-level=high
```

Install the actionlint version selected in `.github/workflows/test.yml`, verify its archive against the matching upstream checksum manifest, and run `actionlint .github/workflows/*.yml`.

The audit gate prints findings at every severity and fails on high or critical advisories; moderate findings remain visible and nonblocking. Package peer dependencies remain wildcard ranges as required by Pi. A passing gate does not mean vulnerability-free dependencies. Do not run `npm audit fix --force` or accept a breaking Pi downgrade without compatibility review. Audit-service and authentication errors still fail the job. Never treat fake-adapter tests as proof of registry permissions or a live publication.
