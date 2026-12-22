import {
  Logger,
  KubernetesHelper,
  SpinnerLogger,
  CertificateHelper,
  waitForPublicUrl,
  nlbSourceRangeAnnotations,
} from './common.js';
import { readFile, writeFile, unlink } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import * as yaml from 'js-yaml';
import { ProfileManager } from './profiles.js';
import { FeatureManager } from './feature.js';
import {
  EDITIONS,
  EDITION_BASE_NAME,
  EDITION_RELEASE_NAME,
  EDITION_GATEWAY_NAME,
  EDITION_OCI_REGISTRY,
  resolveEdition,
} from './editions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');
const DEFAULT_GATEWAY_YAML = join(PROJECT_ROOT, 'config', 'gateway', 'default-gateway.yaml');
const UI_CONFIG_DIR = join(__dirname, 'config', 'agw-ui');

const INSTALL_STATE_CONFIGMAP = 'agentgateway-install-state';
const AGENTGATEWAY_NAMESPACE = process.env.AGENTGATEWAY_NAMESPACE || 'agentgateway-system';
const AGENTGATEWAY_VERSION = process.env.AGENTGATEWAY_VERSION || 'v2026.12.1';
const GATEWAY_API_VERSION = process.env.GATEWAY_API_VERSION || 'v1.7.1';
const AGENTGATEWAY_OCI_REGISTRY = EDITION_OCI_REGISTRY.enterprise;
const ENTERPRISE_AGENTGATEWAY_LICENSE = process.env.ENTERPRISE_AGENTGATEWAY_LICENSE;

export class AgentGatewayManager {
  /**
   * Load a profile YAML file and resolve environment templates (e.g. {{env.domains.core.keycloak}}).
   * @param {string} profileFile - Path to the profile YAML file
   * @returns {Promise<object>} Resolved profile object
   */
  static async loadProfile(profileFile) {
    return ProfileManager.load(profileFile);
  }

  /**
   * Check if license key is available
   * @throws {Error} If license key is not provided
   */
  static checkLicenseKey() {
    if (!ENTERPRISE_AGENTGATEWAY_LICENSE) {
      throw new Error(
        'ENTERPRISE_AGENTGATEWAY_LICENSE environment variable is required for enterprise-agentgateway installation.\n' +
          'Please set it before running the installation:\n' +
          '  export ENTERPRISE_AGENTGATEWAY_LICENSE="your-license-key"'
      );
    }
  }

  /**
   * Add license key to Helm arguments
   * @param {Array} helmArgs - Array of Helm arguments to modify
   */
  static addLicenseKeyToHelmArgs(helmArgs) {
    if (ENTERPRISE_AGENTGATEWAY_LICENSE) {
      helmArgs.push('--set', `licensing.licenseKey=${ENTERPRISE_AGENTGATEWAY_LICENSE}`);
    }
  }
  static async installGatewayAPICRDs(
    gatewayApiVersion = GATEWAY_API_VERSION,
    channel = 'standard'
  ) {
    const spinner = new SpinnerLogger();
    const resolvedChannel = channel === 'experimental' ? 'experimental' : 'standard';
    spinner.start(`Installing Gateway API CRDs ${gatewayApiVersion} (${resolvedChannel})...`);

    try {
      if (resolvedChannel === 'experimental') {
        // Standard -> experimental is a safe, strict-superset upgrade, but the
        // safe-upgrades ValidatingAdmissionPolicy (bundled with both channel manifests)
        // blocks it on a cluster that still has standard-channel CRDs from a prior
        // install. Clearing it first is upstream's documented remedy; --ignore-not-found
        // makes this a no-op on a cluster with no prior Gateway API CRDs at all.
        // https://gateway-api.sigs.k8s.io/concepts/versioning/#upgrading-from-standard-to-experimental-channel
        await KubernetesHelper.kubectl([
          'delete',
          'validatingadmissionpolicybinding',
          'safe-upgrades.gateway.networking.k8s.io',
          '--ignore-not-found',
        ]);
        await KubernetesHelper.kubectl([
          'delete',
          'validatingadmissionpolicy',
          'safe-upgrades.gateway.networking.k8s.io',
          '--ignore-not-found',
        ]);
      }

      await KubernetesHelper.kubectl([
        'apply',
        '--server-side',
        '-f',
        `https://github.com/kubernetes-sigs/gateway-api/releases/download/${gatewayApiVersion}/${resolvedChannel}-install.yaml`,
      ]);
      spinner.succeed(`Gateway API CRDs ${gatewayApiVersion} (${resolvedChannel}) installed`);
    } catch (error) {
      spinner.fail('Failed to install Gateway API CRDs');
      throw error;
    }
  }

  /**
   * Remove the Gateway API CRDs actually present on the cluster, discovered live rather
   * than by replaying a specific version/channel manifest: a stale version resolved during
   * cleanup (e.g. an install that errored before recording its profile) must not silently
   * miss CRDs added by a newer release that was actually installed. Every Gateway API CRD
   * carries the `gateway.networking.k8s.io/bundle-version` annotation regardless of channel
   * or version, which is used here to identify them. Best-effort: other controllers on the
   * cluster may also depend on these cluster-scoped CRDs, so failures are logged rather than
   * thrown.
   */
  static async cleanupGatewayAPICRDs() {
    const spinner = new SpinnerLogger();
    spinner.start('Removing Gateway API CRDs...');
    let hadError = false;

    // Ships bundled with every channel manifest but isn't a CRD - must be cleared
    // independently of CRD discovery below.
    await KubernetesHelper.kubectl(
      [
        'delete',
        'validatingadmissionpolicybinding',
        'safe-upgrades.gateway.networking.k8s.io',
        '--ignore-not-found',
      ],
      { ignoreError: true }
    );
    await KubernetesHelper.kubectl(
      [
        'delete',
        'validatingadmissionpolicy',
        'safe-upgrades.gateway.networking.k8s.io',
        '--ignore-not-found',
      ],
      { ignoreError: true }
    );

    const listResult = await KubernetesHelper.kubectl(['get', 'crd', '-o', 'json'], {
      ignoreError: true,
    });

    let crdNames = [];
    if (listResult?.exitCode === 0) {
      try {
        const { items = [] } = JSON.parse(listResult.stdout || '{}');
        crdNames = items
          .filter(crd => crd?.metadata?.annotations?.['gateway.networking.k8s.io/bundle-version'])
          .map(crd => crd.metadata.name);
      } catch (error) {
        hadError = true;
        Logger.warn(`Could not parse CRD list: ${error.message}`);
      }
    } else {
      hadError = true;
      Logger.warn(`Could not list CRDs: ${(listResult?.stderr || 'unknown error').trim()}`);
    }

    if (crdNames.length > 0) {
      const deleteResult = await KubernetesHelper.kubectl(
        ['delete', 'crd', ...crdNames, '--ignore-not-found'],
        { ignoreError: true }
      );
      if (deleteResult?.exitCode !== 0) {
        hadError = true;
        Logger.warn(`kubectl delete failed: ${(deleteResult?.stderr || 'unknown error').trim()}`);
      }
    }

    if (hadError) {
      spinner.fail('Failed to remove Gateway API CRDs');
      Logger.warn('Continuing cleanup; Gateway API CRDs may need to be removed manually');
    } else {
      spinner.succeed(
        crdNames.length > 0
          ? `Gateway API CRDs removed (${crdNames.length})`
          : 'No Gateway API CRDs found'
      );
    }
  }

