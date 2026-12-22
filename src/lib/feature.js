import { Logger, KubernetesHelper, SpinnerLogger } from './common.js';
import * as yaml from 'js-yaml';
import { readFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { EDITIONS, resolveEdition, EDITION_GATEWAY_NAME } from './editions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');
const DEFAULT_NAMESPACE = process.env.AGENTGATEWAY_NAMESPACE || 'agentgateway-system';

/** Keycloak admin credentials, for features that call the Keycloak admin API at deploy time. */
export const KEYCLOAK_ADMIN_ENV_VARS = [
  {
    name: 'KEYCLOAK_ADMIN_USERNAME',
    required: true,
    description: 'Keycloak master realm bootstrap admin username',
  },
  {
    name: 'KEYCLOAK_ADMIN_PASSWORD',
    required: true,
    description: 'Keycloak master realm bootstrap admin password',
  },
];

/**
 * Kubernetes label values must be <=63 chars, limited to alphanumeric/-/_/., and must start
 * and end with an alphanumeric character - an unsanitized usecase/walkthrough name violating
 * any of that would make every single `kubectl apply` for that deployment fail outright.
 * Also strips '_' specifically (replaced with '-'): PolicyRegistry joins/splits multiple
 * deployment ids on '_', so an id containing one would corrupt that round-trip.
 */
function sanitizeDeploymentId(value) {
  if (!value) return value;
  const replaced = String(value)
    .replace(/_/g, '-')
    .replace(/[^A-Za-z0-9.-]/g, '-')
    .slice(0, 63)
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[^A-Za-z0-9]+$/, '');
  return replaced || null;
}

/**
 * Base class for all features
 * Features are modular components that configure specific agentgateway capabilities
 */
export class Feature {
  // Editions this feature supports; override in subclasses that are enterprise-only.
  static SUPPORTED_EDITIONS = EDITIONS;

  // Set by subclasses to flag this feature as deprecated, e.g.:
  //   static DEPRECATED = { replacedBy: 'budget-limits', reason: '...' };
  static DEPRECATED = null;

  // Set by addon subclasses whose deploy() needs the core agentgateway proxy/controller
  // already running (e.g. it programs its own Gateway on the shared GatewayClass). AddonInstaller
  // installs these after AgentGatewayManager.install()/installProxy() instead of before.
  static REQUIRES_GATEWAY = false;

  constructor(name, config = {}) {
    this.name = name;
    this.config = config;
    // Allow namespace to be configured per feature, with fallback to default
    this.namespace = config.namespace || DEFAULT_NAMESPACE;
    // Edition this feature instance is being deployed for (default: enterprise)
    this.edition = resolveEdition(config.edition);
    // The usecase/walkthrough name this instance is deploying/cleaning up for, when known -
    // stamped onto every resource this feature creates so cleanup can scope itself to its
    // own deployment instead of sweeping every resource of a given feature type cluster-wide.
    // null for callers that don't track this yet (addons, runbook dry-run previews).
    this.deploymentId = sanitizeDeploymentId(config.deploymentId) || null;
    // Spinner for coordinated logging
    this.spinner = null;
    // Dry run: collect YAML instead of applying (set by FeatureManager when options.dryRun)
    this.dryRun = !!config.dryRun;
    this._dryRunYaml = this.dryRun ? [] : undefined;
    // Subclasses may set this during deploy() (e.g. a URL or port-forward command) - the
    // caller's own final success message is generic, so this is the only way feature-specific
    // access info reaches the terminal. FeatureManager.deploy() surfaces it after that message.
    this.accessHint = null;
  }

  /**
   * Set the spinner for this feature (used by FeatureManager)
   */
  setSpinner(spinner) {
    this.spinner = spinner;
  }

  /**
   * Env vars this feature reads at deploy time, surfaced in the runbook's env var table.
   * Subclasses that read process.env override this, resolving config-driven names
   * (e.g. clientSecretEnvVar) from the constructed instance.
   * @returns {Array<{name: string, required: boolean, description: string}>}
   */
  envVars() {
    return [];
  }

  /**
   * Make this feature instance behave as an extension of a parent feature that composes
   * it (e.g. sni-matching embedding certificate, model-aliasing embedding providers,
   * semantic-router embedding mock-provider): same dry-run state and YAML collector, so
   * resources this instance applies land in the parent's dry-run output instead of a
   * separate array FeatureManager.deploy() never sees; and same edition, so the child
   * doesn't silently fall back to the default edition regardless of what the parent
   * usecase actually resolved to.
   */
  adoptParentContext(parent) {
    this.dryRun = parent.dryRun;
    this._dryRunYaml = parent._dryRunYaml;
    this.edition = parent.edition;
  }

