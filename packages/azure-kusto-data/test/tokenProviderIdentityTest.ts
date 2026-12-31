// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "assert";
import { generateKeyPairSync } from "crypto";
import { EventEmitter } from "events";
import http from "http";
import https from "https";
import { CloudSettings } from "../src/cloudSettings.js";
import {
    ApplicationCertificateTokenProvider,
    ApplicationKeyTokenProvider,
    CloudSettingsTokenProvider,
    DeviceLoginTokenProvider,
    UserPassTokenProvider,
} from "../src/tokenProvider.js";

// These tests use the real @azure/identity and MSAL without network access: every HTTP(S) request is recorded, then fails
// before a connection is made.
const requests: { url: URL; body: string }[] = [];
const recordingRequest =
    (protocol: string) =>
    (options: { hostname?: string; port?: number | string; path?: string }): EventEmitter => {
        const request = new EventEmitter();
        const chunks: Buffer[] = [];
        return Object.assign(request, {
            write: (chunk: string | Buffer) => chunks.push(Buffer.from(chunk)) > 0,
            end: (chunk?: string | Buffer | (() => void)) => {
                if (chunk && typeof chunk !== "function") {
                    chunks.push(Buffer.from(chunk));
                }
                const port = options.port ? `:${options.port}` : "";
                requests.push({ url: new URL(`${protocol}//${options.hostname}${port}${options.path ?? ""}`), body: Buffer.concat(chunks).toString() });
                process.nextTick(() => request.emit("error", new Error("Network access is disabled in this test")));
            },
            destroy: () => request,
            setTimeout: () => request,
        });
    };
const realRequests = { http: http.request, https: https.request };
beforeAll(() => {
    Object.assign(http, { request: recordingRequest("http:") });
    Object.assign(https, { request: recordingRequest("https:") });
});
afterAll(() => {
    Object.assign(http, { request: realRequests.http });
    Object.assign(https, { request: realRequests.https });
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
const requestedHosts = () => [...new Set(requests.map((request) => request.url.host))];

const withAzureAuthorityHost = async (authorityHost: string | undefined, action: () => Promise<void>) => {
    const savedAuthorityHost = process.env.AZURE_AUTHORITY_HOST;
    const set = (value: string | undefined) => {
        if (value === undefined) {
            delete process.env.AZURE_AUTHORITY_HOST;
        } else {
            process.env.AZURE_AUTHORITY_HOST = value;
        }
    };
    set(authorityHost);
    try {
        await action();
    } finally {
        set(savedAuthorityHost);
    }
};

const appId = "00000000-0000-0000-0000-000000000001";
const tenantId = "00000000-0000-0000-0000-000000000002";
const secret = "test-client-secret";
const password = "test-password";
// @azure/identity only reads the certificate block to compute the thumbprint; the client assertion is signed with the private key.
const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const certificate = `${privateKey}-----BEGIN CERTIFICATE-----\n${Buffer.from("test certificate").toString("base64")}\n-----END CERTIFICATE-----\n`;

const providers: [string, (kustoUri: string) => CloudSettingsTokenProvider, string | undefined][] = [
    ["ApplicationKeyTokenProvider", (uri) => new ApplicationKeyTokenProvider(uri, appId, secret, tenantId), `client_secret=${secret}`],
    [
        "ApplicationCertificateTokenProvider",
        (uri) => new ApplicationCertificateTokenProvider(uri, appId, certificate, undefined, false, tenantId),
        "client_assertion=",
    ],
    ["UserPassTokenProvider", (uri) => new UserPassTokenProvider(uri, "user@contoso.com", password, tenantId), `password=${password}`],
    ["DeviceLoginTokenProvider", (uri) => new DeviceLoginTokenProvider(uri, () => {}, tenantId), undefined],
];

describe.each([
    ["Azure US Government", "https://usgov.kusto.usgovcloudapi.net", "https://login.microsoftonline.us"],
    ["Azure operated by 21Vianet", "https://china.kusto.chinacloudapi.cn", "https://login.partner.microsoftonline.cn"],
    ["Bleu", "https://bleu.kusto.sovcloud-api.fr", "https://login.sovcloud-identity.fr"],
    ["Azure public cloud", "https://public.kusto.windows.net", "https://login.microsoftonline.com"],
])("Token requests with @azure/identity in %s", (_, kustoUri, loginEndpoint) => {
    beforeAll(() => writeCloudInfo(kustoUri, loginEndpoint));

    it.each(providers)("%s sends its request only to the cluster's login endpoint", async (__, createProvider, credentialInBody) => {
        await assert.rejects(() => createProvider(kustoUri).acquireToken());

        assert.deepStrictEqual(requestedHosts(), [new URL(loginEndpoint).host]);
        if (credentialInBody) {
            assert.ok(requests.some((request) => request.body.includes(credentialInBody)));
        }
    });
});

describe("Token requests with @azure/identity", () => {
    it("don't send credentials to a login endpoint that MSAL can't validate", async () => {
        const kustoUri = "https://unknownlogin.kusto.windows.net";
        writeCloudInfo(kustoUri, "https://login.unknown.example");

        await assert.rejects(() => new ApplicationKeyTokenProvider(kustoUri, appId, secret, tenantId).acquireToken());

        assert.ok(requests.every((request) => request.url.host !== "login.unknown.example" && !request.body.includes(secret)));
    });

    it("use the federation server in AZURE_AUTHORITY_HOST for an ADFS tenant", async () => {
        const kustoUri = "https://adfs.kusto.usgovcloudapi.net";
        writeCloudInfo(kustoUri, "https://login.microsoftonline.us");

        await withAzureAuthorityHost("https://adfs.contoso.com", () =>
            assert.rejects(() => new ApplicationKeyTokenProvider(kustoUri, appId, secret, "adfs").acquireToken()),
        );

        assert.deepStrictEqual(requestedHosts(), ["adfs.contoso.com"]);
    });

    it("send a tenant that only differs from ADFS in case only to the cluster's login endpoint", async () => {
        const kustoUri = "https://adfscase.kusto.usgovcloudapi.net";
        writeCloudInfo(kustoUri, "https://login.microsoftonline.us");

        await withAzureAuthorityHost(undefined, () => assert.rejects(() => new ApplicationKeyTokenProvider(kustoUri, appId, secret, "ADFS").acquireToken()));

        assert.deepStrictEqual(requestedHosts(), ["login.microsoftonline.us"]);
        assert.ok(requests.some((request) => request.body.includes(`client_secret=${secret}`)));
    });
});
