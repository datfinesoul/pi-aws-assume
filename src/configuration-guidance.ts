import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Point agents to the documentation shipped with this exact installation. */
export function registerConfigurationGuidance(pi: ExtensionAPI, entryUrl: string) {
  // Synthetic hosts can load the entry from a data URL with no installed README.
  if (!entryUrl.startsWith("file:")) return;
  const readme = fileURLToPath(new URL("../../README.md", entryUrl));
  const name = fileURLToPath(new URL("../../", entryUrl)).split(/[\\/]/).filter(Boolean).pop();
  const guidance = `Before changing ${name} configuration, read its installed README at ${JSON.stringify(readme)}. Follow its documented configuration locations, fields, scope, and precedence. If the documentation is missing or unclear, report that gap instead of inventing settings. Make only the requested change and preserve unrelated settings. Do not redesign configuration, change installation scope, or edit other configuration layers unless requested. This guidance grants no permission to edit files and does not override approval requirements or access restrictions.`;
  pi.on("before_agent_start", (event) => {
    if (event.systemPromptOptions?.sections) {
      event.systemPromptOptions.sections[`configuration_guidance_${name}`] = guidance;
    } else {
      // Compatibility with Pi hosts that predate structured prompt options.
      return { systemPrompt: `${event.systemPrompt ?? ""}\n\n${guidance}` };
    }
  });
}
