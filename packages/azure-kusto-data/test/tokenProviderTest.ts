// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "assert";
import { jest } from "@jest/globals";

// Each fake credential returns the authority host it was configured with as its token.
class FakeCredential {
    private readonly authorityHost?: string;
    constructor(...args: unknown[]) {
        this.authorityHost = (args[args.length - 1] as { authorityHost?: string } | undefined)?.authorityHost;
    }
    getToken() {
        return Promise.resolve({ token: `authorityHost=${this.authorityHost}`, expiresOnTimestamp: 0 });
    }
}
jest.unstable_mockModule("@azure/identity", () => ({
    AzureCliCredential: FakeCredential,
    ManagedIdentityCredential: FakeCredential,
    ClientSecretCredential: FakeCredential,
    ClientCertificateCredential: FakeCredential,
    DeviceCodeCredential: FakeCredential,
    UsernamePasswordCredential: FakeCredential,
    InteractiveBrowserCredential: FakeCredential,
}));
const { CloudSettings } = await import("../src/cloudSettings.js");
const { ApplicationCertificateTokenProvider, ApplicationKeyTokenProvider, DeviceLoginTokenProvider, UserPassTokenProvider, UserPromptProvider } =
    await import("../src/tokenProvider.js");
type CloudSettingsTokenProvider = import("../src/tokenProvider.js").CloudSettingsTokenProvider;

const writeCloudInfo = (kustoUri: string, loginEndpoint: string) =>
    CloudSettings.writeToCache(kustoUri, {
        LoginEndpoint: loginEndpoint,
        LoginMfaRequired: false,
        KustoClientAppId: "1234",
        KustoClientRedirectUri: "https://microsoft/kustoclient",
        KustoServiceResourceId: "https://kusto.kusto.usgovcloudapi.net",
        FirstPartyAuthorityUrl: `${loginEndpoint}/f8cdef31-a31e-4b4a-93e4-5f571e91255a`,
    });

const providerFactories: [string, (kustoUri: string) => CloudSettingsTokenProvider][] = [
    ["ApplicationKeyTokenProvider", (uri) => new ApplicationKeyTokenProvider(uri, "app", "key", "tenant")],
    ["ApplicationCertificateTokenProvider", (uri) => new ApplicationCertificateTokenProvider(uri, "app", "pem", undefined, false, "tenant")],
    ["UserPassTokenProvider", (uri) => new UserPassTokenProvider(uri, "user", "password", "tenant")],
    ["DeviceLoginTokenProvider", (uri) => new DeviceLoginTokenProvider(uri, () => {}, "tenant")],
    ["UserPromptProvider", (uri) => new UserPromptProvider(uri, { tenantId: "tenant" })],
];

describe("Sovereign cloud authority", () => {
    it.concurrent.each(providerFactories)("%s uses the cluster's cloud login endpoint", async (name, createProvider) => {
        const kustoUri = `https://${name.toLowerCase()}.kusto.usgovcloudapi.net`;
        writeCloudInfo(kustoUri, "https://login.microsoftonline.us/");

        const token = await createProvider(kustoUri).acquireToken();

        assert.strictEqual(token.accessToken, "authorityHost=https://login.microsoftonline.us");
    });

    it.concurrent("UserPromptProvider keeps an explicitly configured authority host", async () => {
        const kustoUri = "https://userpromptexplicit.kusto.usgovcloudapi.net";
        writeCloudInfo(kustoUri, "https://login.microsoftonline.us");

        const token = await new UserPromptProvider(kustoUri, { authorityHost: "https://login.custom.example" }).acquireToken();

        assert.strictEqual(token.accessToken, "authorityHost=https://login.custom.example");
    });

    let invalidClusterCount = 0;
    it.concurrent.each([
        "http://login.microsoftonline.us",
        "https://user:pass@login.microsoftonline.us",
        "https://login.microsoftonline.us/tenant",
        "https://login.microsoftonline.us?x=1",
        "https://login.microsoftonline.us#x",
        "not a url",
    ])("rejects login endpoint %s on every attempt", async (loginEndpoint) => {
        const kustoUri = `https://invalid${invalidClusterCount++}.kusto.usgovcloudapi.net`;
        writeCloudInfo(kustoUri, loginEndpoint);
        const provider = new ApplicationKeyTokenProvider(kustoUri, "app", "key", "tenant");

        for (let attempt = 0; attempt < 2; attempt++) {
            await assert.rejects(() => provider.acquireToken(), /Invalid login endpoint in the cloud info/);
        }
    });
});

describe("CloudInfo", () => {
    describe("#CloudInfo", () => {
        it.concurrent("mfa off", async () => {
            const fakeUri = "https://fakeurl_mfa.kusto.windows.net";
            CloudSettings.writeToCache(fakeUri, {
                LoginEndpoint: process.env.AadAuthorityUri || "https://login.microsoftonline.com",
                LoginMfaRequired: false,
                KustoClientAppId: "1234",
                KustoClientRedirectUri: "https://microsoft/kustoclient",
                KustoServiceResourceId: "https://fakeurl.kusto.windows.net",
                FirstPartyAuthorityUrl: "https://login.microsoftonline.com/8cdef31-a31e-4b4a-93e4-5f571e91255a",
            });

            const provider = new UserPassTokenProvider(fakeUri, "auth_test", "a", "b");
            try {
                await provider.acquireToken();
            } catch {
                // We should fail to acquire token but we want to validate the CloudSettings which acquireToken init
            }

            assert.strictEqual(provider.scopes[0], "https://fakeurl.kusto.windows.net/.default");
        });

        it.concurrent("mfa off", async () => {
            const fakeUri2 = "https://fakeurl2.kusto.windows.net";
            CloudSettings.writeToCache(fakeUri2, {
                LoginEndpoint: process.env.AadAuthorityUri || "https://login.microsoftonline.com",
                LoginMfaRequired: true,
                KustoClientAppId: "1234",
                KustoClientRedirectUri: "https://microsoft/kustoclient",
                KustoServiceResourceId: "https://fakeurl.kusto.windows.net",
                FirstPartyAuthorityUrl: "https://login.microsoftonline.com/f8cdef31-a31e-4b4a-93e4-5f571e91255a",
            });

            const provider = new UserPassTokenProvider(fakeUri2, "auth_test", "a", "b");
            try {
                await provider.acquireToken();
            } catch {
                // We should fail to acquire token but we want to validate the CloudSettings which acquireToken init
            }

            assert.strictEqual(provider.scopes[0], "https://fakeurl.kustomfa.windows.net/.default");
        });
    });
});
