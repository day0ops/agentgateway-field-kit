import { test, expect, describe } from 'bun:test';
import { manifestBlock } from '../../src/lib/runbook-adapters/manifest.js';

describe('manifestBlock', () => {
  test('applies a manifest without placeholders verbatim through a quoted heredoc', () => {
    const doc = 'kind: ConfigMap\ndata:\n  rule: \'"@rx ^(gpt-4)$"\'\n  path: C:\\tmp\n';
    expect(manifestBlock(doc)).toEqual([
      '```bash',
      "kubectl apply -f - <<'EOF'",
      doc.trim(),
      'EOF',
      '```',
      '',
    ]);
  });

  test('turns env var placeholders into shell expansions and escapes the rest', () => {
    const doc = [
      'stringData:',
      '  token: <set F5_AISEC_TOKEN>',
      "  url: '<set F5_AISEC_URL>'",
      '  rule: ^(gpt-4)$ `x` \\d',
    ].join('\n');
    expect(manifestBlock(doc)).toEqual([
      '```bash',
      'kubectl apply -f - <<EOF',
      [
        'stringData:',
        '  token: "${F5_AISEC_TOKEN}"',
        '  url: "${F5_AISEC_URL}"',
        '  rule: ^(gpt-4)\\$ \\`x\\` \\\\d',
      ].join('\n'),
      'EOF',
      '```',
      '',
    ]);
  });

  test('leaves config-field placeholders for the reader to fill in', () => {
    expect(manifestBlock('value: <set auth.value>')[1]).toBe("kubectl apply -f - <<'EOF'");
  });
});
