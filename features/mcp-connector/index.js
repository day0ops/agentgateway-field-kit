import * as yaml from 'js-yaml';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { KubernetesHelper, CommandRunner } from '../../src/lib/common.js';
import {
  BACKEND_API_GROUP,
  BACKEND_KIND,
  POLICY_KIND,
  policyApiVersion,
} from '../../src/lib/editions.js';

const PROVIDER_DEFAULTS = {
  github: {
    displayName: 'GitHub',
    description: 'Read repositories and issues on your behalf.',
    iconUrl: 'https://github.githubassets.com/favicons/favicon.svg',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    authMethod: 'client_secret_post',
    scopes: ['read:user', 'repo'],
    upstream: { host: 'api.githubcopilot.com', port: 443, path: '/mcp/' },
  },
  atlassian: {
    displayName: 'Atlassian',
    description: 'Access Jira on your behalf.',
    iconUrl: 'https://wac-cdn.atlassian.com/favicon.ico',
    // mcp.atlassian.com/v1/mcp/authv2 is fronted by a separate auth.atlassian.com tenant,
    // not the older mcp.atlassian.com/v1/authorize realm - discovered live via
    // mcp.atlassian.com/.well-known/oauth-protected-resource/v1/mcp/authv2.
    authorizeUrl: 'https://auth.atlassian.com/authorize',
    tokenUrl: 'https://auth.atlassian.com/oauth/token',
    authMethod: 'client_secret_post',
    // read:account/email are required, not optional: without them Atlassian's consent/resume
    // step fails with error=invalid_request ("Incorrect request parameters") - confirmed live
    // and externally with Atlassian - even though they look unrelated to Jira access.
    scopes: [
      'read:me',
      'read:account',
      'offline_access',
      'email',
      'read:jira-work',
      'write:jira-work',
    ],
    upstream: { host: 'mcp.atlassian.com', port: 443, path: '/v1/mcp/authv2' },
    // auth.atlassian.com exposes open, self-service RFC 7591 Dynamic Client Registration -
    // no account or approval needed - so this provider can register its own OAuth client
    // instead of requiring one created by hand. See resolveCredentials() below.
    dcr: true,
  },
};

// Fixed across every DCR registration this feature makes - also folded into the cached
// registration's fingerprint, so if either ever needs to change, the change itself forces
// re-registration rather than silently reusing a client registered under the old values.
const DCR_GRANT_TYPES = ['authorization_code', 'refresh_token'];
const DCR_RESPONSE_TYPES = ['code'];
const DCR_TOKEN_ENDPOINT_AUTH_METHOD = 'client_secret_post';

/**
 * Pure function: builds the fingerprint a cached DCR registration is checked against.
 * Scopes are sorted so a reordering of the configured scope list doesn't look like a change.
 * @returns {string}
 */
export function computeDcrFingerprint({
  authorizationServer,
  redirectUri,
  scopes,
  grantTypes,
  tokenEndpointAuthMethod,
}) {
  return JSON.stringify({
    authorizationServer,
    redirectUris: [redirectUri],
    scope: [...scopes].sort().join(' '),
    grantTypes,
    tokenEndpointAuthMethod,
  });
}

/**
 * Pure function: whether a cached DCR registration can be reused as-is.
 * @param {{fingerprint?: string, clientSecretExpiresAt?: string|number}|null} cached
 * @param {string} fingerprint - current configuration's fingerprint (see computeDcrFingerprint)
 * @returns {boolean}
 */
export function dcrRegistrationIsFresh(cached, fingerprint) {
  if (!cached || cached.fingerprint !== fingerprint) return false;
  const expiresAt = Number(cached.clientSecretExpiresAt || 0);
  if (expiresAt > 0 && expiresAt * 1000 < Date.now()) return false;
  return true;
}

