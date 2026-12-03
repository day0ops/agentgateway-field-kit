// src/lib/runbook-adapters/usecase.js
import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { PROJECT_ROOT } from '../paths.js';
import { UseCaseManager } from '../usecase.js';
import { EnvironmentManager } from '../environment.js';
import { UseCaseTestRunner } from '../usecase-tests.js';
import { codifyProse, inlineCode } from './codify.js';

export const UseCaseAdapter = {
  /**
   * Generate a lab section from a use case YAML.
   * @param {{ name: string, labNum: number, deployedProviders: string[], projectRoot?: string, environment?: string|null }} opts
   * @returns {Promise<string>}
   */
  async generate({
    name,
    labNum,
    deployedProviders = [],
    projectRoot = PROJECT_ROOT,
    environment = null,
  }) {
    const { file, metadata, spec, steps } = await _loadUsecase(name, projectRoot, environment);
    const lines = [];

    // Lab heading
    const labTitle = _formatTitle(metadata.name || name);
    lines.push(`## Lab ${labNum}: ${labTitle}`);
    lines.push('');

    if (deployedProviders.length > 0) {
      lines.push('> **Prerequisite:** Providers from Lab 1 are assumed to be deployed.');
      lines.push('');
    }

    // Description
    if (metadata.description) {
      lines.push(codifyProse(metadata.description.trim()));
      lines.push('');
    }

    // Sequence diagram
    if (spec.diagram) {
      lines.push('### Sequence Diagram');
      lines.push('');
      lines.push('```mermaid');
      lines.push(spec.diagram.trim());
      lines.push('```');
      lines.push('');
    }

    // Steps
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      lines.push(`### Step ${i + 1}: ${step.title}`);
      lines.push('');

      if (step.description) {
        lines.push(codifyProse(step.description.trim()));
        lines.push('');
      }

      for (const featureRef of step.features || []) {
        const yamlDocs = await _getFeatureYaml(
          featureRef.name,
          featureRef.config || {},
          projectRoot
        );
        for (const doc of yamlDocs) {
          lines.push('```yaml');
          lines.push(doc.trim());
          lines.push('```');
          lines.push('');
        }
      }
    }

    // Test It — from a companion .md "## Running" section, falling back to
    // rendering spec.tests directly for the usecases with no companion doc.
    const testSection = (await _extractTestSection(file)) || _renderTestsSection(spec.tests);
    if (testSection) {
      lines.push('### Test It');
      lines.push('');
      const deployEnvVars = new Set((await _featureEnvVars(steps, projectRoot)).map(v => v.name));
      const testOnlyEnvVars = UseCaseTestRunner.testEnvVars(spec.tests).filter(
        envVar => !deployEnvVars.has(envVar)
      );
      if (testOnlyEnvVars.length > 0) {
        lines.push(
          `> **Optional:** the live tests also read ${testOnlyEnvVars.map(v => `\`${v}\``).join(', ')}. Only needed to run them, not to deploy.`
        );
        lines.push('');
      }
      lines.push(testSection.trim());
      lines.push('');
    }

    return lines.join('\n');
  },

  /**
   * Env vars a use case's features read at deploy time, for the runbook's env var table.
   * Test-only env vars are left out; generate() notes those in the lab's Test It section.
   * @param {{ name: string, projectRoot?: string, environment?: string|null }} opts
   * @returns {Promise<Array<{name: string, required: boolean, description: string}>>}
   */
  async envVarsFor({ name, projectRoot = PROJECT_ROOT, environment = null }) {
    const { steps } = await _loadUsecase(name, projectRoot, environment);
    return _featureEnvVars(steps, projectRoot);
  },
};

/**
 * Load a use case the way the real deploy path sees it: {{env...}} templates resolved
 * and auto-injected targetRefs (policyFeatures) applied to its step features.
 */
async function _loadUsecase(name, projectRoot, environment) {
  const ucMeta = await UseCaseManager.get(name, projectRoot);
  let ucData = await UseCaseManager.parse(ucMeta.file);
  try {
    const env = await EnvironmentManager.load(environment || 'local');
    ucData = EnvironmentManager.resolveAllTemplates(ucData, env);
  } catch {
    // continue without template resolution
  }
  const { metadata, spec } = ucData;
  const steps = UseCaseManager.getSteps(spec);
  UseCaseManager.preprocessFeatures({ ...spec, features: steps.flatMap(s => s.features) });
  return { file: ucMeta.file, metadata, spec, steps };
}

async function _featureEnvVars(steps, projectRoot) {
  const features = steps.flatMap(step => step.features || []);
  if (features.length === 0) return [];
  const { FeatureManager } = await import(join(projectRoot, 'features/index.js'));
  return features.flatMap(f => FeatureManager.envVars(f.name, f.config || {}));
}

/**
 * Human-readable title for a use case: first line of the description (sans
 * trailing period), falling back to the formatted metadata name.
 * @param {{ metadata?: { name?: string, description?: string } }} usecase
 * @returns {string}
 */
export function usecaseTitle(usecase) {
  return usecase.metadata?.description
    ? usecase.metadata.description.split('\n')[0].trim().replace(/\.$/, '')
    : _formatTitle(usecase.metadata?.name || '');
}

async function _getFeatureYaml(featureName, config, projectRoot) {
  // Check for runbook.md sidecar
  const sidecarPath = join(projectRoot, 'features', featureName, 'runbook.md');
  if (existsSync(sidecarPath)) {
    return _extractYamlFromSidecar(await readFile(sidecarPath, 'utf8'));
  }
  // Fall back to dryRun
  try {
    const { FeatureManager } = await import(join(projectRoot, 'features/index.js'));
    const yamls = await FeatureManager.deploy(featureName, config, { dryRun: true });
    return yamls || [];
  } catch (_err) {
    return [];
  }
}

function _extractYamlFromSidecar(content) {
  const yamlBlocks = [];
  const regex = /```ya?ml\n([\s\S]*?)```/g;
  let match;
  while ((match = regex.exec(content)) !== null) {
    yamlBlocks.push(match[1]);
  }
  return yamlBlocks;
}

async function _extractTestSection(yamlFilePath) {
  const mdPath = yamlFilePath.replace(/\.yaml$/, '.md');
  if (!existsSync(mdPath)) return null;

  const content = await readFile(mdPath, 'utf8');
  const runningMatch = content.match(/##\s+Running\n([\s\S]*?)(?:\n##|\s*$)/);
  if (runningMatch) return runningMatch[1].trim();

  return null;
}

function _formatTitle(name) {
  return name.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/**
 * Render a usecase's spec.tests array as readable, runnable prose: one
 * subsection per test, its setup/teardown as the kubectl/curl commands the
 * runner would run and its steps as real curl commands with the expected
 * outcome called out. Used as the
 * "Test It" fallback when no companion .md "## Running" section exists.
 * @param {Array<object>|undefined} tests
 * @returns {string|null}
 */
function _renderTestsSection(tests) {
  if (!Array.isArray(tests) || tests.length === 0) return null;

  const lines = [];
  for (const test of tests) {
    lines.push(`#### ${_formatTitle(test.name || 'test')}`);
    lines.push('');
    if (test.description) {
      lines.push(codifyProse(test.description.trim()));
      lines.push('');
    }
    if (test.setup?.length > 0) {
      lines.push('**Setup:**', '', ..._renderCommandBlock(test.setup));
    }
    for (const step of test.steps || []) {
      lines.push(..._renderStepBlock(step));
    }
    if (test.teardown?.length > 0) {
      lines.push('**Teardown:**', '', ..._renderCommandBlock(test.teardown));
    }
  }
  return lines.join('\n');
}

