import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import * as yaml from 'js-yaml';
import '../../features/index.js';
import { FeatureManager } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import {
  McpConnectorFeature,
  computeDcrFingerprint,
  dcrRegistrationIsFresh,
} from '../../features/mcp-connector/index.js';

const ISSUER = 'https://keycloak.example.com/realms/agw-ui';
const CONFIG = { namespace: 'agentgateway-system', provider: 'github', jwt: { issuer: ISSUER } };

function findDoc(docs, kind, name) {
  return docs
    .filter(d => !d.startsWith('#'))
    .map(d => yaml.load(d))
    .find(d => d.kind === kind && d.metadata.name === name);
}

async function deploy(config = CONFIG) {
  return FeatureManager.deploy('mcp-connector', config, { dryRun: true });
}

describe('McpConnectorFeature github provider', () => {
  beforeEach(() => {
    process.env.AGW_DEMO_GITHUB_CONNECTOR_CLIENT_ID = 'test-client-id';
  });
  afterEach(() => {
    delete process.env.AGW_DEMO_GITHUB_CONNECTOR_CLIENT_ID;
  });

  test('backend targets GitHub hosted MCP server over TLS via entMcp', async () => {
    const docs = await deploy();
    const backend = findDoc(docs, 'EnterpriseAgentgatewayBackend', 'github-connector');
    expect(backend.spec.mcp).toBeUndefined();
    expect(backend.spec.entMcp.targets).toEqual([
      {
        name: 'github',
        static: {
          host: 'api.githubcopilot.com',
          port: 443,
          protocol: 'StreamableHTTP',
          path: '/mcp/',
          policies: { tls: { sni: 'api.githubcopilot.com' } },
        },
      },
    ]);
  });

  test('declares a backend-wide entConnector with GitHub OAuth defaults', async () => {
    const docs = await deploy();
    const backend = findDoc(docs, 'EnterpriseAgentgatewayBackend', 'github-connector');
    expect(backend.spec.policies.entConnector).toEqual({
      displayName: 'GitHub',
      description: 'Read repositories and issues on your behalf.',
      iconUrl: 'https://github.githubassets.com/favicons/favicon.svg',
      oauth: {
        authorizeUrl: 'https://github.com/login/oauth/authorize',
        tokenEndpoint: { url: 'https://github.com/login/oauth/access_token' },
        client: {
          static: {
            clientId: 'test-client-id',
            auth: {
              method: 'client_secret_post',
              clientSecretRef: { name: 'github-connector-oauth-client', key: 'client_secret' },
            },
          },
        },
        scopes: ['read:user', 'repo'],
      },
    });
  });

  test('pkce is only emitted when configured', async () => {
    const docs = await deploy({ ...CONFIG, pkce: 'publicOnly' });
    const backend = findDoc(docs, 'EnterpriseAgentgatewayBackend', 'github-connector');
    expect(backend.spec.policies.entConnector.oauth.pkce).toBe('publicOnly');
  });

  test('client secret Secret lives in the backend namespace and never holds the real value', async () => {
    process.env.AGW_DEMO_GITHUB_CONNECTOR_CLIENT_SECRET = 'real-secret-value';
    try {
      const docs = await deploy();
      const secret = findDoc(docs, 'Secret', 'github-connector-oauth-client');
      const backend = findDoc(docs, 'EnterpriseAgentgatewayBackend', 'github-connector');
      expect(secret.metadata.namespace).toBe(backend.metadata.namespace);
      expect(secret.stringData).toEqual({
        client_secret: '<set AGW_DEMO_GITHUB_CONNECTOR_CLIENT_SECRET>',
      });
    } finally {
      delete process.env.AGW_DEMO_GITHUB_CONNECTOR_CLIENT_SECRET;
    }
  });

  test('route exposes the backend at /github-connector', async () => {
    const docs = await deploy();
    const route = findDoc(docs, 'HTTPRoute', 'github-connector');
    expect(route.spec.rules[0].matches).toEqual([
      { path: { type: 'PathPrefix', value: '/github-connector' } },
    ]);
    expect(route.spec.rules[0].backendRefs).toEqual([
      {
        name: 'github-connector',
        group: 'enterpriseagentgateway.solo.io',
        kind: 'EnterpriseAgentgatewayBackend',
      },
    ]);
  });

  test('route requires a JWT from the configured issuer', async () => {
    const docs = await deploy();
    const policy = findDoc(docs, 'EnterpriseAgentgatewayPolicy', 'github-connector-jwt');
    expect(policy.spec.targetRefs).toEqual([
      { group: 'gateway.networking.k8s.io', kind: 'HTTPRoute', name: 'github-connector' },
    ]);
    expect(policy.spec.traffic.jwtAuthentication).toEqual({
      mode: 'Strict',
      providers: [
        {
          issuer: ISSUER,
          jwks: { remote: { url: `${ISSUER}/protocol/openid-connect/certs` } },
        },
      ],
    });
  });
});