/**
 * MCP Connector Feature
 *
 * Exposes a hosted MCP server behind an `entConnector`: each user pre-authorizes the
 * upstream OAuth provider once (AGW UI Connectors page, or the link the gateway returns),
 * the identity service stores the grant, and the gateway injects that user's upstream
 * token into their MCP traffic. Requires the identity-service feature.
 *
 * Reference: https://docs.solo.io/agentgateway/kubernetes/latest/documentation/mcp/connectors/configure/
 *
 * This feature:
 * - Creates the OAuth client-secret Secret (`client_secret` key), from either
 *   AGW_DEMO_<PROVIDER>_CONNECTOR_CLIENT_ID/_SECRET or, for providers with open Dynamic
 *   Client Registration (currently just atlassian), an auto-registered OAuth client cached
 *   in its own Secret so registration (which Atlassian can never revoke) happens at most once
 * - Creates an EnterpriseAgentgatewayBackend (spec.entMcp) with a backend-wide
 *   spec.policies.entConnector
 * - Creates an HTTPRoute for the backend
 * - Creates a JWT auth policy on the route, so the gateway knows which user is calling
 *
 * Configuration:
 * {
 *   provider: string,              // Provider defaults key (default: 'github')
 *   backendName: string,           // Backend name (default: '<provider>-connector')
 *   routeName: string,             // HTTPRoute name (default: backendName)
 *   policyName: string,            // JWT policy name (default: '<backendName>-jwt')
 *   pathPrefix: string,            // Route path prefix (default: '/<backendName>')
 *   secretName: string,            // Client-secret Secret name (default: '<backendName>-oauth-client')
 *   clientIdEnvVar: string,        // Default: 'AGW_DEMO_<PROVIDER>_CONNECTOR_CLIENT_ID'
 *   clientSecretEnvVar: string,    // Default: 'AGW_DEMO_<PROVIDER>_CONNECTOR_CLIENT_SECRET'
 *   uiUrl: string,                 // Public AGW UI base URL - required to auto-register via DCR
 *                                  // when the env vars above are unset (ignored otherwise)
 *   dcrRegistrationSecretName: string, // Cached DCR registration Secret (default: '<backendName>-dcr-registration')
 *   displayName: string,           // Connectors page name (default: provider default)
 *   description: string,           // Connectors page description (default: provider default)
 *   iconUrl: string,               // Connectors page icon (default: provider default)
 *   authorizeUrl: string,          // OAuth authorize URL (default: provider default)
 *   tokenUrl: string,              // OAuth token URL (default: provider default)
 *   authMethod: string,            // 'client_secret_basic' | 'client_secret_post' | 'none'
 *   scopes: Array<string>,         // OAuth scopes (default: provider default)
 *   pkce: string,                  // 'always' | 'publicOnly' (default: unset, CRD default 'always')
 *   upstream: {                    // Hosted MCP server (default: provider default)
 *     host: string,
 *     port: number,
 *     path: string,
 *   },
 *   jwt: {
 *     issuer: string,              // Issuer of the users' tokens (required)
 *     jwksUrl: string,             // Default: '<issuer>/protocol/openid-connect/certs' (Keycloak)
 *     audiences: Array<string>,    // Optional audience restriction
 *   },
 * }
 */
export class McpConnectorFeature extends Feature {
  static SUPPORTED_EDITIONS = ['enterprise'];

  constructor(name, config) {
    super(name, config);

    this.provider = (config.provider || 'github').toLowerCase();
    const defaults = PROVIDER_DEFAULTS[this.provider] || {};
    this.dcrCapable = !!defaults.dcr;

    this.backendName = config.backendName || `${this.provider}-connector`;
    this.routeName = config.routeName || this.backendName;
    this.policyName = config.policyName || `${this.backendName}-jwt`;
    this.pathPrefix = config.pathPrefix || `/${this.backendName}`;
    this.secretName = config.secretName || `${this.backendName}-oauth-client`;
    this.dcrRegistrationSecretName =
      config.dcrRegistrationSecretName || `${this.backendName}-dcr-registration`;

    const envPrefix = this.provider.toUpperCase();
    this.clientIdEnvVar = config.clientIdEnvVar || `AGW_DEMO_${envPrefix}_CONNECTOR_CLIENT_ID`;
    this.clientSecretEnvVar =
      config.clientSecretEnvVar || `AGW_DEMO_${envPrefix}_CONNECTOR_CLIENT_SECRET`;
    this.clientId = process.env[this.clientIdEnvVar] || '';
    this.clientSecret = process.env[this.clientSecretEnvVar] || '';

    this.uiUrl = (config.uiUrl || '').replace(/\/$/, '');

    this.displayName = config.displayName || defaults.displayName;
    this.description = config.description || defaults.description;
    this.iconUrl = config.iconUrl || defaults.iconUrl;
    this.authorizeUrl = config.authorizeUrl || defaults.authorizeUrl;
    this.tokenUrl = config.tokenUrl || defaults.tokenUrl;
    this.authMethod = config.authMethod || defaults.authMethod;
    this.scopes = config.scopes || defaults.scopes || [];
    this.pkce = config.pkce;
    this.upstream = { ...defaults.upstream, ...config.upstream };

    const jwt = config.jwt || {};
    this.jwtIssuer = jwt.issuer || '';
    this.jwksUrl = jwt.jwksUrl || `${this.jwtIssuer}/protocol/openid-connect/certs`;
    this.jwtAudiences = jwt.audiences;
  }

