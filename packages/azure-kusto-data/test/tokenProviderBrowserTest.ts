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
// Simulate a browser, where @azure/identity sends application keys and passwords to the authority host without MSAL.
jest.unstable_mockModule("@azure/core-util", () => ({ isNodeLike: false }));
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
const { ApplicationKeyTokenProvider, UserPassTokenProvider, UserPromptProvider } = await import("../src/tokenProvider.js");
type CloudSettingsTokenProvider = import("../src/tokenProvider.js").CloudSettingsTokenProvider;

let clusterCount = 0;
describe("Browser token provider authority", () => {
    it.concurrent.each<[string, string, (kustoUri: string) => CloudSettingsTokenProvider, string | RegExp]>([
        [
            "rejects an unknown login endpoint for an application key",
            "https://login.custom.example",
            (uri) => new ApplicationKeyTokenProvider(uri, "app", "key", "tenant"),
            /not a well-known Microsoft Entra ID login endpoint/,
        ],
        [
            "rejects an unknown login endpoint for a username and password",
            "https://login.custom.example",
            (uri) => new UserPassTokenProvider(uri, "user", "password", "tenant"),
            /not a well-known Microsoft Entra ID login endpoint/,
        ],
        [
            "accepts a well-known login endpoint for an application key",
            "https://login.microsoftonline.us",
            (uri) => new ApplicationKeyTokenProvider(uri, "app", "key", "tenant"),
            "authorityHost=https://login.microsoftonline.us",
        ],
        [
            "leaves an unknown login endpoint for interactive sign-in to MSAL authority validation",
            "https://login.custom.example",
            (uri) => new UserPromptProvider(uri, { tenantId: "tenant" }),
            "authorityHost=https://login.custom.example",
        ],
    ])("%s", async (_, loginEndpoint, createProvider, expected) => {
        const kustoUri = `https://browser${clusterCount++}.kusto.usgovcloudapi.net`;
        CloudSettings.writeToCache(kustoUri, {
            LoginEndpoint: loginEndpoint,
            LoginMfaRequired: false,
            KustoClientAppId: "1234",
            KustoClientRedirectUri: "https://microsoft/kustoclient",
            KustoServiceResourceId: "https://kusto.kusto.usgovcloudapi.net",
            FirstPartyAuthorityUrl: `${loginEndpoint}/f8cdef31-a31e-4b4a-93e4-5f571e91255a`,
        });
        const provider = createProvider(kustoUri);

        if (expected instanceof RegExp) {
            await assert.rejects(() => provider.acquireToken(), expected);
        } else {
            assert.strictEqual((await provider.acquireToken()).accessToken, expected);
        }
    });
});