describe('McpConnectorFeature atlassian provider', () => {
  const ATLASSIAN_CONFIG = { ...CONFIG, provider: 'atlassian' };

  beforeEach(() => {
    process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_ID = 'test-client-id';
  });
  afterEach(() => {
    delete process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_ID;
  });

  test('backend targets the authv2 Atlassian hosted MCP server over TLS via entMcp', async () => {
    const docs = await deploy(ATLASSIAN_CONFIG);
    const backend = findDoc(docs, 'EnterpriseAgentgatewayBackend', 'atlassian-connector');
    expect(backend.spec.entMcp.targets).toEqual([
      {
        name: 'atlassian',
        static: {
          host: 'mcp.atlassian.com',
          port: 443,
          protocol: 'StreamableHTTP',
          path: '/v1/mcp/authv2',
          policies: { tls: { sni: 'mcp.atlassian.com' } },
        },
      },
    ]);
  });

  test('declares a backend-wide entConnector pointed at the auth.atlassian.com tenant, not mcp.atlassian.com/v1/authorize', async () => {
    const docs = await deploy(ATLASSIAN_CONFIG);
    const backend = findDoc(docs, 'EnterpriseAgentgatewayBackend', 'atlassian-connector');
    expect(backend.spec.policies.entConnector.oauth).toEqual({
      authorizeUrl: 'https://auth.atlassian.com/authorize',
      tokenEndpoint: { url: 'https://auth.atlassian.com/oauth/token' },
      client: {
        static: {
          clientId: 'test-client-id',
          auth: {
            method: 'client_secret_post',
            clientSecretRef: { name: 'atlassian-connector-oauth-client', key: 'client_secret' },
          },
        },
      },
      scopes: [
        'read:me',
        'read:account',
        'offline_access',
        'email',
        'read:jira-work',
        'write:jira-work',
      ],
    });
  });

  test('dry-run with no env vars set renders a DCR auto-registration placeholder, no network/Secret reads', async () => {
    delete process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_ID;
    const docs = await deploy({ ...ATLASSIAN_CONFIG, uiUrl: 'https://agw-ui.example.com' });
    const backend = findDoc(docs, 'EnterpriseAgentgatewayBackend', 'atlassian-connector');
    expect(backend.spec.policies.entConnector.oauth.client.static.clientId).toBe(
      '<auto-registered via DCR>'
    );
    expect(docs.some(d => d.includes('would auto-register an OAuth client via DCR'))).toBe(true);
  });
});

describe('McpConnectorFeature validation', () => {
  test('is enterprise-only', () => {
    expect(FeatureManager.getSupportedEditions('mcp-connector')).toEqual(['enterprise']);
  });

  test('requires the provider-scoped client ID env var', () => {
    delete process.env.AGW_DEMO_GITHUB_CONNECTOR_CLIENT_ID;
    const feature = new McpConnectorFeature('mcp-connector', CONFIG);
    expect(() => feature.validate()).toThrow(/AGW_DEMO_GITHUB_CONNECTOR_CLIENT_ID/);
  });

  test('rejects providers without defaults unless OAuth endpoints are given', () => {
    process.env.AGW_DEMO_ACME_CONNECTOR_CLIENT_ID = 'id';
    process.env.AGW_DEMO_ACME_CONNECTOR_CLIENT_SECRET = 'secret';
    try {
      const feature = new McpConnectorFeature('mcp-connector', { ...CONFIG, provider: 'acme' });
      expect(() => feature.validate()).toThrow(/no defaults for provider 'acme'/);
    } finally {
      delete process.env.AGW_DEMO_ACME_CONNECTOR_CLIENT_ID;
      delete process.env.AGW_DEMO_ACME_CONNECTOR_CLIENT_SECRET;
    }
  });

  test('does not require env vars for the atlassian (DCR-capable) provider', () => {
    delete process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_ID;
    delete process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_SECRET;
    const feature = new McpConnectorFeature('mcp-connector', {
      ...CONFIG,
      provider: 'atlassian',
      uiUrl: 'https://agw-ui.example.com',
    });
    expect(() => feature.validate()).not.toThrow();
  });

  test('requires uiUrl for atlassian when falling back to DCR', () => {
    delete process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_ID;
    delete process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_SECRET;
    const feature = new McpConnectorFeature('mcp-connector', { ...CONFIG, provider: 'atlassian' });
    expect(() => feature.validate()).toThrow(/uiUrl/);
  });

  test('rejects setting only one of the atlassian client env vars', () => {
    process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_ID = 'only-id';
    delete process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_SECRET;
    try {
      const feature = new McpConnectorFeature('mcp-connector', {
        ...CONFIG,
        provider: 'atlassian',
        uiUrl: 'https://agw-ui.example.com',
      });
      expect(() => feature.validate()).toThrow(/set both/);
    } finally {
      delete process.env.AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_ID;
    }
  });
});

