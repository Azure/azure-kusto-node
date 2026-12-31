// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
import {
    AzureCliCredential,
    ManagedIdentityCredential,
    ClientSecretCredential,
    ClientCertificateCredential,
    ClientCertificateCredentialOptions,
    ClientCertificatePEMCertificate,
    DeviceCodeCredential,
    DeviceCodeInfo,
    UsernamePasswordCredential,
    InteractiveBrowserCredentialInBrowserOptions,
    InteractiveBrowserCredentialNodeOptions,
    InteractiveBrowserCredential,
} from "@azure/identity";
import { TokenCredential } from "@azure/core-auth";
import { isNodeLike } from "@azure/core-util";
import { CloudInfo, CloudSettings } from "./cloudSettings.js";
import { default as endpointsData } from "./wellKnownKustoEndpoints.js";

export declare type TokenResponse = {
    tokenType: string;
    accessToken: string;
};

export interface TokenType {
    tokenType: string;
    accessToken: string;
}

const BEARER_TYPE = "Bearer";

const wellKnownLoginEndpoints = new Set(Object.keys(endpointsData.AllowedEndpointsByLogin));

/**
 * This base class abstracts token acquisition for all implementations.
 * The class is build for Lazy initialization, so that the first call, take on instantiation of 'heavy' long-lived class members
 */
export abstract class TokenProviderBase {
    kustoUri: string;
    scopes!: string[];

    abstract acquireToken(): Promise<TokenResponse>;

    context(): Record<string, any> {
        return {};
    }

    protected constructor(kustoUri: string) {
        this.kustoUri = kustoUri;
        if (kustoUri != null) {
            const suffix = (!this.kustoUri.endsWith("/") ? "/" : "") + ".default";
            this.scopes = [kustoUri + suffix];
        }
    }
}

/**
 * Basic Token Provider keeps and returns a token received on construction
 */
export class BasicTokenProvider extends TokenProviderBase {
    token: string;

    constructor(kustoUri: string, token: string) {
        super(kustoUri);
        this.token = token;
    }

    acquireToken(): Promise<TokenResponse> {
        return Promise.resolve<TokenResponse>({
            tokenType: BEARER_TYPE,
            accessToken: this.token,
        });
    }
}

/**
 * Callback Token Provider generates a token based on a callback function provided by the caller
 */
export class CallbackTokenProvider extends TokenProviderBase {
    callback: () => Promise<string>;

    constructor(kustoUri: string, callback: () => Promise<string>) {
        super(kustoUri);
        this.callback = callback;
    }

    async acquireToken(): Promise<TokenResponse> {
        const token = await this.callback();
        return { tokenType: BEARER_TYPE, accessToken: token };
    }
}

/**
 * Token providers that require cloud settings to be configured - msal and azure identity
 */
export abstract class CloudSettingsTokenProvider extends TokenProviderBase {
    protected cloudInfo!: CloudInfo;
    protected initialized: boolean;

    abstract initClient(): void;

    abstract acquireTokenWithCloudSettings(): Promise<TokenType | null>;

    additionalCloudSettingsInit(): void {}

    protected constructor(kustoUri: string) {
        super(kustoUri);
        this.initialized = false;
    }

    async acquireToken(): Promise<TokenResponse> {
        if (!this.initialized) {
            if (this.cloudInfo == null) {
                this.cloudInfo = await CloudSettings.getCloudInfoForCluster(this.kustoUri);
            }
            // Rerun the rest of the initialization on every call until it succeeds, so a failed attempt can't leave the provider partially initialized.
            let resourceUri = this.cloudInfo.KustoServiceResourceId;
            if (this.cloudInfo.LoginMfaRequired) {
                resourceUri = resourceUri.replace(".kusto.", ".kustomfa.");
            }
            this.scopes = [resourceUri + "/.default"];
            this.additionalCloudSettingsInit();
            this.initClient();
            this.initialized = true;
        }

        const token = await this.acquireTokenWithCloudSettings();
        if (token) {
            return { tokenType: token.tokenType, accessToken: token.accessToken };
        }
        throw new Error("Failed to get token from msal");
    }

    context(): Record<string, any> {
        return {
            ...super.context(),
            kustoUri: this.kustoUri,
        };
    }
}

export abstract class AzureIdentityProvider extends CloudSettingsTokenProvider {
    private credential!: TokenCredential;

    constructor(
        kustoUri: string,
        protected authorityId?: string,
        private timeoutMs?: number,
    ) {
        super(kustoUri);
    }

    initClient(): void {
        this.credential = this.getCredential();
    }

    async acquireTokenWithCloudSettings(): Promise<TokenType | null> {
        const response = await this.credential.getToken(this.scopes, {
            requestOptions: {
                timeout: this.timeoutMs,
            },
            tenantId: this.authorityId,
        });
        if (response === null) {
            throw new Error("Failed to get token from msal");
        }
        return { tokenType: BEARER_TYPE, accessToken: response.token };
    }

