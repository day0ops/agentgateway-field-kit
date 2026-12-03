import { Feature, KEYCLOAK_ADMIN_ENV_VARS } from '../../src/lib/feature.js';
import { CommandRunner, KubernetesHelper } from '../../src/lib/common.js';
import { EDITION_OCI_REGISTRY } from '../../src/lib/editions.js';

const AGENTGATEWAY_NAMESPACE = process.env.AGENTGATEWAY_NAMESPACE || 'agentgateway-system';
const AGENTGATEWAY_RELEASE = process.env.AGENTGATEWAY_RELEASE || 'enterprise-agentgateway';
const AGENTGATEWAY_CRDS_RELEASE =
  process.env.AGENTGATEWAY_CRDS_RELEASE || 'enterprise-agentgateway-crds';
const AGENTGATEWAY_CHART = 'enterprise-agentgateway';
const AGENTGATEWAY_CRDS_CHART = 'enterprise-agentgateway-crds';
const ENTERPRISE_AGENTGATEWAY_LICENSE = process.env.ENTERPRISE_AGENTGATEWAY_LICENSE;
const IDENTITY_DEPLOYMENT = 'enterprise-agentgateway-identity';

/**
 * Identity Service Feature
 *
 * Turns on the enterprise identity service (Deployment `enterprise-agentgateway-identity`,
 * port 7778) that stores per-user upstream OAuth grants for MCP connectors, and the AGW UI's
 * Connectors page that fronts it (the UI backend proxies /api/connectors/v1/* to port 7778).
 *
 * Reference: https://docs.solo.io/agentgateway/kubernetes/latest/documentation/install/identity-service/setup/
 *
 * This feature:
 * - Helm-upgrades the CRDs release with installIdentityConfigCRD=true
 * - Creates the database URL Secret and the singleton EnterpriseIdentityConfig `default`
 * - Helm-upgrades the main release with identity.enabled=true and ui.features.connectors=true
 * - Via the Keycloak admin API: creates the agent test client and adds a dedicated
 *   audience mapper to it and to the AGW UI frontend client
 *
 * It does not deploy Postgres - compose a `postgres` step before it and pass its URL.
 *
 * Configuration:
 * {
 *   database: {
 *     postgres: {
 *       url: string,                 // postgres://user:pass@host:5432/db?sslmode=disable (required)
 *     },
 *     secretName: string,            // Secret holding `url` (default: 'enterprise-agentgateway-identity-db')
 *   },
 *   kekSecretName: string,           // KEK Secret, auto-created by the identity service if absent
 *                                    // (default: 'enterprise-agentgateway-identity-kek')
 *   keycloak: {
 *     url: string,                   // Public Keycloak base URL, e.g. https://keycloak.example.com (required)
 *     realm: string,                 // Realm the AGW UI authenticates against (default: 'agw-ui')
 *   },
 *   audience: string,                // Audience the identity service requires (default: 'agentgateway-connectors')
 *   admins: {
 *     claim: string,                 // Token claim identifying identity-service admins (default: 'Groups')
 *     values: Array<string>,         // Matching claim values (default: ['admins'])
 *   },
 *   uiUrl: string,                   // Public AGW UI base URL, e.g. https://agw-ui.example.com (required)
 *   agentClientId: string,           // Public PKCE client for agent tokens (default: 'agw-connectors-agent')
 *   audienceClients: Array<string>,  // Existing clients also granted the audience
 *                                    // (default: ['enterprise-agentgateway-ui'], the UI frontend client)
 * }
 */
export class IdentityServiceFeature extends Feature {
  static SUPPORTED_EDITIONS = ['enterprise'];

