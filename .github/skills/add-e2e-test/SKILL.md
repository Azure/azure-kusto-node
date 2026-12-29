---
name: add-e2e-test
description: Add or change authenticated E2E tests in azure-kusto-node (packages/azure-kusto-ingest/test/e2eTests/e2eTest.ts). Use when a new SDK feature, bug fix, ingestion path, data format, client request property, or error-handling change affects behavior observable against a Kusto cluster, or when porting E2E scenarios from another Kusto SDK. Covers placement, implementation rules, known cluster constraints, ADO pipeline validation, failure triage, and the required catalog update.
---

# Add an E2E test: azure-kusto-node

Follow the steps in order. Each rule exists because breaking it caused a real failure (see TRIAGE).

## 1. DECIDE whether E2E coverage is required

| change                                                                                       | E2E required        |
| -------------------------------------------------------------------------------------------- | ------------------- |
| new or changed public client method (query, mgmt, ingest)                                    | yes                 |
| new data format, compression, mapping kind, or ingestion property sent to the service        | yes                 |
| new `ClientRequestProperties` option or query-parameter behavior                             | yes                 |
| change to retry, fallback, or error classification (e.g. `@permanent`, managed streaming)    | yes                 |
| blob naming, upload, or other storage interaction                                            | yes                 |
| pure parsing, validation, connection-string building, or browser-only code with no service call | no: unit test only  |

Fixing a bug in service-observable behavior requires BOTH a unit test that fails without the fix AND E2E coverage of the behavior.

## 2. LOCATE

- File: `packages/azure-kusto-ingest/test/e2eTests/e2eTest.ts`. This is the ONLY E2E file, including for `azure-kusto-data` features. Do NOT create an E2E file under `packages/azure-kusto-data/test`.
- Catalog: `packages/azure-kusto-ingest/test/e2eTests/E2E_TESTS.md`. Read it first: it lists every test, its checks and tables, the shared setup, and the scenarios deliberately not covered.
- Describe blocks: `cloud info`, `queuedIngestClient`, `StreamingIngestClient`, `ManagedStreamingIngestClient`, `QueryClient` (all under `E2E Tests`), plus the sibling `Mgmt Parsing`.

Pick the pattern:

| goal                                                                      | pattern                                                                                                                                                                         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| new data format/file variant across all clients                           | add a `TestDataItem` to `testItems`. Set `testOnStreamingIngestion=false` if streaming can't accept it. It then runs automatically in every `$item.description` test (one table each). |
| new ingestion source/path for every item                                  | add `{ name, items }` to `tables` plus an `e2eTestEach(...)("<path>_$item.description", ...)` in the right describe block                                                        |
| one-off ingestion scenario (errors, sizes, concurrency, policies)         | add a name to `scenarioTables`, use `scenarioTableNames.<name>`, and write an `e2eTest("<behavior sentence>", ...)`                                                               |
| query/mgmt behavior with no table                                         | an `e2eTest` in `QueryClient` or `Mgmt Parsing`; use `datatable(...)` literals instead of tables                                                                                 |

## 3. IMPLEMENT (rules)

- Register tests ONLY with `e2eTest(name, fn)` / `e2eTestEach(cases)(name, fn)`. Never use raw `it.concurrent`: the wrappers cap concurrency at 24 (more caused `socket hang up`/`EPIPE`) and set the 20 min timeout.
- The first line of every test body is `await ensureSetup();`.
- Test names MUST be unique across the file (the catalog keys on them). Write behavior sentences, e.g. `"fails without fallback when streaming is disabled on the table"`.
- Tables: never hardcode names. Use `tableNames[...]` / `scenarioTableNames[...]`, which carry the per-run suffix. One table per test or item, so counts are exact.
- Setup: do NOT add per-table management commands to the setup loop. The engine serializes metadata changes per database, so about 100 tables × 4 commands blew the 240 s hook. Extend the bulk phases instead:
  - streaming policy: tables are selected by name prefix
  - `streamingDisabledTables`: for a table that needs streaming disabled
  - the `_mapping_ref_` name filter: for tables that need the JSON mapping
- Do NOT use `.execute database script`: it needs Database Admin, which the CI identity doesn't have.
- Assertions:
  - Use exact row counts via `assertRowsCount(item, table)` / `assertTableRowCount(table, expected, description)`.
  - For text formats with escaping, also check values: set `verifyDynamicColumn` on the item. A row count alone missed mangled JSON in TSV.
  - Streaming vs queued result: `isQueuedResult(result)`.
  - Permanent service error: `isPermanentKustoError(err)` (`KustoApiError` + `isPermanent`).
  - Never write a test that can pass without checking anything. If its precondition isn't observable (e.g. `.show commands` returns no rows), fail with diagnostics, or don't add the test and record it under "Not covered" in the catalog.
- Data:
  - Fixtures live in `e2eData/`. Binary and derived files are generated from `dataset.csv` by `e2eData/generate_format_datasets.py`: extend the script and regenerate.
  - Never hand-edit binaries or copy fixtures from other SDKs.
  - The table schema is fixed (`tableColumns`, 19 columns). New fixtures must match it by column name or provide a mapping.
