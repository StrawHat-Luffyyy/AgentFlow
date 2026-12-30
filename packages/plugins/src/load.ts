import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { AgentFlowPlugin } from "./plugin.js";
import { PluginRegistry } from "./registry.js";

const list = z.array(z.unknown()).optional();
/** The outline only. The registry checks what each part declares. */
const pluginShape = z.object({
  name: z.string().min(1).max(100),
  apiVersion: z.literal(1),
  providers: list, tools: list, steps: list, writes: list, references: list,
}).strict();

/**
 * Loads the default export of each module. `importModule` belongs to the app, so that package names are
 * found among the app's dependencies. The API and every worker must be given the same list.
 */
export async function loadPlugins(
  specifiers: readonly string[],
  importModule: (specifier: string) => Promise<unknown>,
  options: { production?: boolean } = {},
): Promise<PluginRegistry> {
  const plugins: AgentFlowPlugin[] = [];
  for (const specifier of specifiers) {
    // The apps start in different folders, so a relative path would mean something else in each.
    if (/^\.{1,2}[\\/]/.test(specifier)) throw new Error(`Plugin ${specifier}: use a package name or an absolute path`);
    let module: unknown;
    try {
      module = await importModule(isAbsolute(specifier) ? pathToFileURL(specifier).href : specifier);
    } catch (error) {
      throw new Error(`Plugin ${specifier} could not be loaded: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const plugin = (module as { default?: unknown }).default;
    const shape = pluginShape.safeParse(plugin);
    if (!shape.success) throw new Error(`Plugin ${specifier} has no valid default export: ${z.prettifyError(shape.error)}`);
    plugins.push(plugin as AgentFlowPlugin);
  }
  return new PluginRegistry(plugins, options);
}