  /**
   * Log a message (uses spinner if available)
   * Note: info/success messages are suppressed when spinner is active (caller handles final status);
   * all logging suppressed when dryRun
   */
  log(message, level = 'info') {
    if (this.dryRun) return;
    if (level === 'debug') {
      Logger.debug(message);
      return;
    }
    if (this.spinner && this.spinner.isSpinning) {
      // Suppress info and success messages during spinner operation to avoid clutter
      // The caller (AddonInstaller/FeatureManager) will log the final success message
      if (level !== 'info' && level !== 'success') {
        this.spinner.logWhileSpinning(message, level);
      }
    } else {
      Logger[level](message);
    }
  }

  // Three independent subsystems each build a Gateway-targeting EnterpriseAgentgatewayPolicy
  // once, at `agw base install` time, against whatever Gateway was "current" then (the shared
  // default) - the telemetry addon's logging-policy/tracing-policy (-> fan-out-collector ->
  // Loki/Tempo/Grafana) and AgentGatewayManager's own gateway-tracing-to-agw-ui (-> the AGW
  // UI's dedicated telemetry-collector, which its own "Tracing" page reads from - a
  // completely separate pipeline from Tempo/Grafana; named for the traces' direction, not
  // the Gateway they're applied to - it never targets the UI's own agw-enterprise-ui-https
  // Gateway, which instead gets agw-ui-no-trace with sampling disabled). Any feature that
  // creates its own dedicated Gateway (gateway, agentgateway-demo-wizard, quota-budget, ...)
  // must call this after creating it, or that Gateway's traffic is otherwise never covered
  // by any of them. Best-effort: a targetRef here has no namespace field of its own (this
  // CRD's targetRefs only resolve within the policy's own namespace), so a Gateway outside it
  // genuinely can't be covered this way; no-op for whichever of these policies isn't
  // installed. Never fails deploy().
  async registerWithTelemetry(gatewayName, gatewayNamespace) {
    const TELEMETRY_POLICY_NAMESPACE = 'agentgateway-system';
    if (gatewayNamespace !== TELEMETRY_POLICY_NAMESPACE) {
      this.log(
        `Gateway '${gatewayName}' is in namespace '${gatewayNamespace}', not '${TELEMETRY_POLICY_NAMESPACE}' - ` +
          "can't be added to telemetry's/AGW UI's tracing policies (their targetRefs only resolve same-namespace)",
        'debug'
      );
      return;
    }

    for (const policyName of ['logging-policy', 'tracing-policy', 'gateway-tracing-to-agw-ui']) {
      try {
        const result = await KubernetesHelper.kubectl(
          [
            'get',
            'enterpriseagentgatewaypolicy',
            policyName,
            '-n',
            TELEMETRY_POLICY_NAMESPACE,
            '-o',
            'json',
          ],
          { ignoreError: true }
        );
        if (result.exitCode !== 0) continue; // telemetry addon not installed - nothing to register with

        const policy = JSON.parse(result.stdout);
        const targetRefs = policy.spec?.targetRefs || [];
        const alreadyTargeted = targetRefs.some(
          ref => ref.kind === 'Gateway' && ref.name === gatewayName
        );
        if (alreadyTargeted) continue;

        const updatedRefs = [
          ...targetRefs,
          { group: 'gateway.networking.k8s.io', kind: 'Gateway', name: gatewayName },
        ];
        await KubernetesHelper.kubectl([
          'patch',
          'enterpriseagentgatewaypolicy',
          policyName,
          '-n',
          TELEMETRY_POLICY_NAMESPACE,
          '--type=merge',
          '-p',
          JSON.stringify({ spec: { targetRefs: updatedRefs } }),
        ]);
        this.log(`Registered Gateway '${gatewayName}' with telemetry's '${policyName}'`, 'info');
      } catch (error) {
        this.log(
          `Could not register Gateway '${gatewayName}' with telemetry's '${policyName}': ${error.message}`,
          'warn'
        );
      }
    }
  }

  /**
   * Deploy the feature
   * Must be implemented by subclasses
   */
  async deploy() {
    throw new Error(`deploy() must be implemented by ${this.constructor.name}`);
  }

