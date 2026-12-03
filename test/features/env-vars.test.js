import { test, expect, describe } from 'bun:test';
import '../../features/index.js';
import { FeatureManager } from '../../src/lib/feature.js';

/** Env var names a feature declares for a config, required ones bare and optional ones suffixed '?'. */
function names(feature, config = {}) {
  return FeatureManager.envVars(feature, config).map(v => `${v.name}${v.required ? '' : '?'}`);
}

describe('FeatureManager.envVars', () => {
  test('returns [] for an unregistered feature', () => {
    expect(FeatureManager.envVars('no-such-feature')).toEqual([]);
  });

  test('returns [] for a feature that reads no env vars', () => {
    expect(names('httpbin-backend')).toEqual([]);
  });

  test('every declared env var has a description', () => {
    for (const v of FeatureManager.envVars('agentgateway-demo-wizard')) {
      expect(v.description).toBeTruthy();
    }
  });

  test.each([
    ['providers: single mode', 'providers', { providers: ['openai'] }, ['OPENAI_API_KEY']],
    [
      'providers: groups mode',
      'providers',
      { groups: [{ providers: [{ name: 'a', providerName: 'anthropic' }, 'gemini'] }] },
      ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY'],
    ],
    [
      'providers: bedrock default (API key)',
      'providers',
      { providers: ['bedrock'] },
      ['AWS_BEDROCK_API_KEY'],
    ],
    [
      'providers: bedrock credentials mode',
      'providers',
      { providers: [{ name: 'bedrock', authMode: 'credentials' }] },
      ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN?'],
    ],
    [
      'providers: passthrough needs no key',
      'providers',
      { providers: [{ name: 'openai', authMode: 'passthrough' }] },
      [],
    ],
    [
      'providers: vertex-ai without location',
      'providers',
      { providers: [{ name: 'vertex-ai' }] },
      ['GOOGLE_APPLICATION_CREDENTIALS', 'GCP_PROJECT', 'GCP_LOCATION?'],
    ],
    [
      'providers: azure-openai with explicit endpoint',
      'providers',
      { providers: [{ name: 'azure-openai', endpoint: 'https://x.openai.azure.com' }] },
      ['AZURE_OPENAI_API_KEY'],
    ],
    [
      'model-failover delegates to providers',
      'model-failover',
      { providers: [{ name: 'openai' }, { name: 'anthropic' }] },
      ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    ],
    [
      'model-aliasing delegates to providers',
      'model-aliasing',
      { provider: 'gemini' },
      ['GEMINI_API_KEY'],
    ],
    [
      'agentgateway-model skips virtual models',
      'agentgateway-model',
      {
        models: [
          { name: 'a', provider: 'openai' },
          { name: 'b', virtualModel: {} },
        ],
      },
      ['OPENAI_API_KEY'],
    ],
    ['f5-guardrail', 'f5-guardrail', {}, ['F5_AISEC_URL', 'F5_AISEC_TOKEN', 'CAI_PROJECT']],
    [
      'f5-guardrail with projectName override',
      'f5-guardrail',
      { f5: { projectName: 'demo' } },
      ['F5_AISEC_URL', 'F5_AISEC_TOKEN'],
    ],
    ['guardrail-webhook', 'guardrail-webhook', {}, ['OPIK_API_KEY']],
    ['prompt-guards without moderation', 'prompt-guards', { request: { builtins: ['Ssn'] } }, []],
    [
      'prompt-guards with OpenAI moderation',
      'prompt-guards',
      { request: { moderation: { openAIModeration: {} } } },
      ['OPENAI_API_KEY'],
    ],
    [
      'oauth-token-exchange honors clientSecretEnvVar',
      'oauth-token-exchange',
      { clientAuth: { clientSecretEnvVar: 'MY_SECRET' } },
      ['MY_SECRET'],
    ],
    [
      'oauth-token-exchange with inline secret',
      'oauth-token-exchange',
      { clientAuth: { clientSecret: 's' } },
      [],
    ],
    [
      'mcp-connector without DCR requires its client',
      'mcp-connector',
      { provider: 'github' },
      ['AGW_DEMO_GITHUB_CONNECTOR_CLIENT_ID', 'AGW_DEMO_GITHUB_CONNECTOR_CLIENT_SECRET'],
    ],
    [
      'mcp-connector with DCR makes its client optional',
      'mcp-connector',
      { provider: 'atlassian' },
      ['AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_ID?', 'AGW_DEMO_ATLASSIAN_CONNECTOR_CLIENT_SECRET?'],
    ],
    [
      'mcp-server reads target secretRef env vars',
      'mcp-server',
      {
        targets: [
          {
            name: 'gh',
            host: 'api.githubcopilot.com',
            secretRef: { name: 's', envVar: 'GH_TOKEN' },
          },
          { name: 'local', host: 'mcp' },
        ],
      },
      ['GH_TOKEN'],
    ],
    [
      'mcp-enterprise reads auth.valueEnvVar',
      'mcp-enterprise',
      { auth: { header: 'Authorization', valueEnvVar: 'MCP_TOKEN' } },
      ['MCP_TOKEN'],
    ],
    ['elicitation-backend brokered mode', 'elicitation-backend', { mode: 'brokered' }, []],
    [
      'elicitation-backend interactive mode',
      'elicitation-backend',
      { provider: 'github', clientIdEnvVar: 'GH_ID' },
      ['GH_ID'],
    ],
    [
      'elicitation-secret default env var',
      'elicitation-secret',
      { provider: 'paypal' },
      ['PAYPAL_CLIENT_SECRET'],
    ],
    [
      'auth-only-mcp without admin API use',
      'auth-only-mcp',
      { keycloak: { configureDynamicRegistration: false } },
      [],
    ],
    [
      'auth-only-mcp with dynamic registration',
      'auth-only-mcp',
      {},
      ['KEYCLOAK_ADMIN_USERNAME', 'KEYCLOAK_ADMIN_PASSWORD'],
    ],
    ['workload-agent without mayActClaim', 'workload-agent', {}, []],
    [
      'oauth-access-token-validation inline JWKS',
      'oauth-access-token-validation',
      { jwksMode: 'inline' },
      ['KEYCLOAK_CERT_KEYS'],
    ],
    ['mcp-eager-auth-okta with clientId', 'mcp-eager-auth-okta', { clientId: 'abc' }, []],
    ['mcp-eager-auth-okta without clientId', 'mcp-eager-auth-okta', {}, ['OKTA_ISSUER_CLIENT_ID']],
  ])('%s', (_label, feature, config, expected) => {
    expect(names(feature, config)).toEqual(expected);
  });
});
