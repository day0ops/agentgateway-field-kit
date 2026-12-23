import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { ProvidersFeature } from '../providers/index.js';
import { BACKEND_API_GROUP, BACKEND_KIND } from '../../src/lib/editions.js';

// AgentgatewayModel ships under agentgateway.dev/v1alpha1 in OSS and
// enterpriseagentgateway.solo.io/v1alpha1 in enterprise docs/builds. Verified live against the
// enterprise-agentgateway-crds chart version this repo pins - it registers the CRD under
// agentgateway.dev, so that's the group used here (not the enterpriseagentgateway.solo.io group
// shown in the Solo enterprise docs).
const MODEL_GROUP = 'agentgateway.dev';
const MODEL_API_VERSION = `${MODEL_GROUP}/v1alpha1`;

// spec.provider enum values this feature knows how to configure. Both providers here need
// nothing beyond `transformations` (to rewrite the outbound model name) + policies.auth.secretRef
// (provider API key) - confirmed against this repo's own AgentgatewayBackend usage, where
// anthropic/openai both only ever need `{ model }` (unlike vertex-ai/bedrock/azure, which need
// project/region/endpoint fields whose AgentgatewayModel-level shape isn't confirmed yet - so
// they're intentionally not supported here until that's verified against a real CRD schema).
const PROVIDER_ENUM = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
};

// Decision services a callout virtual model can ask, keyed by provider name.
const CALLOUT_ENDPOINTS = {
  typesafe: ProvidersFeature.getTypesafeDefaults(),
};

// Fixed rule name on the companion HTTPRoute (httpRoute config below) - every model in a given
// feature config attaches under this one rule via its own parentRefs.sectionName, so there's
// never a reason to make this configurable per call.
const HTTP_ROUTE_RULE_NAME = 'models';

/**
 * AgentgatewayModel Feature
 *
 * Builds `AgentgatewayModel` resources (`agentgateway.dev/v1alpha1`), the
 * experimental model-centric API that replaces the AgentgatewayBackend+HTTPRoute pattern used
 * by every other feature in this repo. By default each model attaches directly to a Gateway
 * listener (the documented default) and gets built-in OpenAI-compatible paths and `/v1/models`
 * discovery - no HTTPRoute needed. Pass `httpRoute` to attach via an HTTPRoute instead (the
 * docs recommend this only for path-scoping or multiple independent model tables on one
 * listener - plain Gateway attachment is still the default for everything else).
 *
 * Requires the experimental AgentgatewayModel CRD/API enabled on the cluster
 * (`agentgatewayModels.enabled=true` on the control plane chart, `installAgentgatewayModelCRD=true`
 * on the CRD chart) and a Gateway listener whose `allowedRoutes.kinds` includes AgentgatewayModel
 * (and, when using `httpRoute`, HTTPRoute too).
 *
 * Reference: https://docs.solo.io/agentgateway/latest/llm/models/about/
 *
 * Configuration:
 * {
 *   sectionName: string,        // Gateway listener sectionName (default: 'http', or every listener
 *                                // when httpRoute is set)
 *   httpRoute: {                 // Optional - attach every model below to this HTTPRoute
 *     name: string,              // instead of straight to the Gateway.
 *     pathPrefix: string,        // Required, and must not be '/' - the docs forbid a root-path
 *   },                           // model route sharing a listener with directly (Gateway-)
 *                                // attached models, which this walkthrough's listener has.
 *                                // Agentgateway strips this prefix before resolving built-in
 *                                // paths, so clients call e.g. `<pathPrefix>/v1/chat/completions`.
 *   models: [{
 *     name: string,                        // metadata.name; also the client-facing name when match is omitted
 *     match: string,                       // optional client-facing name/wildcard pattern (spec.match.model)
 *     visibility: 'Public' | 'Internal',   // default 'Public'
 *     provider: 'openai' | 'anthropic',    // concrete model only (mutually exclusive w/ virtualModel)
 *     transformations: [{ field, expression }],  // optional, e.g. stripPrefix
 *     health: {                            // optional, spec.policies.health (eviction for failover)
 *       unhealthyCondition: string,        // CEL expression, e.g. 'true' to evict after every response
 *       eviction: { consecutiveFailures: number, duration?: string },
 *     },
 *     virtualModel: {                      // OR virtual model (mutually exclusive w/ provider)
 *       weighted: { targets: [{ name, weight }] },
 *       conditional: { targets: [{ when?, name }] },  // last entry with no `when` = fallback
 *       failover: { targets: [{ name, priority }] },  // lower priority number = preferred
 *       callout: {                         // ask an external decision service which model to use
 *         provider: 'typesafe',
 *         body: string,                    // CEL: request sent to the service
 *         transformation: { model },       // CEL: maps the response to a model's client-facing name
 *         fallback: string,                // optional, name of the model used when the callout fails
 *       },
 *     },
 *   }],
 * }
 */
