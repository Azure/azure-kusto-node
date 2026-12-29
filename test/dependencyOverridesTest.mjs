// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
// Keep in-process Nx globbing on the fixture workspace instead of this repository's Nx daemon.
process.env.NX_DAEMON = "false";
const { findMatchingProjects, getMatchingStringsWithCache } = require("nx/src/utils/find-matching-projects");
const { FsTree } = require("nx/src/generators/tree");
const { glob, globAsync } = require("nx/src/generators/utils/glob");
/** @type {{ prepare: (directory: string) => Promise<{ content: { readme?: string, bin?: Record<string, string> } }> }} */
const PackageJson = require(require.resolve("@npmcli/package-json"));
/** @type {(options: { cwd: string, pkg: { workspaces: string[] } }) => Promise<Map<string, string>>} */
const mapWorkspaces = require(require.resolve("@npmcli/map-workspaces"));
const { create: createTar, entries: tarEntries } = require("tar");
/** @type {{ tarball: (spec: string, options: object) => Promise<Buffer & { integrity: string }>, extract: (spec: string, destination: string, options: object) => Promise<{ integrity?: string }> }} */
const pacote = require("pacote");
const Arborist = require("@npmcli/arborist");
const execute = promisify(execFile);

/** Zero padding after the tar end marker that deflates to more than tar's default 1000:1 decompression ratio limit. */
const decompressionBomb = { padding: 16 * 1024 * 1024, level: 9 };

test("Nx matches project and file globs with the overridden minimatch", () => {
    /** @type {import("nx/src/config/project-graph").ProjectGraph["nodes"]} */
    const projects = {
        core: { name: "core", type: "lib", data: { root: "packages/core", tags: ["scope:sdk"] } },
        client: { name: "client", type: "lib", data: { root: "packages/client", tags: ["scope:sdk"] } },
        sample: { name: "sample", type: "app", data: { root: "packages/sample", tags: ["scope:sample"] } },
        hidden: { name: "hidden", type: "app", data: { root: "packages/.hidden", tags: ["scope:sample"] } },
    };
    const cases = [
        { patterns: ["name:{core,client}"], expected: ["client", "core"] },
        { patterns: ["directory:packages/**", "!tag:scope:sample"], expected: ["client", "core"] },
        { patterns: ["directory:packages/@(core|client)"], expected: ["client", "core"] },
        { patterns: ["tag:scope:s*"], expected: ["client", "core", "hidden", "sample"] },
        { patterns: ["directory:packages/*"], expected: ["client", "core", "hidden", "sample"] },
    ];
    for (const { patterns, expected } of cases) {
        assert.deepEqual(findMatchingProjects([...patterns], projects).sort(), expected, patterns.join(", "));
    }
    assert.deepEqual(getMatchingStringsWithCache("src/**/*.{ts,tsx}", ["src/index.ts", "src/nested/view.tsx", "src/.hidden.ts", "src/index.js"]), [
        "src/index.ts",
        "src/nested/view.tsx",
        "src/.hidden.ts",
    ]);
});

test("Nx tree-aware globs include created files and exclude deleted files with the overridden minimatch", async (t) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "kusto-nx-tree-globs-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    await mkdir(path.join(fixture, "src"));
    await writeFile(path.join(fixture, "src", "kept.ts"), "original\n");
    await writeFile(path.join(fixture, "src", "deleted.ts"), "deleted\n");
    const tree = new FsTree(fixture, false);
    tree.write("src/kept.ts", "updated\n");
    tree.write("src/created.tsx", "created\n");
    tree.write("src/ignored.js", "ignored\n");
    tree.delete("src/deleted.ts");

    const patterns = ["src/**/*.{ts,tsx}"];
    const expected = ["src/created.tsx", "src/kept.ts"];
    assert.deepEqual(glob(tree, patterns).sort(), expected);
    assert.deepEqual((await globAsync(tree, patterns)).sort(), expected);
});