  getFeaturePath() {
    return 'mcp-connector';
  }

  envVars() {
    const provider = this.displayName || this.provider;
    const required = !this.dcrCapable;
    const suffix = required ? '' : ' (auto-registered via DCR if unset)';
    return [
      {
        name: this.clientIdEnvVar,
        required,
        description: `${provider} OAuth client ID${suffix}`,
      },
      {
        name: this.clientSecretEnvVar,
        required,
        description: `${provider} OAuth client secret${suffix}`,
      },
    ];
  }

  validate() {
    const hasClientId = !!this.clientId;
    const hasClientSecret = !!this.clientSecret;

    if (!this.dcrCapable) {
      if (!hasClientId) {
        throw new Error(`MCP connector requires the ${this.clientIdEnvVar} env var`);
      }
      if (!hasClientSecret) {
        throw new Error(`MCP connector requires the ${this.clientSecretEnvVar} env var`);
      }
    } else if (hasClientId !== hasClientSecret) {
      throw new Error(
        `MCP connector: set both ${this.clientIdEnvVar} and ${this.clientSecretEnvVar}, or neither ` +
          '(to auto-register an OAuth client via DCR)'
      );
    } else if (!hasClientId && !this.uiUrl) {
      throw new Error('MCP connector requires uiUrl to auto-register an OAuth client via DCR');
    } else if (!hasClientId) {
      try {
        new URL(this.uiUrl);
      } catch {
        throw new Error(`MCP connector: uiUrl '${this.uiUrl}' is not a valid URL`);
      }
    }

    if (!this.displayName || !this.authorizeUrl || !this.tokenUrl) {
      throw new Error(
        `MCP connector has no defaults for provider '${this.provider}' - set displayName, authorizeUrl and tokenUrl`
      );
    }
    if (!this.upstream.host || !this.upstream.port) {
      throw new Error('MCP connector requires upstream.host and upstream.port');
    }
    if (!this.jwtIssuer) {
      throw new Error('MCP connector requires jwt.issuer');
    }
    return true;
  }

  get labels() {
    return {
      'app.kubernetes.io/managed-by': 'agentgateway-demo',
      'agentgateway.dev/feature': this.name,
    };
  }

  async deploy() {
    this.log(`Configuring ${this.displayName} MCP connector '${this.backendName}'...`, 'info');

    await this.resolveCredentials();
    await this.deployClientSecret();
    await this.deployBackend();
    await this.deployHTTPRoute();
    await this.deployJwtPolicy();

    this.log(`${this.displayName} MCP connector available at ${this.pathPrefix}`, 'success');
  }

  redirectUri() {
    return `${this.uiUrl}/api/connectors/v1/callback`;
  }

  canonicalScope() {
    return [...this.scopes].sort().join(' ');
  }

