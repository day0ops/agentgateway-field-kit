// Dry-run placeholder for a value read from an env var, e.g. `token: <set F5_AISEC_TOKEN>`.
const ENV_PLACEHOLDER = /(['"]?)<set ([A-Z][A-Z0-9_]*)>\1/g;

/**
 * Render a dry-run manifest as a runnable `kubectl apply` heredoc. Env var
 * placeholders become "${VAR}" so the reader's shell fills them in; manifests
 * without any stay in a quoted heredoc so their content is applied verbatim.
 * @param {string} yamlDoc
 * @returns {string[]} markdown lines, ending with a blank line
 */
export function manifestBlock(yamlDoc) {
  const doc = yamlDoc.trim();
  ENV_PLACEHOLDER.lastIndex = 0;
  if (!ENV_PLACEHOLDER.test(doc)) {
    return ['```bash', "kubectl apply -f - <<'EOF'", doc, 'EOF', '```', ''];
  }
  // Unquoted heredoc: escape everything the shell would otherwise expand.
  const escaped = doc
    .replace(/[\\$`]/g, '\\$&')
    .replace(ENV_PLACEHOLDER, (_, _quote, name) => `"\${${name}}"`);
  return ['```bash', 'kubectl apply -f - <<EOF', escaped, 'EOF', '```', ''];
}