  constructor(name, config) {
    super(name, config);

    this.dbUrl = config.database?.postgres?.url || '';
    this.dbSecretName = config.database?.secretName || 'enterprise-agentgateway-identity-db';
    this.kekSecretName = config.kekSecretName || 'enterprise-agentgateway-identity-kek';

    const kc = config.keycloak || {};
    this.keycloakUrl = (kc.url || '').replace(/\/$/, '');
    this.realm = kc.realm || 'agw-ui';
    this.issuer = `${this.keycloakUrl}/realms/${this.realm}`;

    // Keycloak's generic `account` audience is on every client's tokens, so trusting it
    // would let any client in the realm call the connectors API.
    this.audience = config.audience || 'agentgateway-connectors';
    this.adminClaim = config.admins?.claim || 'Groups';
    this.adminValues = config.admins?.values || ['admins'];

    this.uiUrl = (config.uiUrl || '').replace(/\/$/, '');
    this.agentClientId = config.agentClientId || 'agw-connectors-agent';
    this.audienceClients = config.audienceClients || ['enterprise-agentgateway-ui'];

    this.adminUsername = process.env.KEYCLOAK_ADMIN_USERNAME || '';
    this.adminPassword = process.env.KEYCLOAK_ADMIN_PASSWORD || '';
  }

  getFeaturePath() {
    return 'identity-service';
  }

  envVars() {
    return KEYCLOAK_ADMIN_ENV_VARS;
  }

  validate() {
    if (!this.dbUrl) {
      throw new Error('Identity service requires database.postgres.url');
    }
    if (!this.keycloakUrl) {
      throw new Error('Identity service requires keycloak.url');
    }
    if (!this.uiUrl) {
      throw new Error('Identity service requires uiUrl');
    }
    if (!this.adminUsername || !this.adminPassword) {
      throw new Error(
        'Identity service requires KEYCLOAK_ADMIN_USERNAME and KEYCLOAK_ADMIN_PASSWORD env vars'
      );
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
    this.log('Enabling the identity service...', 'info');

    await this.upgradeRelease(AGENTGATEWAY_CRDS_RELEASE, AGENTGATEWAY_CRDS_CHART, [
      'installIdentityConfigCRD=true',
    ]);
    await this.deployDatabaseSecret();
    await this.deployIdentityConfig();
    await this.upgradeRelease(AGENTGATEWAY_RELEASE, AGENTGATEWAY_CHART, [
      'identity.enabled=true',
      'ui.features.connectors=true',
    ]);

    if (!this.dryRun) {
      await KubernetesHelper.waitForDeployment(
        AGENTGATEWAY_NAMESPACE,
        IDENTITY_DEPLOYMENT,
        300,
        this.spinner
      );
      await this.configureKeycloak();
    }

    this.log('Identity service enabled', 'success');
  }

  async getInstalledChartVersion(release, chart) {
    const result = await KubernetesHelper.helm([
      'list',
      '-n',
      AGENTGATEWAY_NAMESPACE,
      '--filter',
      `^${release}$`,
      '-o',
      'json',
    ]);
    const [installed] = JSON.parse(result.stdout || '[]');
    const version = installed?.chart?.match(new RegExp(`^${chart}-(.+)$`))?.[1];
    if (!version) {
      throw new Error(`Helm release '${release}' not found in ${AGENTGATEWAY_NAMESPACE}`);
    }
    return version;
  }

  /**
   * Helm-upgrades an existing shared release in place, pinned to its installed version.
   * @param {string} release - Helm release name
   * @param {string} chart - Chart name under the enterprise OCI registry
   * @param {Array<string>} setValues - `key=value` pairs passed via --set
   */
  async upgradeRelease(release, chart, setValues) {
    const setArgs = setValues.flatMap(v => ['--set', v]);

    if (this.dryRun) {
      this._dryRunYaml.push(
        [
          `# Helm upgrade: ${release}`,
          `# helm upgrade ${release} ${EDITION_OCI_REGISTRY.enterprise}/${chart} --reuse-values \\`,
          `#   ${setArgs.join(' ')}`,
        ].join('\n')
      );
      return;
    }

    this.log(`Upgrading Helm release '${release}' (${setValues.join(', ')})...`, 'info');
    const version = await this.getInstalledChartVersion(release, chart);

    // --reuse-values is mandatory: these are shared releases, and a plain upgrade would
    // reset every setting the profile and other usecases applied back to chart defaults.
    const helmArgs = [
      'upgrade',
      release,
      `${EDITION_OCI_REGISTRY.enterprise}/${chart}`,
      '--namespace',
      AGENTGATEWAY_NAMESPACE,
      '--version',
      version,
      '--reuse-values',
      ...setArgs,
      '--wait',
      '--timeout',
      '5m',
    ];
    if (release === AGENTGATEWAY_RELEASE && ENTERPRISE_AGENTGATEWAY_LICENSE) {
      helmArgs.push('--set', `licensing.licenseKey=${ENTERPRISE_AGENTGATEWAY_LICENSE}`);
    }

    await KubernetesHelper.helm(helmArgs);
  }

  async deployDatabaseSecret() {
    await this.applyResource({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: this.dbSecretName,
        namespace: AGENTGATEWAY_NAMESPACE,
        labels: this.labels,
      },
      type: 'Opaque',
      stringData: { url: this.dbUrl },
    });
  }

