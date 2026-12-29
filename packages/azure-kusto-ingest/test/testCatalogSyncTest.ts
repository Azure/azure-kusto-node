// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "assert";
import fs from "fs";
import path from "path";
import ts from "typescript";
import { fileURLToPath } from "url";

// Keeps the agent-facing E2E catalog (e2eTests/E2E_TESTS.md) in sync with the E2E suite.
// This file must not have "e2e" in its path: `testNoE2E` skips such paths, and this check has to run offline in GitHub CI.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const suitePath = path.join(__dirname, "e2eTests", "e2eTest.ts");
const catalogPath = path.join(__dirname, "e2eTests", "E2E_TESTS.md");

const separator = " › ";
const testCallees = new Set(["e2eTest", "it", "test", "it.concurrent", "test.concurrent"]);
const eachCallees = new Set(["e2eTestEach", "it.each", "test.each", "it.concurrent.each", "test.concurrent.each"]);

const literalText = (node: ts.Node | undefined): string | undefined =>
    node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;

// Returns the jest name segment a call registers, plus whether it is a describe block.
const registration = (call: ts.CallExpression): { name: string; isDescribe: boolean } | undefined => {
    const name = literalText(call.arguments[0]);
    if (name === undefined) {
        return undefined;
    }
    // `e2eTestEach(cases)("name", fn)`: the callee is itself a call.
    const callee = ts.isCallExpression(call.expression) ? call.expression.expression : call.expression;
    const calleeText = callee.getText();
    if (ts.isCallExpression(call.expression)) {
        return eachCallees.has(calleeText) ? { name, isDescribe: false } : undefined;
    }
    if (calleeText === "describe") {
        return { name, isDescribe: true };
    }
    return testCallees.has(calleeText) ? { name, isDescribe: false } : undefined;
};

const collectSuiteKeys = (source: string): string[] => {
    const file = ts.createSourceFile(suitePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const keys: string[] = [];
    const visit = (node: ts.Node, scope: string[]) => {
        if (ts.isCallExpression(node)) {
            const registered = registration(node);
            if (registered?.isDescribe) {
                node.arguments.slice(1).forEach((arg) => visit(arg, [...scope, registered.name]));
                return;
            }
            if (registered) {
                keys.push([...scope, registered.name].join(separator));
            }
        }
        ts.forEachChild(node, (child) => visit(child, scope));
    };
    visit(file, []);
    return keys;
};

const collectCatalogKeys = (markdown: string): string[] => Array.from(markdown.matchAll(/^### `(.+)`\s*$/gm), (m) => m[1]);

const duplicates = (keys: string[]) => keys.filter((key, i) => keys.indexOf(key) !== i);

describe("E2E test catalog", () => {
    it("lists every E2E test exactly once and nothing else", () => {
        const suiteKeys = collectSuiteKeys(fs.readFileSync(suitePath, "utf8"));
        const catalogKeys = collectCatalogKeys(fs.readFileSync(catalogPath, "utf8"));

        assert.ok(suiteKeys.length > 0, "No tests found in e2eTest.ts; the parser is out of date");
        assert.deepStrictEqual(duplicates(suiteKeys), [], "E2E test names must be unique so the catalog can key on them");
        assert.deepStrictEqual(duplicates(catalogKeys), [], "Duplicate catalog entries");

        const missing = suiteKeys.filter((key) => !catalogKeys.includes(key));
        const stale = catalogKeys.filter((key) => !suiteKeys.includes(key));
        assert.deepStrictEqual(
            { missing, stale },
            { missing: [], stale: [] },
            "Update packages/azure-kusto-ingest/test/e2eTests/E2E_TESTS.md: add a `### `<key>`` entry for each missing test and remove stale ones",
        );
    });

    it("parses describe scopes, wrappers, and parameterized tests", () => {
        const keys = collectSuiteKeys(`
            describe("Outer", () => {
                describe("Inner", () => {
                    e2eTest("plain", async () => {});
                    e2eTestEach([1])("each_$value", async () => {});
                    it.concurrent("raw concurrent", async () => {});
                });
                const helper = () => describe;
            });
            describe("Sibling", () => {
                it("raw", () => {});
            });
        `);
        assert.deepStrictEqual(keys, [
            `Outer${separator}Inner${separator}plain`,
            `Outer${separator}Inner${separator}each_$value`,
            `Outer${separator}Inner${separator}raw concurrent`,
            `Sibling${separator}raw`,
        ]);
    });
});
