<!-- shared: structure — adapted from the Migz93 self-hosted app guides -->

# Testing

## Docker Pull Request Checks

[CI](.github/workflows/ci.yml) runs type checks, tests and the production build. Pushes to `main` or `develop` also build and start an AMD64 image. PRs and manual runs additionally compile the ARM64 image. Docker checks use disposable data and publish no image. The startup check verifies HTTP health, SQLite and config write access under the non-root runtime user.

## Commands

Run application checks as `node` inside GraphRelay’s devcontainer on the Docker host.

```bash
npm ci
npm run check
npm test
npm run build
```

For a local development run, build the client first and use a new data directory. Stop the server before removing it.

```bash
DATA_DIR="$(mktemp -d)" npm run dev
```

## Server Tests

The suite uses Node’s test runner through `tsx`. It runs without a live Microsoft account or a separate GraphRelay server. The duplicate cleanup test starts an isolated app process with a temporary SQLite database and replaces Microsoft calls with [a fixture](tests/fixtures/graph-server.mjs).

## Browser Checks

Run manual browser checks with a clean browser profile or a disposable Playwright context. GraphRelay has no checked-in Playwright suite. Use mock Graph responses or disposable data. Obtain the owner’s authorization before using live data or real integrations.

### Reaching The App From A Devcontainer

Use the disposable container’s bridge address and port when reachable from the test runner. For a browser outside Docker, publish a separate loopback port and reach it through an SSH tunnel if the Docker host is remote. Use a fresh browser context because cookies can be shared across ports on the same hostname. Set a matching Public URL before exercising OAuth.

## Test Suite

| Test file | Coverage |
|---|---|
| [rate-limit-logging.test.ts](tests/rate-limit-logging.test.ts) | Pipelined request races, one warning per client/window, independent clients and window reset |
| [rate-limit.test.ts](tests/rate-limit.test.ts) | Global and failed-sign-in limits, static exemptions, response headers and bounded logging |
| [security-routes.test.ts](tests/security-routes.test.ts) | Shared login/password-change budget, per-client isolation, Microsoft callback/replay and cookie behavior, public-feed throttling and token-private logs |
| [ordering.test.ts](tests/ordering.test.ts) | Shared numeric and named prefixes, custom order, title recovery and grocery matching |
| [grouping-discovery.test.ts](tests/grouping-discovery.test.ts) | Mocked sync discovery, shared profiles, disabled and unenrolled lists, stale drafts, editor moves, persisted assignments and completed-item prefix removal, retention and recovery |
| [profile-matcher.test.ts](tests/profile-matcher.test.ts) | Default aliases, explicit matches, quantities and plural rules |
| [grouping-draft.test.ts](tests/grouping-draft.test.ts) | Editor state, fallback group and moving plural matches |
| [grouping-store.test.ts](tests/grouping-store.test.ts) | JSON round trips, profile portability, stable IDs and filenames |
| [duplicates.test.ts](tests/duplicates.test.ts) | Duplicate keys and keeper selection |
| [duplicate-cleanup.test.ts](tests/duplicate-cleanup.test.ts) | HTTP cleanup, request sizes, protected copies, progress recovery and totals |
| [calendar-view.test.ts](tests/calendar-view.test.ts) | Scheduled event refresh without page requests, interval changes, new calendars, failure recovery, local reads, retention and account isolation |
| [calendar-feeds.test.ts](tests/calendar-feeds.test.ts) | iCalendar serialization, feed migration and Graph pagination paths |

## Adding New Tests

Use small fixtures for matching, serialization and schema changes. Test destructive actions for partial failures and stale input. Cover visible changes with an isolated browser check. Update the coverage table when a test is added.

## Manual Smoke Test

1. Before checks, record the source commit, branch, dirty state, lockfile hash and Docker-included changes in the private task record. Include hashes for modified, untracked or ignored files that enter the build context; exclude credentials. Verify installed dependencies match the recorded lockfile or run `npm ci` inside the devcontainer. Keep the context unchanged through checks and build; recheck before building and rerun checks if it changed. Record planned exact candidate tags, container names, disposable volumes and SSH forwards before creating them, then add their actual IDs.
2. Build a uniquely tagged production image and record its ID. Start that exact image with fresh writable `/config` storage and no live integration credentials.
3. Wait for Docker health, check HTTP and verify that the app runs as `node`. Exercise the changed path, including errors and relevant persistence. Use [mobile review](docs/mobile-review.md) for layout changes.

Example startup and HTTP check:

