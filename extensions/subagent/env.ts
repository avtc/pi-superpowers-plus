const ALLOWED_PREFIXES = ["PI_", "NODE_", "NPM_", "NVM_", "LC_", "XDG_"];

const ALLOWED_EXPLICIT = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "TERM",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "EDITOR",
  "VISUAL",
  "SSH_AUTH_SOCK",
  "COLORTERM",
  "FORCE_COLOR",
  "NO_COLOR",
  "LANG",
  "LANGUAGE",
]);

export function buildSubagentEnv(extra?: Record<string, string>): Record<string, string | undefined> {
  const filtered: Record<string, string | undefined> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (ALLOWED_EXPLICIT.has(key) || ALLOWED_PREFIXES.some((p) => key.startsWith(p))) {
      filtered[key] = value;
    }
  }

  const passthrough = process.env.PI_SUBAGENT_ENV_PASSTHROUGH;
  if (passthrough) {
    for (const name of passthrough
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const val = process.env[name];
      if (val !== undefined) filtered[name] = val;
    }
  }

  if (extra) {
    console.error(`[subagent-env:DEBUG] buildSubagentEnv: merging extra keys: ${Object.keys(extra).join(", ")}`);
    console.error(`[subagent-env:DEBUG] buildSubagentEnv: extra.PI_SUBAGENT_ORCHESTRATOR_TARGET=${extra.PI_SUBAGENT_ORCHESTRATOR_TARGET ?? "(not set)"}`);
    Object.assign(filtered, extra);
  }

  // Verify the final env has the key
  console.error(`[subagent-env:DEBUG] buildSubagentEnv: final PI_SUBAGENT_ORCHESTRATOR_TARGET=${filtered.PI_SUBAGENT_ORCHESTRATOR_TARGET ?? "(not set)"}`);

  return filtered;
}
