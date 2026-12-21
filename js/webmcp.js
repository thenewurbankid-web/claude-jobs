// webmcp.js — publishes the tool definitions to a browser AI agent.
//
// The WebMCP draft has moved its entry point more than once, and no browser
// ships all of it yet, so this adapter tries each known surface in order and
// always installs a plain window bridge as a floor. Nothing above this file
// knows or cares which surface won.

const OUTPUT_SCHEMA = {
  type: 'object',
  description: 'MCP-style content envelope; the payload is JSON in content[0].text.',
  properties: {
    content: {
      type: 'array',
      items: {
        type: 'object',
        properties: { type: { type: 'string' }, text: { type: 'string' } },
        required: ['type', 'text'],
      },
    },
    isError: { type: 'boolean' },
  },
  required: ['content'],
};

// Current draft (W3C CG, Dec 2026): window.toolManager.registerTool(tool, {signal})
async function viaToolManager(tools, signal) {
  const tm = globalThis.toolManager;
  if (!tm || typeof tm.registerTool !== 'function') return null;
  for (const t of tools) {
    await tm.registerTool(
      {
        name: t.name,
        naturalLanguageProperties: {
          description: t.description,
          inputSchema: t.inputSchema,
          outputSchema: OUTPUT_SCHEMA,
          ...(t.annotations ? { annotations: t.annotations } : {}),
        },
        execute: t.execute,
      },
      { signal }
    );
  }
  return 'window.toolManager';
}

// Earlier draft / origin-trial builds: navigator.modelContext.registerTool(descriptor)
async function viaModelContextRegister(tools, signal) {
  const mc = navigator.modelContext || document.modelContext;
  if (!mc || typeof mc.registerTool !== 'function') return null;
  for (const t of tools) {
    await mc.registerTool(
      {
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.annotations ? { annotations: t.annotations } : {}),
        execute: t.execute,
      },
      { signal }
    );
  }
  return navigator.modelContext ? 'navigator.modelContext.registerTool' : 'document.modelContext.registerTool';
}

// Oldest draft: one call declaring the whole tool set.
async function viaProvideContext(tools) {
  const mc = navigator.modelContext || document.modelContext;
  if (!mc || typeof mc.provideContext !== 'function') return null;
  await mc.provideContext({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      execute: t.execute,
    })),
  });
  return 'modelContext.provideContext';
}

/**
 * Publish tools to the page's agent surface.
 * @returns {Promise<{surface: string, native: boolean, tools: string[], error?: string}>}
 */
export async function publishTools(tools) {
  const controller = new AbortController();
  const names = tools.map((t) => t.name);
  const byName = new Map(tools.map((t) => [t.name, t]));

  // The floor: a bridge any agent can drive with page scripting, and that the
  // page's own "run" buttons use too. Works with no WebMCP support at all.
  globalThis.claudeJobs = {
    version: 2,
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    async call(name, args = {}) {
      const tool = byName.get(name);
      if (!tool) throw new Error(`No such tool: ${name}. Available: ${names.join(', ')}`);
      const result = await tool.execute(args, {});
      try {
        return JSON.parse(result.content[0].text);
      } catch {
        return result;
      }
    },
    unregister: () => controller.abort(),
  };

  if (!globalThis.isSecureContext) {
    return { surface: 'window.claudeJobs bridge', native: false, tools: names, error: 'Not a secure context — WebMCP needs https.' };
  }

  try {
    const surface =
      (await viaToolManager(tools, controller.signal)) ||
      (await viaModelContextRegister(tools, controller.signal)) ||
      (await viaProvideContext(tools));
    if (surface) return { surface, native: true, tools: names };
  } catch (e) {
    return { surface: 'window.claudeJobs bridge', native: false, tools: names, error: String(e && e.message ? e.message : e) };
  }

  return { surface: 'window.claudeJobs bridge', native: false, tools: names };
}
