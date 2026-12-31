# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Authenticate against the cluster's own cloud. The application key, application certificate, username/password, device code and interactive token providers now use the login endpoint from the cluster's authentication metadata as the Microsoft Entra authority host, instead of the public cloud default, matching the .NET, Python and Java SDKs. A login endpoint that is not an HTTPS origin is rejected. When the authority isn't validated before credentials are sent (`disableInstanceDiscovery`, or an application key or password in a browser), only well-known Microsoft Entra ID login endpoints are accepted from the metadata. For the ADFS tenant `adfs` (matched exactly, as `@azure/identity` does), whose authority is a federation server rather than the cluster's login endpoint, the authority host is still left to `@azure/identity` (`AZURE_AUTHORITY_HOST` or its default). When a cluster provides no authentication metadata and `AadAuthorityUri` isn't set, credentials use `AZURE_AUTHORITY_HOST` if it's set, as `@azure/identity` does; this doesn't change which endpoints are trusted. A token provider whose initialization fails now retries it fully on the next call.
- In Node.js, `KustoConnectionStringBuilder.withUserPrompt` now passes its options (such as `tenantId`, `loginHint`, `redirectUri` and `authorityHost`) to the interactive credential. Previously they were ignored in Node.js; the browser builder already passed them.

### Security

- Remediate Dependabot alerts in development tooling dependencies (not shipped with the SDKs): override `tar` to 8.0.2 and `minimatch` 10/11 to 11.0.10.

## [8.0.1] - 2026-11-26

### Changed

- Update `@azure/identity` to 4.14.1 and refresh its MSAL dependencies while retaining the Node.js >=22.12.0 requirement.
- Refresh development and browser quickstart tooling, including Nx/minimatch compatibility, pinned GitHub Actions, and CodeQL coverage for Actions workflows.

### Fixed

- Preserve query result row metadata and methods when column names collide with them. Colliding values remain accessible through `getValueAt()` and `toJSON()`, including safe serialization of `__proto__` columns.
- Apply the current custom datetime/timespan parsers consistently to numeric table index access and row iteration, including null values.
- Trust US government Fabric endpoints under `.kusto.fabric.microsoft.us` only with the US government login authority.
- Expand HTTPS trusted-endpoint coverage to match the .NET SDK for Azure Monitor proxy subdomains, Bleu/Delos Fabric endpoints, and Bleu/Delos/GovSG Monitor hostnames, while preserving existing trusted endpoints.
- Stabilize authenticated E2E table initialization, retries, and cleanup, and replace external redirect-test dependencies with local HTTP fixtures.

## [8.0.0] - 2026-11-13

### Changed

-   **Breaking:** Both SDKs now require Node.js **>=22.12.0**, dropping Node 20 support for the 8.0.0 release.
-   Align development, CI, and release tooling with Node 22 and npm 11.21.2; test the minimum runtime and newer LTS lines.
-   Migrate both quickstarts from SDK 5.x to SDK 8.x as private workspaces. The Node sample now builds ESM before execution; the browser sample bundles the SDK browser implementations.
-   Standalone quickstarts require the matching published SDK 8.x packages. Existing SDK APIs and browser variants are preserved.

Broader Azure dependency upgrades and security findings remain separate work; raising the Node baseline does not resolve every dependency advisory.

### Fixed

-   `Buffer` inputs to `ingestFromStream` are now supported by the queued, streaming, and managed streaming clients. Streaming ingestion compresses them like `Readable` inputs, and the original bytes are kept through managed streaming retries and the queued fallback.
-   Managed streaming ingestion now routes by the actual size of the in-memory data. Payloads over 4 MiB go straight to queued ingestion instead of trying streaming ingestion. Payloads already in memory are passed to queued ingestion as a `Buffer`, so a blob upload retried on another storage container resends all of the bytes.
-   The SDK version reported in client telemetry (`x-ms-client-version`) now matches the package version (previously it reported `7.0.3`).

## [7.2.0] - 2026-05-12

### Security

- Upgraded axios from 1.4.0 to ^1.16.0, fixing CVE-2024-39338, CVE-2025-27152, CVE-2025-58754, CVE-2026-42033, CVE-2026-42035, CVE-2026-42043, CVE-2026-42264
- Bumped transitive MSAL dependencies to latest within semver range (msal-node 5.2.1, msal-browser 5.10.1, msal-common 16.6.1)

## [7.1.0] - 2026-03-31

### Fixed

- Fixed issue #393 and bumped versions

### Changed

- Pinned Axios version
- Upgraded libraries fixing dependabot issues: #399, #398, #397, #396, #394, #392, #391, #389, #388, #387, #386

## [7.0.4] - 2025-12-23

### Added
- Added legacy type declarations for compatibility with CommonJS modules

## [7.0.3] - 2025-11-25

### Changed 
- Support Delos and Gov SG national Clouds
- Bump dependecies: axios , brace-expansion, form-data
- Support proxies that publish their own AuthMetadata

## [7.0.2] - 2025-11-25

- Bad release - skip this version

### Fixed

- Fixed CloudSettings caching to use host-based keys instead of full URL paths, improving memory efficiency and ensuring consistent cloud settings for the same cluster

## [7.0.1] - 2025-07-20

### Added

- Updated kusto endpoints

## [7.0.0] - 2025-05-07

### Changed

- Minimum supported version of NodeJS is now **20**
- Changed type of projects to be "module" to support EcmaScript modules. It shouldn't affect the usage of the SDK, if it does please open an issue.

### Fixed

- Fixed issue that caused cloudSettings to fail in browsers

## [7.0.0-alpha.5] - 2025-28-04

### Fixed