export class AgentgatewayModelFeature extends Feature {
  constructor(name, config) {
    super(name, config);
    this.sectionName = config.sectionName || (config.httpRoute ? null : 'http');
    this.httpRoute = config.httpRoute || null;
    this.models = config.models || [];
    this._providerHelper = new ProvidersFeature(name, {
      providers: [],
      namespace: config.namespace,
      dryRun: config.dryRun,
    });
    // Share the same dryRun YAML collector: _providerHelper is a separate Feature instance,
    // so without this, secrets it creates via applyResource() would land in its own isolated
    // _dryRunYaml array instead of the one FeatureManager.deploy() actually returns.
    if (this.dryRun) {
      this._providerHelper._dryRunYaml = this._dryRunYaml;
    }
  }

  envVars() {
    return this.secretProviders().flatMap(name => this._providerHelper.providerEnvVars(name));
  }

  /** Unique provider names whose API key secret these models need. */
  secretProviders() {
    const names = this.models.map(m => m.provider || m.virtualModel?.callout?.provider);
    return [...new Set(names.filter(Boolean))];
  }

  validate() {
    if (this.httpRoute) {
      if (!this.httpRoute.name) {
        throw new Error('agentgateway-model: httpRoute.name is required when httpRoute is set');
      }
      // A root-path model route can't share a listener with directly (Gateway-)attached models
      // (per the docs) - forcing an explicit, non-root prefix here rules that conflict out,
      // rather than letting it surface later as a confusing routing failure on the cluster.
      if (!this.httpRoute.pathPrefix || this.httpRoute.pathPrefix === '/') {
        throw new Error(
          'agentgateway-model: httpRoute.pathPrefix is required and must not be "/" - a root-path ' +
            'model route cannot share a listener with directly attached models'
        );
      }
    }

    if (this.models.length === 0) {
      throw new Error('agentgateway-model: at least one model is required');
    }

    for (const model of this.models) {
      if (!model.name) {
        throw new Error('agentgateway-model: each model requires a name');
      }

      const hasProvider = !!model.provider;
      const hasVirtual = !!model.virtualModel;
      if (hasProvider === hasVirtual) {
        throw new Error(
          `agentgateway-model: model '${model.name}' must set exactly one of provider or virtualModel`
        );
      }

      if (hasProvider && !PROVIDER_ENUM[model.provider]) {
        throw new Error(
          `agentgateway-model: unsupported provider '${model.provider}' for model '${model.name}' ` +
            `(supported: ${Object.keys(PROVIDER_ENUM).join(', ')})`
        );
      }

      if (hasVirtual) {
        const { weighted, conditional, failover, callout } = model.virtualModel;
        const strategyCount = [weighted, conditional, failover, callout].filter(Boolean).length;
        if (strategyCount !== 1) {
          throw new Error(
            `agentgateway-model: virtualModel for '${model.name}' must set exactly one of weighted, conditional, failover, or callout`
          );
        }
        if (callout && !CALLOUT_ENDPOINTS[callout.provider]) {
          throw new Error(
            `agentgateway-model: unsupported callout provider '${callout.provider}' for '${model.name}' ` +
              `(supported: ${Object.keys(CALLOUT_ENDPOINTS).join(', ')})`
          );
        }
        if (callout && !callout.transformation?.model) {
          throw new Error(
            `agentgateway-model: callout.transformation.model is required for '${model.name}'`
          );
        }
      }
    }

    return true;
  }

