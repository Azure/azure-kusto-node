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
const { KustoConnectionStringBuilder } = await import("../src/connectionBuilder.js");
const { AadHelper } = await import("../src/security.js");
type CloudSettingsTokenProvider = import("../src/tokenProvider.js").CloudSettingsTokenProvider;
type CloudInfo = import("../src/cloudSettings.js").CloudInfo;

const writeCloudInfo = (kustoUri: string, loginEndpoint: string, overrides?: Partial<CloudInfo>) =>
    CloudSettings.writeToCache(kustoUri, {
        LoginEndpoint: loginEndpoint,
        LoginMfaRequired: false,
        KustoClientAppId: "1234",
        KustoClientRedirectUri: "https://microsoft/kustoclient",
        KustoServiceResourceId: "https://kusto.kusto.usgovcloudapi.net",
        FirstPartyAuthorityUrl: `${loginEndpoint}/f8cdef31-a31e-4b4a-93e4-5f571e91255a`,
        ...overrides,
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

    it.concurrent("UserPromptProvider treats an empty authority host as unset", async () => {
        const kustoUri = "https://userpromptempty.kusto.usgovcloudapi.net";
        writeCloudInfo(kustoUri, "https://login.microsoftonline.us");

        const token = await new UserPromptProvider(kustoUri, { authorityHost: "" }).acquireToken();

        assert.strictEqual(token.accessToken, "authorityHost=https://login.microsoftonline.us");
    });

    let userPromptBuilderCount = 0;
    it.concurrent.each([
        ["an explicit authority host", { tenantId: "tenant", authorityHost: "https://login.custom.example" }, "authorityHost=https://login.custom.example"],
        ["an ADFS tenant", { tenantId: "adfs" }, "authorityHost=undefined"],
    ])("KustoConnectionStringBuilder.withUserPrompt keeps %s", async (_, options, expected) => {
        const kustoUri = `https://userpromptbuilder${userPromptBuilderCount++}.kusto.usgovcloudapi.net`;
        writeCloudInfo(kustoUri, "https://login.microsoftonline.us");

        const authHeader = await new AadHelper(KustoConnectionStringBuilder.withUserPrompt(kustoUri, options)).getAuthHeader();

        assert.strictEqual(authHeader, `Bearer ${expected}`);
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

    let unvalidatedClusterCount = 0;
    it.concurrent.each<[string, string, (kustoUri: string) => CloudSettingsTokenProvider, string | RegExp]>([
        [
            "leaves the authority host of an ADFS tenant to @azure/identity",
            "https://login.custom.example",
            (uri) => new ApplicationKeyTokenProvider(uri, "app", "key", "adfs"),
            "authorityHost=undefined",
        ],
        [
            "uses the login endpoint for a tenant that only differs from ADFS in case, as @azure/identity does",
            "https://login.microsoftonline.us",
            (uri) => new ApplicationKeyTokenProvider(uri, "app", "key", "ADFS"),
            "authorityHost=https://login.microsoftonline.us",
        ],
        [
            "rejects an unknown login endpoint when instance discovery is disabled",
            "https://login.custom.example",
            (uri) => new UserPromptProvider(uri, { tenantId: "tenant", disableInstanceDiscovery: true }),
            /not a well-known Microsoft Entra ID login endpoint/,
        ],
        [
            "accepts a well-known login endpoint when instance discovery is disabled",
            "https://login.microsoftonline.us",
            (uri) => new UserPromptProvider(uri, { tenantId: "tenant", disableInstanceDiscovery: true }),
            "authorityHost=https://login.microsoftonline.us",
        ],
        [
            "keeps an explicit authority host when instance discovery is disabled",
            "https://login.custom.example",
            (uri) => new UserPromptProvider(uri, { tenantId: "tenant", disableInstanceDiscovery: true, authorityHost: "https://login.explicit.example" }),
            "authorityHost=https://login.explicit.example",
        ],
        [
            "leaves an unknown login endpoint to MSAL authority validation otherwise",
            "https://login.custom.example",
            (uri) => new ApplicationKeyTokenProvider(uri, "app", "key", "tenant"),
            "authorityHost=https://login.custom.example",
        ],
    ])("%s", async (_, loginEndpoint, createProvider, expected) => {
        const kustoUri = `https://unvalidated${unvalidatedClusterCount++}.kusto.usgovcloudapi.net`;
        writeCloudInfo(kustoUri, loginEndpoint);
        const provider = createProvider(kustoUri);

        if (expected instanceof RegExp) {
            await assert.rejects(() => provider.acquireToken(), expected);
        } else {
            assert.strictEqual((await provider.acquireToken()).accessToken, expected);
        }
    });

    it.concurrent.each<[string, (kustoUri: string, provider: CloudSettingsTokenProvider) => void]>([
        [
            "computing the scope",
            (kustoUri) => {
                const cloudInfo = CloudSettings.getFromCache(kustoUri);
                const resourceId = cloudInfo.KustoServiceResourceId;
                let failed = false;
                Object.defineProperty(cloudInfo, "KustoServiceResourceId", {
                    get: () => {
                        if (!failed) {
                            failed = true;
                            throw new Error("transient failure");
                        }
                        return resourceId;
                    },
                });
            },
        ],
        [
            "creating the credential",
            (_, provider) =>
                jest.spyOn(provider, "initClient").mockImplementationOnce(() => {
                    throw new Error("transient failure");
                }),
        ],
    ])("recovers from a failure while %s on the next call", async (step, failOnce) => {
        const kustoUri = `https://retry-${step.replace(/ /g, "-")}.kusto.usgovcloudapi.net`;
        writeCloudInfo(kustoUri, "https://login.microsoftonline.us", { LoginMfaRequired: true });
        const provider = new ApplicationKeyTokenProvider(kustoUri, "app", "key", "tenant");
        failOnce(kustoUri, provider);

        await assert.rejects(() => provider.acquireToken(), /transient failure/);
        const token = await provider.acquireToken();

        assert.strictEqual(token.accessToken, "authorityHost=https://login.microsoftonline.us");
        assert.deepStrictEqual(provider.scopes, ["https://kusto.kustomfa.usgovcloudapi.net/.default"]);
    });

    // The default cloud info falls back to AZURE_AUTHORITY_HOST only when AadAuthorityUri wasn't set when the SDK was imported.
    (process.env.AadAuthorityUri ? it.skip : it)("uses AZURE_AUTHORITY_HOST, read when the credential is created, for clusters without metadata", async () => {
        const savedAuthorityHost = process.env.AZURE_AUTHORITY_HOST;
        process.env.AZURE_AUTHORITY_HOST = "https://login.microsoftonline.us/";
        try {
            const noMetadataUri = "https://nometadata.kusto.windows.net";
            const withMetadataUri = "https://withmetadata.kusto.windows.net";
            CloudSettings.writeToCache(noMetadataUri);
            writeCloudInfo(withMetadataUri, "https://login.microsoftonline.com");

            const noMetadataToken = await new ApplicationKeyTokenProvider(noMetadataUri, "app", "key", "tenant").acquireToken();
            const withMetadataToken = await new ApplicationKeyTokenProvider(withMetadataUri, "app", "key", "tenant").acquireToken();

            assert.strictEqual(noMetadataToken.accessToken, "authorityHost=https://login.microsoftonline.us");
            assert.strictEqual(withMetadataToken.accessToken, "authorityHost=https://login.microsoftonline.com");
        } finally {
            if (savedAuthorityHost === undefined) {
                delete process.env.AZURE_AUTHORITY_HOST;
            } else {
                process.env.AZURE_AUTHORITY_HOST = savedAuthorityHost;
            }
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