  /**
   * Clean up the feature
   * Must be implemented by subclasses
   */
  async cleanup() {
    throw new Error(`cleanup() must be implemented by ${this.constructor.name}`);
  }

  /**
   * Validate feature configuration
   * Can be overridden by subclasses
   */
  validate() {
    return true;
  }

  /**
   * Helper: Apply Kubernetes resource (or collect YAML when dryRun)
   */
  async applyResource(resource) {
    // Policies PolicyRegistry actually defers get their own deployment-contributor tracking
    // and label at commit() time - a scalar label here would just get clobbered by the next
    // contributor's own value when multiple deployments share one merged object. register()
    // itself decides whether a given policy is deferred (e.g. it still applies one with no
    // targetRefs immediately) - checking its real return value, not just guessing from kind +
    // isEnabled() beforehand, so a policy that ends up NOT deferred still gets labeled.
    if (resource.kind === 'EnterpriseAgentgatewayPolicy' && PolicyRegistry.isEnabled()) {
      const registered = PolicyRegistry.register(
        resource,
        this.name,
        this.namespace,
        this.deploymentId
      );
      if (registered) {
        // Policy registered for deferred merge+apply; don't add to dryRunYaml
        return;
      }
    }

    if (this.deploymentId) {
      resource = {
        ...resource,
        metadata: {
          ...resource.metadata,
          labels: {
            ...resource.metadata?.labels,
            'agentgateway.dev/deployment': this.deploymentId,
          },
        },
      };
    }

    const yamlContent = yaml.dump(resource, { lineWidth: -1, indent: 2 });
    if (this.dryRun && this._dryRunYaml) {
      this._dryRunYaml.push(yamlContent);
      return;
    }
    await KubernetesHelper.applyYaml(yamlContent, this.spinner);
  }

  /**
   * Helper: Delete Kubernetes resource (no-op when dryRun)
   */
  async deleteResource(kind, name, namespace = this.namespace) {
    if (this.dryRun) return;
    try {
      await KubernetesHelper.kubectl([
        'delete',
        kind,
        name,
        '-n',
        namespace,
        '--ignore-not-found=true',
      ]);
    } catch {
      // Silently ignore deletion errors during cleanup
    }
  }

  /**
   * Helper: Delete Kubernetes resources by label selector (no-op when dryRun)
   * @param {string} kind - Resource kind (e.g., 'HTTPRoute', 'AgentgatewayBackend')
   * @param {Object} labels - Label key-value pairs to match
   * @param {string} namespace - Namespace (defaults to feature namespace)
   */
  async deleteByLabel(kind, labels, namespace = this.namespace) {
    if (this.dryRun) return;
    const allLabels = this.deploymentId
      ? { ...labels, 'agentgateway.dev/deployment': this.deploymentId }
      : labels;
    const selector = Object.entries(allLabels)
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    try {
      await KubernetesHelper.kubectl([
        'delete',
        kind,
        '-l',
        selector,
        '-n',
        namespace,
        '--ignore-not-found=true',
      ]);
    } catch {
      // Silently ignore deletion errors during cleanup
    }
  }

  /**
   * Helper: Load and apply YAML file from feature config directory
   * @param {string} filename - Name of the YAML file (relative to feature's config dir)
   * @param {Object} overrides - Optional overrides to merge into the YAML
   */
  async applyYamlFile(filename, overrides = {}) {
    // Use getFeaturePath() if available, otherwise use just the feature name
    const featurePath =
      typeof this.getFeaturePath === 'function' ? this.getFeaturePath() : this.name;
    const configPath = join(PROJECT_ROOT, 'features', featurePath, 'config', filename);

    try {
      const content = await readFile(configPath, 'utf8');
      let resource = yaml.load(content);

      // Update namespace in the resource if it differs from the YAML default
      if (resource.metadata && resource.metadata.namespace !== this.namespace) {
        resource.metadata.namespace = this.namespace;
      }

      // Merge overrides (deep merge)
      if (Object.keys(overrides).length > 0) {
        resource = this.deepMerge(resource, overrides);
      }

      await this.applyResource(resource);
    } catch (error) {
      throw new Error(`Failed to apply YAML file ${filename}: ${error.message}`);
    }
  }

  /**
   * Helper: Deep merge two objects
   * If a value is undefined, it removes the key from the target
   */
  deepMerge(target, source) {
    const output = { ...target };

    for (const key in source) {
      if (source[key] === undefined) {
        // Remove the key if value is undefined
        delete output[key];
      } else if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
        output[key] = this.deepMerge(target[key] || {}, source[key]);
      } else {
        output[key] = source[key];
      }
    }

