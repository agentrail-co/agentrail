import type { IncomingMessage, ServerResponse } from 'node:http';

import Provider, {
  errors,
  type Configuration,
  type JWK,
  type KoaContextWithOIDC,
} from 'oidc-provider';

import {
  DEVICE_CODE_GRANT,
  MCP_SCOPE,
  SIGN_IN_ROUTES,
  SIGN_OUT_CONFIRM_PATH,
  type ConnectedAppAccessToken,
  type ConnectedAppAuthRecordStore,
  type ConnectedAppAuthServer,
  type FinishResult,
  type GrantRevoked,
  type OrganizationSwitchPolicy,
  type PendingSignIn,
} from '../../ports/connected-app-auth-server.js';
import { ACCESS_TOKEN_SECONDS, accountIdOf, accountOf } from './account.js';
import { returnToDeviceApproval } from './device-approval.js';
import {
  registerOrganizationSwitch,
  TOKEN_EXCHANGE_GRANT,
} from './exchange.js';
import {
  errorDocument,
  errorPage,
  successPage,
  userCodeConfirmPage,
  userCodeInputPage,
} from './pages.js';
import { createFetchBudget } from './fetch-budget.js';
import { createKeySetFetch } from './key-set-fetch.js';
import { sha256, storageAdapter } from './storage.js';

/**
 * Agentrail's own OAuth authorization server for MCP hosts and the CLI,
 * built on `oidc-provider`. The
 * only file that imports the library's server.
 */

const GRANTABLE_SCOPES: ReadonlySet<string> = new Set([
  MCP_SCOPE,
  'offline_access',
  'openid',
]);
const REGISTRABLE_GRANTS: ReadonlySet<string> = new Set([
  'authorization_code',
  'refresh_token',
]);
const REGISTRABLE_DEVICE_GRANTS: ReadonlySet<string> = new Set([
  ...REGISTRABLE_GRANTS,
  DEVICE_CODE_GRANT,
]);
/** A document read once is cached, so only failing fetches come near this. */
const METADATA_FETCHES_PER_HOST_PER_MINUTE = 30;
const REFRESH_TOKEN_IDLE_SECONDS = 30 * 24 * 60 * 60;
const SIGN_IN_LIFETIME_SECONDS = 365 * 24 * 60 * 60;
/** As long as a pending sign-in: its finish needs the session it started in. */
const SESSION_SECONDS = 60 * 60;
const DEVICE_CODE_SECONDS = 600;

export interface ConnectedAppAuthServerConfig {
  /** The full MCP server's URL; its origin is the issuer. */
  readonly resource: string;
  readonly readOnlyResource: string;
  /** The CLI's client ID in this environment, which it has always had. */
  readonly cliClientId: string;
  /**
   * A self-registered public client may also use the device flow, as a CLI
   * pointed at this server registers itself. On for Core's own sign-in; the
   * hosted product's registered clients keep the browser sign-in alone.
   */
  readonly registeredDeviceClients?: boolean;
  readonly signingKey: JWK;
  /** The first signs; the rest still verify. */
  readonly cookieKeys: readonly string[];
  readonly store: ConnectedAppAuthRecordStore;
  readonly switchPolicy: OrganizationSwitchPolicy;
  readonly onGrantRevoked: (event: GrantRevoked) => Promise<void>;
  /** A failure of the library's own, logged with `{ err }` and reported. */
  readonly onServerError: (error: unknown) => void;
  readonly now: () => Date;
}

/**
 * The one MCP server a sign-in is for: `fallback` when it names none. A host
 * may send the same one twice. Two different ones are refused: the approval
 * page shows one, and the grant covers one.
 */
function resourceOf(value: unknown, fallback: string): string {
  const named = new Set([value ?? []].flat());
  const [resource = fallback] = named;
  if (named.size > 1 || typeof resource !== 'string') {
    throw new errors.InvalidTarget('only one resource may be requested');
  }
  return resource;
}

/** Where the browser goes back to, as the approval page shows it. */
function returnAddressOf(redirectUri: string): string {
  const { protocol, host } = new URL(redirectUri);
  if (protocol === 'https:' || protocol === 'http:') return host;
  // An app's own scheme opens the app, whatever host it writes after it, so
  // the scheme is the part that says where the browser goes.
  return host === '' ? protocol : `${protocol}//${host}`;
}

