import { join } from 'path';
import { PROJECT_ROOT } from '../paths.js';

const PROVIDER_CONFIGS = {
  openai: { providerName: 'openai', pathPrefix: '/openai', model: 'gpt-4o-mini' },
  anthropic: {
    providerName: 'anthropic',
    pathPrefix: '/anthropic',
    model: 'claude-3-haiku-20240307',
  },
  bedrock: { providerName: 'bedrock', pathPrefix: '/bedrock', region: 'us-east-1' },
  'vertex-ai': { providerName: 'vertex-ai', pathPrefix: '/vertex-ai' },
  azure: { providerName: 'azure-openai', pathPrefix: '/azure', model: 'gpt-4o-mini' },
};

export const ProviderAdapter = {
  /**
   * Env vars the selected providers read, as declared by the providers feature.
   * @param {string[]} providerNames - Runbook picker provider names
   * @param {string} [projectRoot]
   * @returns {Promise<Array<{name: string, required: boolean, description: string}>>}
   */
  async envVarsFor(providerNames, projectRoot = PROJECT_ROOT) {
    const knownProviders = providerNames.filter(name => PROVIDER_CONFIGS[name]);
    if (knownProviders.length === 0) return [];
    const { FeatureManager } = await import(join(projectRoot, 'features/index.js'));
    const byName = new Map();
    for (const name of knownProviders) {
      for (const v of FeatureManager.envVars('providers', _featureConfig(name))) {
        if (!byName.has(v.name)) byName.set(v.name, v);
      }
    }
    return [...byName.values()];
  },

  /**
   * Generate the Providers lab section using dryRun mode.
   * @param {string[]} providerNames
   * @param {number} labNum
   * @param {string} [projectRoot]
   * @returns {Promise<string>}
   */
  async generate(providerNames, labNum, projectRoot = PROJECT_ROOT) {
    const lines = [];
    lines.push(`## Lab ${labNum}: Providers`);
    lines.push('');
    lines.push(
      '> Deploy once. All subsequent labs reference these routes — no redeployment needed.'
    );

    for (const providerName of providerNames) {
      if (!PROVIDER_CONFIGS[providerName]) continue;

      lines.push('');
      lines.push(`### Deploy ${_titleCase(providerName)}`);
      lines.push('');

      const yamlDocs = await _dryRunProvider(providerName, projectRoot);

      if (yamlDocs.length > 0) {
        lines.push('Apply the following manifests:');
        lines.push('');
        for (const doc of yamlDocs) {
          lines.push('```yaml');
          lines.push(doc.trim());
          lines.push('```');
          lines.push('');
        }
      } else {
        lines.push('```bash');
        lines.push(`# Provider ${providerName} configured via agw CLI`);
        lines.push(`agw feature deploy providers`);
        lines.push('```');
      }
    }

    return lines.join('\n');
  },
};

/** providers feature config for one runbook picker provider. */
function _featureConfig(providerName) {
  return { providers: [{ name: providerName, ...PROVIDER_CONFIGS[providerName] }] };
}

async function _dryRunProvider(providerName, projectRoot) {
  const config = _featureConfig(providerName);
  let yamls = [];
  // Placeholders for unset env vars satisfy fallbacks that throw even in dryRun
  // (e.g. vertex-ai's GCP_PROJECT); secret values are already masked by dryRun itself.
  const envOverrides = {};
  try {
    const { FeatureManager } = await import(join(projectRoot, 'features/index.js'));
    for (const v of FeatureManager.envVars('providers', config)) {
      envOverrides[v.name] = process.env[v.name];
      if (!process.env[v.name]) {
        process.env[v.name] = `<${v.name}>`;
      }
    }
    yamls = await FeatureManager.deploy('providers', config, { dryRun: true });
  } catch (_err) {
    // dryRun failures are non-fatal — fall back to empty
  } finally {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return yamls;
}

function _titleCase(str) {
  return str
    .split('-')
    .map(w => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}