    return output;
  }
}

/**
 * Policy Registry - Collects and merges EnterpriseAgentgatewayPolicy resources
 * for staged application at the end of use case deployment.
 *
 * This feature is enabled by default but can be disabled via:
 * - Environment variable: DISABLE_POLICY_COALESCING=true
 *
 * When disabled, each feature applies its own EnterpriseAgentgatewayPolicy directly.
 */
export class PolicyRegistry {
  static policies = new Map(); // Map<targetRefKey, policyEntry>
  static contributors = new Map(); // Map<targetRefKey, Set<featureName>>
  static deploymentContributors = new Map(); // Map<targetRefKey, Set<deploymentId>>
  static enabled = false;

  /**
   * Check if policy coalescing feature is available (not disabled via env var)
   */
  static isCoalescingEnabled() {
    return process.env.DISABLE_POLICY_COALESCING !== 'true';
  }

  static getTargetRefKey(targetRef, defaultNamespace) {
    const kind = targetRef.kind || 'Unknown';
    const ns = targetRef.namespace || defaultNamespace || 'default';
    const name = targetRef.name || 'unknown';
    return `${kind}:${ns}/${name}`;
  }

  static enable() {
    // Only enable if coalescing feature is not disabled
    if (this.isCoalescingEnabled()) {
      this.enabled = true;
      this.clear();
    }
  }
  static disable() {
    this.enabled = false;
  }
  static isEnabled() {
    return this.enabled && this.isCoalescingEnabled();
  }
  static clear() {
    this.policies.clear();
    this.contributors.clear();
    this.deploymentContributors.clear();
  }

  static register(policy, featureName, defaultNamespace, deploymentId) {
    // Returns true if registered (deferred), false if should apply immediately
    if (!this.enabled) return false;
    if (policy.kind !== 'EnterpriseAgentgatewayPolicy') return false;

    const targetRefs = policy.spec?.targetRefs || [];
    if (targetRefs.length === 0) return false;

    for (const targetRef of targetRefs) {
      const key = this.getTargetRefKey(targetRef, defaultNamespace);

      if (this.policies.has(key)) {
        const existing = this.policies.get(key);
        const merged = this.mergePolicy(existing, policy, featureName);
        this.policies.set(key, merged);
      } else {
        const entry = JSON.parse(JSON.stringify(policy));
        entry._targetRefKey = key;
        this.policies.set(key, entry);
      }

      if (!this.contributors.has(key)) this.contributors.set(key, new Set());
      this.contributors.get(key).add(featureName);

      if (deploymentId) {
        if (!this.deploymentContributors.has(key)) this.deploymentContributors.set(key, new Set());
        this.deploymentContributors.get(key).add(deploymentId);
      }
    }
    return true;
  }

  static mergePolicy(existing, incoming, featureName) {
    const merged = JSON.parse(JSON.stringify(existing));

    // Merge labels
    if (incoming.metadata?.labels) {
      merged.metadata.labels = { ...(merged.metadata.labels || {}), ...incoming.metadata.labels };
    }

    // Merge spec.traffic
    if (incoming.spec?.traffic) {
      merged.spec.traffic = this.mergeSection(
        merged.spec.traffic || {},
        incoming.spec.traffic,
        'spec.traffic',
        featureName
      );
    }

    // Merge spec.backend
    if (incoming.spec?.backend) {
      merged.spec.backend = this.mergeSection(
        merged.spec.backend || {},
        incoming.spec.backend,
        'spec.backend',
        featureName
      );
    }

    return merged;
  }

