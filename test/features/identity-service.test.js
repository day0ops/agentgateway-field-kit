import { test, expect, describe } from 'bun:test';
import * as yaml from 'js-yaml';
import '../../features/index.js';
import { FeatureManager } from '../../src/lib/feature.js';
import { IdentityServiceFeature } from '../../features/identity-service/index.js';

const CONFIG = {
  database: {
    postgres: {
      url: 'postgres://identity:identity@identity-postgres.agentgateway-system.svc.cluster.local:5432/identity?sslmode=disable',
    },
  },
  keycloak: { url: 'https://keycloak.example.com' },
  uiUrl: 'https://agw-ui.example.com',
};

const ISSUER = 'https://keycloak.example.com/realms/agw-ui';

function findDoc(docs, kind, name) {
  return docs
    .filter(d => !d.startsWith('#'))
    .map(d => yaml.load(d))
    .find(d => d.kind === kind && d.metadata.name === name);
}

async function deploy(config = CONFIG) {
  return FeatureManager.deploy('identity-service', config, { dryRun: true });
}

describe('IdentityServiceFeature Helm upgrades', () => {
  test('enables the identity config CRD on the CRDs release with --reuse-values', async () => {
    const docs = await deploy();
    const crds = docs.find(d => d.includes('# Helm upgrade: enterprise-agentgateway-crds'));
    expect(crds).toContain('--reuse-values');
    expect(crds).toContain('--set installIdentityConfigCRD=true');
  });

  test('enables identity and the connectors UI on the main release with --reuse-values', async () => {
    const docs = await deploy();
    const main = docs.find(d => d.includes('# Helm upgrade: enterprise-agentgateway\n'));
    expect(main).toContain('--reuse-values');
    expect(main).toContain('--set identity.enabled=true');
    expect(main).toContain('--set ui.features.connectors=true');
  });
});

describe('IdentityServiceFeature EnterpriseIdentityConfig', () => {
  test('writes the database URL into a Secret under the `url` key', async () => {
    const docs = await deploy();
    const secret = findDoc(docs, 'Secret', 'enterprise-agentgateway-identity-db');
    expect(secret.metadata.namespace).toBe('agentgateway-system');
    expect(secret.stringData).toEqual({ url: CONFIG.database.postgres.url });

    const eic = findDoc(docs, 'EnterpriseIdentityConfig', 'default');
    expect(eic.spec.database.postgres.secretRef).toEqual({
      name: 'enterprise-agentgateway-identity-db',
      key: 'url',
    });
  });

  test('references the KEK Secret without creating it', async () => {
    const docs = await deploy();
    const eic = findDoc(docs, 'EnterpriseIdentityConfig', 'default');
    expect(eic.spec.crypto.kek.secretRef).toEqual({ name: 'enterprise-agentgateway-identity-kek' });
    expect(findDoc(docs, 'Secret', 'enterprise-agentgateway-identity-kek')).toBeUndefined();
  });

  test('trusts the agw-ui realm with a dedicated audience, not `account`', async () => {
    const docs = await deploy();
    const eic = findDoc(docs, 'EnterpriseIdentityConfig', 'default');
    expect(eic.metadata.namespace).toBe('agentgateway-system');
    expect(eic.spec.trust.issuers).toEqual([
      {
        issuer: ISSUER,
        jwks: { remote: { url: `${ISSUER}/protocol/openid-connect/certs` } },
        audiences: ['agentgateway-connectors'],
      },
    ]);
  });

  test('grants admin to the agw-ui realm admins group via the Groups claim', async () => {
    const docs = await deploy();
    const eic = findDoc(docs, 'EnterpriseIdentityConfig', 'default');
    expect(eic.spec.trust.admins).toEqual([
      { issuer: ISSUER, claim: 'Groups', values: ['admins'] },
    ]);
  });

  test('derives connector URLs from the AGW UI base URL', async () => {
    const docs = await deploy({ ...CONFIG, uiUrl: 'https://agw-ui.example.com/' });
    const eic = findDoc(docs, 'EnterpriseIdentityConfig', 'default');
    expect(eic.spec.connectors).toEqual({
      publicBaseUrl: 'https://agw-ui.example.com/api',
      ui: { baseUrl: 'https://agw-ui.example.com/connectors' },
    });
  });

  test('realm and audience are overridable', async () => {
    const docs = await deploy({
      ...CONFIG,
      keycloak: { url: 'https://keycloak.example.com', realm: 'other' },
      audience: 'custom-aud',
    });
    const eic = findDoc(docs, 'EnterpriseIdentityConfig', 'default');
    expect(eic.spec.trust.issuers[0].issuer).toBe('https://keycloak.example.com/realms/other');
    expect(eic.spec.trust.issuers[0].audiences).toEqual(['custom-aud']);
  });
});

describe('IdentityServiceFeature validation', () => {
  test('is enterprise-only', () => {
    expect(FeatureManager.getSupportedEditions('identity-service')).toEqual(['enterprise']);
  });

  test('requires a database URL', async () => {
    const feature = new IdentityServiceFeature('identity-service', { ...CONFIG, database: {} });
    expect(() => feature.validate()).toThrow(/database\.postgres\.url/);
  });
});

describe('IdentityServiceFeature cleanup', () => {
  test('disables identity and the connectors UI via Helm, leaving the CRD flag alone', async () => {
    const feature = new IdentityServiceFeature('identity-service', { ...CONFIG, dryRun: true });
    await feature.cleanup();

    const main = feature._dryRunYaml.find(d =>
      d.includes('# Helm upgrade: enterprise-agentgateway\n')
    );
    expect(main).toContain('--reuse-values');
    expect(main).toContain('--set identity.enabled=false');
    expect(main).toContain('--set ui.features.connectors=false');
    expect(feature._dryRunYaml.some(d => d.includes('installIdentityConfigCRD'))).toBe(false);
  });
});