```bash
revision="$(git rev-parse HEAD)"
candidate="graphrelay:smoke-${revision}"
smoke="zdev-graphrelay-smoke-$(git rev-parse --short HEAD)"
docker build --build-arg COMMIT_SHA="$revision" -t "$candidate" .
image="$(docker image inspect "$candidate" --format '{{.Id}}')"
docker run -d --name "$smoke" --tmpfs /config:uid=1000,gid=1000 "$image"
docker inspect --format '{{.State.Health.Status}}' "$smoke"
docker exec "$smoke" node -e 'fetch("http://127.0.0.1:9304/api/health").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'
```

Use a unique name if a smoke container with the same name is already in use. Wait for `healthy` before relying on the result.

### Disposable Test Cleanup

Follow [Docker cleanup at task closeout](AGENTS.md#docker-cleanup-at-task-closeout) for the generated devcontainer images, dependency volume, production candidates and builder cache. Preserve live `/config` and any explicitly retained volumes.

Remove task-owned smoke containers and disposable storage after validation, including failure. Check the private task record, exact names or IDs and concurrent use first. For a configured test instance, prevent new manual and scheduled integration runs during cleanup, then wait within a bounded period for active work to finish. If prevention or job status cannot be verified, or active work remains after the bounded wait, preserve the instance, storage and task record, report deferred cleanup, and request the owner's decision. Do not interrupt active work or remove its storage. Disposable storage does not isolate Microsoft resources: use mocks or isolated test accounts, or obtain specific authorization for external writes.

Close only task-owned SSH forwards. Remove unused candidate tags only when no live container, retained recovery or pending review/deployment needs them. A name prefix alone does not prove ownership. Keep records until cleanup is verified; retain the separate live recovery record under the recovery policy. Follow [devcontainer cleanup](AGENTS.md#close-out-work) at PR close or cancellation.

### Live Replacement And Verification

Before stopping or removing live, create a separate `Live recovery` entry in private task storage. Record prior and candidate image IDs, any available source revision and digest-pinned GHCR reference for the prior image, and complete recreation settings: mounts, ports, networks, restart policy, user, environment overrides, command, entrypoint, labels, healthcheck and other host overrides. Reference secure credential sources without copying credentials. For Compose, retain its project settings and complete ordered file list, plus a persistent deployment-local image override outside the checkout with pulls and builds disabled; verify the unique tag resolves to the tested image ID.

Assess pending migrations and whether the previous image can use the resulting schema. Follow the owner's recorded backup policy; document a compatible recovery path and any unverified steps. Report gaps before replacement and obtain direction if no usable recovery path is established. Data restoration requires owner approval. Retain the recovery record in private storage. For approved recovery, use the recorded settings and a verified compatible image or backup.

Before stopping live, verify that the recorded settings and secure sources can
recreate the service. Verify and record a compatible rollback source. For a
published GHCR image, record its full digest-pinned reference
(`ghcr.io/owner/image@sha256:...`). Record the source revision when available.
For a local rebuild, record the exact known-good commit, ensure it remains
reachable from a durable Git ref, and verify that the required build inputs
are available for the deployment platform. If neither path is usable, stop
and resolve the gap before replacement. Roll back by pulling the recorded GHCR
image reference or rebuilding from the recorded commit. Build inputs can change
independently of Git, so a rebuild can produce a different image. Verify compatibility with the
intended data state and smoke-test the exact rebuilt image with disposable
storage before using it for live recovery. Do not create rollback tags or
retain local images or stopped containers solely for rollback.

An explicit request to deploy, update or replace live authorizes stopping and recreating the container and resuming existing startup and scheduled work. No separate job confirmation or idle window is required; running jobs may be interrupted. Preserve settings unless the requested change requires otherwise, recording required changes. Use the same deployment method for approved recovery. Preserve the current deployment method and data, recreate only the named service from the exact tested image, and repeat health and relevant configured checks. Follow disposable test cleanup first; deferred configured-test cleanup requires the owner's decision before replacement. A failed required check stops replacement.

Record the expected deployment labels from the live container and any owner-approved changes. Follow the local runbook for host backup integration. Verify those labels after startup.

After replacement passes verification, keep the private recovery record and
confirm the recorded rollback source and any required compatible data backup
are still available before removing unused superseded task-owned image
references. Follow [Docker cleanup at task closeout](AGENTS.md#docker-cleanup-at-task-closeout).

Deploy the exact tested candidate for implementation changes that affect the running app, unless the owner stops at validation. Confirm Docker health, HTTP and relevant configured behaviour. Keep private evidence in the task record. Documentation, review and repository-tooling changes by themselves do not trigger replacement.
