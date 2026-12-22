import { getAgentDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerHooksExtension } from "../../src/index.js";

// Resolve the active profile at registration, after Pi has applied --agent-dir.
export default function piHooksExtension(pi: ExtensionAPI): void {
  registerHooksExtension(pi, { kind: "pi", agentDir: getAgentDir() }, VERSION);
}
