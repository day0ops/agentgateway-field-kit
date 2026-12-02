import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'fs';

const dashboard = JSON.parse(
  readFileSync('addons/telemetry/dashboards/agentgateway-security-audit.json', 'utf8')
);
const rowIndex = title => dashboard.panels.findIndex(p => p.type === 'row' && p.title === title);

describe('security audit dashboard, Third-party Guardrails row', () => {
  test('row sits at y 40 and pushes Budget Enforcement to y 64', () => {
    const row = dashboard.panels[rowIndex('Third-party Guardrails')];
    expect(row).toBeDefined();
    expect(row.gridPos.y).toBe(40);
    expect(dashboard.panels[rowIndex('Budget Enforcement (cross-reference)')].gridPos.y).toBe(64);
  });

  test('guardrail_provider variable is defined', () => {
    const v = dashboard.templating.list.find(t => t.name === 'guardrail_provider');
    expect(v).toBeDefined();
    expect(v.query).toBe('label_values(guardrail_evaluations_total, guardrail_provider_name)');
    expect(v.includeAll).toBe(true);
    expect(v.multi).toBe(true);
  });

  test('new row queries are vendor-neutral and filtered by provider', () => {
    const start = rowIndex('Third-party Guardrails');
    const end = rowIndex('Budget Enforcement (cross-reference)');
    const exprs = dashboard.panels
      .slice(start + 1, end)
      .flatMap(p => (p.targets || []).map(t => t.expr));
    expect(exprs.length).toBeGreaterThan(0);
    for (const expr of exprs) {
      expect(expr).toContain('guardrail_');
      expect(expr).toContain('guardrail_provider_name=~"$guardrail_provider"');
      expect(expr).toContain('namespace=~"$namespace"');
      expect(expr.toLowerCase()).not.toContain('f5');
    }
  });

  test('panel ids are unique', () => {
    const ids = dashboard.panels.map(p => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('no panels overlap', () => {
    const ps = dashboard.panels.map(p => p.gridPos);
    for (let i = 0; i < ps.length; i++) {
      for (let j = i + 1; j < ps.length; j++) {
        const a = ps[i];
        const b = ps[j];
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlap).toBe(false);
      }
    }
  });
});