  /**
   * Resolves this.clientId/this.clientSecret before any resource is rendered:
   * - dryRun: never touches the network or reads the cache Secret; just renders a placeholder
   *   so the preview shows DCR would run, without actually running it.
   * - Explicit env vars set: used as-is, exactly as before this feature supported DCR. The
   *   DCR cache Secret is left untouched either way, so unsetting the env vars later falls
   *   back to whatever was last cached instead of forcing a fresh registration.
   * - Otherwise, for a DCR-capable provider: reuse the cached registration if it's still
   *   fresh for the current config, else register a new client and cache it.
   *
   * Known limitation: two concurrent deploys with no existing cache could each register a
   * client, orphaning one - acceptable for this demo kit, no locking added. The same applies
   * if registration succeeds but writing the cache Secret then fails: the next deploy registers
   * a fresh client instead of reusing the now-orphaned one.
   */
  async resolveCredentials() {
    if (this.dryRun) {
      if (this.dcrCapable && !(this.clientId && this.clientSecret)) {
        this.clientId = this.clientId || '<auto-registered via DCR>';
        this._dryRunYaml?.push(
          `# ${this.displayName}: ${this.clientIdEnvVar}/${this.clientSecretEnvVar} not both set - ` +
            `would auto-register an OAuth client via DCR and cache it in Secret '${this.dcrRegistrationSecretName}'`
        );
      }
      return;
    }

    if (this.clientId && this.clientSecret) {
      return;
    }
    if (!this.dcrCapable) {
      // validate() already guaranteed both env vars are set for non-DCR providers.
      return;
    }

    const { authorizationServer, registrationEndpoint } = await this.discoverDcrEndpoints();
    const fingerprint = computeDcrFingerprint({
      authorizationServer,
      redirectUri: this.redirectUri(),
      scopes: this.scopes,
      grantTypes: DCR_GRANT_TYPES,
      tokenEndpointAuthMethod: DCR_TOKEN_ENDPOINT_AUTH_METHOD,
    });
    const cached = await this.readDcrRegistration();

    if (dcrRegistrationIsFresh(cached, fingerprint)) {
      this.clientId = cached.clientId;
      this.clientSecret = cached.clientSecret;
      this.log(
        `Reusing cached ${this.displayName} DCR registration '${this.dcrRegistrationSecretName}'`,
        'info'
      );
      return;
    }

    this.log(`Registering a new ${this.displayName} OAuth client via DCR...`, 'info');
    const registration = await this.registerDcrClient(registrationEndpoint);
    this.clientId = registration.clientId;
    this.clientSecret = registration.clientSecret;
    await this.writeDcrRegistration({ ...registration, authorizationServer, fingerprint });
  }

  async httpGetJson(url) {
    let result;
    try {
      result = await CommandRunner.run('curl', ['-sSf', url]);
    } catch (error) {
      throw new Error(`DCR discovery request to ${url} failed: ${error.message}`);
    }
    try {
      return JSON.parse(result.stdout || '{}');
    } catch {
      throw new Error(`DCR discovery request to ${url} did not return valid JSON`);
    }
  }

  /**
   * RFC 9728 protected-resource metadata -> RFC 8414 authorization server metadata, verifying
   * the discovered authorize/token endpoints actually match this provider's configured ones
   * before registering a client against them.
   */
  async discoverDcrEndpoints() {
    const resourceMetadataUrl = `https://${this.upstream.host}/.well-known/oauth-protected-resource${this.upstream.path}`;
    const resourceMetadata = await this.httpGetJson(resourceMetadataUrl);
    const authorizationServer = resourceMetadata?.authorization_servers?.[0];
    if (!authorizationServer) {
      throw new Error(
        `DCR discovery failed at ${resourceMetadataUrl}: no authorization_servers in response`
      );
    }

    const asUrl = new URL(authorizationServer);
    const asMetadataUrl = `${asUrl.origin}/.well-known/oauth-authorization-server${asUrl.pathname}`;
    const asMetadata = await this.httpGetJson(asMetadataUrl);
    const registrationEndpoint = asMetadata?.registration_endpoint;
    if (!registrationEndpoint) {
      throw new Error(
        `DCR discovery failed at ${asMetadataUrl}: no registration_endpoint in response`
      );
    }
    if (
      asMetadata.authorization_endpoint !== this.authorizeUrl ||
      asMetadata.token_endpoint !== this.tokenUrl
    ) {
      throw new Error(
        `Discovered ${this.displayName} OAuth endpoints (${asMetadata.authorization_endpoint}, ${asMetadata.token_endpoint}) ` +
          `don't match the configured ones (${this.authorizeUrl}, ${this.tokenUrl}) - refusing to register ` +
          'against an unexpected authorization server'
      );
    }

    return { authorizationServer, registrationEndpoint };
  }

