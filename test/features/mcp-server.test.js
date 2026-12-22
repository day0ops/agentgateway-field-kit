import { test, expect, describe } from 'bun:test';
import * as yaml from 'js-yaml';
import '../../features/index.js';
import { FeatureManager } from '../../src/lib/feature.js';
import { KubernetesHelper } from '../../src/lib/common.js';
import { McpServerFeature } from '../../features/mcp-server/index.js';

function findDoc(docs, kind, name) {
  return docs.map(d => yaml.load(d)).find(d => d.kind === kind && d.metadata.name === name);
}

describe('McpServerFeature multiplexed targets', () => {
  test('targets[].tls sets policies.tls only on that target, not backend-wide', async () => {
    // Regression guard: the top-level `tls` option applies to every target on the
    // backend, which breaks a plaintext target multiplexed alongside an HTTPS one.
    // targets[].tls scopes the policy to just that target instead.
    const docs = await FeatureManager.deploy(
      'mcp-server',
      {
        namespace: 'agentgateway-system',
        deployServer: false,
        targets: [
          { name: 'plain', host: 'plain.svc.cluster.local', port: 80, protocol: 'StreamableHTTP' },
          {
            name: 'secure',
            host: 'secure.example.com',
            port: 443,
            protocol: 'StreamableHTTP',
            tls: { sni: 'secure.example.com' },
          },
        ],
      },
      { dryRun: true }
    );
    const backend = findDoc(docs, 'EnterpriseAgentgatewayBackend', 'mcp-backend');
    const [plain, secure] = backend.spec.mcp.targets;
    expect(plain.static.policies).toBeUndefined();
    expect(secure.static.policies.tls).toEqual({ sni: 'secure.example.com' });
  });

  test('targets[].tls.insecureSkipVerify is validated the same way as the top-level option', async () => {
    await expect(
      FeatureManager.deploy(
        'mcp-server',
        {
          namespace: 'agentgateway-system',
          deployServer: false,
          targets: [
            {
              name: 'secure',
              host: 'secure.example.com',
              port: 443,
              protocol: 'StreamableHTTP',
              tls: { insecureSkipVerify: 'Nonsense' },
            },
          ],
        },
        {}
      )
    ).rejects.toThrow(/insecureSkipVerify must be one of/);
  });

  test('a target with both secretRef and tls gets both policies merged', async () => {
    const docs = await FeatureManager.deploy(
      'mcp-server',
      {
        namespace: 'agentgateway-system',
        deployServer: false,
        targets: [
          {
            name: 'secure-auth',
            host: 'secure.example.com',
            port: 443,
            protocol: 'StreamableHTTP',
            tls: { sni: 'secure.example.com' },
            secretRef: { name: 'secure-auth-secret', envVar: 'SECURE_AUTH_TOKEN' },
          },
        ],
      },
      { dryRun: true }
    );
    const backend = findDoc(docs, 'EnterpriseAgentgatewayBackend', 'mcp-backend');
    const [target] = backend.spec.mcp.targets;
    expect(target.static.policies.tls).toEqual({ sni: 'secure.example.com' });
    expect(target.static.policies.auth).toEqual({ secretRef: { name: 'secure-auth-secret' } });
  });
});