  static mergeSection(existing, incoming, path, featureName) {
    if (!incoming) return existing;
    if (!existing || Object.keys(existing).length === 0) return incoming;

    const result = { ...existing };
    for (const [key, value] of Object.entries(incoming)) {
      if (result[key] === undefined) {
        result[key] = value;
      } else if (Array.isArray(value)) {
        // Merge arrays by union: deduplicate identical entries, detect same-name conflicts
        const existingArr = Array.isArray(result[key]) ? result[key] : [result[key]];
        const existingMap = new Map(existingArr.map(item => [JSON.stringify(item), item]));
        for (const item of value) {
          const itemStr = JSON.stringify(item);
          if (!existingMap.has(itemStr)) {
            if (item && typeof item === 'object' && 'name' in item) {
              const nameConflict = existingArr.find(
                e => e && typeof e === 'object' && e.name === item.name
              );
              if (nameConflict) {
                throw new Error(
                  `Policy conflict at ${path}.${key}[name=${item.name}]: feature '${featureName}' cannot set this field - ` +
                    'already set by previous feature(s). Only one feature can configure each policy field.'
                );
              }
            }
            existingMap.set(itemStr, item);
          }
        }
        result[key] = [...existingMap.values()];
      } else if (typeof value === 'object' && value !== null) {
        result[key] = this.mergeSection(result[key], value, `${path}.${key}`, featureName);
      } else if (JSON.stringify(result[key]) === JSON.stringify(value)) {
        // Allow identical scalar values from multiple features (e.g., phase: 'PreRouting')
      } else {
        throw new Error(
          `Policy conflict at ${path}.${key}: feature '${featureName}' cannot set this field - ` +
            'already set by previous feature(s). Only one feature can configure each policy field.'
        );
      }
    }
    return result;
  }

  /**
   * Reads back whichever deployments the live object (if it exists yet) already lists as
   * contributors. Each `agw usecase deploy`/`agw walkthrough run` invocation is its own
   * process with its own empty PolicyRegistry maps, so a second deployment's commit() has no
   * in-memory record of a first deployment's earlier, separate commit() - without this read,
   * it would silently overwrite the first's `agentgateway.dev/contributor-deployments`
   * annotation instead of adding to it, and cleanupMergedPolicies() could never tell the
   * object was still shared. Best-effort: a missing object or an unreadable annotation is
   * just treated as "none yet".
   */
  static async _getLiveContributorDeployments(kind, name, namespace) {
    try {
      const result = await KubernetesHelper.kubectl(
        [
          'get',
          kind,
          name,
          '-n',
          namespace,
          '-o',
          "jsonpath={.metadata.annotations['agentgateway\\.dev/contributor-deployments']}",
        ],
        { ignoreError: true }
      );
      if (result.exitCode !== 0 || !result.stdout.trim()) return [];
      return result.stdout.trim().split('_').filter(Boolean);
    } catch {
      return [];
    }
  }

  static async commit(options = {}) {
    const { dryRun = false, spinner = null } = options;
    const yamlDocs = [];

    for (const [key, policy] of this.policies) {
      const contributors = Array.from(this.contributors.get(key) || []);
      const ownDeploymentContributors = Array.from(this.deploymentContributors.get(key) || []);
      const targetRefKey = policy._targetRefKey || '';
      const cleanPolicy = JSON.parse(JSON.stringify(policy));
      delete cleanPolicy._targetRefKey;

      // Single contributor: use <feature>-<targetRef name> for clarity
      // Multiple contributors: use merged-<contributors>-<targetRef name>
      const targetSuffix = targetRefKey.split('/').pop() || '';
      let policyName;
      if (contributors.length === 1) {
        policyName = targetSuffix ? `${contributors[0]}-${targetSuffix}` : contributors[0];
      } else {
        const baseName = `merged-${contributors.join('-')}`;
        policyName = targetSuffix ? `${baseName}-${targetSuffix}` : baseName;
      }
      cleanPolicy.metadata.name = policyName;

      const existingDeploymentContributors = dryRun
        ? []
        : await this._getLiveContributorDeployments(
            cleanPolicy.kind,
            policyName,
            cleanPolicy.metadata.namespace
          );
      const deploymentContributors = Array.from(
        new Set([...existingDeploymentContributors, ...ownDeploymentContributors])
      );

      cleanPolicy.metadata.labels = {
        ...(cleanPolicy.metadata.labels || {}),
        'agentgateway.dev/merged-policy': 'true',
        'agentgateway.dev/contributors': contributors.join('_'),
      };
      // Which usecase(s)/walkthrough(s) contributed - lets cleanupMergedPolicies() delete this
      // object only when its caller is the sole contributor, never one another deployment
      // still relies on. An annotation, not a label: usecase/walkthrough names are
      // user-chosen and unbounded, and a joined multi-deployment list can exceed the 63-byte
      // label-value limit a label would enforce (annotations have no such limit). Omitted
      // when nothing ever passed a deploymentId, so callers that don't opt in (e.g. runbook
      // dry-run previews) see unchanged output.
      if (deploymentContributors.length > 0) {
        cleanPolicy.metadata.annotations = {
          ...(cleanPolicy.metadata.annotations || {}),
          'agentgateway.dev/contributor-deployments': deploymentContributors.join('_'),
        };
      }

      const yamlContent = yaml.dump(cleanPolicy, { lineWidth: -1, indent: 2 });

      if (dryRun) {
        yamlDocs.push(yamlContent);
      } else {
        await KubernetesHelper.applyYaml(yamlContent, spinner);
        // Wait for the data plane to actually attach this policy before the caller's first
        // request fires - status.ancestors[].conditions flips Attached=True as soon as the
        // control plane accepts it, which can briefly race ahead of enforcement.
        await KubernetesHelper.waitForConditionTrue(
          cleanPolicy.kind,
          policyName,
          cleanPolicy.metadata.namespace,
          '{.status.ancestors[0].conditions[?(@.type=="Attached")].status}'
        );
      }
    }
    return yamlDocs;
  }

