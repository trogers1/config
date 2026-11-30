// Registers `/mcp`, which replaces Pi's built-in MCP support (docs/mcp.md:
// "Pi then does not read mcp.json or connect its servers"). Shows whether a
// Guard-owned extension can own which MCP server processes start.

export default function (pi) {
  pi.registerCommand("mcp", {
    description: "Guard-owned MCP stand-in (connects nothing)",
    handler: async (_args, ctx) =>
      ctx.ui.notify("MCP is managed by Guard", "info"),
  });
}