  /**
   * Remove the agentgateway CRDs chart's CRD objects, and its Helm release if one is still
   * tracked. The chart defines its CRDs as regular templated resources (not via Helm's
   * special crds/ directory) carrying `helm.sh/resource-policy: keep`, so `helm uninstall`
   * deliberately skips them.
   *
   * Discovered live by Helm's own ownership annotation (`meta.helm.sh/release-name`) rather
   * than reconstructed from a resolved chart version: every CRD this chart creates carries
   * that annotation regardless of which chart version (or helm values) created it, and
   * regardless of whether that release's own Helm record still exists - the keep policy only
   * protects the CRD objects from `helm uninstall`, not this metadata. A profile/version
   * resolved wrong or stale during cleanup (e.g. no install profile tracked) can no longer
   * cause CRDs to be silently skipped. `helm template` at the resolved version is used only
   * as a last-resort fallback for CRDs with no such annotation at all (e.g. applied via
   * Helm's special crds/ directory feature, which this chart doesn't use, but a future one
   * might).
   */
  static async cleanupAgentGatewayCRDs({ version, ociRegistry, chartName, helmValues } = {}) {
    const spinner = new SpinnerLogger();
    spinner.start('Removing agentgateway CRDs...');
    let hadError = false;
    let tempValuesFile = null;

    const candidateReleaseNames = [
      process.env.AGENTGATEWAY_CRDS_RELEASE,
      ...Object.values(EDITION_BASE_NAME).map(baseName => `${baseName}-crds`),
    ].filter(Boolean);

    const listResult = await KubernetesHelper.kubectl(['get', 'crd', '-o', 'json'], {
      ignoreError: true,
    });

    let crdNames = [];
    if (listResult?.exitCode === 0) {
      try {
        const { items = [] } = JSON.parse(listResult.stdout || '{}');
        crdNames = items
          .filter(crd =>
            candidateReleaseNames.includes(
              crd?.metadata?.annotations?.['meta.helm.sh/release-name']
            )
          )
          .map(crd => crd.metadata.name);
      } catch (error) {
        hadError = true;
        Logger.warn(`Could not parse CRD list: ${error.message}`);
      }
    } else {
      hadError = true;
      Logger.warn(`Could not list CRDs: ${(listResult?.stderr || 'unknown error').trim()}`);
    }

    if (crdNames.length > 0) {
      const deleteResult = await KubernetesHelper.kubectl(
        ['delete', 'crd', ...crdNames, '--ignore-not-found'],
        { ignoreError: true }
      );
      if (deleteResult?.exitCode !== 0) {
        hadError = true;
        Logger.warn(`kubectl delete failed: ${(deleteResult?.stderr || 'unknown error').trim()}`);
      }
    } else if (version && ociRegistry && chartName) {
      try {
        const templateArgs = [
          'template',
          'agentgateway-crds-cleanup',
          `${ociRegistry}/${chartName}`,
          '--version',
          version,
          '--namespace',
          AGENTGATEWAY_NAMESPACE,
        ];
        if (helmValues) {
          tempValuesFile = join(tmpdir(), `agentgateway-crds-cleanup-values-${Date.now()}.yaml`);
          await writeFile(tempValuesFile, yaml.dump(helmValues), 'utf8');
          templateArgs.push('-f', tempValuesFile);
        }

        const rendered = await KubernetesHelper.helm(templateArgs, { ignoreError: true });
        if (rendered?.exitCode !== 0) {
          hadError = true;
          Logger.warn(
            `helm template failed: ${(rendered?.stderr || rendered?.message || 'unknown error').trim()}`
          );
          Logger.warn('CRD objects may need to be removed manually');
        } else {
          let crdDocs = [];
          try {
            crdDocs = yaml
              .loadAll(rendered.stdout)
              .filter(doc => doc?.kind === 'CustomResourceDefinition');
          } catch (error) {
            hadError = true;
            Logger.warn(`Could not parse rendered chart templates: ${error.message}`);
          }

          if (crdDocs.length > 0) {
            const crdYaml = crdDocs.map(doc => yaml.dump(doc)).join('---\n');
            const deleteResult = await KubernetesHelper.kubectl(
              ['delete', '--ignore-not-found', '-f', '-'],
              { input: crdYaml, ignoreError: true }
            );
            if (deleteResult?.exitCode !== 0) {
              hadError = true;
              Logger.warn(
                `kubectl delete failed: ${(deleteResult?.stderr || deleteResult?.message || 'unknown error').trim()}`
              );
              Logger.warn('CRD objects may need to be removed manually');
            }
          }
        }
      } finally {
        if (tempValuesFile) {
          try {
            await unlink(tempValuesFile);
          } catch {
            // Ignore cleanup errors
          }
        }
      }
    }

    const crdsReleaseName = await this.detectInstalledCrdsRelease(spinner);
    if (crdsReleaseName) {
      await KubernetesHelper.helm([
        'uninstall',
        crdsReleaseName,
        '-n',
        AGENTGATEWAY_NAMESPACE,
        '--wait',
      ]);
    }

    if (hadError) {
      spinner.fail('agentgateway CRDs may not be fully removed - see warnings above');
    } else {
      spinner.succeed('agentgateway CRDs removed');
    }
  }

  static resolveVersionAndRegistry(profile) {
    const edition = resolveEdition(profile?.edition);
    const baseName = EDITION_BASE_NAME[edition];
    const defaultOciRegistry = EDITION_OCI_REGISTRY[edition];

    const version = profile?.agentgateway?.version ?? AGENTGATEWAY_VERSION;
    const ociRegistry = profile?.agentgateway?.ociRegistry ?? defaultOciRegistry;
    const gatewayApiVersion = profile?.gatewayApi?.version ?? GATEWAY_API_VERSION;
    const gatewayApiChannel = profile?.gatewayApi?.channel ?? 'standard';
    const crdsVersion = profile?.['agentgateway-crds']?.version ?? version;
    const crdsOciRegistry = profile?.['agentgateway-crds']?.ociRegistry ?? ociRegistry;
    const crdsHelmValues = profile?.['agentgateway-crds']?.helmValues ?? null;
    const releaseName = process.env.AGENTGATEWAY_RELEASE || EDITION_RELEASE_NAME[edition];
    const chartName = baseName;
    const crdsReleaseName = process.env.AGENTGATEWAY_CRDS_RELEASE || `${baseName}-crds`;
    const crdsChartName = `${baseName}-crds`;
    return {
      edition,
      version,
      ociRegistry,
      gatewayApiVersion,
      gatewayApiChannel,
      crdsVersion,
      crdsOciRegistry,
      crdsHelmValues,
      releaseName,
      chartName,
      crdsReleaseName,
      crdsChartName,
    };
  }

