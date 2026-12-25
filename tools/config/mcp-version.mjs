// The rule house/no-hardcoded-mcp-version of the `worker` preset (rule LINT-TS of tools/rules/rules.toml): every
// production McpServer must bind its serverInfo `version` dynamically (for example, `BUILD_SHA || 'development'`)
// rather than hardcoding a static literal such as `'0.1.0'`.
//
// Remote MCP connectors with multi-replica proxy pools cache `tools/list` keyed by `serverInfo.version`. Leaving a
// hardcoded version across deployments causes proxies to retain stale tool catalogs indefinitely after new tools or
// schema fields ship.

function isMcpServerCallee(callee) {
  if (callee.type === 'Identifier') return callee.name === 'McpServer';
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'McpServer'
  );
}

function isVersionProperty(property) {
  if (property.type !== 'Property' || property.computed) return false;
  if (property.key.type === 'Identifier') return property.key.name === 'version';
  return property.key.type === 'Literal' && property.key.value === 'version';
}

function isStaticString(node) {
  if (node.type === 'Literal') return true;
  return node.type === 'TemplateLiteral' && node.expressions.length === 0;
}

export const noHardcodedMcpVersion = {
  meta: {
    type: 'problem',
    docs: { description: 'Production McpServer instances must not hardcode a static version literal.' },
    messages: {
      hardcoded:
        'Bind McpServer `version` to a dynamic build identifier (such as `BUILD_SHA || "development"`), never a hardcoded literal: static versions prevent remote MCP clients from invalidating cached `tools/list` schemas.',
    },
    schema: [],
  },
  create(context) {
    return {
      NewExpression(node) {
        if (!isMcpServerCallee(node.callee)) return;
        const first = node.arguments[0];
        if (!first || first.type !== 'ObjectExpression') return;
        for (const property of first.properties) {
          if (isVersionProperty(property) && isStaticString(property.value)) {
            context.report({ node: property.value, messageId: 'hardcoded' });
          }
        }
      },
    };
  },
};