/** The library would fetch a client's metadata document unprotected. */
export class FetchProtectionUnavailableError extends Error {
  override readonly name = 'FetchProtectionUnavailableError';
  constructor() {
    super(
      "Node's fetch dispatcher is missing, so the sign-in server cannot protect its fetches of client metadata documents from private addresses",
    );
  }
}

/**
 * The library builds its protection of metadata-document fetches on Node's own
 * fetch dispatcher, and when it finds none it only warns and fetches
 * unprotected (lib/helpers/fetch_request.js). The API refuses to start
 * instead.
 */
export function requireFetchProtection(global: object = globalThis): void {
  // Reading Response is what makes Node load its fetch, and its dispatcher.
  void Response;
  const dispatcher: unknown =
    Reflect.get(global, Symbol.for('undici.globalDispatcher.2')) ??
    Reflect.get(global, Symbol.for('undici.globalDispatcher.1'));
  const agent = (dispatcher as { constructor?: unknown } | undefined)
    ?.constructor;
  if (typeof agent !== 'function') throw new FetchProtectionUnavailableError();
}

export function createConnectedAppAuthServer(
  config: ConnectedAppAuthServerConfig,
): ConnectedAppAuthServer {
  const resourceUrl = new URL(config.resource);
  const issuer = resourceUrl.origin;
  // Core's default resource can use HTTP on its validated loopback web origin.
  const secureCookies = resourceUrl.protocol === 'https:';
  const fetchBudget = createFetchBudget({
    perMinute: METADATA_FETCHES_PER_HOST_PER_MINUTE,
    now: () => config.now().getTime(),
  });
  const resources = new Set([config.resource, config.readOnlyResource]);
  const resourceServerInfo = (audience: string) => ({
    scope: MCP_SCOPE,
    audience,
    accessTokenTTL: ACCESS_TOKEN_SECONDS,
    accessTokenFormat: 'opaque' as const,
  });
  const configuration: Configuration = {
    adapter: storageAdapter(config.store, config.now),
    clients: [
      {
        client_id: config.cliClientId,
        client_name: 'Agentrail CLI',
        token_endpoint_auth_method: 'none',
        grant_types: [DEVICE_CODE_GRANT, 'refresh_token', TOKEN_EXCHANGE_GRANT],
        response_types: [],
        redirect_uris: [],
        id_token_signed_response_alg: 'ES256',
      },
    ],
    clientDefaults: {
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      id_token_signed_response_alg: 'ES256',
      // A loopback redirect then matches on any port, which Claude Code and
      // Codex pick per sign-in; https stays exact, and plain http to any
      // other host is refused.
      application_type: 'native',
    },
    // A self-registered client may use the browser sign-in and refresh only,
    // and sends any keys it signs with in its registration; the organization
    // switch is the CLI's alone, whoever describes it.
    extraClientMetadata: {
      properties: ['agentrail_grant_policy'],
      validator(ctx, key, value, metadata) {
        if (key !== 'agentrail_grant_policy') return;
        if (value !== undefined) {
          throw new errors.InvalidClientMetadata(
            'agentrail_grant_policy is not client metadata',
          );
        }
        const grants = metadata.grant_types ?? [];
        if (metadata.client_id === config.cliClientId) return;
        if (grants.includes(TOKEN_EXCHANGE_GRANT)) {
          throw new errors.InvalidClientMetadata(
            'the token exchange grant is not available to this client',
          );
        }
        // Nothing ties an address a registration names to whoever sent it. A
        // metadata document's is checked in `allowClient`.
        if (
          metadata.token_endpoint_auth_method === 'private_key_jwt' &&
          metadata.jwks_uri !== undefined &&
          URL.parse(metadata.client_id)?.protocol !== 'https:'
        ) {
          throw new errors.InvalidClientMetadata(
            'a registered client may not name a jwks_uri; send its keys as jwks',
          );
        }
        const registering = ctx?.oidc.route === 'registration';
        if (!registering) return;
        const registrable = config.registeredDeviceClients
          ? REGISTRABLE_DEVICE_GRANTS
          : REGISTRABLE_GRANTS;
        if (grants.some((grant) => !registrable.has(grant))) {
          throw new errors.InvalidClientMetadata(
            config.registeredDeviceClients
              ? 'a registered client may use only the authorization_code, device_code and refresh_token grants'
              : 'a registered client may use only the authorization_code and refresh_token grants',
          );
        }
        // The device flow has no redirect to bind a code to: only a public
        // client, which holds no secret to lose, may register for it.
        if (
          grants.includes(DEVICE_CODE_GRANT) &&
          metadata.token_endpoint_auth_method !== 'none'
        ) {
          throw new errors.InvalidClientMetadata(
            'a client registered for the device flow must be public (token_endpoint_auth_method none)',
          );
        }
      },
    },
    cookies: {
      keys: [...config.cookieKeys],
      long: { secure: secureCookies, signed: true },
      short: { secure: secureCookies, signed: true },
    },
    jwks: { keys: [config.signingKey] },
    routes: { ...SIGN_IN_ROUTES },
    scopes: [MCP_SCOPE, 'offline_access'],
    pkce: { required: () => true },
    fetch: createKeySetFetch({ now: () => config.now().getTime() }),
    // A sector address is for pairwise subjects, which this server never
    // issues, so none is fetched.
    sectorIdentifierUriValidate: () => false,
    features: {
      devInteractions: { enabled: false },
      deviceFlow: {
        enabled: true,
        userCodeInputSource: userCodeInputPage,
        userCodeConfirmSource: userCodeConfirmPage(config.cliClientId),
        successSource: successPage,
      },
      registration: {
        enabled: true,
        initialAccessToken: false,
        issueRegistrationAccessToken: false,
      },
      clientIdMetadataDocument: {
        enabled: true,
        ack: 'draft-03',
        // The longest client ID a connected-apps row holds; the library's
        // own protection covers the address it fetches from.
        allowFetch: (_ctx, clientId) => {
          const url = URL.parse(clientId);
          return (
            url !== null &&
            clientId.length <= 255 &&
            fetchBudget.allow(url.host)
          );
        },
        // An app that signs its token requests publishes its keys beside its
        // document. Checked here, once the library has settled how the client
        // authenticates: the metadata validator runs before that.
        allowClient: (_ctx, client) =>
          client.clientAuthMethod !== 'private_key_jwt' ||
          client.jwksUri === undefined ||
          URL.parse(client.jwksUri)?.origin === new URL(client.clientId).origin,
      },
      resourceIndicators: {
        enabled: true,
        // WorkOS's behaviour today: the full server is the default resource.
        defaultResource: () => config.resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (ctx, resourceIndicator) => {
          if (!resources.has(resourceIndicator)) {
            throw new errors.InvalidTarget();
          }
          if (ctx.oidc.route === 'token') {
            // Only the server the person approved, whatever else the code or
            // refresh token names.
            const approved =
              ctx.oidc.entities.Grant?.getResourceScope(resourceIndicator);
            if (approved !== MCP_SCOPE) {
              throw new errors.InvalidTarget(
                'this sign-in was not approved for that resource',
              );
            }
          } else {
            resourceOf(ctx.oidc.params?.resource, config.resource);
          }
          return resourceServerInfo(resourceIndicator);
        },
      },
      revocation: { enabled: true },
      userinfo: { enabled: false },
      introspection: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      dPoP: { enabled: false },
      clientCredentials: { enabled: false },
      backchannelLogout: { enabled: false },
      ciba: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
    },
    issueRefreshToken: (_ctx, client) =>
      client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: () => true,
    // Codes and tokens never end with the library's own short session.
    expiresWithSession: () => false,
    revokeGrantPolicy: () => true,
    ttl: {
      AccessToken: ACCESS_TOKEN_SECONDS,
      AuthorizationCode: 60,
      DeviceCode: DEVICE_CODE_SECONDS,
      Interaction: 60 * 60,
      Session: SESSION_SECONDS,
      Grant: SIGN_IN_LIFETIME_SECONDS,
      RefreshToken: (ctx, token) => {
        const started = token.iiat ?? token.iat;
        const left =
          started +
          SIGN_IN_LIFETIME_SECONDS -
          Math.floor(config.now().getTime() / 1_000);
        return Math.max(1, Math.min(REFRESH_TOKEN_IDLE_SECONDS, left));
      },
    },
    // Only the approval's own grant is ever issued from, never one the
    // library's session remembers.
    loadExistingGrant: async (ctx) => {
      const grantId = ctx.oidc.result?.consent?.grantId;
      return grantId === undefined
        ? undefined
        : ctx.oidc.provider.Grant.find(grantId);
    },
    findAccount: (_ctx, id) => {
      accountOf(id);
      return { accountId: id, claims: () => ({ sub: id }) };
    },
    interactions: {
      url: (_ctx, interaction) => `/oauth/interaction/${interaction.uid}`,
    },
    clientBasedCORS: () => true,
    renderError: errorPage,
  };

  const provider = new Provider(issuer, configuration);
  provider.proxy = true;
  provider.maxIpsCount = 1;
  requireFetchProtection();
  returnToDeviceApproval(provider, {
    secureCookies,
    codeLifetimeSeconds: DEVICE_CODE_SECONDS,
    async userCodeOf(uid) {
      const interaction = await provider.Interaction.find(uid);
      if (interaction?.deviceCode === undefined) return undefined;
      const code = await provider.DeviceCode.find(interaction.deviceCode);
      return code?.userCode;
    },
    onServerError: config.onServerError,
  });
  registerOrganizationSwitch(provider, {
    cliClientId: config.cliClientId,
    resources,
    resourceServerInfo,
    switchPolicy: config.switchPolicy,
    destroyGrant: (grantId) => config.store.destroyGrant(grantId),
  });

  // The one sign-out here is the library's own, when a sign-in resumes in a
  // browser whose session holds another account, and it always records where
  // to go back to. The code page keeps its form's token in the same place, so
  // that token passes the sign-out step's check too: the step would end the
  // session, then fail on the success page `rpInitiatedLogout` leaves out.
  provider.use(async (ctx: KoaContextWithOIDC, next: () => Promise<void>) => {
    if (ctx.method === 'POST' && ctx.path === SIGN_OUT_CONFIRM_PATH) {
      let state: Record<string, unknown> | undefined;
      try {
        ({ state } = await provider.Session.get(ctx));
      } catch (error) {
        // The library's own error handler runs inside its routes, after this.
        config.onServerError(error);
        ctx.status = 500;
        errorPage(ctx, { error: 'server_error' });
        return;
      }
      if (state !== undefined && state.postLogoutRedirectUri === undefined) {
        ctx.status = 400;
        errorPage(ctx, {
          error: 'invalid_request',
          error_description: 'there is no sign-out to confirm',
        });
        return;
      }
    }
    await next();
  });

  provider.on('server_error', (_ctx: KoaContextWithOIDC, error: unknown) => {
    config.onServerError(error);
  });
  provider.on('grant.revoked', (ctx: KoaContextWithOIDC, grantId: string) => {
    const event = revokedOf(ctx, grantId);
    // The library does not wait for its listeners: a failure is ours to log.
    if (event !== undefined)
      void config.onGrantRevoked(event).catch(config.onServerError);
  });
  // The library's session never stands for a sign-in here: every sign-in is
  // the web app's. Once a sign-in has issued what it was for, the account
  // comes off the session again, so a sign-in started in this browser later,
  // or at the same time, never meets an account it did not start with.
  provider.on('authorization.success', (ctx: KoaContextWithOIDC) => {
    const session = ctx.oidc.session;
    if (session?.accountId === undefined) return;
    // The library's session refuses an empty account but not its removal;
    // the session itself stays, as a sign-in started in it needs it to.
    Reflect.deleteProperty(session, 'accountId');
    session.authorizations = {};
  });
  // A self-registered client in use stays; one nobody uses expires.
  provider.on('grant.success', (ctx: KoaContextWithOIDC) => {
    const client = ctx.oidc.client;
    if (client === undefined || client.clientId === config.cliClientId) return;
    void config.store
      .renewClient(sha256(client.clientId))
      .catch(config.onServerError);
  });

  function revokedOf(
    ctx: KoaContextWithOIDC,
    grantId: string,
  ): GrantRevoked | undefined {
    const entities = ctx.oidc.entities;
    const holder =
      entities.RefreshToken ??
      entities.AuthorizationCode ??
      entities.AccessToken;
    if (holder?.accountId === undefined) return undefined;
    const reason =
      ctx.oidc.route === 'revocation'
        ? 'revoked_by_app'
        : entities.AuthorizationCode !== undefined
          ? 'authorization_code_reused'
          : 'refresh_token_reused';
    return { grantId, account: accountOf(holder.accountId), reason };
  }

  const handler = provider.callback();

  return {
    issuer,
    cliClientId: config.cliClientId,
    async handle(request: IncomingMessage, response: ServerResponse) {
      await handler(request, response);
    },
    async interactionOf(request, response) {
      try {
        const details = await provider.interactionDetails(request, response);
        return { uid: details.uid };
      } catch (error) {
        if (error instanceof errors.SessionNotFound) return undefined;
        throw error;
      }
    },
    async finish(request, response, result: FinishResult) {
      const returnTo = await provider.interactionResult(
        request,
        response,
        result.kind === 'approved'
          ? {
              login: { accountId: accountIdOf(result.account) },
              consent: { grantId: result.grantId },
            }
          : {
              error: 'access_denied',
              error_description: 'The person declined to connect this app.',
            },
        { mergeWithLastSubmission: false },
      );
      return returnTo;
    },
    async pendingSignIn(uid): Promise<PendingSignIn | undefined> {
      const interaction = await provider.Interaction.find(uid);
      if (interaction === undefined) return undefined;
      const params = interaction.params;
      const clientId =
        typeof params.client_id === 'string' ? params.client_id : undefined;
      if (clientId === undefined) return undefined;
      const client = await provider.Client.find(clientId);
      const redirectUri =
        typeof params.redirect_uri === 'string'
          ? params.redirect_uri
          : undefined;
      const resource = resourceOf(params.resource, config.resource);
      let device: PendingSignIn['device'] = null;
      if (interaction.deviceCode !== undefined) {
        const code = await provider.DeviceCode.find(interaction.deviceCode);
        if (code?.userCode === undefined) return undefined;
        device = {
          userCode: `${code.userCode.slice(0, 4)}-${code.userCode.slice(4)}`,
        };
      }
      return {
        uid,
        clientId,
        clientName: client?.clientName,
        returnHost:
          redirectUri === undefined ? null : returnAddressOf(redirectUri),
        resource: resource === config.readOnlyResource ? 'read_only' : 'full',
        device,
        expiresAt: new Date(interaction.exp * 1_000),
      };
    },
    async grant({ uid, account }) {
      const interaction = await provider.Interaction.find(uid);
      if (interaction === undefined) {
        throw new errors.SessionNotFound(
          'the sign-in ended before it was approved',
        );
      }
      const params = interaction.params;
      const clientId = params.client_id as string;
      const grant = new provider.Grant({
        accountId: accountIdOf(account),
        clientId,
      });
      grant.addResourceScope(
        resourceOf(params.resource, config.resource),
        MCP_SCOPE,
      );
      // `mcp` is one of the library's own scopes as well as the servers', so
      // the grant carries it at both levels, or the library asks again.
      const requested =
        typeof params.scope === 'string' ? params.scope.split(' ') : [];
      grant.addOIDCScope(
        [
          ...new Set([
            MCP_SCOPE,
            ...requested.filter((scope) => GRANTABLE_SCOPES.has(scope)),
          ]),
        ].join(' '),
      );
      return grant.save();
    },
    async accessToken(token): Promise<ConnectedAppAccessToken | undefined> {
      const found = await provider.AccessToken.find(token);
      if (
        found === undefined ||
        found.clientId === undefined ||
        found.exp === undefined
      ) {
        return undefined;
      }
      const audience = typeof found.aud === 'string' ? found.aud : undefined;
      if (audience === undefined) return undefined;
      return {
        clientId: found.clientId,
        grantId: found.grantId,
        account: accountOf(found.accountId),
        audience,
        issuedAt: new Date(found.iat * 1_000),
        expiresAt: new Date(found.exp * 1_000),
      };
    },
    async clientName(clientId) {
      try {
        const client = await provider.Client.find(clientId);
        return client?.clientName;
      } catch (error) {
        // A metadata document that cannot be read or is invalid: the app
        // keeps no name, and its list entry shows its client ID.
        if (error instanceof errors.OIDCProviderError) return undefined;
        throw error;
      }
    },
    async revokeGrant(grantId) {
      await config.store.destroyGrant(grantId);
    },
    devicePoll(deviceCode) {
      return config.store.recordDevicePoll(sha256(deviceCode));
    },
    errorPage: errorDocument,
  };
}