  static async installAgentGatewayCRDs(
    version = AGENTGATEWAY_VERSION,
    ociRegistry = AGENTGATEWAY_OCI_REGISTRY,
    helmValues = null,
    releaseName = 'enterprise-agentgateway-crds',
    chartName = 'enterprise-agentgateway-crds'
  ) {
    const spinner = new SpinnerLogger();
    spinner.start(`Installing agentgateway CRDs ${version}...`);
    let tempValuesFile = null;

    try {
      await KubernetesHelper.ensureNamespace(AGENTGATEWAY_NAMESPACE, spinner);

      try {
        const helmArgs = [
          'upgrade',
          '-i',
          '--create-namespace',
          '--namespace',
          AGENTGATEWAY_NAMESPACE,
          '--version',
          version,
          releaseName,
          `${ociRegistry}/${chartName}`,
        ];

        if (helmValues) {
          tempValuesFile = join(tmpdir(), `agentgateway-crds-values-${Date.now()}.yaml`);
          await writeFile(tempValuesFile, yaml.dump(helmValues), 'utf8');
          helmArgs.push('-f', tempValuesFile);
        }

        await KubernetesHelper.helm(helmArgs);
        spinner.succeed(`agentgateway CRDs ${version} installed`);
      } catch (error) {
        spinner.fail('Failed to install agentgateway CRDs');
        // Log the actual error for debugging
        if (error.stdout) {
          Logger.error(`Helm output: ${error.stdout}`);
        }
        if (error.stderr) {
          Logger.error(`Helm error: ${error.stderr}`);
        }
        if (error.message) {
          Logger.error(`Error: ${error.message}`);
        }
        throw error;
      }
    } catch (error) {
      spinner.fail('Failed to install agentgateway CRDs');
      throw error;
    } finally {
      if (tempValuesFile) {
        try {
          await unlink(tempValuesFile);
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  static async installCRDs(profileFile = null) {
    let profile = null;
    if (profileFile) {
      profile = await this.loadProfile(profileFile);
    }
    const {
      gatewayApiVersion,
      gatewayApiChannel,
      crdsVersion,
      crdsOciRegistry,
      crdsHelmValues,
      crdsReleaseName,
      crdsChartName,
    } = this.resolveVersionAndRegistry(profile);
    await this.installGatewayAPICRDs(gatewayApiVersion, gatewayApiChannel);
    await this.installAgentGatewayCRDs(
      crdsVersion,
      crdsOciRegistry,
      crdsHelmValues,
      crdsReleaseName,
      crdsChartName
    );
  }

  static async install(profileFile = null) {
    const spinner = new SpinnerLogger();
    let tempValuesFile = null;
    let profile = null;

    if (profileFile) {
      profile = await this.loadProfile(profileFile);
    }
    const { edition, version, ociRegistry, releaseName, chartName } =
      this.resolveVersionAndRegistry(profile);

    try {
      const profileMsg = profileFile ? ' with profile' : '';
      spinner.start(`Installing agentgateway ${version}${profileMsg}...`);

      const helmArgs = [
        'upgrade',
        '-i',
        '-n',
        AGENTGATEWAY_NAMESPACE,
        releaseName,
        `${ociRegistry}/${chartName}`,
        '--version',
        version,
      ];

      if (edition !== 'opensource') {
        this.addLicenseKeyToHelmArgs(helmArgs);
      }

      if (profile?.ui) {
        this.validateUIConfig(profile.ui);
        if (profile.ui.enabled) {
          helmArgs.push(...this.buildUiHelmArgs(profile.ui));
        }
      }

      if (profileFile && profile) {
        if (profile.helmValues) {
          tempValuesFile = join(tmpdir(), `agentgateway-values-${Date.now()}.yaml`);
          const helmValuesYaml = yaml.dump(profile.helmValues);
          await writeFile(tempValuesFile, helmValuesYaml, 'utf8');
          helmArgs.push('-f', tempValuesFile);
        } else {
          helmArgs.push('-f', profileFile);
        }
      }

      helmArgs.push('--wait', '--timeout', '5m');

      try {
        await KubernetesHelper.helm(helmArgs);
        spinner.succeed('agentgateway installed successfully');
      } catch (error) {
        spinner.fail('Failed to install agentgateway Helm chart');
        // Log the actual error for debugging
        if (error.stdout) {
          Logger.error(`Helm output: ${error.stdout}`);
        }
        if (error.stderr) {
          Logger.error(`Helm error: ${error.stderr}`);
        }
        if (error.message) {
          Logger.error(`Error: ${error.message}`);
        }
        throw error;
      }

      // Wait for deployments - the chart creates a controller deployment named after the release
      spinner.start('Waiting for agentgateway components to be ready...');
      try {
        // The deployment name is typically the release name
        await KubernetesHelper.waitForDeployment(AGENTGATEWAY_NAMESPACE, releaseName, 300, spinner);
        spinner.succeed('All components are ready');
      } catch {
        // Deployment might have a different name, try to find it
        Logger.warn(`Deployment ${releaseName} not found, checking for other deployments...`);
        const deployments = await KubernetesHelper.kubectl(
          ['get', 'deployments', '-n', AGENTGATEWAY_NAMESPACE, '-o', 'name'],
          { ignoreError: true }
        );

        if (deployments.stdout && deployments.stdout.trim()) {
          Logger.info(`Found deployments: ${deployments.stdout.trim()}`);
          spinner.succeed('Components are ready (deployment check skipped)');
        } else {
          spinner.fail('No deployments found');
          throw new Error('No agentgateway deployments found in namespace');
        }
      }

      // Step 4: Apply additional resources from profile if any
      if (profile && profile.resources && profile.resources.length > 0) {
        spinner.start(
          `Applying ${profile.resources.length} additional resource(s) from profile...`
        );
        const profileDir = profileFile ? dirname(profileFile) : null;
        await this.applyProfileResources(profile.resources, profileDir, spinner);
        spinner.succeed('Profile resources applied successfully');
      }

      // Step 5: Process feature gates
      if (profile?.featureGates) {
        await this.processFeatureGates(profile.featureGates, spinner);
      }
    } catch (error) {
      spinner.fail('Failed to install agentgateway');
      // Clear spinner before logging detailed errors
      spinner.clear();

      // Log error details for debugging
      if (error.message) {
        Logger.error(`Installation error: ${error.message}`);
      }

      // Log Helm-specific errors if present
      if (error.stdout) {
        Logger.error(`Helm output: ${error.stdout}`);
      }
      if (error.stderr) {
        Logger.error(`Helm error: ${error.stderr}`);
      }

      // If no specific error details, show the error message
      if (!error.stdout && !error.stderr && error.message) {
        Logger.error(`Error: ${error.message}`);
      }

      // Show stack trace in debug mode
      if (error.stack && process.env.DEBUG) {
        Logger.debug(`Stack trace: ${error.stack}`);
      }

      throw error;
    } finally {
      // Clean up temporary values file
      if (tempValuesFile) {
        try {
          await unlink(tempValuesFile);
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  /**
   * Apply additional Kubernetes resources from a profile
   * @param {Array} resources - Array of resource file paths (strings) or resource objects
   * @param {string} profileDir - Directory path where the profile file is located
   * @param {SpinnerLogger} spinner - Spinner logger
   */
  static async applyProfileResources(resources, profileDir, _spinner) {
    if (!resources || resources.length === 0) {
      return;
    }

    for (const resource of resources) {
      try {
        let resourceYaml;
        let resourceName = 'unknown';

        if (typeof resource === 'string') {
          const resourcePath = profileDir ? join(profileDir, resource) : resource;
          resourceName = resource;
          resourceYaml = await readFile(resourcePath, 'utf8');

          const docs = yaml.loadAll(resourceYaml).filter(Boolean);
          resourceName = docs
            .map(d => `${d.kind || 'Resource'} ${d.metadata?.name || resource}`)
            .join(', ');
        } else {
          resourceYaml = yaml.dump(resource);
          resourceName = `${resource.kind || 'Resource'} ${resource.metadata?.name || 'unknown'}`;
        }

        await KubernetesHelper.kubectl(['apply', '-f', '-'], { input: resourceYaml });
        Logger.debug(`Applied ${resourceName}`);
      } catch (error) {
        const resourceName =
          typeof resource === 'string'
            ? resource
            : `${resource.kind || 'Resource'} ${resource.metadata?.name || 'unknown'}`;
        throw new Error(`Failed to apply ${resourceName}: ${error.message}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Feature gates
  // ---------------------------------------------------------------------------

  static async processFeatureGates(featureGates, spinner) {
    if (featureGates.injectExtAuthCustomCaCert) {
      await this.processInjectCaCert(featureGates.injectExtAuthCustomCaCert, spinner);
    }
  }

  static async processInjectCaCert(config, spinner) {
    if (!config.enabled) return;

    const sourceSecret = config.sourceSecret || 'keycloak-tls';
    const sourceNamespace = config.sourceNamespace || 'keycloak';
    const caSecretName = config.caSecretName || 'keycloak-ca';

    spinner.start('Copying CA certificate to agentgateway namespace...');

    const caCrt = await this.extractCaCertFromSecret(sourceSecret, sourceNamespace);
    if (!caCrt) {
      spinner.warn(
        `Could not extract CA certificate from ${sourceNamespace}/${sourceSecret} — skipping`
      );
      return;
    }

    await this.createCaSecret(caSecretName, caCrt);

    spinner.succeed(`CA secret '${caSecretName}' created in ${AGENTGATEWAY_NAMESPACE}`);
  }

  static async extractCaCertFromSecret(secretName, namespace) {
    try {
      const result = await KubernetesHelper.kubectl([
        'get',
        'secret',
        secretName,
        '-n',
        namespace,
        '-o',
        'jsonpath={.data.ca\\.crt}',
      ]);
      let b64 = (result.stdout || '').trim();

      if (!b64) {
        const fallback = await KubernetesHelper.kubectl([
          'get',
          'secret',
          secretName,
          '-n',
          namespace,
          '-o',
          'jsonpath={.data.tls\\.crt}',
        ]);
        b64 = (fallback.stdout || '').trim();
      }

      if (!b64) return null;
      return Buffer.from(b64, 'base64').toString('utf8');
    } catch (error) {
      Logger.warn(`Failed to read TLS secret ${namespace}/${secretName}: ${error.message}`);
      return null;
    }
  }

  static async createCaSecret(name, caCrt) {
    const secret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name,
        namespace: AGENTGATEWAY_NAMESPACE,
        labels: {
          'app.kubernetes.io/managed-by': 'agentgateway-demo',
          'agentgateway.dev/feature-gate': 'injectExtAuthCustomCaCert',
        },
      },
      type: 'Opaque',
      stringData: { 'ca.crt': caCrt },
    };

    const yamlContent = yaml.dump(secret, { lineWidth: -1, indent: 2 });
    await KubernetesHelper.applyYaml(yamlContent);
  }

  /**
   * Detect which edition's Helm release (if any) is installed in the agentgateway namespace.
   * @returns {Promise<string|null>} The installed release name, or null if none is found
   */
  static async detectInstalledRelease() {
    if (!(await KubernetesHelper.isClusterAccessible())) {
      throw new Error(
        'Cannot reach the Kubernetes API — check your kubeconfig/credentials before continuing.'
      );
    }

    try {
      const result = await KubernetesHelper.helm(
        ['list', '-n', AGENTGATEWAY_NAMESPACE, '-o', 'json'],
        { ignoreError: true }
      );
      if (!result?.stdout) return null;
      const releases = JSON.parse(result.stdout);
      const names = new Set((releases || []).map(r => r.name));
      for (const edition of EDITIONS) {
        const releaseName = EDITION_RELEASE_NAME[edition];
        if (names.has(releaseName)) return releaseName;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Detect which edition's agentgateway CRDs Helm release (if any) is installed. Checked by
   * listing releases rather than recomputing the expected name, since AGENTGATEWAY_CRDS_RELEASE
   * may differ between the install and the current shell session.
   * @returns {Promise<string|null>} The installed CRDs release name, or null if none is found
   * @param {SpinnerLogger} [externalSpinner] - reuse a caller's active spinner (see
   *   KubernetesHelper.isClusterAccessible)
   */
  static async detectInstalledCrdsRelease(externalSpinner = null) {
    if (!(await KubernetesHelper.isClusterAccessible('', externalSpinner))) {
      throw new Error(
        'Cannot reach the Kubernetes API — check your kubeconfig/credentials before continuing.'
      );
    }

    try {
      const result = await KubernetesHelper.helm(
        ['list', '-n', AGENTGATEWAY_NAMESPACE, '-o', 'json'],
        { ignoreError: true }
      );
      if (!result?.stdout) return null;
      const releases = JSON.parse(result.stdout);
      const names = new Set((releases || []).map(r => r.name));
      const candidates = [
        process.env.AGENTGATEWAY_CRDS_RELEASE,
        ...Object.values(EDITION_BASE_NAME).map(baseName => `${baseName}-crds`),
      ].filter(Boolean);
      for (const name of candidates) {
        if (names.has(name)) return name;
      }
      return null;
    } catch {
      return null;
    }
  }

  static async verify() {
    Logger.info('Verifying agentgateway installation...');

    try {
      const releaseName = await this.detectInstalledRelease();
      if (releaseName) {
        Logger.success('agentgateway is installed');
        return true;
      }

      Logger.error('agentgateway is not installed');
      return false;
    } catch (error) {
      Logger.error('Failed to verify agentgateway');
      Logger.debug(`Verification error: ${error.message}`);
      return false;
    }
  }

  static async findProfileGatewayClass(profile, profileDir) {
    if (!profile?.resources?.length) return null;
    for (const resource of profile.resources) {
      try {
        let docs;
        if (typeof resource === 'string') {
          const resourcePath = profileDir ? join(profileDir, resource) : resource;
          docs = yaml.loadAll(await readFile(resourcePath, 'utf8'));
        } else {
          docs = [resource];
        }
        for (const parsed of docs) {
          if (parsed?.kind === 'GatewayClass') return parsed;
        }
      } catch {
        // skip unreadable resources
      }
    }
    return null;
  }

  static async findEnterpriseParameters(profile, profileDir) {
    if (!profile?.resources?.length) return null;
    for (const resource of profile.resources) {
      try {
        let docs;
        if (typeof resource === 'string') {
          const resourcePath = profileDir ? join(profileDir, resource) : resource;
          const content = await readFile(resourcePath, 'utf8');
          docs = yaml.loadAll(content);
        } else {
          docs = [resource];
        }
        for (const parsed of docs) {
          if (
            parsed?.kind === 'EnterpriseAgentgatewayParameters' &&
            !parsed?.spec?.sharedExtensions
          ) {
            return parsed;
          }
        }
      } catch {
        // skip unreadable resources
      }
    }
    return null;
  }

  /**
   * Build the default Gateway object (not yet applied/dumped) for a profile: namespace,
   * name, gatewayClassName (from a profile GatewayClass resource or the edition default),
   * and any mTLS/publicHttps listeners or infrastructure.parametersRef the profile
   * configures. Pure - no cluster calls, no logging - so installProxy() can apply it and
   * the runbook generator can render the identical YAML without duplicating this logic.
   * @param {object|null} profile - parsed profile (or null for no profile / edition defaults)
   * @param {string|null} profileDir - directory profile.resources paths resolve against
   * @returns {Promise<object>} the Gateway object, ready for yaml.dump
   */
  static async buildDefaultGateway(profile, profileDir) {
    const gatewayYaml = await readFile(DEFAULT_GATEWAY_YAML, 'utf8');
    const gateway = yaml.load(gatewayYaml);

    if (gateway.metadata.namespace !== AGENTGATEWAY_NAMESPACE) {
      gateway.metadata.namespace = AGENTGATEWAY_NAMESPACE;
    }

    const { edition } = this.resolveVersionAndRegistry(profile);

    // Use the resolved edition's own default Gateway name (byte-identical to the
    // hardcoded default in default-gateway.yaml for enterprise). Kept distinct from the
    // opensource release/chart name so the Gateway API controller's auto-provisioned
    // proxy Deployment/Service never collides with the controller's own resources.
    gateway.metadata.name = EDITION_GATEWAY_NAME[edition];

    // Use custom GatewayClass from profile if defined; otherwise default to the
    // resolved edition's own default GatewayClass name (byte-identical to the
    // hardcoded default in default-gateway.yaml for enterprise).
    const profileGatewayClass = await this.findProfileGatewayClass(profile, profileDir);
    gateway.spec.gatewayClassName = profileGatewayClass
      ? profileGatewayClass.metadata.name
      : EDITION_BASE_NAME[edition];

    // Wire the HTTPS listener + client-cert validation the gateway-mtls addon's CA chain
    // and server cert support, so profiles that opt in get an mTLS-ready Gateway from
    // the start instead of a usecase mutating the shared Gateway at deploy time. Kept off
    // port 443 - see the publicHttps block below for why.
    const mtls = profile?.gateway?.mtls;
    if (mtls?.enabled) {
      const mtlsPort = mtls.port || 8443;
      gateway.spec.listeners.push({
        name: 'https',
        port: mtlsPort,
        protocol: 'HTTPS',
        tls: {
          mode: 'Terminate',
          certificateRefs: [{ name: mtls.serverCertSecretName || 'gateway-mtls-server-tls' }],
        },
        allowedRoutes: { namespaces: { from: 'All' } },
      });
      gateway.spec.tls = {
        frontend: {
          default: {
            validation: {
              mode: 'AllowValidOnly',
              caCertificateRefs: [
                { name: mtls.caConfigMapName || 'gateway-mtls-ca', kind: 'ConfigMap', group: '' },
              ],
            },
          },
        },
      };
    }

    // Wire a second, plain HTTPS listener (real cert, no client-cert requirement) on the
    // standard port 443, for clients that refuse non-TLS OAuth endpoints but can't present
    // an mTLS client cert (e.g. browser-based OAuth logins, which assume port 443 when a
    // URL doesn't spell one out) - see the gateway-mtls addon's publicHttps config.
    const publicHttps = profile?.gateway?.publicHttps;
    if (publicHttps?.enabled) {
      const port = publicHttps.port || 443;
      gateway.spec.listeners.push({
        name: 'https-public',
        port,
        protocol: 'HTTPS',
        tls: {
          mode: 'Terminate',
          certificateRefs: [{ name: publicHttps.certSecretName || 'gateway-public-tls' }],
        },
        allowedRoutes: { namespaces: { from: 'All' } },
      });
      gateway.spec.tls = gateway.spec.tls || {};
      gateway.spec.tls.frontend = gateway.spec.tls.frontend || {};
      // frontend.default is required by the CRD whenever frontend is set at all - an empty
      // object is valid and means "no client-cert validation on the default listener",
      // which is correct here when mtls isn't also enabled.
      gateway.spec.tls.frontend.default = gateway.spec.tls.frontend.default || {};
      gateway.spec.tls.frontend.perPort = gateway.spec.tls.frontend.perPort || [];
      gateway.spec.tls.frontend.perPort.push({ port, tls: {} });
    }

    // Wire Gateway-level parameters (logging, etc.)
    const enterpriseParams = await this.findEnterpriseParameters(profile, profileDir);
    if (enterpriseParams) {
      gateway.spec = gateway.spec || {};
      gateway.spec.infrastructure = {
        parametersRef: {
          name: enterpriseParams.metadata?.name,
          group: 'enterpriseagentgateway.solo.io',
          kind: 'EnterpriseAgentgatewayParameters',
        },
      };
    }

    return gateway;
  }

  static async installProxy(profileFile = null) {
    const spinner = new SpinnerLogger();

    const isInstalled = await this.verify();
    if (!isInstalled) {
      Logger.error('agentgateway is not installed. Run: agw base install first');
      throw new Error('agentgateway not installed');
    }

    spinner.start('Creating agentgateway Gateway...');

    let profile = null;
    let profileDir = null;
    if (profileFile) {
      profile = await this.loadProfile(profileFile);
      profileDir = dirname(profileFile);
    }

    const gateway = await this.buildDefaultGateway(profile, profileDir);
    const gatewayName = gateway.metadata.name;

    const profileGatewayClass = await this.findProfileGatewayClass(profile, profileDir);
    if (profileGatewayClass) {
      spinner.info(`Using GatewayClass '${profileGatewayClass.metadata.name}' from profile`);
    }

    const gatewayHostname = profile?.gateway?.hostname;
    const gatewaySourceRanges = profile?.gateway?.sourceRanges;

    const mtls = profile?.gateway?.mtls;
    if (mtls?.enabled) {
      spinner.info(
        `Enabling mTLS: HTTPS listener + client-cert validation added to Gateway on port ${mtls.port || 8443}`
      );
    }

    const publicHttps = profile?.gateway?.publicHttps;
    if (publicHttps?.enabled) {
      spinner.info(
        `Enabling public HTTPS: listener added to Gateway on port ${publicHttps.port || 443}`
      );
    }

    if (gateway.spec.infrastructure?.parametersRef) {
      spinner.info(
        `Attaching EnterpriseAgentgatewayParameters '${gateway.spec.infrastructure.parametersRef.name}' to Gateway`
      );
    }

    const gatewayYaml = yaml.dump(gateway, { lineWidth: -1, indent: 2 });
    await KubernetesHelper.applyYaml(gatewayYaml, spinner);
    spinner.succeed('agentgateway Gateway created');

    // Wait for deployment
    spinner.start('Waiting for agentgateway proxy to be ready...');
    await KubernetesHelper.waitForDeployment(AGENTGATEWAY_NAMESPACE, gatewayName, 300, spinner);
    spinner.succeed('agentgateway proxy is ready');

    // Annotate the LB Service so external-dns (service source) creates the DNS record
    if (gatewayHostname && CertificateHelper.isExternalHostname(gatewayHostname)) {
      try {
        await KubernetesHelper.kubectl([
          'annotate',
          'service',
          gatewayName,
          '-n',
          AGENTGATEWAY_NAMESPACE,
          `external-dns.kubernetes.io/hostname=${gatewayHostname}`,
          '--overwrite',
        ]);
        spinner.info(`Annotated Service for DNS: ${gatewayHostname}`);
      } catch {
        Logger.warn(
          'Could not annotate Service for external-dns — DNS record may not be created automatically'
        );
      }

      try {
        await KubernetesHelper.kubectl([
          'annotate',
          'service',
          gatewayName,
          '-n',
          AGENTGATEWAY_NAMESPACE,
          ...Object.entries(nlbSourceRangeAnnotations(gatewaySourceRanges)).map(
            ([key, value]) => `${key}=${value}`
          ),
          '--overwrite',
        ]);
        spinner.info('Annotated Service for AWS NLB source-range gating');
      } catch {
        Logger.warn('Could not annotate Service for NLB source-range gating');
      }
    }

    // Wait for DNS to propagate for the public gateway hostname. Prefer the public HTTPS
    // listener (trusted cert, no client-cert requirement) when enabled, so this actually
    // verifies TLS end-to-end instead of only ever checking the plain HTTP listener. The
    // mTLS listener can't be probed this way since it requires a client cert to complete
    // the handshake.
    if (gatewayHostname && CertificateHelper.isExternalHostname(gatewayHostname)) {
      const reachability = publicHttps?.enabled
        ? { protocol: 'https', port: publicHttps.port || 443 }
        : { protocol: 'http', port: 8080 };
      await waitForPublicUrl(gatewayHostname, {
        ...reachability,
        spinner,
        log: (msg, level) => {
          const fn = Logger[level] || Logger.info;
          fn(msg);
        },
      });
    }

    // Get gateway address
    try {
      const address = await KubernetesHelper.getLoadBalancerAddress(
        AGENTGATEWAY_NAMESPACE,
        gatewayName,
        60
      );
      Logger.success(`Gateway address: ${address}`);
      console.log(`export AGENTGATEWAY_ADDRESS=${address}`);
    } catch {
      Logger.warn('LoadBalancer address not yet assigned');
      Logger.info('For local testing, use port-forwarding:');
      Logger.info(
        `  kubectl port-forward -n ${AGENTGATEWAY_NAMESPACE} deployment/${gatewayName} 8080:8080`
      );
    }
  }

  /**
   * Validate the profile's `ui:` config. Throws on missing required fields when enabled;
   * a no-op when disabled or absent.
   */
  static validateUIConfig(ui) {
    if (!ui?.enabled) return;
    if (ui.oidc?.enabled) {
      if (!ui.oidc.issuerUrl) {
        throw new Error('ui.oidc.enabled requires ui.oidc.issuerUrl to also be set');
      }
      if (!ui.oidc.backendClientSecret) {
        throw new Error('ui.oidc.enabled requires ui.oidc.backendClientSecret to also be set');
      }
    }
    if (ui.tracingBackend) {
      const { name, namespace, port } = ui.tracingBackend;
      if (!name || !namespace || !port) {
        throw new Error(
          'ui.tracingBackend requires name, namespace, and port all set together - a partial override would silently drop the missing fields from the applied tracing policy'
        );
      }
    }
  }

  /**
   * Build the enterprise-agentgateway-ui subchart's --set/--set-string helm args, passed
   * into the same `helm upgrade` call that installs the core chart. Client IDs are left at
   * the chart's own defaults (enterprise-agentgateway-ui / enterprise-agentgateway-ui-backend)
   * -- Keycloak clients must match those exact IDs.
   */
  static buildUiHelmArgs(ui) {
    const args = ['--set', 'ui.enabled=true'];

    if (ui.oidc?.enabled) {
      args.push('--set-string', `ui.oidc.issuer=${ui.oidc.issuerUrl}`);
      args.push('--set-string', `ui.backend.oidc.secret=${ui.oidc.backendClientSecret}`);
    }

    if (ui.serviceType) {
      args.push('--set', `ui.service.type=${ui.serviceType}`);
    }

    for (const [key, value] of Object.entries(ui.nodeSelector || {})) {
      args.push('--set', `ui.nodeSelector.${key}=${value}`);
    }

    if (ui.features?.costManagement?.enabled) {
      args.push('--set', 'ui.features.costManagement=true');
    }

    // Always on, matching the old static values.yaml default -- the chart itself defaults
    // persistence to false (evaluation/small-install sizing).
    args.push('--set', 'ui.clickhouse.persistentVolume.enabled=true');
    const clickhouse = ui.clickhouse?.persistentVolume || {};
    if (clickhouse.size) {
      args.push('--set', `ui.clickhouse.persistentVolume.size=${clickhouse.size}`);
    }
    if (clickhouse.storageClass) {
      args.push('--set', `ui.clickhouse.persistentVolume.storageClass=${clickhouse.storageClass}`);
    }
    // Chart defaults reserve 2 CPUs and 3Gi memory for the bundled ClickHouse -- too much
    // for a demo cluster (same fix agentic-field-kit's own agentgateway addon applies).
    // Both are overridable per-profile for larger clusters.
    const clickhouseResources = ui.clickhouse?.resources?.requests || {};
    args.push('--set', `ui.clickhouse.resources.requests.cpu=${clickhouseResources.cpu || '300m'}`);
    args.push(
      '--set',
      `ui.clickhouse.resources.requests.memory=${clickhouseResources.memory || '1Gi'}`
    );

    return args;
  }

  /**
   * Apply one of the UI's static YAML templates (src/lib/config/agw-ui/), deep-merging
   * an override object the same way installProxy() does for the default Gateway.
   */
  static async applyUiYamlFile(fileName, overrides, spinner) {
    const filePath = join(UI_CONFIG_DIR, fileName);
    const content = await readFile(filePath, 'utf8');
    const resource = yaml.load(content);
    const merged = this.deepMergeResource(resource, overrides);
    const mergedYaml = yaml.dump(merged, { lineWidth: -1, indent: 2 });
    await KubernetesHelper.applyYaml(mergedYaml, spinner);
    return merged;
  }

  /**
   * Shallow-aware deep merge: plain objects merge recursively, arrays and scalars replace
   * wholesale. Unlike Feature.deepMerge(), an explicit `undefined` override is not deleted
   * from the result object - it relies on yaml.dump() omitting undefined keys on serialize.
   */
  static deepMergeResource(base, overrides) {
    if (!overrides) return base;
    const result = { ...base };
    for (const [key, value] of Object.entries(overrides)) {
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        base[key] !== null &&
        typeof base[key] === 'object' &&
        !Array.isArray(base[key])
      ) {
        result[key] = this.deepMergeResource(base[key], value);
      } else {
        result[key] = value;
      }
    }
    return result;
  }

  /**
   * Install the enterprise-agentgateway-ui subchart's own HTTPS listener (Certificate +
   * Gateway + HTTPRoute -- no chart-native HTTPRoute support) and tracing policy. No-op
   * when the profile has no `ui:` config, or ui.enabled is false, or ui.hostname is unset
   * (bare ClusterIP/LoadBalancer Service, no custom Gateway -- e.g. agentgateway-with-keycloak).
   */
  static async installUI(profileFile = null) {
    if (!profileFile) return;
    const profile = await this.loadProfile(profileFile);
    const ui = profile?.ui;
    if (!ui?.enabled) return;

    this.validateUIConfig(ui);

    const spinner = new SpinnerLogger();

    if (ui.hostname && ui.tls?.enabled) {
      const secretName = ui.tls.secretName || 'agw-ui-tls';
      const issuerName = ui.tls.issuer || 'letsencrypt-dns';

      spinner.start(`Configuring HTTPS for AGW UI at https://${ui.hostname}...`);

      await this.applyUiYamlFile(
        'certificate.yaml',
        { spec: { secretName, issuerRef: { name: issuerName }, dnsNames: [ui.hostname] } },
        spinner
      );

      await this.applyUiYamlFile(
        'https-gateway.yaml',
        {
          spec: {
            listeners: [
              {
                name: 'https',
                port: 443,
                protocol: 'HTTPS',
                hostname: ui.hostname,
                tls: { mode: 'Terminate', certificateRefs: [{ name: secretName, kind: 'Secret' }] },
                allowedRoutes: { namespaces: { from: 'All' } },
              },
            ],
            infrastructure: { annotations: nlbSourceRangeAnnotations(ui.sourceRanges) },
          },
        },
        spinner
      );

      await this.applyUiYamlFile(
        'https-route.yaml',
        {
          spec: {
            hostnames: [ui.hostname],
            rules: [
              {
                backendRefs: [{ name: 'enterprise-agentgateway-ui', port: 80 }],
                matches: [{ path: { type: 'PathPrefix', value: '/' } }],
                filters: [
                  {
                    type: 'CORS',
                    cors: {
                      allowCredentials: true,
                      allowOrigins: [`https://${ui.hostname}`],
                      allowMethods: ['GET', 'POST', 'OPTIONS', 'DELETE'],
                      allowHeaders: ['Content-Type', 'Authorization', 'X-Grpc-Web'],
                      exposeHeaders: ['Grpc-Status', 'Grpc-Message'],
                      maxAge: 86400,
                    },
                  },
                ],
              },
            ],
          },
        },
        spinner
      );

      spinner.succeed('HTTPS resources applied');

      if (CertificateHelper.isExternalHostname(ui.hostname)) {
        await waitForPublicUrl(ui.hostname, {
          protocol: 'https',
          spinner,
          log: (msg, level) => {
            const fn = Logger[level] || Logger.info;
            fn(msg);
          },
        });
      }
    }

    spinner.start('Waiting for AGW UI to be ready...');
    try {
      await KubernetesHelper.waitForDeployment(
        AGENTGATEWAY_NAMESPACE,
        'enterprise-agentgateway-ui',
        300,
        spinner
      );
      spinner.succeed('AGW UI is ready');
    } catch (error) {
      spinner.warn(`enterprise-agentgateway-ui may still be starting: ${error.message}`);
    }

    const backendRef = ui.tracingBackend
      ? {
          name: ui.tracingBackend.name,
          namespace: ui.tracingBackend.namespace,
          port: ui.tracingBackend.port,
        }
      : undefined;

    if (ui.applyGatewayTracingPolicy !== false) {
      const gatewayRef = FeatureManager.getGatewayRef();
      await this.applyUiYamlFile('tracing-policy.yaml', {
        spec: {
          targetRefs: [
            { group: 'gateway.networking.k8s.io', kind: 'Gateway', name: gatewayRef.name },
          ],
          ...(backendRef ? { frontend: { tracing: { backendRef } } } : {}),
        },
      });
      Logger.info('Gateway tracing policy applied for AGW UI');
    }

    if (ui.hostname && ui.tls?.enabled) {
      await this.applyUiYamlFile(
        'tracing-suppress-policy.yaml',
        backendRef ? { spec: { frontend: { tracing: { backendRef } } } } : {}
      );
    }

    Logger.success('AGW UI installed successfully');
  }

  /**
   * Delete the UI's own Certificate/Gateway/HTTPRoute/tracing-policy objects. Fixed,
   * hardcoded names regardless of which profile's `ui:` config (if any) created them, so
   * this is safe to call unconditionally and idempotently (--ignore-not-found) -- no
   * profile argument needed, matching how `uninstall()` itself has no profile awareness.
   */
  static async cleanupUI() {
    const kinds = [
      ['httproute', 'agw-enterprise-ui'],
      ['gateway', 'agw-enterprise-ui-https'],
      ['certificate', 'agw-ui-tls'],
      ['secret', 'agw-ui-tls'],
      ['enterpriseagentgatewaypolicy', 'gateway-tracing-to-agw-ui'],
      ['enterpriseagentgatewaypolicy', 'agw-ui-no-trace'],
    ];
    for (const [kind, name] of kinds) {
      await KubernetesHelper.kubectl(
        ['delete', kind, name, '-n', AGENTGATEWAY_NAMESPACE, '--ignore-not-found=true'],
        { ignoreError: true }
      );
    }
  }

  static async status() {
    Logger.info('Checking agentgateway status...');

    try {
      const releaseName = await this.detectInstalledRelease();
      const result = await KubernetesHelper.helm(['list', '-n', AGENTGATEWAY_NAMESPACE], {
        ignoreError: true,
      });

      if (!releaseName || !result.stdout.includes(releaseName)) {
        Logger.error('agentgateway is not installed');
        return;
      }

      console.log('\nHelm release:');
      const releaseResult = await KubernetesHelper.helm(['list', '-n', AGENTGATEWAY_NAMESPACE]);
      console.log(releaseResult.stdout);

      console.log('\nDeployments:');
      const deploymentsResult = await KubernetesHelper.kubectl([
        'get',
        'deployments',
        '-n',
        AGENTGATEWAY_NAMESPACE,
      ]);
      console.log(deploymentsResult.stdout);

      console.log('\nServices:');
      const servicesResult = await KubernetesHelper.kubectl([
        'get',
        'services',
        '-n',
        AGENTGATEWAY_NAMESPACE,
      ]);
      console.log(servicesResult.stdout);

      console.log('\nGateways:');
      const gatewaysResult = await KubernetesHelper.kubectl(
        ['get', 'gateways', '-n', AGENTGATEWAY_NAMESPACE],
        { ignoreError: true }
      );
      console.log(gatewaysResult.stdout || 'No gateways found');
    } catch (error) {
      Logger.error('Failed to get status');
      throw error;
    }
  }

  /**
   * Record which profile (if any) was used for the last successful install, so
   * `base clean -a` can later target only that profile's addons.
   * @param {{ profileName?: string|null }} [opts]
   */
  static async recordInstallState({ profileName } = {}) {
    if (!profileName) {
      await this.clearInstallState();
      return;
    }

    const configMap = {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name: INSTALL_STATE_CONFIGMAP,
        namespace: AGENTGATEWAY_NAMESPACE,
        labels: {
          'app.kubernetes.io/managed-by': 'agentgateway-demo',
          'agentgateway.dev/component': 'install-state-tracker',
        },
      },
      data: {
        profile: profileName,
      },
    };

    const yamlContent = yaml.dump(configMap);
    await KubernetesHelper.applyYaml(yamlContent);
  }

  /**
   * Get the profile name recorded by the last successful install, if any.
   * @returns {Promise<string|null>}
   */
  static async getInstalledProfile() {
    try {
      const result = await KubernetesHelper.kubectl(
        [
          'get',
          'configmap',
          INSTALL_STATE_CONFIGMAP,
          '-n',
          AGENTGATEWAY_NAMESPACE,
          '-o',
          'jsonpath={.data.profile}',
        ],
        { ignoreError: true }
      );
      return result.stdout.trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Clear the recorded install state.
   */
  static async clearInstallState() {
    try {
      await KubernetesHelper.kubectl([
        'delete',
        'configmap',
        INSTALL_STATE_CONFIGMAP,
        '-n',
        AGENTGATEWAY_NAMESPACE,
        '--ignore-not-found=true',
      ]);
    } catch {
      // Ignore errors
    }
  }

  static async uninstall({ deleteNamespace = false, profile = null } = {}) {
    Logger.info('Uninstalling agentgateway...');

    // Check if we can connect to the cluster first
    if (!(await KubernetesHelper.isClusterAccessible())) {
      Logger.info('No cluster connection available, nothing to clean up');
      return;
    }

    try {
      const releaseName = await this.detectInstalledRelease();

      // Delete EnterpriseAgentGatewayParameters CRs before helm uninstall
      // Helm removes the CRD first, leaving CRs stuck in terminating if not pre-deleted
      Logger.info('Deleting EnterpriseAgentGatewayParameters resources...');
      await KubernetesHelper.kubectl(
        ['delete', 'enterpriseagentgatewayparameters', '--all', '-A', '--ignore-not-found'],
        { ignoreError: true }
      );

      await this.cleanupUI();

      if (releaseName) {
        await KubernetesHelper.helm([
          'uninstall',
          releaseName,
          '-n',
          AGENTGATEWAY_NAMESPACE,
          '--wait',
        ]);
        Logger.success('agentgateway uninstalled');
      } else {
        Logger.info('agentgateway helm release not found, skipping uninstall');
      }

      if (deleteNamespace) {
        await this.clearInstallState();

        const { crdsVersion, crdsOciRegistry, crdsChartName, crdsHelmValues } =
          this.resolveVersionAndRegistry(profile);
        if (!profile) {
          Logger.warn(
            'No install profile resolved; agentgateway CRD cleanup falls back to default chart versions for any CRD missing Helm ownership metadata'
          );
        }

        await this.cleanupAgentGatewayCRDs({
          version: crdsVersion,
          ociRegistry: crdsOciRegistry,
          chartName: crdsChartName,
          helmValues: crdsHelmValues,
        });

        // Discovers and removes whatever Gateway API CRDs are actually on the cluster, so
        // it isn't affected by profile resolution and needs no version/channel arguments.
        await this.cleanupGatewayAPICRDs();

        const nsResult = await KubernetesHelper.kubectl(
          ['get', 'namespace', AGENTGATEWAY_NAMESPACE, '-o', 'name'],
          { ignoreError: true }
        );

        if (nsResult?.exitCode === 0 && nsResult?.stdout?.includes(AGENTGATEWAY_NAMESPACE)) {
          Logger.info(
            `Deleting namespace ${AGENTGATEWAY_NAMESPACE} (waiting for LoadBalancer Services to finish reconciling)...`
          );
          // Blocks (no --wait=false) so LoadBalancer Services inside the namespace lose their
          // cloud-controller finalizer before callers tear down aws-load-balancer-controller/
          // external-dns - otherwise those addons get removed mid-reconciliation and the
          // Services (and namespace) are stuck in Terminating forever.
          await KubernetesHelper.kubectl([
            'delete',
            'namespace',
            AGENTGATEWAY_NAMESPACE,
            '--timeout=300s',
          ]);
          Logger.success(`Namespace ${AGENTGATEWAY_NAMESPACE} deleted`);
        }
      }
    } catch (error) {
      Logger.error(`Failed to uninstall agentgateway: ${error.message}`);
      throw error;
    }
  }
}