  async deploy() {
    this.log('Configuring AgentgatewayModel resources...', 'info');
    this._providerHelper.setSpinner(this.spinner);

    const gatewayRef = FeatureManager.getGatewayRef();
    if (this.httpRoute) {
      await this.applyCompanionHttpRoute(gatewayRef);
    }
    for (const providerName of this.secretProviders()) {
      await this.ensureProviderSecret(providerName);
    }

    for (const model of this.models) {
      if (model.provider) {
        await this.applyConcreteModel(model, gatewayRef);
      } else {
        await this.applyVirtualModel(model, gatewayRef);
      }
    }

    this.log('AgentgatewayModel resources configured', 'success');
  }

  async ensureProviderSecret(providerName) {
    if (!this.dryRun) {
      const envVars = this._providerHelper.getRequiredEnvVars({
        name: providerName,
        providerName,
      });
      const missing = envVars.filter(v => !process.env[v]);
      if (missing.length > 0) {
        throw new Error(`Missing env var(s) for provider '${providerName}': ${missing.join(', ')}`);
      }
    }
    await this._providerHelper.createProviderSecret({ name: providerName, providerName });
  }

  async applyCompanionHttpRoute(gatewayRef) {
    await this.applyYamlFile('httproute.yaml', {
      metadata: {
        name: this.httpRoute.name,
        namespace: this.namespace,
        labels: { 'agentgateway.dev/feature': this.name },
      },
      spec: {
        parentRefs: [
          {
            name: gatewayRef.name,
            namespace: gatewayRef.namespace,
            ...(this.sectionName ? { sectionName: this.sectionName } : {}),
          },
        ],
        rules: [
          {
            name: HTTP_ROUTE_RULE_NAME,
            matches: [{ path: { type: 'PathPrefix', value: this.httpRoute.pathPrefix } }],
            backendRefs: [{ group: MODEL_GROUP, kind: 'AgentgatewayModel', name: '*' }],
          },
        ],
      },
    });
    this.log(`HTTPRoute '${this.httpRoute.name}' created for AgentgatewayModel attachment`, 'info');
  }

  buildParentRefs(gatewayRef) {
    if (this.httpRoute) {
      return [
        {
          group: 'gateway.networking.k8s.io',
          kind: 'HTTPRoute',
          name: this.httpRoute.name,
          namespace: this.namespace,
          sectionName: HTTP_ROUTE_RULE_NAME,
        },
      ];
    }
    return [
      {
        group: 'gateway.networking.k8s.io',
        kind: 'Gateway',
        name: gatewayRef.name,
        namespace: gatewayRef.namespace,
        sectionName: this.sectionName,
      },
    ];
  }

  async applyConcreteModel(model, gatewayRef) {
    const spec = { parentRefs: this.buildParentRefs(gatewayRef) };
    if (model.match) spec.match = { model: model.match };
    spec.visibility = model.visibility || 'Public';
    spec.provider = PROVIDER_ENUM[model.provider];
    spec.policies = { auth: { secretRef: { name: `${model.provider}-secret` } } };
    if (model.transformations) spec.policies.transformations = model.transformations;
    if (model.health) spec.policies.health = model.health;

    await this.applyResource({
      apiVersion: MODEL_API_VERSION,
      kind: 'AgentgatewayModel',
      metadata: {
        name: model.name,
        namespace: this.namespace,
        labels: {
          'app.kubernetes.io/managed-by': 'agentgateway-demo',
          'agentgateway.dev/feature': this.name,
        },
      },
      spec,
    });
    this.log(`AgentgatewayModel '${model.name}' created (provider: ${model.provider})`, 'info');
  }