- Fixed handling of tags by @noamcohen97
- Updated dependencies

## [7.0.0-alpha.4] - 2025-01-23

### Fixed

- Fixed error when doing streaming ingestion with a blob url
- Updated azure storage deps

## [7.0.0-alpha.3] - 2024-09-29

### Fixed

- Don't include json files in the package

## [7.0.0-alpha.2] - 2024-09-22

### Fixed

- Added default export for the SDK

## [7.0.0-alpha.1] - 2024-09-22

### Fixed

- Added azure/core-utils as an official dependency
- Added "main" field back to package.json

## [7.0.0-alpha.0] - 2024-09-16

### Changed

- Changed type of projects to be "module" to support EcmaScript modules. It shouldn't affect the usage of the SDK, if it does please open an issue.
- Types are now properly exported using "export type"
- CloudInfo is now exported

### Fixed

- Server timeout was with accuracy of tenth of a second.
- Updated default endpoint urls

### Security

- Updated dependencies to fix security vulnerabilities

## [6.0.4] - 2025-01-23

### Fixed

- Fixed handling of tags by @noamcohen97
- Updated dependencies

## [6.0.2] - 2024-04-11

### Changed

- Take `process.argv[1]` as an app identifier instead of `process.title`
- More strict header escaping, limit the length to 100 characters per field

## [6.0.1] - 2024-04-07

### Fixed

- Version number fix

## [6.0.0] - 2024-04-07

### Changed

- [BREAKING] - Minimal node version is now 18
- [BREAKING] - The default converters for DateTime and TimeSpan will now return null if the value is null or an empty string. This is to align with the behavior of the service.
- [BREAKING] - IngestClient returns `Promise<IngestionResult>` instead of `Promise<QueueSendMessageResponse>`
- Added condition on file extension for binary file compression

### Added

- Support table status reporting like explained here https://learn.microsoft.com/en-us/azure/data-explorer/kusto/api/netfx/kusto-ingest-client-status
- When working with storage resources, use success/failure statistics and retry mechanism to improve ingestion stability

### Fixed

- process.env can be undefined
- Headers are now escaped better

## [5.2.3] - 2023-11-07

### Fixed

- Bump @azure/identity to 3.3.2
- Fix nx on CI build

## [5.2.2] - 2023-10-30

### Added

- Support new playfab domain

### Fixed

- Fix browser support for proxy clusters (with no metadata)

## [5.2.1] - 2023-08-22

### Fixed

- Avoid node headers in browser (Accept-Encoding, Connection)
- Remove dependency on crypto browserify

### Added

- sample app for browser auth and run from react vite
- Export from index.ts more classes that are exposed to user

## [5.2.0] - 2023-07-18

### Added

- Streaming from blob url is now supported (in ManagedStreamingIngest too)

### Fixed

- Some internal types exposed as they are retuned to the user.
- Remove streamify from browser flow
- Default tenant of user prompt was nullified if options were given

## [5.1.0] - 2023-06-13

### Added

- Streaming from blob url is now supported (in ManagedStreamingIngest too)

### Fixed

- More robust handling of errors in queued ingestion (resource manager improvements)
- Fixed exports using the wrong types

## [5.0.4] - 2023-05-09

### Fixed

- `IgnoreFirstRecord` ingestion option is now supported
- Edge case in getting the username on azure functions environments is now handled by @Apokalypt

## [5.0.3] - 2023-04-30

### Added

- ConnectionStringBuilder now accepts certificate path
- ConnectionStringBuilder now accepts a TokenCredential

### Fixed

- Fixed parsing of certain commands

## [5.0.2] - 2023-04-18

### Fixed

- Remove authorization header from errors
- Escape non-ascii headers to align with the service

### Added

- Internal devops improvements

## [5.0.1] - 2023-02-23

### Fixed

- Fixed issue with metadata endpoint in browsers by @sagivf

## [5.0.0] - 2023-02-14

### Changed

- [BREAKING] - the minimal version for NodeJS is now 16
- [BREAKING] - removed moment.js from project and fixed timespan parsing:
    - By default, Timespan will now be parsed into a number of milliseconds by default, matching Date substraction
    - By default, Datetime fields will now be parsed into a native Date object
    - To change the default, use KustoResultTable.timeSpanParser and KustoResultTable.dateTimeParser
- Browser compatible package
- The SDK now supports being run in a browser
- See README.md for details
- Added Security.MD
- Overall bugs fixes
- Use azure identity instead of Msal for authentication

### Removed

- moment.js

## [4.0.5] - 2022-01-18

### Changed

- Upgrade MSAL dependency
- Fix lockfile error

## [4.0.4] - 2022-01-15

### Fixed

- Fix vulnerability - jsonwebtoken (again)

## [4.0.3] - 2021-12-29

### Fixed

- Fix vulnerability - jsonwebtoken

## [4.0.2] - 2021-12-15

### Changed

- Add trident endpoint by @AsafMah in #227

## [4.0.1] - 2021-11-28

### Fixed

- Fixed #221 - include missing file

## [4.0.0] - 2021-11-23

### Changed

- [Breaking] Trusted endpoints - by default kusto will only connect to trusted endpoints
- Closeable clients, you can now free resources when you are done with a client
- Added Ignorefirstrecord ingestion property
- Quick start improvements
- Bump parse-url from 7.0.2 to 8.1.0

## [3.4.2] - 2022-08-25

### Fixed

- Fixed bug with using the moment library that caused ingestion resources not to refresh.

## [3.4.1] - 2022-08-21

### Fixed

- Version 3.4.0 introduced a bug that caused the wrong client id to be sent in Managed Identity scenarios. This version fixes it, and the old version is
  deprecated.
