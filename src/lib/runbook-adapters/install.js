// src/lib/runbook-adapters/install.js
import { readFile } from 'fs/promises';
import { join } from 'path';
import { PROJECT_ROOT } from '../paths.js';
import * as yaml from 'js-yaml';
import {
  EDITION_BASE_NAME,
  EDITION_RELEASE_NAME,
  EDITION_OCI_REGISTRY,
  resolveEdition,
} from '../editions.js';
import { AgentGatewayManager } from '../agentgateway.js';

// Defaults mirror src/lib/agentgateway.js constants
const AGW_VERSION = process.env.AGENTGATEWAY_VERSION || 'v2026.12.1';
const AGW_NAMESPACE = process.env.AGENTGATEWAY_NAMESPACE || 'agentgateway-system';
const GATEWAY_API_VERSION = process.env.GATEWAY_API_VERSION || 'v1.7.1';

/**
 * Resolve version/registry/release fields from optional profile data.
 * @param {object|null} profileData
 * @returns {{ edition, version, ociRegistry, gatewayApiVersion, gatewayApiChannel, crdsVersion, crdsOciRegistry, releaseName, chartName, crdsReleaseName, crdsChartName }}
 */
function _resolveVersions(profileData) {
  const edition = resolveEdition(profileData?.edition);
  const baseName = EDITION_BASE_NAME[edition];
  const defaultOciRegistry = EDITION_OCI_REGISTRY[edition];
  const ociRegistry = profileData?.agentgateway?.ociRegistry ?? defaultOciRegistry;
  return {
    edition,
    version: profileData?.agentgateway?.version ?? AGW_VERSION,
    ociRegistry,
    gatewayApiVersion: profileData?.gatewayApi?.version ?? GATEWAY_API_VERSION,
    gatewayApiChannel: profileData?.gatewayApi?.channel ?? 'standard',
    crdsVersion:
      profileData?.['agentgateway-crds']?.version ??
      profileData?.agentgateway?.version ??
      AGW_VERSION,
    crdsOciRegistry: profileData?.['agentgateway-crds']?.ociRegistry ?? ociRegistry,
    releaseName: process.env.AGENTGATEWAY_RELEASE || EDITION_RELEASE_NAME[edition],
    chartName: baseName,
    crdsReleaseName: process.env.AGENTGATEWAY_CRDS_RELEASE || `${baseName}-crds`,
    crdsChartName: `${baseName}-crds`,
  };
}