  /**
   * Deletes merged EnterpriseAgentgatewayPolicy resources `deploymentId` is the SOLE
   * contributor to; for one still shared with another deployment, removes just `deploymentId`
   * from its `agentgateway.dev/contributor-deployments` annotation (never touching `spec`) and
   * leaves the object itself in place, so whichever deployment cleans up last still finds
   * itself as the sole remaining contributor and can delete it - rather than leaving a stale
   * reference naming an already-cleaned-up deployment forever. Silently ignores a policy
   * belonging entirely to a different deployment. A per-feature cleanup() can only delete a
   * policy by that feature's own expected name, never the renamed `<feature>-<target>`/
   * `merged-<a>-<b>-<target>` object commit() actually applies, so this sweep is the only way
   * those resources get cleaned up at all. Scans every namespace, not just the deployment's
   * default, since a merged policy's targetRef (e.g. a Keycloak Service) can live in any
   * namespace. Shared by UseCaseManager and the walkthrough runner. Best-effort: never
   * throws, only warns.
   * @param {string} deploymentId - the usecase/walkthrough name doing the cleanup
   */
  static async cleanupMergedPolicies(deploymentId) {
    // Features stamp this.deploymentId (already sanitized by the Feature constructor) onto
    // what they create - comparing a raw, unsanitized caller id against that would never
    // match for any name sanitization actually changed (invalid characters, '_', >63 bytes).
    deploymentId = sanitizeDeploymentId(deploymentId);
    try {
      const result = await KubernetesHelper.kubectl(
        [
          'get',
          'enterpriseagentgatewaypolicy',
          '-A',
          '-l',
          'agentgateway.dev/merged-policy=true',
          '-o',
          'json',
        ],
        { ignoreError: true }
      );

      if (result.exitCode !== 0) {
        Logger.warn(
          `Failed to list merged EnterpriseAgentgatewayPolicy resources for cleanup: ${result.stderr?.trim() || `exit code ${result.exitCode}`}`
        );
        return;
      }

      let items;
      try {
        items = JSON.parse(result.stdout).items || [];
      } catch (error) {
        Logger.warn(`Failed to parse merged policy list for cleanup: ${error.message}`);
        return;
      }

      let unannotatedCount = 0;

      for (const item of items) {
        const policyName = item.metadata?.name;
        const policyNamespace = item.metadata?.namespace;
        if (!policyName || !policyNamespace) continue;

        const deploymentsAnnotation =
          item.metadata?.annotations?.['agentgateway.dev/contributor-deployments'];
        const deployments = deploymentsAnnotation
          ? deploymentsAnnotation.split('_').filter(Boolean)
          : [];
        if (!deploymentsAnnotation) unannotatedCount++;

        if (!deployments.includes(deploymentId)) {
          // Not ours - some other deployment's (or an unlabeled/pre-migration) merged policy.
          continue;
        }
        if (deployments.length > 1) {
          const others = deployments.filter(d => d !== deploymentId);
          Logger.warn(
            `Merged policy '${policyName}' is still shared with ${others.join(', ')} - removing '${deploymentId}' from its contributor list and skipping deletion`
          );
          const annotateResult = await KubernetesHelper.kubectl(
            [
              'annotate',
              'enterpriseagentgatewaypolicy',
              policyName,
              '-n',
              policyNamespace,
              `agentgateway.dev/contributor-deployments=${others.join('_')}`,
              '--overwrite',
            ],
            { ignoreError: true }
          );
          if (annotateResult.exitCode !== 0) {
            Logger.warn(
              `Failed to update merged policy '${policyName}''s contributor-deployments annotation: ${annotateResult.stderr?.trim() || `exit code ${annotateResult.exitCode}`}`
            );
          }
          continue;
        }

        const deleteResult = await KubernetesHelper.kubectl(
          [
            'delete',
            'enterpriseagentgatewaypolicy',
            policyName,
            '-n',
            policyNamespace,
            '--ignore-not-found=true',
          ],
          { ignoreError: true }
        );
        if (deleteResult.exitCode !== 0) {
          Logger.warn(
            `Failed to delete merged policy '${policyName}': ${deleteResult.stderr?.trim() || `exit code ${deleteResult.exitCode}`}`
          );
        }
      }

      if (unannotatedCount > 0) {
        Logger.info(
          `${unannotatedCount} merged EnterpriseAgentgatewayPolicy resource(s) predate this cleanup scoping and have no contributor-deployments annotation - left in place; redeploy and clean up again, or remove manually if no longer needed.`
        );
      }
    } catch (error) {
      Logger.warn(`Merged-policy cleanup failed: ${error.message}`);
    }
  }