test("Nx release branch globs distinguish merged tags from all tags with the overridden minimatch", { timeout: 60_000 }, async (t) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "kusto-nx-release-globs-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    await writeJson(path.join(fixture, "package.json"), { name: "kusto-nx-release-fixture", private: true });
    await writeJson(path.join(fixture, "nx.json"), {});
    await writeFile(path.join(fixture, "git-config"), "");
    await writeFile(path.join(fixture, ".gitignore"), ".nx/\ngit-config\n");
    const env = fixtureEnvironment(fixture);
    /** @param {string} command @param {string[]} args */
    const run = (command, args) => execute(command, args, { cwd: fixture, env, timeout: 30_000 });
    await run("git", ["init", "--initial-branch=release/1.x"]);
    await commitFixture(run, fixture);
    await run("git", ["tag", "sdk@1.0.0"]);
    await run("git", ["checkout", "-b", "next/2.x"]);
    await writeFile(path.join(fixture, "next.txt"), "next release\n");
    await commitFixture(run, fixture);
    await run("git", ["tag", "sdk@2.0.0"]);
    await run("git", ["checkout", "release/1.x"]);

    const { stdout } = await run(process.execPath, [
        "--input-type=module",
        "--eval",
        `import { createRequire } from "node:module";
        const require = createRequire(${JSON.stringify(import.meta.url)});
        const { RepoGitTags } = require(${JSON.stringify(require.resolve("nx/src/command-line/release/utils/repository-git-tags"))});
        const tags = RepoGitTags.create();
        process.stdout.write(JSON.stringify({
            merged: await tags.resolveTags(false),
            all: await tags.resolveTags(["release/*"]),
            nonmatching: await tags.resolveTags(["hotfix/*"])
        }));`,
    ]);
    assert.deepEqual(JSON.parse(stdout), {
        merged: ["sdk@1.0.0"],
        all: ["sdk@2.0.0", "sdk@1.0.0"],
        nonmatching: ["sdk@1.0.0"],
    });
});