  async deployIdentityConfig() {
    await this.applyResource({
      apiVersion: 'enterpriseagentgateway.solo.io/v1alpha1',
      kind: 'EnterpriseIdentityConfig',
      metadata: {
        name: 'default',
        namespace: AGENTGATEWAY_NAMESPACE,
        labels: this.labels,
      },
      spec: {
        database: {
          postgres: {
            secretRef: { name: this.dbSecretName, key: 'url' },
          },
        },
        crypto: {
          kek: {
            secretRef: { name: this.kekSecretName },
          },
        },
        trust: {
          issuers: [
            {
              issuer: this.issuer,
              jwks: {
                remote: {
                  url: `${this.issuer}/protocol/openid-connect/certs`,
                },
              },
              audiences: [this.audience],
            },
          ],
          admins: [
            {
              issuer: this.issuer,
              claim: this.adminClaim,
              values: this.adminValues,
            },
          ],
        },
        connectors: {
          publicBaseUrl: `${this.uiUrl}/api`,
          ui: {
            baseUrl: `${this.uiUrl}/connectors`,
          },
        },
      },
    });
    this.log("EnterpriseIdentityConfig 'default' applied", 'info');
  }

  /**
   * Calls the Keycloak admin REST API. Throws on any non-2xx except 409 (already exists).
   * @returns {Promise<any>} Parsed JSON body, or null for empty responses
   */
  async kcApi(method, path, token, body) {
    const args = [
      '-sS',
      '-X',
      method,
      '-H',
      `Authorization: Bearer ${token}`,
      '-H',
      'Content-Type: application/json',
      '-w',
      '\n%{http_code}',
    ];
    if (body) args.push('-d', JSON.stringify(body));
    args.push(`${this.keycloakUrl}/admin/realms/${this.realm}${path}`);

    const result = await CommandRunner.run('curl', args);
    const lines = (result.stdout || '').trimEnd().split('\n');
    const status = Number(lines.pop());
    const text = lines.join('\n');
    if (status === 409) return null;
    if (status < 200 || status >= 300) {
      throw new Error(`Keycloak ${method} ${path} failed with HTTP ${status}: ${text}`);
    }
    return text ? JSON.parse(text) : null;
  }

  async getKeycloakAdminToken() {
    // Credentials go in on stdin, not argv - argv ends up in execa's error message on
    // failure, and only licensing.licenseKey= is redacted there.
    const body = new URLSearchParams({
      username: this.adminUsername,
      password: this.adminPassword,
      grant_type: 'password',
      client_id: 'admin-cli',
    }).toString();

    const result = await CommandRunner.run(
      'curl',
      [
        '-sSf',
        '-X',
        'POST',
        '-H',
        'Content-Type: application/x-www-form-urlencoded',
        '--data-binary',
        '@-',
        `${this.keycloakUrl}/realms/master/protocol/openid-connect/token`,
      ],
      { input: body }
    );
    const token = JSON.parse(result.stdout || '{}').access_token;
    if (!token) {
      throw new Error('Could not obtain a Keycloak admin token');
    }
    return token;
  }

  async findClient(token, clientId) {
    const clients = await this.kcApi(
      'GET',
      `/clients?clientId=${encodeURIComponent(clientId)}`,
      token
    );
    return clients?.[0] || null;
  }