    context(): Record<string, any> {
        let base: Record<string, any> = {
            ...super.context(),
            kustoUri: this.kustoUri,
            authorityId: this.authorityId,
        };
        if (this.timeoutMs) {
            base = { ...base, timeoutMs: this.timeoutMs };
        }

        return base;
    }

    /**
     * Returns the cluster's cloud login endpoint as the authority host for credentials that send secrets to Entra ID,
     * so that sovereign cloud credentials are not sent to the public cloud authority.
     * When the authority host isn't validated before credentials are sent to it (see isAuthorityValidated), only the
     * well-known Microsoft Entra ID login endpoints are accepted.
     * An ADFS authority is a federation server rather than the cluster's login endpoint, and MSAL doesn't validate it,
     * so for the ADFS tenant the authority host is left to @azure/identity (AZURE_AUTHORITY_HOST or its default).
     * The tenant is matched exactly, as @azure/identity does, since it treats any other casing as a Microsoft Entra ID tenant.
     */
    protected getAuthorityHost(): string | undefined {
        if (this.authorityId === "adfs") {
            return undefined;
        }
        const [loginEndpoint, source] = this.getLoginEndpoint();
        const invalidEndpointError = () =>
            new Error(
                `Invalid login endpoint in ${source} for cluster '${this.kustoUri}': expected an HTTPS origin without credentials, path, query or fragment`,
            );
        let url: URL;
        try {
            url = new URL(loginEndpoint);
        } catch {
            throw invalidEndpointError();
        }
        if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
            throw invalidEndpointError();
        }
        const authorityHost = url.origin;
        if (!this.isAuthorityValidated() && !wellKnownLoginEndpoints.has(authorityHost)) {
            throw new Error(
                `Login endpoint '${authorityHost}' in ${source} for cluster '${this.kustoUri}' is not a well-known Microsoft Entra ID login endpoint, so it can't be used without authority validation (disableInstanceDiscovery, or an application key or password in a browser)`,
            );
        }
        return authorityHost;
    }

    /**
     * Without authentication metadata from the cluster or an AadAuthorityUri, the default cloud info only knows the public cloud,
     * so AZURE_AUTHORITY_HOST is honored like @azure/identity does, read when the credential is created.
     * It only selects the credential's authority, not which endpoints are trusted.
     */
    private getLoginEndpoint(): [loginEndpoint: string, source: string] {
        const environmentAuthorityHost = isNodeLike ? process.env.AZURE_AUTHORITY_HOST : undefined;
        if (environmentAuthorityHost && CloudSettings.isPublicCloudFallback(this.cloudInfo)) {
            return [environmentAuthorityHost, "AZURE_AUTHORITY_HOST"];
        }
        return [this.cloudInfo.LoginEndpoint, "the cloud info"];
    }

    /**
     * Whether MSAL validates the authority host (through instance discovery) before credentials are sent to it.
     */
    protected isAuthorityValidated(): boolean {
        return true;
    }

    abstract getCredential(): TokenCredential;
}

/**
 * TokenCredentialProvider receives any TokenCredential to create a token with.
 */
export class TokenCredentialProvider extends AzureIdentityProvider {
    constructor(
        kustoUri: string,
        private tokenCredential: TokenCredential,
        timeoutMs?: number,
    ) {
        super(kustoUri, undefined, timeoutMs);
    }

    getCredential(): TokenCredential {
        return this.tokenCredential;
    }
}

/**
 * UserPromptProvider will pop up a login prompt to acquire a token.
 */
export class UserPromptProvider extends AzureIdentityProvider {
    // The default port is 80, which can lead to permission errors, so we'll choose another port
    readonly MinPort = 20000;
    readonly MaxPort = 65536;

    constructor(
        kustoUri: string,
        private interactiveCredentialOptions?: InteractiveBrowserCredentialInBrowserOptions | InteractiveBrowserCredentialNodeOptions,
        timeoutMs?: number,
    ) {
        super(kustoUri, interactiveCredentialOptions?.tenantId, timeoutMs);
    }

    getCredential(): TokenCredential {
        return new InteractiveBrowserCredential({
            ...this.interactiveCredentialOptions,
            // @azure/identity treats an empty authority host as unset, so fall back to the cluster's login endpoint for it too.
            authorityHost: this.interactiveCredentialOptions?.authorityHost || this.getAuthorityHost(),
            tenantId: this.authorityId,
            clientId: this.interactiveCredentialOptions?.clientId ?? this.cloudInfo.KustoClientAppId,
            redirectUri: this.interactiveCredentialOptions?.redirectUri ?? `http://localhost:${this.getRandomPortInRange()}/`,
        });
    }

    protected isAuthorityValidated(): boolean {
        return super.isAuthorityValidated() && !this.interactiveCredentialOptions?.disableInstanceDiscovery;
    }

    private getRandomPortInRange() {
        return Math.floor(Math.random() * (this.MaxPort - this.MinPort) + this.MinPort);
    }