/**
 * Render one test step as markdown lines: send-request becomes a runnable
 * curl command against ${AGW_GATEWAY_URL} (set up in Lab 0's gateway access
 * instructions), verify becomes a one-line "Expect:" summary, cluster-side
 * actions (scale-deployment, wait, ...) become their shell commands, and
 * every other action (get-token, ...) falls back to a generic key=value
 * description.
 * @param {object} step
 * @returns {string[]}
 */
function _renderStepBlock(step) {
  if (step.action === 'send-request') {
    const lines = ['**Send:**', ''];
    if (step.tls) {
      lines.push(
        '_(this step requires a client certificate via `step.tls` - see the usecase YAML for the exact material; the command below omits it and will fail the TLS handshake as shown)_',
        ''
      );
    }
    lines.push('```bash', ..._buildCurlCommand(step), '```', '');
    return lines;
  }
  if (step.action === 'verify') {
    return [`**Expect:** ${_describeExpect(step.expect || {})}`, ''];
  }
  if (step.action === 'note' && step.text) {
    return [`- **Note:** ${codifyProse(step.text.trim())}`, ''];
  }
  if (_stepCommands(step)) return _renderCommandBlock([step]);
  return [`- ${_describeTestStep(step)}`, ''];
}

/**
 * Render cluster-side test steps as one bash block, each preceded by a
 * comment saying what it does: the step's optional `summary`, else a
 * generic one. Steps with no shell equivalent stay in order as a comment
 * carrying their generic description.
 * @param {object[]} steps
 * @returns {string[]}
 */