describe('McpServerFeature createRoute', () => {
  test('an HTTPRoute with no pathPrefix is created by default', async () => {
    const docs = await FeatureManager.deploy(
      'mcp-server',
      { namespace: 'agentgateway-system', deployServer: false },
      { dryRun: true }
    );
    expect(findDoc(docs, 'HTTPRoute', 'mcp')).toBeTruthy();
  });

  test('createRoute: false skips the HTTPRoute entirely', async () => {
    // Regression guard: a backend reached only through another feature's own route
    // (e.g. federated MCP workloads behind a shared chat route) must not get a
    // route with no pathPrefix of its own - that matches every path on the Gateway
    // and silently swallows unrelated traffic as an MCP request.
    const docs = await FeatureManager.deploy(
      'mcp-server',
      { namespace: 'agentgateway-system', deployServer: false, createRoute: false },
      { dryRun: true }
    );
    expect(findDoc(docs, 'HTTPRoute', 'mcp')).toBeUndefined();
    expect(findDoc(docs, 'EnterpriseAgentgatewayBackend', 'mcp-backend')).toBeTruthy();
  });

  test('cleanup() deletes the HTTPRoute even when createRoute: false, in case an earlier deploy created one under a different config', async () => {
    // Regression guard: a step whose config was later changed to createRoute: false (or
    // was always false) can still have an HTTPRoute left over from a prior deploy that had
    // it true. Mirroring the deploy-time flag on the cleanup side made that route permanently
    // undeletable. kubectl delete --ignore-not-found is a safe no-op either way.
    const calls = [];
    const originalKubectl = KubernetesHelper.kubectl;
    KubernetesHelper.kubectl = async args => {
      calls.push(args);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    try {
      const feature = new McpServerFeature('mcp-server', {
        namespace: 'agentgateway-system',
        deployServer: false,
        createRoute: false,
        routeName: 'mcp-modes-workloads',
      });
      await feature.cleanup();
    } finally {
      KubernetesHelper.kubectl = originalKubectl;
    }

    const routeDeletes = calls.filter(
      args => args[0] === 'delete' && args[1] === 'HTTPRoute' && args[2] === 'mcp-modes-workloads'
    );
    expect(routeDeletes).toHaveLength(1);
  });
});

describe('McpServerFeature CORS', () => {
  test('no CORS filter on the HTTPRoute by default', async () => {
    const docs = await FeatureManager.deploy(
      'mcp-server',
      { namespace: 'agentgateway-system', deployServer: false },
      { dryRun: true }
    );
    const route = findDoc(docs, 'HTTPRoute', 'mcp');
    expect(route.spec.rules[0].filters).toBeUndefined();
  });

  test('cors.enabled adds a CORS filter with sane defaults', async () => {
    // Regression guard: a browser-based MCP client (e.g. the MCP inspector) sends a
    // CORS preflight (OPTIONS) before the real request. Without this filter, a Strict
    // MCP auth policy 401s the preflight with no CORS headers and the browser blocks
    // the real request before it's ever sent - this filter must intercept OPTIONS at
    // the route level, before the backend auth policy ever sees it.
    const docs = await FeatureManager.deploy(
      'mcp-server',
      { namespace: 'agentgateway-system', deployServer: false, cors: { enabled: true } },
      { dryRun: true }
    );
    const route = findDoc(docs, 'HTTPRoute', 'mcp');
    expect(route.spec.rules[0].filters).toEqual([
      {
        type: 'CORS',
        cors: {
          allowCredentials: true,
          allowHeaders: ['Origin', 'Authorization', 'Content-Type', 'mcp-protocol-version'],
          allowMethods: ['*'],
          allowOrigins: ['*'],
          exposeHeaders: ['Origin', 'X-HTTPRoute-Header'],
          maxAge: 86400,
        },
      },
    ]);
  });

  test('cors and pathRewrite filters coexist without clobbering each other', async () => {
    const docs = await FeatureManager.deploy(
      'mcp-server',
      {
        namespace: 'agentgateway-system',
        deployServer: false,
        pathRewrite: '/',
        cors: { enabled: true },
      },
      { dryRun: true }
    );
    const route = findDoc(docs, 'HTTPRoute', 'mcp');
    const types = route.spec.rules[0].filters.map(f => f.type);
    expect(types).toEqual(['URLRewrite', 'CORS']);
  });

  test('cors.allowOrigins overrides the wildcard default', async () => {
    const docs = await FeatureManager.deploy(
      'mcp-server',
      {
        namespace: 'agentgateway-system',
        deployServer: false,
        cors: { enabled: true, allowOrigins: ['http://localhost:6274'] },
      },
      { dryRun: true }
    );
    const route = findDoc(docs, 'HTTPRoute', 'mcp');
    expect(route.spec.rules[0].filters[0].cors.allowOrigins).toEqual(['http://localhost:6274']);
  });
});