describe('McpConnectorFeature DCR registration cache', () => {
  const ATLASSIAN_WITH_UI = {
    ...CONFIG,
    provider: 'atlassian',
    uiUrl: 'https://agw-ui.example.com',
  };
  let originalKubectl;

  beforeEach(() => {
    originalKubectl = KubernetesHelper.kubectl;
  });
  afterEach(() => {
    KubernetesHelper.kubectl = originalKubectl;
  });

  test('cleanup() never targets the DCR registration cache Secret', async () => {
    const calls = [];
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const feature = new McpConnectorFeature('mcp-connector', ATLASSIAN_WITH_UI);
    await feature.cleanup();

    const secretDelete = calls.find(args => args[0] === 'delete' && args[1] === 'Secret');
    expect(secretDelete).toBeDefined();
    const selector = secretDelete[secretDelete.indexOf('-l') + 1];
    // The cache Secret only ever carries app.kubernetes.io/managed-by (see
    // writeDcrRegistration), so a selector that also requires agentgateway.dev/feature can
    // never match it - this delete call structurally excludes the cache Secret.
    expect(selector).toContain('agentgateway.dev/feature=mcp-connector');
  });

  test('readDcrRegistration returns null when the Secret does not exist', async () => {
    KubernetesHelper.kubectl = async () => ({
      exitCode: 1,
      stdout: '',
      stderr:
        'Error from server (NotFound): secrets "atlassian-connector-dcr-registration" not found',
    });
    const feature = new McpConnectorFeature('mcp-connector', ATLASSIAN_WITH_UI);
    expect(await feature.readDcrRegistration()).toBeNull();
  });

  test('readDcrRegistration throws (does not treat as a cache miss) on a non-NotFound failure', async () => {
    KubernetesHelper.kubectl = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Error from server (Forbidden): secrets is forbidden: User cannot get resource',
    });
    const feature = new McpConnectorFeature('mcp-connector', ATLASSIAN_WITH_UI);
    await expect(feature.readDcrRegistration()).rejects.toThrow(/Forbidden/);
  });

  test('readDcrRegistration decodes a cached client_id/client_secret/fingerprint', async () => {
    const b64 = s => Buffer.from(s).toString('base64');
    KubernetesHelper.kubectl = async () => ({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        data: {
          client_id: b64('cached-id'),
          client_secret: b64('cached-secret'),
          fingerprint: b64('fp-1'),
          client_secret_expires_at: b64('0'),
        },
      }),
    });
    const feature = new McpConnectorFeature('mcp-connector', ATLASSIAN_WITH_UI);
    expect(await feature.readDcrRegistration()).toEqual({
      clientId: 'cached-id',
      clientSecret: 'cached-secret',
      fingerprint: 'fp-1',
      clientSecretExpiresAt: '0',
    });
  });
});

describe('computeDcrFingerprint', () => {
  const BASE = {
    authorizationServer: 'https://auth.atlassian.com/tenant-1',
    redirectUri: 'https://agw-ui.example.com/api/connectors/v1/callback',
    scopes: ['read:me', 'offline_access'],
    grantTypes: ['authorization_code', 'refresh_token'],
    tokenEndpointAuthMethod: 'client_secret_post',
  };

  test('is stable regardless of scope ordering', () => {
    const a = computeDcrFingerprint({ ...BASE, scopes: ['read:me', 'offline_access'] });
    const b = computeDcrFingerprint({ ...BASE, scopes: ['offline_access', 'read:me'] });
    expect(a).toBe(b);
  });

  test('changes when the redirect URI changes', () => {
    const a = computeDcrFingerprint(BASE);
    const b = computeDcrFingerprint({
      ...BASE,
      redirectUri: 'https://other-ui.example.com/api/connectors/v1/callback',
    });
    expect(a).not.toBe(b);
  });

  test('changes when scopes change', () => {
    const a = computeDcrFingerprint(BASE);
    const b = computeDcrFingerprint({ ...BASE, scopes: ['read:me'] });
    expect(a).not.toBe(b);
  });

  test('changes when the authorization server changes', () => {
    const a = computeDcrFingerprint(BASE);
    const b = computeDcrFingerprint({
      ...BASE,
      authorizationServer: 'https://auth.atlassian.com/tenant-2',
    });
    expect(a).not.toBe(b);
  });
});

describe('dcrRegistrationIsFresh', () => {
  const FRESH = {
    clientId: 'cached-id',
    clientSecret: 'cached-secret',
    fingerprint: 'fp-1',
    clientSecretExpiresAt: '0',
  };

  test('fresh when the fingerprint matches and the secret never expires', () => {
    expect(dcrRegistrationIsFresh(FRESH, 'fp-1')).toBe(true);
  });

  test('stale when nothing is cached', () => {
    expect(dcrRegistrationIsFresh(null, 'fp-1')).toBe(false);
  });

  test('stale when the fingerprint no longer matches', () => {
    expect(dcrRegistrationIsFresh(FRESH, 'fp-2')).toBe(false);
  });

  test('stale when client_secret_expires_at is in the past', () => {
    const expired = { ...FRESH, clientSecretExpiresAt: String(Math.floor(Date.now() / 1000) - 60) };
    expect(dcrRegistrationIsFresh(expired, 'fp-1')).toBe(false);
  });

  test('fresh when client_secret_expires_at is in the future', () => {
    const notExpired = {
      ...FRESH,
      clientSecretExpiresAt: String(Math.floor(Date.now() / 1000) + 3600),
    };
    expect(dcrRegistrationIsFresh(notExpired, 'fp-1')).toBe(true);
  });
});