function _renderCommandBlock(steps) {
  const lines = ['```bash'];
  steps.forEach((step, i) => {
    if (i > 0) lines.push('');
    const cmd = _stepCommands(step);
    if (cmd) lines.push(`# ${step.summary || cmd.comment}`, ...cmd.commands);
    else lines.push(`# ${_describeTestStep(step).replaceAll('`', '')}`);
  });
  lines.push('```', '');
  return lines;
}

/**
 * The shell commands UseCaseTestRunner runs for a cluster-side step, with the
 * same defaults, so a reader can reproduce it by hand. Namespaces that default
 * to the gateway's own become ${AGW_NAMESPACE}. Null when there is no direct
 * shell equivalent.
 * @param {object} step
 * @returns {{comment: string, commands: string[]}|null}
 */
function _stepCommands(step) {
  const ns = step.namespace || '${AGW_NAMESPACE}';
  const budgetEntity = `${step.entityType || 'provider'} ${step.name || 'openai'}`;
  switch (step.action) {
    case 'wait': {
      const seconds = (step.duration || 1000) / 1000;
      return {
        comment: `Wait ${seconds}s for the change to take effect`,
        commands: [`sleep ${seconds}`],
      };
    }
    case 'scale-deployment': {
      const replicas = step.replicas ?? 0;
      return {
        comment: `Scale the ${step.name} deployment to ${replicas} replica${replicas === 1 ? '' : 's'}`,
        commands: [`kubectl scale deployment ${step.name} -n ${ns} --replicas ${replicas}`],
      };
    }
    case 'patch-resource':
      return {
        comment: `Patch the ${step.name} ${step.kind}`,
        commands: [
          `kubectl patch ${step.kind.toLowerCase()} ${step.name} -n ${ns} --type ${step.patchType || 'merge'} \\`,
          `  -p ${_shellQuote(JSON.stringify(step.patch))}`,
        ],
      };
    case 'set-budget-usage': {
      const entityType = step.entityType || 'provider';
      const name = step.name || 'openai';
      const usage = step.usage || 0;
      const sql = `UPDATE budget_definitions SET current_usage_usd = ${usage} WHERE entity_type = '${entityType}' AND name = '${name}'`;
      return {
        comment: `Set the ${entityType} ${name} budget's current usage to $${usage}`,
        commands: [
          `kubectl exec -n ${step.namespace || 'agentgateway-system'} quota-management-postgres-0 -- \\`,
          `  psql -U budget -d budget_management -c ${_doubleQuote(sql)}`,
        ],
      };
    }
    case 'reset-budget-usage':
      return {
        comment: `Reset the ${budgetEntity} budget's usage to $0`,
        commands: _budgetApi(step, [
          _budgetIdLookup(step),
          `curl -s -X POST "${BUDGET_API}/$BUDGET_ID/reset"`,
        ]),
      };
    case 'create-budget': {
      const body = {
        entity_type: step.entityType || 'provider',
        name: step.name,
        budget_amount_usd: step.amount || 10.0,
        period: step.period || 'daily',
        match_expression: step.matchExpression || 'true',
        warning_threshold_pct: step.warningThresholdPct || 80,
        description: step.description || `Budget for ${step.entityType || 'provider'}:${step.name}`,
      };
      return {
        comment: `Create a $${body.budget_amount_usd} ${body.period} budget for ${body.entity_type} ${step.name}`,
        commands: _budgetApi(step, [
          `curl -s -X POST "${BUDGET_API}" -H 'Content-Type: application/json' \\`,
          `  -d ${_shellQuote(JSON.stringify(body))}`,
        ]),
      };
    }
    case 'delete-budget':
      return {
        comment: `Delete the ${budgetEntity} budget`,
        commands: _budgetApi(step, [
          _budgetIdLookup(step),
          `curl -s -X DELETE "${BUDGET_API}/$BUDGET_ID"`,
        ]),
      };
    default:
      return null;
  }
}

const BUDGET_API_PORT = 18080;
const BUDGET_API = `http://localhost:${BUDGET_API_PORT}/api/v1/budgets`;

/** Wrap budget API calls in the port-forward the runner opens to the quota-management Service. */
function _budgetApi(step, requests) {
  const ns = step.namespace || 'agentgateway-system';
  const service = step.service || 'quota-management';
  return [
    `kubectl port-forward -n ${ns} svc/${service} ${BUDGET_API_PORT}:${step.port || 8080} >/dev/null &`,
    'PF_PID=$!; sleep 2',
    ...requests,
    'kill $PF_PID',
  ];
}

/** Look up a budget's id by entity type and name, as the runner does before reset/delete. */
function _budgetIdLookup(step) {
  const filter = `.budgets[] | select(.entity_type == ${JSON.stringify(step.entityType || 'provider')} and .name == ${JSON.stringify(step.name || 'openai')}) | .id`;
  return `BUDGET_ID=$(curl -s "${BUDGET_API}" | jq -r ${_shellQuote(filter)})`;
}

/**
 * Build a curl command for a send-request step, from the same
 * UseCaseTestRunner.buildHttpRequestSpec() the real test runner uses - so the
 * command actually matches what gets sent (headers, model/input/extraFields,
 * scheme/port), not a hand-approximated subset of it. Adds -k for https steps
 * (demo certs are typically self-signed, matching the real runner's own
 * fallback when no CA was supplied), --connect-to for step.resolve (SNI
 * pinning), and placeholder auth headers for step.auth (the real token/cookie
 * comes from an earlier get-token/get-session-cookie step's live session
 * state, which a static runbook can't reproduce) - all presentation-only,
 * not part of what the real runner actually sends.
 * @param {object} step
 * @returns {string[]}
 */
function _buildCurlCommand(step) {
  const { method, url, headers, body, methodAllowsBody, scheme, effectivePort } =
    UseCaseTestRunner.buildHttpRequestSpec(step, { gateway: '${AGW_GATEWAY_HOST}' });

  if (step.auth === 'bearer') {
    headers.Authorization = 'Bearer <token from an earlier get-token step>';
  } else if (step.auth === 'session') {
    headers.Cookie = '<cookie from an earlier get-session-cookie step>';
  }

  const parts = [`curl -s -X ${method} "${url}"`];
  if (scheme === 'https') parts.push('-k');
  if (step.resolve) {
    parts.push(
      `--connect-to ${step.resolve.hostname}:${effectivePort}:\${AGW_GATEWAY_HOST}:${effectivePort}`
    );
  }
  for (const [key, value] of Object.entries(headers)) {
    parts.push(`-H ${_shellQuote(`${key}: ${value}`)}`);
  }
  if (methodAllowsBody) parts.push(`-d ${_shellQuote(body)}`);

  return parts.map((part, i) => {
    const isLast = i === parts.length - 1;
    const prefix = i === 0 ? '' : '  ';
    return `${prefix}${part}${isLast ? '' : ' \\'}`;
  });
}

/**
 * Quote a string for safe use as one POSIX shell word. Single-quotes by
 * default (no expansion of any kind); switches to double-quotes when the
 * value contains a literal ${VAR} placeholder (e.g. a usecase header value
 * meant to pull from the reader's own environment, matching what
 * UseCaseTestRunner.substituteEnvVarsInHeaders() does at live test-run time),
 * so the reader's shell actually substitutes it on copy-paste.
 */
function _shellQuote(value) {
  if (/\$\{\w+\}/.test(value)) {
    const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/`/g, '\\`');
    return `"${escaped}"`;
  }
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Double-quote a shell word with nothing expanded, for SQL that already uses single quotes. */
function _doubleQuote(value) {
  return `"${value.replace(/[\\"$`]/g, '\\$&')}"`;
}