test("Lerna versions and publishes linked workspaces using the overridden dependencies", { timeout: 120_000 }, async (t) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "kusto-dependency-overrides-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    /** @type {Array<{ path: string, body: string }>} */
    const publications = [];
    /** @type {string[]} */
    const unexpectedRequests = [];
    const server = createServer((request, response) => {
        /** @type {Buffer[]} */
        const chunks = [];
        request.on("data", (chunk) => chunks.push(chunk));
        request.on("end", () => {
            const requestPath = request.url ?? "";
            response.setHeader("content-type", "application/json");
            if (request.method === "PUT" && requestPath.startsWith("/kusto-override-fixture-")) {
                publications.push({ path: requestPath, body: Buffer.concat(chunks).toString("utf8") });
                response.writeHead(201).end('{"ok":true}');
            } else if (request.method === "GET" && requestPath.startsWith("/kusto-override-fixture-")) {
                response.writeHead(404).end('{"error":"not found"}');
            } else {
                unexpectedRequests.push(`${request.method} ${requestPath}`);
                response.writeHead(500).end('{"error":"unexpected fixture request"}');
            }
        });
        request.on("error", (error) => {
            unexpectedRequests.push(error.message);
            response.writeHead(500).end('{"error":"fixture request failed"}');
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        server.closeAllConnections();
        await promisify(server.close.bind(server))();
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    const registry = `http://127.0.0.1:${address.port}/`;
    const manifest = { name: "kusto-override-fixture-root", private: true, workspaces: ["packages/{core,client,sample}"] };
    await writeJson(path.join(fixture, "package.json"), manifest);
    await writeJson(path.join(fixture, "lerna.json"), { version: "1.0.0" });
    await writeFile(path.join(fixture, ".gitignore"), ".nx/\nnode_modules/\n.npmrc\nnpm-user-config\nnpm-global-config\ngit-config\n");
    await writeFile(path.join(fixture, "npm-user-config"), "");
    await writeFile(path.join(fixture, "npm-global-config"), "");
    await writeFile(path.join(fixture, "git-config"), "");
    await writeFile(path.join(fixture, ".npmrc"), `registry=${registry}\n//127.0.0.1:${address.port}/:_authToken=fixture-token\n`);
    for (const name of ["core", "client", "sample"]) {
        const directory = path.join(fixture, "packages", name);
        await mkdir(path.join(directory, "dist"), { recursive: true });
        await writeFile(path.join(directory, "dist", "index.js"), `module.exports = "${name}";\n`);
        await writeFile(path.join(directory, "dist", "ignored.txt"), "This file should not be published.\n");
        await writeFile(path.join(directory, "README.md"), `# Fixture ${name}\n`);
        await writeJson(path.join(directory, "package.json"), {
            name: `kusto-override-fixture-${name}`,
            version: "1.0.0",
            license: "MIT",
            private: name === "sample",
            files: ["dist/*.js", "bin"],
            directories: name === "core" ? { bin: "bin" } : undefined,
            dependencies: name === "core" ? undefined : { "kusto-override-fixture-core": "^1.0.0" },
            publishConfig: { registry, provenance: false },
        });
    }
    /** @type {Record<string, object>} */
    const lockPackages = { "": manifest };
    for (const name of ["core", "client", "sample"]) {
        const workspace = await readJson(path.join(fixture, "packages", name, "package.json"));
        lockPackages[`packages/${name}`] = {
            name: workspace.name,
            version: workspace.version,
            dependencies: workspace.dependencies,
        };
        lockPackages[`node_modules/${workspace.name}`] = { resolved: `packages/${name}`, link: true };
    }
    await writeJson(path.join(fixture, "package-lock.json"), { name: manifest.name, lockfileVersion: 3, requires: true, packages: lockPackages });
    const core = path.join(fixture, "packages", "core");
    await mkdir(path.join(core, "bin"));
    await writeFile(path.join(core, "bin", "fixture.js"), "#!/usr/bin/env node\n");
    const prepared = await PackageJson.prepare(core);
    assert.equal(prepared.content.readme, "# Fixture core\n");
    assert.deepEqual(prepared.content.bin, { "fixture.js": "bin/fixture.js" });
    assert.deepEqual([...(await mapWorkspaces({ cwd: fixture, pkg: manifest }))].map(([name]) => name).sort(), [
        "kusto-override-fixture-client",
        "kusto-override-fixture-core",
        "kusto-override-fixture-sample",
    ]);

    const env = {
        ...fixtureEnvironment(fixture),
        NPM_CONFIG_USERCONFIG: path.join(fixture, "npm-user-config"),
        NPM_CONFIG_GLOBALCONFIG: path.join(fixture, "npm-global-config"),
        NPM_CONFIG_REGISTRY: registry,
        NPM_CONFIG_AUDIT: "false",
        NPM_CONFIG_FUND: "false",
        NPM_CONFIG_UPDATE_NOTIFIER: "false",
    };
    /** @param {string} command @param {string[]} args */
    const run = (command, args) => execute(command, args, { cwd: fixture, env, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
    const commit = () => commitFixture(run, fixture);
    await run("git", ["init", "--initial-branch=fixture"]);
    await commit();
    const lerna = require.resolve("lerna/cli");
    await run(process.execPath, [lerna, "version", "1.0.1", "--force-publish", "--no-git-tag-version", "--no-push", "--yes", "--ignore-scripts"]);
    assert.equal((await readJson(path.join(fixture, "lerna.json"))).version, "1.0.1");
    const updatedLock = await readJson(path.join(fixture, "package-lock.json"));
    for (const name of ["core", "client", "sample"]) {
        const updated = await readJson(path.join(fixture, "packages", name, "package.json"));
        assert.equal(updated.version, "1.0.1");
        assert.equal(updatedLock.packages[`packages/${name}`].version, "1.0.1");
        if (name !== "core") {
            assert.equal(updated.dependencies["kusto-override-fixture-core"], "^1.0.1");
            assert.equal(updatedLock.packages[`packages/${name}`].dependencies["kusto-override-fixture-core"], "^1.0.1");
        }
    }
    await commit();
    await run(process.execPath, [lerna, "publish", "from-package", "--registry", registry, "--ignore-scripts", "--no-git-reset", "--yes"]);
    assert.deepEqual(unexpectedRequests, []);
    assert.deepEqual(publications.map(({ path: requestPath }) => requestPath).sort(), ["/kusto-override-fixture-client", "/kusto-override-fixture-core"]);
    for (const publication of publications) {
        const payload = JSON.parse(publication.body);
        const published = payload.versions["1.0.1"];
        assert.equal(published.name, publication.path.slice(1));
        assert.equal(published.version, "1.0.1");
        assert.equal(payload["dist-tags"].latest, "1.0.1");
        const attachments = Object.values(payload._attachments);
        assert.equal(attachments.length, 1);
        const files = await readTar(Buffer.from(attachments[0].data, "base64"));
        assert(files.has("package/README.md"));
        assert(files.has("package/dist/index.js"));
        assert.equal(files.has("package/dist/ignored.txt"), false);
        const packedManifest = files.get("package/package.json");
        assert(packedManifest);
        const packed = JSON.parse(packedManifest);
        assert.equal(packed.name, published.name);
        assert.equal(packed.version, "1.0.1");
        if (packed.name.endsWith("-client")) {
            assert.equal(published.dependencies["kusto-override-fixture-core"], "^1.0.1");
            assert.equal(packed.dependencies["kusto-override-fixture-core"], "^1.0.1");
        } else {
            assert(files.has("package/bin/fixture.js"));
        }
    }
});

test("pacote packs directories and extracts tarballs with the patched tar consumer", { timeout: 60_000 }, async (t) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "kusto-pacote-tar-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    const source = path.join(fixture, "source");
    await mkdir(path.join(source, "bin"), { recursive: true });
    await writeJson(path.join(source, "package.json"), { name: "kusto-pacote-fixture", version: "1.0.0", bin: { fixture: "bin/fixture.js" } });
    await writeFile(path.join(source, "index.js"), "module.exports = 1;\n");
    await writeFile(path.join(source, "bin", "fixture.js"), "#!/usr/bin/env node\n");
    const options = { Arborist, cache: path.join(fixture, "cache") };

    const tarball = await pacote.tarball(`file:${source}`, options);
    const packed = await readTar(tarball);
    assert.deepEqual([...packed.keys()].sort(), ["package/bin/fixture.js", "package/index.js", "package/package.json"]);
    assert.equal(packed.get("package/index.js"), "module.exports = 1;\n");
    assert.equal(JSON.parse(packed.get("package/package.json") ?? "{}").name, "kusto-pacote-fixture");

    const archive = path.join(fixture, "fixture.tgz");
    await writeFile(archive, tarball);
    const destination = path.join(fixture, "extracted");
    const extracted = await pacote.extract(`file:${archive}`, destination, options);
    assert.equal(extracted.integrity, tarball.integrity);
    assert.equal(await readFile(path.join(destination, "index.js"), "utf8"), "module.exports = 1;\n");
    assert.equal(await readFile(path.join(destination, "bin", "fixture.js"), "utf8"), "#!/usr/bin/env node\n");

    const invalid = path.join(fixture, "invalid.tgz");
    await writeFile(invalid, "not a tarball");
    await assert.rejects(pacote.extract(`file:${invalid}`, path.join(fixture, "invalid"), options), { code: "TAR_BAD_ARCHIVE" });
});

test("pacote verifies remote tarballs whose bytes arrive after the tar end marker", { timeout: 60_000 }, async (t) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "kusto-pacote-remote-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    const source = path.join(fixture, "source");
    await mkdir(source);
    await writeJson(path.join(source, "package.json"), { name: "kusto-pacote-remote-fixture", version: "1.0.0" });
    await writeFile(path.join(source, "index.js"), "module.exports = 1;\n");
    const tarball = await recordPaddedTarGzip({ cwd: source, prefix: "package/" }, ["package.json", "index.js"]);
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    const bomb = await recordPaddedTarGzip(
        { cwd: source, prefix: "package/" },
        ["package.json", "index.js"],
        decompressionBomb.padding,
        decompressionBomb.level,
    );
    const registryName = "kusto-pacote-registry-fixture";
    const registryTarball = `/${registryName}/-/${registryName}-1.0.0.tgz`;
    const { baseUrl, requests, closed } = await serveWithDelayedTail(
        t,
        (requestPath) => {
            if (requestPath === "/corrupt.tgz" || requestPath === "/stalled.tgz" || requestPath === registryTarball) {
                return withCorruptGzipTrailer(tarball);
            }
            if (requestPath === `/${registryName}`) {
                const versions = { "1.0.0": { name: registryName, version: "1.0.0", dist: { tarball: `${baseUrl}${registryTarball}` } } };
                return Buffer.from(JSON.stringify({ name: registryName, "dist-tags": { latest: "1.0.0" }, versions }));
            }
            if (requestPath === "/padded.tgz") {
                // Gunzip ignores bytes after the trailer and can end before the input does.
                return Buffer.concat([tarball, Buffer.alloc(1024)]);
            }
            if (requestPath === "/bomb.tgz") {
                return bomb;
            }
            return /^\/(valid|tampered)\.tgz$/.test(requestPath) ? tarball : undefined;
        },
        ["/stalled.tgz", registryTarball],
    );
    /** @param {string} name @param {string} [expected] */
    const extractRemote = (name, expected) =>
        pacote.extract(`${baseUrl}/${name}.tgz`, path.join(fixture, name), {
            cache: path.join(fixture, `${name}-cache`),
            integrity: expected,
            noProxy: "127.0.0.1",
        });

    const extracted = await extractRemote("valid", integrity);
    assert.equal(extracted.integrity, integrity);
    assert.equal(await readFile(path.join(fixture, "valid", "index.js"), "utf8"), "module.exports = 1;\n");

    const otherIntegrity = `sha512-${createHash("sha512").update("different content").digest("base64")}`;
    await assert.rejects(extractRemote("tampered", otherIntegrity), { code: "EINTEGRITY" });
    // Without an expected integrity, the gzip trailer is the only check that the archive is intact.
    await assert.rejects(extractRemote("corrupt"), { code: "Z_DATA_ERROR" });

    await extractRemote("padded");
    assert.equal(await readFile(path.join(fixture, "padded", "index.js"), "utf8"), "module.exports = 1;\n");
    // tar stops at the end marker, so only the gzip check sees the highly compressed padding after it.
    await assert.rejects(extractRemote("bomb"), /max decompression ratio exceeded/);

    // A failed check cancels the request, even if the server never ends the response.
    await assert.rejects(extractRemote("stalled"), { code: "Z_DATA_ERROR" });
    const stalledRequests = requests.filter((requestPath) => requestPath === "/stalled.tgz");
    await eventually(() => closed.length === stalledRequests.length);
    assert.deepEqual(closed, stalledRequests);

    // pacote also writes registry tarballs to its cache, so cancelling the request must fail that write too.
    const registryCache = path.join(fixture, "registry-cache");
    await assert.rejects(
        pacote.extract(`${registryName}@1.0.0`, path.join(fixture, "registry"), { registry: `${baseUrl}/`, cache: registryCache, noProxy: "127.0.0.1" }),
        { code: "Z_DATA_ERROR" },
    );
    const registryRequests = requests.filter((requestPath) => requestPath === registryTarball);
    await eventually(() => closed.length === stalledRequests.length + registryRequests.length);
    assert.deepEqual(closed.slice(stalledRequests.length), registryRequests);
    await eventually(async () => (await cacheTemporaryFiles(registryCache)).length === 0);
    assert.deepEqual(await cacheTemporaryFiles(registryCache), []);

    // A local source keeps draining into the cache after a failed check, so the cache write
    // completes and leaves no temporary file.
    const corruptFile = path.join(fixture, "corrupt-local.tgz");
    await writeFile(corruptFile, withCorruptGzipTrailer(tarball));
    const fileCache = path.join(fixture, "file-cache");
    await assert.rejects(pacote.extract(`file:${corruptFile}`, path.join(fixture, "file"), { cache: fileCache }), { code: "Z_DATA_ERROR" });
    await eventually(async () => (await cacheTemporaryFiles(fileCache)).length === 0);
    assert.deepEqual(await cacheTemporaryFiles(fileCache), []);
});

/** @param {string} cache */
async function cacheTemporaryFiles(cache) {
    return readdir(path.join(cache, "tmp")).catch(() => []);
}

/**
 * Wait up to two seconds for `done` to return true.
 * @param {() => boolean | Promise<boolean>} done
 */
async function eventually(done) {
    for (let attempt = 0; !(await done()) && attempt < 100; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

test("node-gyp downloads and extracts Node headers with the patched tar consumer", { timeout: 60_000 }, async (t) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "kusto-node-gyp-tar-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    const version = "22.0.0";
    const headersRoot = path.join(fixture, "headers", `node-v${version}`);
    const headersName = `node-v${version}-headers.tar.gz`;
    const headers = await nodeHeadersTarball(headersRoot);
    const nodeLib = Buffer.from("fixture node.lib\n");
    const sha256 = (/** @type {Buffer} */ data) => createHash("sha256").update(data).digest("hex");
    const shasums = [`${sha256(headers)}  ${headersName}`, ...["x86", "x64", "arm64"].map((arch) => `${sha256(nodeLib)}  win-${arch}/node.lib`)].join("\n");
    const { baseUrl, requests } = await serveWithDelayedTail(t, (requestPath) => {
        if (requestPath === `/v${version}/${headersName}`) {
            return headers;
        }
        if (requestPath === `/v${version}/SHASUMS256.txt`) {
            return Buffer.from(`${shasums}\n`);
        }
        return /^\/v[\d.]+\/win-(x86|x64|arm64)\/node\.lib$/.test(requestPath) ? nodeLib : undefined;
    });

    const devDir = path.join(fixture, "devdir");
    await execute(
        process.execPath,
        [require.resolve("node-gyp/bin/node-gyp.js"), "install", `--target=${version}`, `--dist-url=${baseUrl}`, `--devdir=${devDir}`],
        { cwd: fixture, env: { ...fixtureEnvironment(fixture), NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }, timeout: 45_000 },
    );
    assert(requests.includes(`/v${version}/${headersName}`));
    const installed = path.join(devDir, version);
    assert.equal(await readFile(path.join(installed, "include", "node", "node.h"), "utf8"), "// fixture header\n");
    assert.equal(await readFile(path.join(installed, "common.gypi"), "utf8"), "{}\n");
    await assert.rejects(access(path.join(installed, "README.md")), { code: "ENOENT" });
});

test("node-gyp validates the gzip trailer of local header tarballs with the patched tar consumer", { timeout: 60_000 }, async (t) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "kusto-node-gyp-local-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    const version = "22.0.0";
    // Padding larger than a file read puts the gzip trailer in a later chunk than the tar end marker.
    const headers = await nodeHeadersTarball(path.join(fixture, "headers", `node-v${version}`), 1024 * 1024);
    const validTarball = path.join(fixture, "valid.tar.gz");
    const corruptTarball = path.join(fixture, "corrupt.tar.gz");
    const paddedTarball = path.join(fixture, "padded.tar.gz");
    const bombTarball = path.join(fixture, "bomb.tar.gz");
    await writeFile(validTarball, headers);
    await writeFile(corruptTarball, withCorruptGzipTrailer(headers));
    await writeFile(paddedTarball, Buffer.concat([headers, Buffer.alloc(1024)]));
    await writeFile(bombTarball, await nodeHeadersTarball(path.join(fixture, "bomb", `node-v${version}`), decompressionBomb.padding, decompressionBomb.level));
    // Windows installs still download node.lib and its checksum.
    const nodeLib = Buffer.from("fixture node.lib\n");
    const libSum = createHash("sha256").update(nodeLib).digest("hex");
    const { baseUrl } = await serveWithDelayedTail(t, (requestPath) => {
        if (requestPath === `/v${version}/SHASUMS256.txt`) {
            return Buffer.from(["x86", "x64", "arm64"].map((arch) => `${libSum}  win-${arch}/node.lib`).join("\n") + "\n");
        }
        return /^\/v[\d.]+\/win-(x86|x64|arm64)\/node\.lib$/.test(requestPath) ? nodeLib : undefined;
    });
    /** @param {string} tarball @param {string} devDir */
    const install = (tarball, devDir) =>
        execute(
            process.execPath,
            [
                require.resolve("node-gyp/bin/node-gyp.js"),
                "install",
                `--target=${version}`,
                `--tarball=${tarball}`,
                `--dist-url=${baseUrl}`,
                `--devdir=${devDir}`,
            ],
            { cwd: fixture, env: { ...fixtureEnvironment(fixture), NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }, timeout: 45_000 },
        );

    const validDevDir = path.join(fixture, "valid-devdir");
    await install(validTarball, validDevDir);
    assert.equal(await readFile(path.join(validDevDir, version, "include", "node", "node.h"), "utf8"), "// fixture header\n");

    const corruptDevDir = path.join(fixture, "corrupt-devdir");
    await assert.rejects(install(corruptTarball, corruptDevDir), (/** @type {{ stderr?: string }} */ error) => /incorrect data check/.test(error.stderr ?? ""));
    await assert.rejects(access(path.join(corruptDevDir, version, "include", "node", "node.h")), { code: "ENOENT" });

    const paddedDevDir = path.join(fixture, "padded-devdir");
    await install(paddedTarball, paddedDevDir);
    assert.equal(await readFile(path.join(paddedDevDir, version, "include", "node", "node.h"), "utf8"), "// fixture header\n");

    const bombDevDir = path.join(fixture, "bomb-devdir");
    await assert.rejects(install(bombTarball, bombDevDir), (/** @type {{ stderr?: string }} */ error) =>
        /max decompression ratio exceeded/.test(error.stderr ?? ""),
    );
    await assert.rejects(access(path.join(bombDevDir, version, "include", "node", "node.h")), { code: "ENOENT" });
});

/**
 * Write a minimal Node headers tree and return it as a record-padded gzip archive.
 * @param {string} headersRoot
 * @param {number} [extraPadding]
 * @param {number} [level]
 */
async function nodeHeadersTarball(headersRoot, extraPadding = 0, level = 0) {
    await mkdir(path.join(headersRoot, "include", "node"), { recursive: true });
    await writeFile(path.join(headersRoot, "include", "node", "node.h"), "// fixture header\n");
    await writeFile(path.join(headersRoot, "common.gypi"), "{}\n");
    await writeFile(path.join(headersRoot, "README.md"), "Filtered out by node-gyp.\n");
    return recordPaddedTarGzip({ cwd: path.dirname(headersRoot) }, [path.basename(headersRoot)], extraPadding, level);
}

/**
 * Flip the gzip CRC32 trailer bytes, leaving the compressed tar entries intact.
 * @param {Buffer} archive
 */
function withCorruptGzipTrailer(archive) {
    const corrupt = Buffer.from(archive);
    for (let index = corrupt.length - 8; index < corrupt.length - 4; index++) {
        corrupt[index] ^= 0xff;
    }
    return corrupt;
}

/**
 * Create a gzipped archive padded to 10 KiB records like GNU tar, so zero bytes follow the tar end marker.
 * Stored (level 0, the default) deflate keeps that padding in the compressed bytes ahead of the gzip trailer.
 * @param {{ cwd: string, prefix?: string }} options
 * @param {string[]} files
 * @param {number} [extraPadding] additional zero bytes (rounded up to whole records) after the end marker
 * @param {number} [level] deflate compression level
 */
async function recordPaddedTarGzip(options, files, extraPadding = 0, level = 0) {
    const archive = Buffer.from(await new Response(createTar({ ...options, portable: true }, files)).arrayBuffer());
    const recordSize = 10_240;
    const padding = recordSize - (archive.length % recordSize) + Math.ceil(extraPadding / recordSize) * recordSize;
    return gzipSync(Buffer.concat([archive, Buffer.alloc(padding)]), { level });
}

/**
 * Serve loopback responses whose final bytes (the gzip trailer for archives) arrive after a delay,
 * so tar reaches the archive end marker while the response is still open.
 * Paths listed in `stalled` send their whole body as an uncacheable chunked response that never ends;
 * `closed` lists the paths of those responses that the client closed.
 * @param {import("node:test").TestContext} t
 * @param {(requestPath: string) => Buffer | undefined} route
 * @param {string[]} [stalled]
 */
async function serveWithDelayedTail(t, route, stalled = []) {
    /** @type {string[]} */
    const requests = [];
    /** @type {string[]} */
    const closed = [];
    const server = createServer((request, response) => {
        const requestPath = request.url ?? "";
        requests.push(requestPath);
        const body = route(requestPath);
        if (!body) {
            response.writeHead(404).end();
            return;
        }
        if (stalled.includes(requestPath)) {
            response.once("close", () => closed.push(requestPath));
            // Keep make-fetch-happen's HTTP cache out of the way, leaving only pacote's own cache write.
            response.writeHead(200, { "cache-control": "no-store" });
            response.write(body);
            return;
        }
        const split = Math.max(body.length - 8, 0);
        response.writeHead(200, { "content-length": body.length });
        response.write(body.subarray(0, split));
        setTimeout(() => response.end(body.subarray(split)), 300);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        server.closeAllConnections();
        await promisify(server.close.bind(server))();
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    return { baseUrl: `http://127.0.0.1:${address.port}`, requests, closed };
}

/** @param {string} directory */
function fixtureEnvironment(directory) {
    // Keep credentials, Git configuration and workspace/cache overrides out of the fixture.
    return {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm|nx|git)_/i.test(key))),
        GIT_CONFIG_GLOBAL: path.join(directory, "git-config"),
        GIT_CONFIG_NOSYSTEM: "1",
        NX_DAEMON: "false",
        NX_TUI: "false",
    };
}

/** @param {(command: string, args: string[]) => Promise<unknown>} run @param {string} directory */
async function commitFixture(run, directory) {
    await run("git", ["add", "."]);
    await run("git", [
        "-c",
        "user.name=Dependency override fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgSign=false",
        "-c",
        `core.hooksPath=${directory}`,
        "commit",
        "-m",
        "Update fixture",
    ]);
}

/** @param {string} filename @param {object} data */
async function writeJson(filename, data) {
    await writeFile(filename, `${JSON.stringify(data, null, 2)}\n`);
}

/** @param {string} filename */
async function readJson(filename) {
    return JSON.parse(await readFile(filename, "utf8"));
}

/** @param {Buffer} archive */
async function readTar(archive) {
    /** @type {Map<string, string>} */
    const files = new Map();
    for await (const entry of tarEntries(archive)) {
        files.set(entry.path, await entry.text());
    }
    return files;
}