  static getMergedPolicyCount() {
    return this.policies.size;
  }
}

/**
 * Feature Manager - Orchestrates feature deployment
 */
const DEFAULT_GATEWAY_NAME = EDITION_GATEWAY_NAME.enterprise;

export class FeatureManager {
  static features = new Map();
  static defaultNamespace = DEFAULT_NAMESPACE;
  /** Gateway referenced by HTTPRoutes: { name, namespace }. Set by gateway feature or default. */
  static gatewayRef = null;

  /**
   * Register a feature
   */
  static register(name, featureClass) {
    this.features.set(name, featureClass);
  }

  /**
   * Set the default namespace for all features
   */
  static setDefaultNamespace(namespace) {
    this.defaultNamespace = namespace;
  }

  /**
   * Get the default namespace
   */
  static getDefaultNamespace() {
    return this.defaultNamespace;
  }

  /**
   * Set the Gateway referenced by HTTPRoute parentRefs (used when gateway feature overrides default).
   * @param {{ name?: string, namespace?: string }} ref - name and/or namespace; omitted fields keep current or default
   */
  static setGatewayRef(ref = {}) {
    const current = this.getGatewayRef();
    this.gatewayRef = {
      name: ref.name ?? current.name,
      namespace: ref.namespace ?? current.namespace,
    };
  }

  /**
   * Get the Gateway ref for HTTPRoute parentRefs. Defaults to agentgateway in default namespace.
   * @returns {{ name: string, namespace: string }}
   */
  static getGatewayRef() {
    if (this.gatewayRef) {
      return { ...this.gatewayRef };
    }
    return {
      name: DEFAULT_GATEWAY_NAME,
      namespace: this.defaultNamespace,
    };
  }

  /**
   * Check if a feature is registered
   */
  static has(name) {
    return this.features.has(name);
  }

  /**
   * Get the editions a registered feature supports.
   * @param {string} name - Feature name
   * @returns {string[]} Supported editions, or [] if the feature isn't registered
   */
  static getSupportedEditions(name) {
    const FeatureClass = this.features.get(name);
    return FeatureClass ? FeatureClass.SUPPORTED_EDITIONS : [];
  }

  /**
   * Env vars a registered feature reads when deployed with the given config.
   * @param {string} name - Feature name
   * @param {Object} [config] - Feature config, as it appears in a usecase step
   * @returns {Array<{name: string, required: boolean, description: string}>} [] if unregistered
   */
  static envVars(name, config = {}) {
    const FeatureClass = this.features.get(name);
    if (!FeatureClass) return [];
    const feature = new FeatureClass(name, {
      namespace: this.defaultNamespace,
      ...config,
      dryRun: true,
    });
    return feature.envVars();
  }

  /**
   * Whether a registered feature's deploy() requires the core agentgateway proxy to already be running.
   * @param {string} name - Feature name
   * @returns {boolean}
   */
  static requiresGateway(name) {
    const FeatureClass = this.features.get(name);
    return FeatureClass ? !!FeatureClass.REQUIRES_GATEWAY : false;
  }