/**
 * Describe one setup/teardown/fallback test step in prose as a generic
 * `action`: `key=value` list, so no step type is silently dropped.
 * @param {object} step
 * @returns {string}
 */
function _describeTestStep(step) {
  const fields = Object.entries(step)
    .filter(([key]) => key !== 'action' && key !== 'summary')
    .map(([key, value]) =>
      inlineCode(`${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`)
    )
    .join(', ');
  return fields ? `${inlineCode(step.action)}: ${fields}` : inlineCode(step.action);
}

/** Describe a verify step's expect block as a compact `key=value` list. */
function _describeExpect(expect) {
  const parts = [];
  if (expect.status !== undefined) parts.push(`status=${expect.status}`);
  if (expect.statusCode !== undefined) parts.push(`statusCode=${expect.statusCode}`);
  if (expect.reason) parts.push(`reason="${expect.reason}"`);
  if (expect.contains) parts.push(`contains=${JSON.stringify(expect.contains)}`);
  if (expect.notContains) parts.push(`notContains=${JSON.stringify(expect.notContains)}`);
  if (expect.piiRedacted) parts.push('piiRedacted=true');
  if (expect.connectionError) parts.push('connectionError=true');
  if (expect.mcpResult) parts.push(`mcpResult=${JSON.stringify(expect.mcpResult)}`);
  if (expect.headers) parts.push(`headers=${JSON.stringify(expect.headers)}`);
  return parts.map(inlineCode).join(', ') || '(no assertions)';
}