export const InstallAdapter = {
  /**
   * Env vars required for the installation section.
   * @param {object|null} profileData
   */
  envVars(profileData = null) {
    const { edition } = _resolveVersions(profileData);
    const vars = [
      {
        name: 'ENTERPRISE_AGENTGATEWAY_LICENSE',
        required: edition !== 'opensource',
        description: 'Enterprise Agentgateway license key from Solo.io',
      },
    ];
    return vars;
  },

  /**
   * Return env export objects for the consolidated env vars section.
   * @param {object|null} profileData
   * @returns {Array<{key: string, value: string, group: string}>}
   */
  envExports(profileData = null) {
    const { version, crdsVersion, ociRegistry, gatewayApiVersion, releaseName, crdsReleaseName } =
      _resolveVersions(profileData);
    const exports = [
      { key: 'AGW_VERSION', value: version, group: 'versions' },
      { key: 'AGW_OCI_REGISTRY', value: ociRegistry, group: 'registry' },
      { key: 'GATEWAY_API_VERSION', value: gatewayApiVersion, group: 'versions' },
      { key: 'AGW_NAMESPACE', value: AGW_NAMESPACE, group: 'settings' },
      { key: 'AGW_RELEASE', value: releaseName, group: 'settings' },
      { key: 'AGW_CRDS_RELEASE', value: crdsReleaseName, group: 'settings' },
    ];
    if (crdsVersion !== version) {
      exports.splice(1, 0, { key: 'AGW_CRDS_VERSION', value: crdsVersion, group: 'versions' });
    }
    return exports;
  },

  /**
   * Generate the Installation lab section markdown.
   * @param {{ addons?: string[], labNum?: number, profileData?: object|null }} opts
   * @returns {Promise<string>}
   */
  async generate({
    addons = [],
    labNum = 0,
    profileData = null,
    projectRoot = PROJECT_ROOT,
    envExports = [],
  } = {}) {
    const {
      edition,
      version,
      ociRegistry,
      gatewayApiVersion,
      gatewayApiChannel,
      crdsVersion,
      chartName,
      crdsChartName,
    } = _resolveVersions(profileData);

    const installFile =
      gatewayApiChannel === 'experimental' ? 'experimental-install.yaml' : 'standard-install.yaml';
    const channelLabel = gatewayApiChannel === 'experimental' ? 'experimental' : 'standard';

    const sections = [];

    sections.push(`## Lab ${labNum}: Installation`);
    sections.push('');
    sections.push('Install the Agentgateway control plane and required CRDs into your cluster.');

    // Gateway API CRDs
    sections.push('');
    sections.push('### Install Gateway API CRDs');
    sections.push('');
    sections.push(`Install the Gateway API ${channelLabel} channel CRDs (${gatewayApiVersion}):`);
    sections.push('');
    sections.push('```bash');
    sections.push(
      `kubectl apply --server-side -f https://github.com/kubernetes-sigs/gateway-api/releases/download/\${GATEWAY_API_VERSION}/${installFile}`
    );
    sections.push('```');

    // AGW CRDs
    const crdsVersionVar = crdsVersion !== version ? '${AGW_CRDS_VERSION}' : '${AGW_VERSION}';
    sections.push('');
    sections.push('### Install Agentgateway CRDs');
    sections.push('');
    sections.push('```bash');
    sections.push(
      `kubectl create namespace \${AGW_NAMESPACE} --dry-run=client -o yaml | kubectl apply -f -`
    );
    sections.push('');
    sections.push(`helm upgrade -i --create-namespace \\`);
    sections.push(`  --namespace \${AGW_NAMESPACE} \\`);
    sections.push(`  --version ${crdsVersionVar} \\`);
    sections.push(`  \${AGW_CRDS_RELEASE} \\`);
    sections.push(`  \${AGW_OCI_REGISTRY}/${crdsChartName}`);
    sections.push('```');

    // AGW chart
    sections.push('');
    sections.push('### Install Agentgateway');
    sections.push('');

    const hasHelmValues =
      profileData?.helmValues != null && Object.keys(profileData.helmValues).length > 0;

    sections.push('```bash');
    sections.push(`helm upgrade -i \\`);
    sections.push(`  -n \${AGW_NAMESPACE} \\`);
    sections.push(`  \${AGW_RELEASE} \\`);
    sections.push(`  \${AGW_OCI_REGISTRY}/${chartName} \\`);
    sections.push(`  --version \${AGW_VERSION} \\`);

    const licenseLine = `  --set licensing.licenseKey=$ENTERPRISE_AGENTGATEWAY_LICENSE \\`;

    let helmValuesYaml = null;
    if (hasHelmValues) {
      // Strip licensing key before dumping so the license key never appears in docs
      const { licensing: _licensing, ...safeHelmValues } = profileData.helmValues;
      helmValuesYaml = yaml.dump(safeHelmValues, { indent: 2 }).trimEnd();
      // Replace hardcoded namespace with shell variable
      helmValuesYaml = helmValuesYaml.replaceAll('agentgateway-system', '${AGW_NAMESPACE}');
      // Reverse-substitute resolved endpoint values with their env var references
      for (const e of envExports) {
        if (e.group === 'endpoints' && e.value && !e.value.startsWith('<')) {
          helmValuesYaml = helmValuesYaml.replaceAll(e.value, `\${${e.key}}`);
        }
      }
      if (edition !== 'opensource') sections.push(licenseLine);
      sections.push(`  --values - <<EOF`);
      sections.push(helmValuesYaml);
      sections.push('EOF');
    } else {
      if (edition !== 'opensource') sections.push(licenseLine);
      sections.push(`  --wait --timeout 5m`);
    }
    sections.push('```');

    // Additional resources (profile-specific) - applied for real inside AgentGatewayManager.install()
    // (step 4, right after the Helm chart) before installProxy() reads them for the Gateway below.
    if (profileData?.resources?.length > 0) {
      sections.push('');
      sections.push('### Apply Additional Resources');
      sections.push('');
      sections.push('Apply the following profile-specific resources:');
      sections.push('');
      for (const resource of profileData.resources) {
        const resourcePath = join(projectRoot, 'config', 'profiles', resource);
        let content;
        try {
          content = await readFile(resourcePath, 'utf8');
        } catch {
          sections.push(`# (resource not found: config/profiles/${resource})`);
          continue;
        }
        const processedContent = content
          .trimEnd()
          .replaceAll('agentgateway-system', '${AGW_NAMESPACE}');
        sections.push('```bash');
        sections.push(`kubectl apply -f - <<EOF`);
        sections.push(processedContent);
        sections.push('EOF');
        sections.push('```');
      }
    }

    // Default Gateway (AgentGatewayManager.installProxy() - applied once per cluster;
    // every usecase's HTTPRoute targets this object by name via parentRefs). Shares
    // buildDefaultGateway() with the real install path so the two never drift apart.
    const profileDir = join(projectRoot, 'config', 'profiles');
    const gateway = await AgentGatewayManager.buildDefaultGateway(profileData, profileDir);
    const gatewayName = gateway.metadata.name;
    const gatewayYaml = yaml
      .dump(gateway, { lineWidth: -1, indent: 2 })
      .trimEnd()
      .replaceAll('agentgateway-system', '${AGW_NAMESPACE}');

    sections.push('');
    sections.push('### Create the Default Gateway');
    sections.push('');
    sections.push(
      "Every usecase's HTTPRoute targets this Gateway via `parentRefs` - create it once per cluster:"
    );
    sections.push('');
    sections.push('```bash');
    sections.push('kubectl apply -f - <<EOF');
    sections.push(gatewayYaml);
    sections.push('EOF');
    sections.push('```');
    sections.push('');
    sections.push("Get the gateway's address and export it for the test commands below:");
    sections.push('');
    sections.push('```bash');
    sections.push(
      `export AGW_GATEWAY_HOST=$(kubectl get svc ${gatewayName} -n \${AGW_NAMESPACE} -o jsonpath='{.status.loadBalancer.ingress[0].ip}{.status.loadBalancer.ingress[0].hostname}' 2>/dev/null)`
    );
    sections.push(`export AGW_GATEWAY_HOST=\${AGW_GATEWAY_HOST:-localhost}`);
    sections.push(`export AGW_GATEWAY_URL="http://\${AGW_GATEWAY_HOST}:8080"`);
    sections.push('```');
    sections.push('');
    sections.push(
      'If no external address is assigned yet (bare/local clusters), port-forward instead - `AGW_GATEWAY_HOST`/`AGW_GATEWAY_URL` above already default to `localhost`:'
    );
    sections.push('');
    sections.push('```bash');
    sections.push(
      `kubectl port-forward -n \${AGW_NAMESPACE} deployment/${gatewayName} 8080:8080 &`
    );
    sections.push('```');

    // AGW UI (enterprise-agentgateway-ui subchart, folded into the main chart's own release)
    const ui = profileData?.ui;
    if (ui?.enabled) {
      sections.push('');
      sections.push('### Install AGW UI');
      sections.push('');
      sections.push(
        'AGW UI installs as the `enterprise-agentgateway-ui` subchart of the main chart above (`ui.enabled=true`) - these flags belong on the *same* `helm upgrade` invocation shown above. Shown here as a complete, standalone command for convenience:'
      );
      sections.push('');
      sections.push('```bash');
      sections.push(`helm upgrade -i \\`);
      sections.push(`  -n \${AGW_NAMESPACE} \\`);
      sections.push(`  \${AGW_RELEASE} \\`);
      sections.push(`  \${AGW_OCI_REGISTRY}/${chartName} \\`);
      sections.push(`  --version \${AGW_VERSION} \\`);
      if (edition !== 'opensource') sections.push(licenseLine);
      sections.push(`  --set ui.enabled=true \\`);
      if (ui.oidc?.enabled) {
        sections.push(`  --set-string ui.oidc.issuer=${ui.oidc.issuerUrl} \\`);
        sections.push(`  --set-string ui.backend.oidc.secret=${ui.oidc.backendClientSecret} \\`);
      }
      if (ui.serviceType) {
        sections.push(`  --set ui.service.type=${ui.serviceType} \\`);
      }
      for (const [key, value] of Object.entries(ui.nodeSelector || {})) {
        sections.push(`  --set ui.nodeSelector.${key}=${value} \\`);
      }
      if (ui.features?.costManagement?.enabled) {
        sections.push(`  --set ui.features.costManagement=true \\`);
      }
      sections.push(`  --set ui.clickhouse.persistentVolume.enabled=true \\`);
      const clickhouse = ui.clickhouse?.persistentVolume || {};
      if (clickhouse.size) {
        sections.push(`  --set ui.clickhouse.persistentVolume.size=${clickhouse.size} \\`);
      }
      if (clickhouse.storageClass) {
        sections.push(
          `  --set ui.clickhouse.persistentVolume.storageClass=${clickhouse.storageClass} \\`
        );
      }
      const clickhouseResources = ui.clickhouse?.resources?.requests || {};
      sections.push(
        `  --set ui.clickhouse.resources.requests.cpu=${clickhouseResources.cpu || '300m'} \\`
      );
      sections.push(
        `  --set ui.clickhouse.resources.requests.memory=${clickhouseResources.memory || '1Gi'} \\`
      );
      if (hasHelmValues) {
        sections.push(`  --values - <<EOF`);
        sections.push(helmValuesYaml);
        sections.push('EOF');
      } else {
        sections.push(`  --wait --timeout 5m`);
      }
      sections.push('```');
      if (ui.hostname && ui.tls?.enabled) {
        sections.push('');
        sections.push(
          `A Certificate, Gateway (\`agw-enterprise-ui-https\`), and HTTPRoute (\`agw-enterprise-ui\`) are also created for \`https://${ui.hostname}\`, pointed at the chart's \`enterprise-agentgateway-ui\` Service on port 80.`
        );
      } else {
        sections.push('');
        sections.push(
          'No hostname is configured, so reach the UI via port-forward instead (a different local port than the gateway port-forward above, so both can run at once):'
        );
        sections.push('');
        sections.push('```bash');
        sections.push(
          `kubectl port-forward -n \${AGW_NAMESPACE} svc/enterprise-agentgateway-ui 8081:80`
        );
        sections.push('```');
        sections.push('');
        sections.push('Then open `http://localhost:8081`.');
      }
    }

    return sections.join('\n');
  },

  /**
   * Return component version info for the versions table.
   * @param {object|null} profileData
   * @returns {{ agwVersion: string, gatewayApiVersion: string, agwOci: string }}
   */
  versions(profileData = null) {
    const {
      edition,
      version,
      ociRegistry,
      gatewayApiVersion,
      gatewayApiChannel,
      releaseName,
      crdsReleaseName,
    } = _resolveVersions(profileData);
    return {
      edition,
      agwVersion: version,
      gatewayApiVersion,
      gatewayApiChannel,
      agwOci: ociRegistry,
      agwRelease: releaseName,
      agwCrdsRelease: crdsReleaseName,
      agwNamespace: AGW_NAMESPACE,
    };
  },
};
