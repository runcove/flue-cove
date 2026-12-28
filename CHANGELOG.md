# Changelog

All notable changes to `flue-cove`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (before 1.0, a minor bump may break).

## [Unreleased]

## [0.5.0] - 2026-12-28

### Changed

- **The package's publish workflow builds the package from the release tag's own checkout.** The build job installs from `package-lock.json` alone (`npm ci --ignore-scripts`) in a Node image pinned by digest (no toolchain download), and packs the tarball; a second job, the only one with `id-token: write`, publishes that exact file (its sha256 checked) to npm with a provenance statement. Every action is pinned by commit sha.
- **The adapter accepts `@runcove/sdk` 0.7.x as well as 0.5.x and 0.6.x.** Its dependency range is now `>=0.5.0 <0.8.0`, so a project can install it next to the 0.7.1 SDK without a second copy.

### Fixed

- **An `exec` that hits its `timeoutMs` on a current Cove server says so again.** Since `cove-server` ends such a command with exit code 124, not an error, the adapter returned 124 without its `[flue-cove]` note and didn't kill what the command had started in the background. Both work again, on older servers too. The kill now comes right after the deadline, not only once the server has answered.

### Security

- **The Flue integration and its repo-agent example no longer resolve a `cross-spawn` with a Windows batch-file command injection advisory.** `cross-spawn` goes from 7.0.6 to 7.1.0 in both lockfiles.
- **The Flue integration and its repo-agent example no longer resolve a `ws` that lets a peer exhaust memory with unbounded automatic pong responses.** `ws` goes from 8.22.0 to 8.23.1 in both lockfiles.
- **The Flue repo-agent example no longer resolves a `vite` with a dev-server advisory.** `vite` goes from 8.3.3 to 8.3.7, with `rolldown` and `postcss` following.

## [0.4.0] - 2026-11-25

### Changed

- **The adapter accepts `@runcove/sdk` 0.6.x as well as 0.5.x.** Its dependency range is now `>=0.5.0 <0.7.0`, so a project can install it next to the 0.6.0 SDK without a second copy or a peer conflict.

### Fixed

- A secrets-injected exec that hits its `timeoutMs` while Cove's first answer is still a slow 429 now returns the timeout result (exit code 124 with a note) instead of retrying into a launch that exits 125 with no explanation. Each retry also launches with its own pid file, so a deadline kill aimed at one attempt can no longer stop the next.

### Security

- **`exec` passes `env` in the exec request, not inside the shell script.** The values no longer show in the guest's process list (`ps`, `/proc/*/cmdline`) while the command runs: they travel as the request's process environment under reserved `__FLUE_COVE_E_<NAME>` names, only the names are in the command line, and the adapter's launcher renames them just before the command starts, so a `PATH` or `BASH_ENV` in `env` affects the command alone. **Breaking:** `exec` with `env` on a driver that has `secrets` now throws a `TypeError` before running anything, because Cove's secrets route has no environment field: put tokens in `secrets`. **Breaking:** names starting with `__flue_cove_` (any case) are refused, and a value containing NUL is refused locally. **Breaking:** the exported `buildScript` no longer takes `env` (it throws a `TypeError` if given one) and writes no `export` lines. Needs `cove-server` 0.34.3 or newer, a guest agent at protocol 9 or newer, and an `@runcove/sdk` release newer than 0.5.2 that sends `env`; with an older SDK, `exec` throws a `TypeError` for a non-empty `env` rather than run the command without it.

## [0.3.2] - 2026-10-07

### Changed

- Licensed under Apache-2.0: `LICENSE` is the unmodified Apache License 2.0
  text, `package.json` declares `"license": "Apache-2.0"`, and `LICENSE` is
  listed in `files`.
- The package is named `@runcove/flue` (was `flue-cove`): import from
  `"@runcove/flue"`, and the tarball `npm pack` writes is named after it
  (the README's install steps take the name `npm pack` prints, so they no
  longer name a version). `package.json` names the public repository it is published from. The
  example depends on `@runcove/flue`. The adapter's behaviour, its stderr notes and its VM tags are
  unchanged.
- The adapter is developed in the Cove repository; this repository is its
  public copy.
- The package is no longer private: each signed release of it is published
  to npm as `@runcove/flue` by this repository's
  `.github/workflows/publish.yml`, which uploads the release's own tarball
  after checking its signature, never a rebuild.
- The Cove SDK is the published `@runcove/sdk` from npm (`^0.5.0`), an
  ordinary dependency, in place of the vendored `@cove/sdk` 0.4.0 tarball
  bundled inside the package. The package now carries only its own files.
  `CoveClient`, re-exported from `@runcove/flue`, is `@runcove/sdk`'s: an
  application that builds its own client imports it from `@runcove/sdk`
  (a client from any other copy still works, as before). Between the two SDK
  versions only documentation comments and one response type differ, so the
  adapter's behaviour is unchanged. `vendor/`, `npm run check:vendor` and
  `npm run update:cove-sdk` are gone.

### Fixed

- A command that timed out or was aborted could be left running with
  everything it started in the background. The group kill checked that the
  command's leader process was still alive and then read its start time; when
  the leader exited between those two steps, the kill took the missing start
  time for a recycled pid and signalled nothing. It now reads the start time
  once, and a leader that is gone no longer stops the group from being killed.
  The kill also no longer gives up after waiting about a second for a command
  that is still starting: it leaves a marker that the command checks once it
  has recorded its pid, so a command that starts after the kill exits (125)
  before running anything, however late it starts.
- The test that a deadline shorter than the 429 backoff neither reports 124
  nor kills the retry runs on mocked timers, so it no longer fails on a loaded
  machine. A second test checks that the retry's own deadline still fires.