  async configureKeycloak() {
    this.log(`Configuring Keycloak realm '${this.realm}' for connectors...`, 'info');
    const token = await this.getKeycloakAdminToken();

    if (!(await this.findClient(token, this.agentClientId))) {
      // Public PKCE client for the usecase's browser-login tests, whose callback server
      // listens on a random localhost port.
      await this.kcApi('POST', '/clients', token, {
        clientId: this.agentClientId,
        name: 'Agentgateway connectors agent',
        enabled: true,
        publicClient: true,
        standardFlowEnabled: true,
        directAccessGrantsEnabled: false,
        redirectUris: ['http://localhost:*'],
        webOrigins: ['*'],
        attributes: { 'pkce.code.challenge.method': 'S256' },
      });
      this.log(`Keycloak client '${this.agentClientId}' created`, 'info');
    }

    for (const clientId of [this.agentClientId, ...this.audienceClients]) {
      await this.ensureAudienceMapper(token, clientId);
    }
  }

  async ensureAudienceMapper(token, clientId) {
    const client = await this.findClient(token, clientId);
    if (!client) {
      throw new Error(`Keycloak client '${clientId}' not found in realm '${this.realm}'`);
    }

    const mappersPath = `/clients/${client.id}/protocol-mappers/models`;
    const mappers = (await this.kcApi('GET', mappersPath, token)) || [];
    if (mappers.some(m => m.name === this.audience)) {
      this.log(`Audience '${this.audience}' already on client '${clientId}'`, 'info');
      return;
    }

    await this.kcApi('POST', mappersPath, token, {
      name: this.audience,
      protocol: 'openid-connect',
      protocolMapper: 'oidc-audience-mapper',
      config: {
        'included.custom.audience': this.audience,
        'access.token.claim': 'true',
        'id.token.claim': 'false',
      },
    });
    this.log(`Audience '${this.audience}' granted to client '${clientId}'`, 'info');
  }

  /**
   * Best-effort: remove the audience mapper and agent client this feature created.
   * Mirrors mcp-auth's revokeAudienceMappers - a shared client may already be gone or
   * unreachable, and the identity service is being disabled anyway, so failures here
   * are hygiene, not a correctness problem.
   */
  async revokeKeycloak() {
    let token;
    try {
      token = await this.getKeycloakAdminToken();
    } catch {
      return;
    }

    for (const clientId of [this.agentClientId, ...this.audienceClients]) {
      try {
        const client = await this.findClient(token, clientId);
        if (!client) continue;
        const mappersPath = `/clients/${client.id}/protocol-mappers/models`;
        const mappers = (await this.kcApi('GET', mappersPath, token)) || [];
        const match = mappers.find(m => m.name === this.audience);
        if (match) {
          await this.kcApi('DELETE', `${mappersPath}/${match.id}`, token);
          this.log(`Audience '${this.audience}' revoked from client '${clientId}'`, 'info');
        }
      } catch {
        // best-effort
      }
    }

    try {
      const agentClient = await this.findClient(token, this.agentClientId);
      if (agentClient) {
        await this.kcApi('DELETE', `/clients/${agentClient.id}`, token);
        this.log(`Keycloak client '${this.agentClientId}' deleted`, 'info');
      }
    } catch {
      // best-effort
    }
  }

  async cleanup() {
    this.log('Cleaning up identity service config...', 'info');
    await this.deleteResource('EnterpriseIdentityConfig', 'default', AGENTGATEWAY_NAMESPACE);
    await this.deleteResource('Secret', this.dbSecretName, AGENTGATEWAY_NAMESPACE);
    if (!this.dryRun) {
      await this.revokeKeycloak();
    }
    // Matches token-exchange's cleanup convention: flip the feature flag back off via Helm
    // rather than leaving the identity service running with no config behind it. Leaves
    // installIdentityConfigCRD alone - that's a CRD-chart flag shared by every usecase that
    // uses this CRD, and toggling it false deletes the CRD (and every EnterpriseIdentityConfig).
    await this.upgradeRelease(AGENTGATEWAY_RELEASE, AGENTGATEWAY_CHART, [
      'identity.enabled=false',
      'ui.features.connectors=false',
    ]);
    this.log('Identity service config cleaned up', 'success');
  }
}