  /**
   * Deploy a feature (or collect YAML when options.dryRun)
   * @param {string} name - Feature name
   * @param {Object} config - Feature config
   * @param {Object} [options] - Options (dryRun: true to return generated YAML instead of applying)
   * @param {SpinnerLogger} [options.spinner] - Reuse this spinner; caller must succeed/fail after deploy
   * @param {string} [options.edition] - Edition to deploy for; throws if the feature doesn't support it
   * @returns {Promise<string[]|string|null>} When dryRun, array of YAML document strings;
   *   otherwise the feature's accessHint (if it set one) or null
   */
  static async deploy(name, config = {}, options = {}) {
    const { dryRun = false, spinner: externalSpinner = null, edition, deploymentId } = options;
    const FeatureClass = this.features.get(name);

    if (!FeatureClass) {
      throw new Error(`Feature '${name}' is not registered`);
    }

    if (FeatureClass.DEPRECATED) {
      const { replacedBy, reason } = FeatureClass.DEPRECATED;
      Logger.warn(`Feature '${name}' is deprecated: ${reason} Use '${replacedBy}' instead.`);
    }

    if (edition && !FeatureClass.SUPPORTED_EDITIONS.includes(edition)) {
      throw new Error(
        `Feature '${name}' does not support edition '${edition}'. Supported editions: ${FeatureClass.SUPPORTED_EDITIONS.join(', ')}`
      );
    }

    // Merge default namespace if not specified in config
    const finalConfig = {
      namespace: this.defaultNamespace,
      ...config,
      ...(edition ? { edition } : {}),
      ...(deploymentId ? { deploymentId } : {}),
    };

    if (dryRun) {
      finalConfig.dryRun = true;
    }

    const feature = new FeatureClass(name, finalConfig);
    const ownSpinner = externalSpinner == null;
    const spinner = ownSpinner ? new SpinnerLogger() : externalSpinner;

    try {
      // Validate configuration (skip when dryRun - we only need to generate YAML)
      if (!dryRun && !feature.validate()) {
        throw new Error(`Invalid configuration for feature '${name}'`);
      }

      if (dryRun) {
        await feature.deploy();
        return feature._dryRunYaml || [];
      }

      const namespaceMsg =
        feature.namespace !== this.defaultNamespace ? ` (namespace: ${feature.namespace})` : '';
      const deployMsg = `Deploying: ${name}${namespaceMsg}...`;
      if (ownSpinner) {
        spinner.start(deployMsg);
      } else {
        spinner.setText(deployMsg);
      }

      // Pass spinner to feature
      feature.setSpinner(spinner);

      // Ensure namespace exists before applying any resources
      await KubernetesHelper.ensureNamespace(feature.namespace, spinner);

      // Deploy the feature
      await feature.deploy();

      if (ownSpinner) {
        spinner.succeed(`Feature '${name}' deployed successfully`);
        if (feature.accessHint) {
          Logger.info(feature.accessHint);
        }
      }

      return feature.accessHint || null;
    } catch (error) {
      if (ownSpinner) {
        spinner.fail(`Failed to deploy feature '${name}'`);
      }
      throw error;
    }
  }

  /**
   * Clean up a feature
   * @param {string} name - Feature name
   * @param {Object} [config] - Feature config
   * @param {Object} [options] - Options
   * @param {string} [options.edition] - Edition the feature was deployed for
   */
  static async cleanup(name, config = {}, options = {}) {
    const FeatureClass = this.features.get(name);

    if (!FeatureClass) {
      Logger.warn(`Feature '${name}' is not registered, skipping cleanup`);
      return;
    }

    const { edition, deploymentId } = options;

    // Merge default namespace if not specified in config
    // Extract spinner from config if provided (used by AddonInstaller)
    const { spinner: externalSpinner, ...restConfig } = config;
    const finalConfig = {
      namespace: this.defaultNamespace,
      ...restConfig,
      ...(edition ? { edition } : {}),
      ...(deploymentId ? { deploymentId } : {}),
    };

    const feature = new FeatureClass(name, finalConfig);
    const spinner = externalSpinner || new SpinnerLogger();
    const ownSpinner = !externalSpinner;

    try {
      const namespaceMsg =
        feature.namespace !== this.defaultNamespace ? ` (namespace: ${feature.namespace})` : '';

      if (ownSpinner) {
        spinner.start(`Cleaning up feature: ${name}${namespaceMsg}...`);
      }

      // Pass spinner so feature can update text instead of logging (avoids interleaved output)
      feature.setSpinner(spinner);

      // Clean up the feature
      await feature.cleanup();

      if (ownSpinner) {
        spinner.succeed(`Feature '${name}' cleaned up successfully`);
      }
    } catch (error) {
      if (ownSpinner) {
        spinner.fail(`Failed to clean up feature '${name}'`);
      }
      throw error;
    }
  }
}
