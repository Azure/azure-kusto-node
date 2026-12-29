# Contributing to Azure Node SDK

If you would like to become an active contributor to this project please
follow the instructions provided in [Microsoft Azure Projects Contribution Guidelines](https://azure.github.io/azure-sdk/general_introduction.html).

## Requirements

Use **Node.js >=22.12.0** and **npm 11.21.2**. Install production and development dependencies from the repository root:

```bash
npm install --global npm@11.21.2
npm ci
```

`npm ci` builds the workspaces and the SDK browser bundle through the existing `prepublish` script.
The four npm workspaces are the two published SDKs and two private quickstarts. Matching SDK version ranges link the samples to the local SDKs.
Subsequent builds use `npm run build` (Lerna/Nx); SDK builds run before sample builds. Run `npm run webpackBuild` to also build the SDK browser bundle.
Dependencies include the test and styling tools, including [ESLint](https://eslint.org/).

Run the Node sample with `npm run quick_start --workspace azure-kusto-quick-start` and the browser sample with
`npm run dev --workspace azure-kusto-quick-start-browser`. Configure an approved test target first: samples can create/alter tables and ingest data.
See the sample READMEs for standalone installation after the matching SDK release is published.

### Development dependency scope

Build, test, and release tools belong in the private root package's `devDependencies`; browser build tools belong in the private browser sample's `devDependencies`.
npm has no separate `testDependencies` scope. The dependency scanner reuses the existing TypeScript dependency, and the override compatibility tests exercise the existing Lerna/Nx toolchain without adding direct dependencies.

The new `overrides` entries select patched versions of already-required transitive packages; they do not add dependency declarations.
Their targets, including Babel, Sigstore, Glob/minimatch, and browser development-server tooling, are marked `dev: true` in the lockfile and excluded by `npm ci --omit=dev --ignore-scripts`.
`--ignore-scripts` is needed for a production-only install because the repository's `prepublish` script invokes development build tools.
The published SDK runtime dependency declarations are unchanged, and the private root's overrides are not inherited by SDK consumers.

### Security overrides

Most dependency overrides preserve the consumer's major version. Three development-tool exceptions intentionally exceed declared ranges:

| Requested major | Selected release | Consumers                                                         |
| --------------- | ---------------- | ----------------------------------------------------------------- |
| Glob 11/13      | 14.0.6           | `@npmcli/package-json`, `@npmcli/map-workspaces`, `cacache`       |
| minimatch 10    | 11.0.10          | Arborist, workspace mapping, TUF models, `ignore-walk`, Nx/devkit |
| tar 7           | 8.0.2            | Lerna, `pacote`, `node-gyp`                                       |

Glob 11.1.0/13.0.7 and minimatch 10.2.6 are still affected by
[Glob cancellation bypass](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) and
[minimatch globparts amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249), respectively.
Every tar 7 release is affected by tar advisories fixed only in 8.0.0 or later (for example
[GHSA-7c32-79xj-j3jp](https://github.com/advisories/GHSA-7c32-79xj-j3jp)), and no Lerna, `pacote`, or `node-gyp` release within the supported Node range requires tar 8.
Keeping those maintenance releases reintroduces transitive audit findings, so these are security-driven cross-major upgrades, not guarantees of semver compatibility.
The selectors name only the affected requested majors; future consumer majors are not automatically overridden.

Nx 22.7.12 calls `minimatch.makeRe`, which minimatch 11 removes. The versioned patch in `patches/nx+22.7.12.patch`
backports the three matching-path changes from [upstream Nx PR #37730](https://github.com/nrwl/nx/pull/37730)
([commit](https://github.com/nrwl/nx/commit/0f44fbf2061afc1fbd5f6d79c5785e960b08609b)):
project selection, tree-aware globs, and release-branch matching now use `Minimatch` instances and their `match` method.
This allows Nx and `@nx/devkit` to use the patched minimatch 11 release without changing the Lerna/Nx versions or the minimum Node version.

tar 8 returns a web `ReadableStream` from `create()` without a file, and its `extract()` reads the archive from the `input` option and returns a promise instead of a writable stream.
`extract()` also stops reading at the tar end marker, which can come before the end of a response (for example, GNU tar record padding). Because it stops decoding there too, it never checks the gzip CRC/length trailer.
Lerna's own `tar.create`/`tar.list` calls are compatible, but `pacote` and `node-gyp` still use the tar 7 stream API. The versioned patches adapt only those call sites.
Both read the archive through a pass-through `GzipCheck` stream via a non-destroying iterator. After tar settles, they drain the rest of the input so gzip input is decoded to the end, and a corrupt trailer fails the operation.
The check takes more input only as fast as gunzip decodes it, completes when bytes such as zero padding follow the gzip trailer, and applies tar's default 1000:1 decompression ratio limit to the whole input:

- `patches/pacote+21.5.3.patch`: directory packing wraps the created archive with `Readable.fromWeb`. Tarball extraction resolves only after extraction, the gzip check, and the integrity-checked source stream all succeed.
  When extraction or the check fails, a remote tarball request is cancelled instead of leaving the response open, and any other source keeps draining so a shared cache write completes.
  Cancelling a request that also feeds pacote's cache (for example, a registry tarball) fails that cache write, so cacache removes its temporary file.
- `patches/node-gyp+12.2.0.patch`: both the downloaded-headers and local `--tarball` paths use the gzip check, and the download's SHA-256 checksum covers every byte. The stream is destroyed if extraction fails.

The private root's development-only `patch-package` tool applies these patches during `postinstall`, before the existing `prepublish` builds.
`--error-on-fail` makes installation fail if the patch cannot be applied; do not suppress a patch failure.
After a development install using `--ignore-scripts`, run `npm run postinstall` before using the build/release tools.
Production-only installs still use `npm ci --omit=dev --ignore-scripts` and do not install Nx or the patch tool.
Remove the patch and patch tool when a compatible stable Nx release containing the upstream fix is available within Lerna's supported range.
Likewise, remove the `pacote` and `node-gyp` patches once releases supporting tar 8 are available within the supported Node range.

Run `npm run testDependencyOverrides` when changing these exceptions, in addition to the normal build/test checks.
It exercises npm's workspace and package-metadata discovery, Nx's include/exclude, brace, extglob, and dot-path matching,
tree-aware creation/deletion, release-branch tag selection, Lerna's fixed-version update and publication paths,
`pacote` directory packing and tarball extraction, and `node-gyp` header download and extraction from a loopback server.
The loopback server delays the final bytes of record-padded archives, so the tests also cover remote integrity failures and checksums that arrive after the tar end marker.
They also check, both for `pacote` remote extraction and for `node-gyp install --tarball`, that corrupt gzip trailers are rejected without an external checksum,
that archives with bytes after the gzip trailer extract, and that highly compressed padding after the tar end marker exceeds the decompression ratio limit.
A `pacote` failure must also close a corrupt remote or registry response that the server never ends, and must not leave a cache temporary file for a corrupt registry or local tarball.
The Lerna fixture verifies linked dependency ranges and the lockfile update, publishes only its two non-private packages to an ephemeral loopback registry, and inspects the submitted tarballs.
It does not publish to a real registry or modify this repository. The existing offline CI matrix runs it on all four supported Node runtimes.

## Testing

This project uses [Jest](https://jestjs.io/) for testing. Run commands from the repository root.

To run unit tests without the authenticated E2E suite:

```bash
npm run testNoE2E
npm run testQuickStart
# Select a package:
npm run testData
npm run testIngestNoE2E
```

Tests that need credentials to run will not run by default. Keep `LOGIN_TEST` empty/unset for offline checks; the string `false` still enables credential-gated tests.
To enable credential-gated tests, set the environment variable `LOGIN_TEST=1`.
Set `AUTO_TEST=true` to exclude tests requiring interactive or machine-specific authentication.
See tests that are declared with `loginTest` or `manualLoginTest` for their requirements.

To check coding style compliance:

```bash
npm run lint
npm run checkFormat
```

To run the authenticated E2E suite, sign in with Azure CLI and configure an approved test database:

```bash
# The following instructions are for bash. When using a different shell, use the syntax for setting environment variables.
az login --tenant "<your-tenant-id>"
export ENGINE_CONNECTION_STRING="https://<your-cluster>.kusto.windows.net"
export DM_CONNECTION_STRING="https://ingest-<your-cluster>.kusto.windows.net"
export TEST_DATABASE="<your-database>"
export AUTO_TEST=true
export LOGIN_TEST=true

npm run testPipeline -- --testPathPattern '/.*e2e.*/'
```

The tests use `AzureCliCredential` by default. Local application-key authentication is optional: set `APP_ID`, `APP_KEY`, and `TENANT_ID` together to select it. Do not provide `APP_KEY` in CI. The test principal must be able to query, create/alter/drop test tables, configure ingestion policies/mappings, and access the ingestion resources returned by Kusto. E2E tests modify the configured database; do not use a production database.

Use `npm run testNoE2E -- --ci --maxWorkers=2 --coverage` for parity with the GitHub unit-coverage job. Azure selects the E2E test paths using the complementary pattern, including the sibling `NoRedirects` and `Mgmt Parsing` suites. `npm run testPipeline` without a path selector still runs all tests locally. `npm run testE2E` filters by the name "E2E Tests" and excludes those sibling integration suites.

For an opt-in, read-only before/after load comparison on a live test cluster, see the
[result-row load suite](packages/azure-kusto-data/test/load/README.md). It is not run automatically by CI.

## Continuous integration

Build, formatting/lint checks, and non-E2E unit tests run in [GitHub Actions](.github/workflows/build.yml) on `master` pushes and every PR, including forks. The offline matrix tests the exact Node 22.12.0 minimum and latest Node 22/24/26, including both sample builds and the Node sample's offline module/path tests. The Node 22 build job generates unit coverage and uploads it using the existing Codecov GitHub Action invocation, without adding a token requirement. This workflow does not use Azure/Kusto credentials or a protected environment.

Authenticated E2E tests run in [Azure Pipelines](.azuredevops/build-and-e2e.yml) on `master` pushes, maintainer-approved same-repository PRs targeting `master`, and trusted manual runs. Azure installs/builds the SDK as an E2E prerequisite but does not run the unit-test suite, formatting checks, or lint. Fork PRs retain GitHub build/lint/unit validation but do not run authenticated Azure E2E. Release and CodeQL workflows remain in GitHub Actions.

Before enabling the pipeline, configure these project resources and authorize only the intended pipeline:

| Resource                              | Required configuration                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Azure Pipelines GitHub App            | Repository checkout, push/PR triggers, and GitHub check reporting for `Azure/azure-kusto-node`.                                                              |
| `kusto-connectors-arm-sc`             | Azure Resource Manager service connection using workload identity federation, with the appropriate ADX database permissions and a maintainer approval check. |
| `azure-kusto-node-e2e` variable group | `ENGINE_CONNECTION_STRING`, `DM_CONNECTION_STRING`, and `TEST_DATABASE` for the approved test environment.                                                   |

Configure Azure project/pipeline policies to block fork PR runs and require maintainer approval for each same-repository PR revision before protected resources are used. Restrict manual Azure runs to trusted branches and maintainers. The YAML fork condition alone is not a security boundary because PRs can modify YAML. These restrictions do not apply to credential-free GitHub build/lint/unit validation.

Kusto returns SAS URLs for the Blob, Queue, and Table operations exercised by ingestion tests. No separate storage service connection or static storage key is required for these existing paths. The tests must run inside `AzureCLI@2` so they inherit its authenticated CLI configuration.

E2E JUnit and Cobertura coverage reports are published in Azure. Unit coverage is uploaded to Codecov only from GitHub Actions, preserving `codecov.yml`'s informational coverage policy. Azure does not upload to Codecov and requires no Codecov variable group or token.

Validate GitHub CI and Codecov PR association, a trusted Azure E2E run and its test/coverage publication, and the Azure approval/fork policies before merging the cutover. Coordinate required-check changes with a repository administrator without weakening unrelated protections or removing GitHub build/unit validation. A universally required Azure E2E check must be reconciled with the intentional absence of fork E2E runs.

## PRs

We welcome contributions. In order to make the PR process efficient, please follow the below checklist:

- **There is an issue open concerning the code added** - (either bug or enhancement).
  Preferably there is an agreed upon approach in the issue.
- **PR comment explains the changes done** - (This should be a TL;DR; as the rest of it should be documented in the related issue).
- **PR is concise** - try and avoid make drastic changes in a single PR. Split it into multiple changes if possible. If you feel a major change is needed, it is ok, but make sure commit history is clear and one of the maintainers can comfortably review both the code and the logic behind the change.
- **Please provide any related information needed to understand the change** - docs, guidelines, use-case, best practices and so on. Opinions are accepted, but have to be backed up.
- **Checks should pass** - these include running coding style compliance check and unittests noted above.

## Code of Conduct

This project's code of conduct can be found in the
[CODE_OF_CONDUCT.md file](https://github.com/Azure/azure-kusto-node/blob/master/CODE_OF_CONDUCT.md)
(v1.4.0 of the http://contributor-covenant.org/ CoC).