    context(): Record<string, any> {
        let base = super.context();
        if (this.interactiveCredentialOptions?.loginHint) {
            base = { ...base, loginHint: this.interactiveCredentialOptions?.loginHint };
        }
        return base;
    }
}

/**
 * MSI Token Provider obtains a token from the MSI endpoint
 * The args parameter is a dictionary conforming with the ManagedIdentityCredential initializer API arguments
 */
export class MsiTokenProvider extends AzureIdentityProvider {
    constructor(
        kustoUri: string,
        protected clientId?: string,
        authorityId?: string,
        timeoutMs?: number,
    ) {
        super(kustoUri, authorityId, timeoutMs);
    }

    getCredential(): TokenCredential {
        return this.clientId ? new ManagedIdentityCredential(this.clientId) : new ManagedIdentityCredential();
    }

    context(): Record<string, any> {
        return {
            ...super.context(),
            clientId: this.clientId,
        };
    }
}

/**
 * AzCli Token Provider obtains a refresh token from the AzCli cache and uses it to authenticate with MSAL
 */
export class AzCliTokenProvider extends AzureIdentityProvider {
    getCredential(): TokenCredential {
        return new AzureCliCredential();
    }
}

/**
 * Acquire a token from MSAL with username and password
 */
export class UserPassTokenProvider extends AzureIdentityProvider {
    userName: string;
    password: string;
    homeAccountId?: string;
    constructor(kustoUri: string, userName: string, password: string, authorityId: string, timeoutMs?: number) {
        super(kustoUri, authorityId, timeoutMs);
        this.userName = userName;
        this.password = password;
    }

    getCredential(): TokenCredential {
        return new UsernamePasswordCredential(this.authorityId!, this.cloudInfo.KustoClientAppId, this.userName, this.password, {
            authorityHost: this.getAuthorityHost(),
        });
    }

    // In browsers, @azure/identity sends the password straight to the authority host, without MSAL.
    protected isAuthorityValidated(): boolean {
        return isNodeLike && super.isAuthorityValidated();
    }

    context(): Record<string, any> {
        return {
            ...super.context(),
            userName: this.userName,
            homeAccountId: this.homeAccountId,
        };
    }
}

/**
 * Acquire a token from  Device Login flow
 */
export class DeviceLoginTokenProvider extends AzureIdentityProvider {
    constructor(
        kustoUri: string,
        private deviceCodeCallback?: (response: DeviceCodeInfo) => void,
        authorityId?: string,
        timeoutMs?: number,
    ) {
        super(kustoUri, authorityId, timeoutMs);
    }

    getCredential(): TokenCredential {
        return new DeviceCodeCredential({
            authorityHost: this.getAuthorityHost(),
            tenantId: this.authorityId,
            clientId: this.cloudInfo.KustoClientAppId,
            userPromptCallback: this.deviceCodeCallback,
        });
    }
}

/**
 * Acquire a token from MSAL using application certificate
 * Passing the public certificate is optional and will result in Subject Name & Issuer Authentication
 */
export class ApplicationCertificateTokenProvider extends AzureIdentityProvider {
    constructor(
        kustoUri: string,
        private appClientId: string,
        private certPrivateKey?: string,
        private certPath?: string,
        private sendX5c?: boolean,
        authorityId?: string,
        timeoutMs?: number,
    ) {
        super(kustoUri, authorityId!, timeoutMs);
    }

    getCredential(): TokenCredential {
        const options: ClientCertificateCredentialOptions = {
            authorityHost: this.getAuthorityHost(),
            sendCertificateChain: this.sendX5c,
        };
        if (this.certPrivateKey) {
            return new ClientCertificateCredential(
                this.authorityId!,
                this.appClientId!,
                {
                    certificate: this.certPrivateKey,
                } as ClientCertificatePEMCertificate,
                options,
            );
        }

        return new ClientCertificateCredential(this.authorityId!, this.appClientId!, this.certPath!, options);
    }

    context(): Record<string, any> {
        return {
            ...super.context(),
            clientId: this.appClientId,
            sendX5c: this.sendX5c,
        };
    }
}

/**
 * Acquire a token from MSAL with application id and Key
 */
export class ApplicationKeyTokenProvider extends AzureIdentityProvider {
    constructor(
        kustoUri: string,
        private appClientId: string,
        private appKey: string,
        authorityId: string,
        timeoutMs?: number,
    ) {
        super(kustoUri, authorityId, timeoutMs);
    }

    getCredential(): TokenCredential {
        return new ClientSecretCredential(
            this.authorityId!, // The tenant ID in Azure Active Directory
            this.appClientId, // The app registration client Id in the AAD tenant
            this.appKey, // The app registration secret for the registered application
            { authorityHost: this.getAuthorityHost() },
        );
    }

    // In browsers, @azure/identity sends the client secret straight to the authority host, without MSAL.
    protected isAuthorityValidated(): boolean {
        return isNodeLike && super.isAuthorityValidated();
    }

    context(): Record<string, any> {
        return { ...super.context(), clientId: this.appClientId };
    }
}