## [0.3.1]

### Changed

- The vendored SDK is a newer `@cove/sdk` 0.4.0 build from Cove's main
  branch, now licensed Apache-2.0: `vendor/cove-sdk-0.4.0.tgz`, sha256
  `fcb2124eca9d6d0fea10e0101360697ab15cfd2b6accce6fc56dc4a169ecb3f1`.
  Its `exit` exec event carries `timedOut`; a server that reports a timeout
  that way ends the exec with exit code 124, as the adapter already did.

## [0.3.0]

The vendored SDK is `@cove/sdk` 0.4.0 rebuilt from Cove's main branch
(ahead of the next release; see `vendor/README.md`). It brings the
SDK's deadline and configuration errors, `Retry-After`, HEAD error codes and
`stat`'s modification time. The file-API fallback rules are unchanged; a
`HEAD` error that now carries a code takes the branch that code always took
on a `GET` or `PUT`.

### Changed

- `fromEnv()` throws the SDK's `CoveConfigError` (a `CoveError`, so still an
  `Error`) for a missing or unreadable `COVE_API_URL`/`COVE_API_KEY(_FILE)`
  and for a URL the SDK refuses (malformed, not `http(s)`, or plain `http://`
  to a non-loopback host). It used to throw a plain `Error`. The key is still
  redacted from every message.
- An SDK request deadline is now `CoveTimeoutError` (a `CoveConnectionError`),
  no longer the platform's `TimeoutError`. The driver recognises both by name
  and still kills the guest command's process group when one ends an exec.
- `stat` and `exists` read the code a current server sends with a `HEAD` error
  (`X-Cove-Error-Code`). A `HEAD` 404 `vm_not_found` makes `stat` throw Flue's
  `SandboxDiedError` instead of `ENOENT`; a `HEAD` 404 `file_not_found` is
  `ENOENT` (or `false`) without the route probe. A codeless `HEAD` error, from
  a server that predates the header, is handled as before.
- A `HEAD` 403 `scope_denied` is now remembered like a `GET`/`PUT` one (later
  reads skip the file API), and a `HEAD` 409 `invalid_state_transition` makes
  `stat` throw `SandboxDiedError` instead of trying exec. These follow from
  the codes; the fallback rules themselves are unchanged.
- Retries of a 429, and of a file-API 503, wait for the server's
  `Retry-After` when it sends one (each wait capped at 10 s), else back off
  as before. The waits of one call add up to at most 30 s; a retry that
  would pass that is not made, and the error is thrown.

### Added

- `stat` over the file API returns `mtime`, from `Last-Modified`, when the
  server sends it.
- `CoveConfigError`, `CoveConnectionError` and `CoveTimeoutError` re-exported
  from the bundled SDK; `isDeadline(err)` and `retryAfterSecs(err)`, which
  recognise those answers from any copy of the SDK.
- `scripts/update-cove-sdk.ts` (`npm run update:cove-sdk`): swaps the vendored
  tarball for a released SDK, verified against the release's `sha256.sum` or a
  server's `/public/sdk/index.json`, and bumps the version and this file.

## [0.2.0]

File transfer now uses the Cove TypeScript SDK's own `client.vms.files`. The
vendored SDK is `@cove/sdk` 0.4.0 built from Cove's main branch, the first
build with file methods (see `vendor/README.md`).

### Breaking

- Removed `CoveFileError`, `createFetchFiles` and `FetchFilesOptions`, the
  stop-gap fetch client and its error base class. File errors are now the
  SDK's own classes (`FileTooLargeError`, `FilePathDeniedError`,
  `VmFileNotFoundError`, `FileNotRegularError`, `UnavailableError`,
  `DownloadTruncatedError`, re-exported here). Their HTTP status and API code
  are read with `fileErrorStatus` or `apiErrorStatus`.
- `filesFor(client)` changed meaning. It used to return a file client only
  for a `CoveClient` built by `fromEnv()`/`createCoveClient()`, and
  `undefined` for any other, which sent that client's file operations over
  exec. It now adapts any client's `vms.files`, so every `CoveClient` uses
  the file API by default. Pass `files: false` to keep everything on exec.
- `CoveFileInfo.mode` is always present now (`number | undefined`), and
  `CoveUploadOptions.mode` also accepts an octal string such as `"0755"`.

### Added

- `sdkFiles(resource)` and the `CoveFilesResource` type: the `CoveFiles`
  adapter over the SDK's `client.vms.files`.
- `CoveClient` (and `CoveClientOptions`) re-exported from the bundled SDK, so
  an application can build its client from the same copy.
- `apiErrorStatus(err)`: an SDK API error's status and code, recognised by
  shape. A client built from another copy of the SDK is classified correctly
  too.
- `CoveSandboxDriver.fileRoute`: whether the server serves the file API.
- `CoveFilesCallOptions.timeoutMs`: a per-call deadline.

### Fixed

- Errors from a `CoveClient` built with another copy of `@cove/sdk` are
  classified by status and code instead of `instanceof`. A 422, 403, 404,
  429 or 503 from such a client is no longer a hard failure, and a
  `scope_denied` refusal is remembered.
- A server without the file API (any build before the file-transfer
  endpoints, including the `cove-server` 0.33.2 release) is detected, and
  file operations then run over exec instead of failing with `ENOENT`.
- A `200` the SDK cannot trust (no readable `Content-Length`, or a
  compressed body) sends `stat`, `exists` and reads to exec.
- Uploads get a deadline sized to the file, so a client's short `timeoutMs`
  no longer cuts large writes off.

## [0.1.0]

First version: `coveVms`, `cove`, `CoveSandboxDriver` and `fromEnv`, with file
transfer over a stop-gap fetch client.