- Blob sources: `uploadToExportContainer(path)` (Kusto-issued SAS from `.show export containers`). NEVER add storage keys, connection strings, or new secrets.
- Temp files: `fs.mkdtempSync(join(os.tmpdir(), ...))` and remove them in `finally`.
- Dedicated clients (for `close()` semantics etc.): construct per test and close in `finally`. Shared clients are closed in `afterAll`.
- Conventions: MIT header, ESM `.js` imports, Prettier (160 cols). `no-console` is disabled only at the top of `e2eTest.ts`.

## 4. KNOWN CLUSTER/SERVICE CONSTRAINTS (CI cluster `sdkse2etestppenew.westus2`, db `e2e`)

| constraint                                                                                   | consequence                                                                   |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| ORC processing disabled                                                                      | no ORC items (permanent `KustoApiError` "ORC file format processing is disabled") |
| ZIP not accepted by streaming                                                                | ZIP items need `testOnStreamingIngestion=false`                               |
| JSON `null` query parameter → `BadRequest`                                                   | pass typed CSL literals (`datetime(null)`, `int(null)`, …)                    |
| CI identity lacks Database Admin                                                             | no `.execute database script`                                                 |
| CI identity can't see the DM's `DataIngestPull` in `.show commands`                          | ingestion-principal checks are impossible                                     |
| developer identities get 403 on the CI cluster                                               | E2E can only be validated in ADO (step 5)                                     |
| `beforeAll` 240 s budget (setup takes about 90 s); management abort at 210 s                 | keep setup bulk; watch the `E2E setup: … took` logs                           |
| managed streaming routes over 4 MiB (`maxStreamSize`) straight to queued                      | size tests must assert file sizes on both sides of the limit                  |

## 5. VALIDATE

Local (required, offline):

```bash
npm run build
npm run lint
npx prettier --check <changed files>     # repo-wide checkFormat has pre-existing CRLF noise on Windows checkouts
npm run testNoE2E                        # includes testCatalogSyncTest (catalog ↔ suite sync)
```

- Unit tests import the built packages (`azure-kusto-ingest`/`azure-kusto-data`), so run `npm run build` before unit tests after any `src/` change.
- Sanity-check query-only logic on the public help cluster (`https://help.kusto.windows.net`, db `Samples`) with `azure-kusto-data` and `AzureCliCredential`.
- Prove a bug-fix unit test fails without the fix: stash the `src/` change, run the test, restore.

Authenticated E2E (required, ADO only):

- Pipeline: def 487955 (`azure-kusto-node-build-pipeline`, `.azuredevops/build-and-e2e.yml`), org `msazure`, project `One`. Same-repo PRs need maintainer approval; fork PRs never run E2E. Use a branch on the upstream repo, never a fork.
- Queue a manual run on your branch: `POST https://dev.azure.com/msazure/One/_apis/build/builds?api-version=7.1` with body `{"definition":{"id":487955},"sourceBranch":"refs/heads/<branch>"}`. Auth: `az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798`.
- Results:
  - The test runs are at `_apis/test/runs?buildUri=vstfs:///Build/Build/<id>`.
  - The timeline API may be blocked, so use `_apis/build/builds/<id>/logs`: the E2E step is the large log.
  - Grep it for `Tests:`, `✕`, `●`, and `E2E setup:`.
- Pass criteria: `Tests: N passed, N total`, where N = the previous total plus the cases you added. A run that passes only part of the suite or skips tests doesn't count.
- Loop: fix, push, re-queue, until green.

## 6. TRIAGE

| symptom                                                                | cause                                                                       | fix                                                                                  |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| every test fails with `Failed to initialize ... CanceledError: canceled` | setup exceeded the 210 s management abort                                   | remove per-table commands; use the bulk phases                                       |
| `socket hang up`, `EPIPE`, TLS disconnects across many tests           | too many concurrent requests                                                | register via `e2eTest`/`e2eTestEach` (limiter); never use raw `it.concurrent`        |
| rows=0 and `KustoApiError` "... processing is disabled"                | feature disabled on the cluster                                             | drop the item; record it under "Not covered" in the catalog                          |
| row count correct, values wrong                                        | escaping/quoting in the fixture (e.g. CSV quoting inside TSV)               | fix the generator; add a value assertion (`verifyDynamicColumn`)                     |
| `.gz`/`.zip` data rejected or garbled after upload                     | the blob name extension doesn't match the actual compression (`getCompressionSuffix`) | check `FileDescriptor.getCompressionSuffix` and `prepare(props)`                      |
| permanent service error silently ends up queued                        | error classification (`isPermanentError` in `managedStreamingIngestClient.ts`) | unit test plus E2E assertion with `isPermanentKustoError`                            |
| an assertion can never fail (the query returns nothing to check)       | the identity lacks visibility                                               | fail with diagnostics; if it's inherent, remove the test and record the reason       |

## 7. DOCUMENT (same PR, required)

1. `packages/azure-kusto-ingest/test/e2eTests/E2E_TESTS.md`:
   - Add or update one `### \`<Jest full name>\`` entry per test, with the fields `checks`, `items`, `tables`, `config`, `cluster`, `added` (PR + date), `reason`, and `dotnet`.
   - Add new data items to the Data items table.
   - Add skipped or impossible scenarios to "Not covered".
   - Append a Change log row.
   
   `testCatalogSyncTest.ts` fails if keys and tests diverge.
2. `CHANGELOG.md` → `## [Unreleased]`: one line describing the user-visible fix or feature and the E2E coverage added.
3. PR description: scenarios added, any SDK bugs the tests exposed, the "not ported/not covered" list with reasons, and the ADO run with its pass count.
