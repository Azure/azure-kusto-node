// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "assert";
import { isNodeLike } from "@azure/core-util";
import { CloudSettings } from "../src/cloudSettings.js";
import { ApplicationKeyTokenProvider, CloudSettingsTokenProvider, UserPassTokenProvider } from "../src/tokenProvider.js";

// Runs with the browser builds of the dependencies (see jest.config.ts), where the real @azure/identity sends application
// keys and passwords straight to the authority host with fetch, without MSAL. Every fetch is recorded, then fails.
const requests: { url: URL; body: string }[] = [];
const realFetch = globalThis.fetch;
beforeAll(() => {
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: new URL(input instanceof Request ? input.url : input), body: String(init?.body ?? "") });
        return Promise.reject(new TypeError("Network access is disabled in this test"));
    }) as typeof fetch;
});
afterAll(() => {
    globalThis.fetch = realFetch;
});
beforeEach(() => {
    requests.length = 0;
});

const writeCloudInfo = (kustoUri: string, loginEndpoint: string) =>
    CloudSettings.writeToCache(kustoUri, {
        LoginEndpoint: loginEndpoint,
        LoginMfaRequired: false,
        KustoClientAppId: "db662dc1-0cfe-4e1c-a843-19a68e65be58",
        KustoClientRedirectUri: "https://microsoft/kustoclient",
        KustoServiceResourceId: kustoUri,
        FirstPartyAuthorityUrl: `${loginEndpoint}/f8cdef31-a31e-4b4a-93e4-5f571e91255a`,
    });

const tenantId = "00000000-0000-0000-0000-000000000002";
const secret = "test-client-secret";
const password = "test-password";
const providers: [string, (kustoUri: string) => CloudSettingsTokenProvider, string][] = [
    [
        "ApplicationKeyTokenProvider",
        (uri) => new ApplicationKeyTokenProvider(uri, "00000000-0000-0000-0000-000000000001", secret, tenantId),
        `client_secret=${secret}`,
    ],
    ["UserPassTokenProvider", (uri) => new UserPassTokenProvider(uri, "user@contoso.com", password, tenantId), `password=${password}`],
];

it("runs with the browser builds of the dependencies", () => {
    assert.strictEqual(isNodeLike, false);
});

describe.each([
    ["Azure US Government", "https://usgov.kusto.usgovcloudapi.net", "https://login.microsoftonline.us"],
    ["Azure operated by 21Vianet", "https://china.kusto.chinacloudapi.cn", "https://login.partner.microsoftonline.cn"],
    ["Bleu", "https://bleu.kusto.sovcloud-api.fr", "https://login.sovcloud-identity.fr"],
    ["Azure public cloud", "https://public.kusto.windows.net", "https://login.microsoftonline.com"],
])("Browser token requests with @azure/identity in %s", (_, kustoUri, loginEndpoint) => {
    beforeAll(() => writeCloudInfo(kustoUri, loginEndpoint));

    it.each(providers)("%s sends its credential only to the cluster's login endpoint", async (__, createProvider, credentialInBody) => {
        await assert.rejects(() => createProvider(kustoUri).acquireToken());

        assert.deepStrictEqual([...new Set(requests.map((request) => request.url.host))], [new URL(loginEndpoint).host]);
        assert.ok(requests.some((request) => request.body.includes(credentialInBody)));
    });
});

describe("Browser token requests with @azure/identity", () => {
    it.each(providers)("%s doesn't send its credential to a login endpoint that isn't well known", async (_, createProvider) => {
        const kustoUri = "https://unknownlogin.kusto.windows.net";
        writeCloudInfo(kustoUri, "https://login.unknown.example");

        await assert.rejects(() => createProvider(kustoUri).acquireToken(), /not a well-known Microsoft Entra ID login endpoint/);

        assert.deepStrictEqual(requests, []);
    });
});