  async registerDcrClient(registrationEndpoint) {
    const body = JSON.stringify({
      client_name: `agw-demo-${new URL(this.uiUrl).host}`,
      redirect_uris: [this.redirectUri()],
      grant_types: DCR_GRANT_TYPES,
      response_types: DCR_RESPONSE_TYPES,
      token_endpoint_auth_method: DCR_TOKEN_ENDPOINT_AUTH_METHOD,
      scope: this.canonicalScope(),
    });

    let result;
    try {
      result = await CommandRunner.run(
        'curl',
        [
          '-sSf',
          '-X',
          'POST',
          '-H',
          'Content-Type: application/json',
          '--data-binary',
          '@-',
          registrationEndpoint,
        ],
        { input: body }
      );
    } catch (error) {
      // error.message is already redacted by CommandRunner, so it's safe to surface - and
      // curl -f means a failed registration's response body (which would hold the
      // client_secret on success) never reaches stdout or this error message at all.
      throw new Error(`DCR registration at ${registrationEndpoint} failed: ${error.message}`);
    }

    let registration;
    try {
      registration = JSON.parse(result.stdout || '{}');
    } catch {
      throw new Error(`DCR registration at ${registrationEndpoint} did not return valid JSON`);
    }
    if (!registration.client_id || !registration.client_secret) {
      throw new Error(
        `DCR registration at ${registrationEndpoint} did not return a client_id/client_secret`
      );
    }

    this.log(
      `Registered a new ${this.displayName} OAuth client '${registration.client_id}' via DCR`,
      'info'
    );
    return {
      clientId: registration.client_id,
      clientSecret: registration.client_secret,
      clientSecretExpiresAt: registration.client_secret_expires_at || 0,
    };
  }

  async readDcrRegistration() {
    const result = await KubernetesHelper.kubectl(
      ['get', 'secret', this.dcrRegistrationSecretName, '-n', this.namespace, '-o', 'json'],
      { ignoreError: true }
    );
    if (result.exitCode !== 0) {
      if (/NotFound/i.test(result.stderr || '')) return null;
      // Anything else (RBAC denial, transient API error, wrong context) must not be treated as
      // "nothing cached" - that would silently register another permanent, unrevokable client.
      throw new Error(
        `Failed to read cached DCR registration '${this.dcrRegistrationSecretName}': ` +
          (result.stderr || result.message || `kubectl exited ${result.exitCode}`)
      );
    }

    const secret = JSON.parse(result.stdout);
    const data = secret.data || {};
    const decode = key => (data[key] ? Buffer.from(data[key], 'base64').toString('utf8') : '');
    const clientId = decode('client_id');
    const clientSecret = decode('client_secret');
    if (!clientId || !clientSecret) return null;
    return {
      clientId,
      clientSecret,
      fingerprint: decode('fingerprint'),
      clientSecretExpiresAt: decode('client_secret_expires_at'),
    };
  }

  /**
   * Deliberately NOT applied via applyResource()/this.labels: cleanup()'s deleteByLabel sweep
   * must never remove this cache, since Atlassian's DCR has no revoke endpoint and every
   * registration is permanent - losing the cache just orphans a new client on every redeploy.
   */
  async writeDcrRegistration({
    clientId,
    clientSecret,
    clientSecretExpiresAt,
    authorizationServer,
    fingerprint,
  }) {
    const yamlContent = yaml.dump(
      {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: {
          name: this.dcrRegistrationSecretName,
          namespace: this.namespace,
          labels: { 'app.kubernetes.io/managed-by': 'agentgateway-demo' },
        },
        stringData: {
          client_id: clientId,
          client_secret: clientSecret,
          client_secret_expires_at: String(clientSecretExpiresAt || 0),
          authorization_server: authorizationServer,
          fingerprint,
        },
      },
      { lineWidth: -1, indent: 2 }
    );
    await KubernetesHelper.applyYaml(yamlContent);
    this.log(`DCR registration cached in Secret '${this.dcrRegistrationSecretName}'`, 'info');
  }