  async applyVirtualModel(model, gatewayRef) {
    const { weighted, conditional, failover, callout } = model.virtualModel;
    let virtualModel;
    if (weighted) {
      virtualModel = {
        weighted: {
          targets: weighted.targets.map(t => ({
            modelRef: { name: t.name },
            weight: t.weight,
          })),
        },
      };
    } else if (conditional) {
      virtualModel = {
        conditional: {
          targets: conditional.targets.map(t => ({
            ...(t.when ? { when: t.when } : {}),
            modelRef: { name: t.name },
          })),
        },
      };
    } else if (callout) {
      const backendName = await this.applyCalloutBackend(model.name, callout.provider);
      virtualModel = {
        callout: {
          backendRef: {
            group: BACKEND_API_GROUP[this.edition],
            kind: BACKEND_KIND[this.edition],
            name: backendName,
          },
          headers: { ':path': JSON.stringify(CALLOUT_ENDPOINTS[callout.provider].path.full) },
          ...(callout.body ? { body: callout.body } : {}),
          transformation: callout.transformation,
          ...(callout.fallback ? { fallback: { modelRef: { name: callout.fallback } } } : {}),
        },
      };
    } else {
      virtualModel = {
        failover: {
          targets: failover.targets.map(t => ({
            modelRef: { name: t.name },
            priority: t.priority,
          })),
        },
      };
    }

    await this.applyResource({
      apiVersion: MODEL_API_VERSION,
      kind: 'AgentgatewayModel',
      metadata: {
        name: model.name,
        namespace: this.namespace,
        labels: {
          'app.kubernetes.io/managed-by': 'agentgateway-demo',
          'agentgateway.dev/feature': this.name,
        },
      },
      spec: {
        parentRefs: this.buildParentRefs(gatewayRef),
        ...(model.match ? { match: { model: model.match } } : {}),
        // Virtual models must be Public and cannot set spec.policies.
        visibility: 'Public',
        virtualModel,
      },
    });
    this.log(`AgentgatewayModel '${model.name}' created (virtual model)`, 'info');
  }

  /**
   * Create the backend a callout calls. It has to be a static backend: a callout to an AI
   * backend never succeeds, so every request would silently use the fallback model.
   */
  async applyCalloutBackend(modelName, providerName) {
    const { host, port } = CALLOUT_ENDPOINTS[providerName];
    const name = `${modelName}-callout`;
    await this.applyResource({
      apiVersion: `${BACKEND_API_GROUP[this.edition]}/v1alpha1`,
      kind: BACKEND_KIND[this.edition],
      metadata: {
        name,
        namespace: this.namespace,
        labels: {
          'app.kubernetes.io/managed-by': 'agentgateway-demo',
          'agentgateway.dev/feature': this.name,
        },
      },
      spec: {
        static: { host, port },
        policies: { auth: { secretRef: { name: `${providerName}-secret` } }, tls: {} },
      },
    });
    return name;
  }

  async cleanup() {
    for (const model of this.models) {
      await this.deleteResource('AgentgatewayModel', model.name, this.namespace);
      if (model.virtualModel?.callout) {
        await this.deleteResource(
          BACKEND_KIND[this.edition],
          `${model.name}-callout`,
          this.namespace
        );
      }
    }
    for (const providerName of this.secretProviders()) {
      await this.deleteResource('Secret', `${providerName}-secret`, this.namespace);
    }
    if (this.httpRoute) {
      await this.deleteResource('HTTPRoute', this.httpRoute.name, this.namespace);
    }
  }
}

export function createAgentgatewayModelFeature(config) {
  return new AgentgatewayModelFeature('agentgateway-model', config);
}