  async deployClientSecret() {
    if (this.dryRun) {
      const placeholder =
        this.dcrCapable && !this.clientSecret
          ? '<auto-registered via DCR>'
          : `<set ${this.clientSecretEnvVar}>`;
      await this.applyResource({
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name: this.secretName, namespace: this.namespace, labels: this.labels },
        stringData: { client_secret: placeholder },
      });
      return;
    }

    // Must live in the backend's own namespace - clientSecretRef has no namespace field.
    await KubernetesHelper.createSecretFromLiteral(
      this.namespace,
      this.secretName,
      'client_secret',
      this.clientSecret,
      this.spinner,
      {
        ...this.labels,
        ...(this.deploymentId ? { 'agentgateway.dev/deployment': this.deploymentId } : {}),
      }
    );
    this.log(`Secret '${this.secretName}' created`, 'info');
  }

  buildConnector() {
    const oauth = {
      authorizeUrl: this.authorizeUrl,
      tokenEndpoint: { url: this.tokenUrl },
      client: {
        static: {
          clientId: this.clientId,
          auth: {
            ...(this.authMethod && { method: this.authMethod }),
            clientSecretRef: { name: this.secretName, key: 'client_secret' },
          },
        },
      },
      scopes: this.scopes,
      ...(this.pkce && { pkce: this.pkce }),
    };

    return {
      displayName: this.displayName,
      ...(this.description && { description: this.description }),
      ...(this.iconUrl && { iconUrl: this.iconUrl }),
      oauth,
    };
  }

  async deployBackend() {
    const { host, port, path } = this.upstream;

    await this.applyResource({
      apiVersion: `${BACKEND_API_GROUP[this.edition]}/v1alpha1`,
      kind: BACKEND_KIND[this.edition],
      metadata: { name: this.backendName, namespace: this.namespace, labels: this.labels },
      spec: {
        entMcp: {
          targets: [
            {
              name: this.provider,
              static: {
                host,
                port,
                protocol: 'StreamableHTTP',
                ...(path && { path }),
                policies: { tls: { sni: host } },
              },
            },
          ],
        },
        policies: {
          entConnector: this.buildConnector(),
        },
      },
    });
    this.log(`${BACKEND_KIND[this.edition]} '${this.backendName}' created`, 'info');
  }

  async deployHTTPRoute() {
    const gatewayRef = FeatureManager.getGatewayRef();

    await this.applyResource({
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: this.routeName, namespace: this.namespace, labels: this.labels },
      spec: {
        parentRefs: [{ name: gatewayRef.name, namespace: gatewayRef.namespace }],
        rules: [
          {
            matches: [{ path: { type: 'PathPrefix', value: this.pathPrefix } }],
            backendRefs: [
              {
                name: this.backendName,
                group: BACKEND_API_GROUP[this.edition],
                kind: BACKEND_KIND[this.edition],
              },
            ],
          },
        ],
      },
    });
    this.log(`HTTPRoute '${this.routeName}' created at ${this.pathPrefix}`, 'info');
  }

  async deployJwtPolicy() {
    await this.applyResource({
      apiVersion: policyApiVersion(this.edition),
      kind: POLICY_KIND[this.edition],
      metadata: { name: this.policyName, namespace: this.namespace, labels: this.labels },
      spec: {
        targetRefs: [
          { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: this.routeName },
        ],
        traffic: {
          jwtAuthentication: {
            mode: 'Strict',
            providers: [
              {
                issuer: this.jwtIssuer,
                ...(this.jwtAudiences && { audiences: this.jwtAudiences }),
                jwks: { remote: { url: this.jwksUrl } },
              },
            ],
          },
        },
      },
    });
    this.log(`${POLICY_KIND[this.edition]} '${this.policyName}' requires a JWT`, 'info');
  }

  async cleanup() {
    this.log(`Cleaning up MCP connector '${this.backendName}'...`, 'info');

    await this.deleteByLabel(POLICY_KIND[this.edition], this.labels);
    await this.deleteByLabel('HTTPRoute', this.labels);
    await this.deleteByLabel(BACKEND_KIND[this.edition], this.labels);
    await this.deleteByLabel('Secret', this.labels);
    // The DCR registration cache (this.dcrRegistrationSecretName) is deliberately not deleted
    // here - see writeDcrRegistration() above.

    this.log('MCP connector cleaned up', 'success');
  }
}
