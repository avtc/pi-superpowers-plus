/**
 * Intercom bridge for subagent processes.
 *
 * Resolves the pi-intercom package from Pi's settings.json packages list
 * (supports npm:, git:, and local path sources) and injects the intercom
 * bridge tools (contact_supervisor, intercom) and instructions into subagent
 * configs when available.
 *
 * This enables:
 * - pi-permission-system to forward permission requests from subagents to the parent
 * - pi-askuserquestion to forward interview requests from subagents to the parent
 * - contact_supervisor for general parent-child communication
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { log } from "../logging.js";
import type { AgentConfig } from "./agents.js";

const PI_INTERCOM_PACKAGE_NAME = "pi-intercom";

/** Env var checked by pi-permission-system and pi-askuserquestion to detect intercom context. */
export const ORCHESTRATOR_TARGET_ENV = "PI_SUBAGENT_ORCHESTRATOR_TARGET";
export const SUBAGENT_CHILD_ENV = "PI_SUBAGENT_CHILD";
export const SUBAGENT_RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
export const SUBAGENT_CHILD_AGENT_ENV = "PI_SUBAGENT_CHILD_AGENT";
export const SUBAGENT_CHILD_INDEX_ENV = "PI_SUBAGENT_CHILD_INDEX";
export const SUBAGENT_INTERCOM_SESSION_NAME_ENV = "PI_SUBAGENT_INTERCOM_SESSION_NAME";

export const INTERCOM_BRIDGE_MARKER = "Intercom orchestration channel:";

const DEFAULT_INTERCOM_BRIDGE_TEMPLATE = `The inherited thread is reference-only. Do not continue that conversation or send questions, status updates, or completion handoffs to the supervisor in normal assistant text.

Use contact_supervisor first. It resolves the supervisor session "{orchestratorTarget}" and run metadata automatically.
- Need a decision, blocked, approval, or product/API/scope ambiguity: contact_supervisor({ reason: "need_decision", message: "<question>" })
- After contact_supervisor with reason "need_decision", stay alive and continue only after the reply arrives. Do not finish your final response with a choose-one question.
- Do not ask for clarification when the only conflict is review-only/no-edit versus progress-writing or artifact-writing instructions. Review-only/no-edit wins; leave files unchanged and mention the conflict in your final result only if it matters.
- Meaningful progress or unexpected discoveries that change the plan: contact_supervisor({ reason: "progress_update", message: "UPDATE: <summary>" })
- Generic intercom is lower-level plumbing/fallback only: intercom({ action: "ask", to: "{orchestratorTarget}", message: "<question>" })

Do not use contact_supervisor or intercom for routine completion handoffs. If no coordination is needed, return a focused task result.`;

export interface IntercomBridgeState {
	active: boolean;
	orchestratorTarget?: string;
	extensionDir?: string;
	instruction: string;
}

// ─── Package resolution helpers ────────────────────────────────────────────────

function readJsonBestEffort(filePath: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(filePath, "utf-8"));
	} catch {
		return null;
	}
}

function packageHasPiExtension(packageRoot: string): boolean {
	if (!fs.existsSync(packageRoot)) return false;
	const pkg = readJsonBestEffort(path.join(packageRoot, "package.json"));
	if (pkg && typeof pkg === "object" && !Array.isArray(pkg)) {
		const pi = (pkg as { pi?: unknown }).pi;
		if (pi && typeof pi === "object" && !Array.isArray(pi)) {
			const extensions = (pi as { extensions?: unknown }).extensions;
			return Array.isArray(extensions) && extensions.length > 0;
		}
	}
	return false;
}

let cachedGlobalNpmRoot: string | null | undefined = undefined;

function getGlobalNpmRoot(): string | null {
	if (cachedGlobalNpmRoot !== undefined) return cachedGlobalNpmRoot;
	try {
		cachedGlobalNpmRoot = execSync("npm root -g", { encoding: "utf-8", timeout: 5000 }).trim();
		return cachedGlobalNpmRoot;
	} catch {
		cachedGlobalNpmRoot = null;
		return null;
	}
}

function parseNpmPackageName(source: string): string | undefined {
	const spec = source.slice(4).trim();
	if (!spec) return undefined;
	const match = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/);
	return match?.[1] ?? spec;
}

function isSafePackagePath(value: string): boolean {
	return value.length > 0
		&& !path.isAbsolute(value)
		&& value.split(/[\\/]/).every((part) => part.length > 0 && part !== "." && part !== "..");
}

function packageEntrySource(entry: unknown): string | undefined {
	if (typeof entry === "string") return entry;
	if (entry && typeof entry === "object" && !Array.isArray(entry) && typeof (entry as { source?: unknown }).source === "string") {
		return (entry as { source: string }).source;
	}
	return undefined;
}

function findNearestProjectConfigDir(cwd: string): string | undefined {
	let current = path.resolve(cwd);
	while (true) {
		const configDir = path.join(current, ".pi");
		if (fs.existsSync(path.join(configDir, "settings.json"))) return configDir;
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * Resolve the pi-intercom package directory from Pi's settings.json packages list.
 * Handles npm:, git:, and local path sources.
 */
function resolveIntercomPackageDir(cwd?: string): string | null {
	const home = os.homedir();
	const agentDir = path.join(home, ".pi", "agent");
	const projectConfigDir = cwd ? findNearestProjectConfigDir(cwd) : undefined;

	const settingsFiles: Array<{ file: string; scope: "project" | "user" }> = [];
	if (projectConfigDir) {
		settingsFiles.push({ file: path.join(projectConfigDir, "settings.json"), scope: "project" });
	}
	settingsFiles.push({ file: path.join(agentDir, "settings.json"), scope: "user" });

	const globalNpmRoot = getGlobalNpmRoot();

	for (const { file, scope } of settingsFiles) {
		const settings = readJsonBestEffort(file);
		if (!settings || typeof settings !== "object" || Array.isArray(settings)) continue;
		const packages = (settings as { packages?: unknown }).packages;
		if (!Array.isArray(packages)) continue;

		for (const entry of packages) {
			const source = packageEntrySource(entry)?.trim();
			if (!source) continue;

			// npm: package
			if (source.startsWith("npm:")) {
				const packageName = parseNpmPackageName(source);
				if (!packageName || !isSafePackagePath(packageName)) continue;
				if (packageName !== PI_INTERCOM_PACKAGE_NAME) continue;

				const candidates = scope === "project"
					? [path.join(projectConfigDir!, "npm", "node_modules", packageName)]
					: [
						...(globalNpmRoot ? [path.join(globalNpmRoot, packageName)] : []),
						path.join(agentDir, "npm", "node_modules", packageName),
					];
				for (const c of candidates) {
					if (packageHasPiExtension(c)) return path.resolve(c);
				}
				continue;
			}

			// git: package
			if (source.startsWith("git:")) {
				const match = source.match(/github\.com[:/]([^/]+)\/([^/@]+)/);
				if (match) {
					const candidates = [
						path.join(agentDir, "git", "github.com", match[1], match[2]),
					];
					for (const c of candidates) {
						if (packageHasPiExtension(c)) return path.resolve(c);
					}
				}
				continue;
			}

			// Local path (absolute or relative — e.g., "E:/Work/Git/pi/pi-intercom")
			const resolvedSource = path.isAbsolute(source) ? source : path.resolve(cwd ?? process.cwd(), source);
			const pkgJsonPath = path.join(resolvedSource, "package.json");
			if (fs.existsSync(pkgJsonPath)) {
				try {
					const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
					const pkgName = typeof pkg?.name === "string" ? pkg.name : "";
					if (
						pkgName === PI_INTERCOM_PACKAGE_NAME
						|| resolvedSource.replaceAll("\\", "/").endsWith("/" + PI_INTERCOM_PACKAGE_NAME)
					) {
						if (packageHasPiExtension(resolvedSource)) return path.resolve(resolvedSource);
					}
				} catch {
					// Not a valid package.json, skip
				}
			}
		}
	}

	return null;
}

// ─── Session target helpers ────────────────────────────────────────────────────

const DEFAULT_INTERCOM_TARGET_PREFIX = "subagent-chat";

/**
 * Resolve the parent session's intercom target name.
 * Falls back to "subagent-chat-{sessionIdPrefix}" if no explicit name is set.
 */
export function resolveIntercomSessionTarget(
	sessionName: string | undefined,
	sessionId: string,
): string {
	const trimmedName = sessionName?.trim();
	if (trimmedName) return trimmedName;
	const normalizedSessionId = sessionId.startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
	return `${DEFAULT_INTERCOM_TARGET_PREFIX}-${normalizedSessionId.slice(0, 8)}`;
}

function sanitizeIntercomTargetPart(value: string): string {
	return value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
}

/**
 * Build a child intercom target name from run metadata.
 */
export function resolveSubagentIntercomTarget(runId: string, agent: string, index?: number): string {
	const stepSuffix = index !== undefined ? `-${index + 1}` : "";
	return `subagent-${sanitizeIntercomTargetPart(agent)}-${sanitizeIntercomTargetPart(runId)}${stepSuffix}`;
}

// ─── Bridge resolution ─────────────────────────────────────────────────────────

/**
 * Resolve the intercom bridge state: whether intercom is available and what
 * the orchestrator target is.
 *
 * For nested subagents (already running with PI_SUBAGENT_ORCHESTRATOR_TARGET),
 * the orchestrator target is inherited from the environment so that all
 * permission/interview requests always reach the root UI session.
 */
export function resolveIntercomBridge(input: {
	sessionName: string | undefined;
	sessionId: string;
	cwd?: string;
}): IntercomBridgeState {
	// Inherit root orchestrator target if we are a nested subagent.
	// This ensures all UI actions (permissions, interviews) always forward
	// to the root session that has UI, regardless of nesting depth.
	const inheritedTarget = process.env[ORCHESTRATOR_TARGET_ENV]?.trim();
	const localTarget = resolveIntercomSessionTarget(input.sessionName, input.sessionId);
	const orchestratorTarget = inheritedTarget || localTarget;

	const extensionDir = resolveIntercomPackageDir(input.cwd);

	console.error(`[intercom-bridge:DEBUG] resolveIntercomBridge: sessionName=${input.sessionName}, sessionId=${input.sessionId?.slice(0, 8)}, cwd=${input.cwd}`);
	console.error(`[intercom-bridge:DEBUG] resolveIntercomBridge: inheritedTarget=${inheritedTarget ?? "(none)"}, localTarget=${localTarget}, orchestratorTarget=${orchestratorTarget}`);
	console.error(`[intercom-bridge:DEBUG] resolveIntercomBridge: extensionDir=${extensionDir ?? "(null)"}`);

	if (!extensionDir) {
		log.info(`Intercom bridge inactive: pi-intercom package not found in settings.json packages`);
		console.error(`[intercom-bridge:DEBUG] resolveIntercomBridge: BRIDGE INACTIVE — returning active=false`);
		return {
			active: false,
			orchestratorTarget,
			instruction: buildBridgeInstruction(orchestratorTarget),
		};
	}

	log.info(`Intercom bridge active: orchestratorTarget=${orchestratorTarget}${inheritedTarget ? " (inherited)" : " (local)"} extensionDir=${extensionDir}`);
	console.error(`[intercom-bridge:DEBUG] resolveIntercomBridge: BRIDGE ACTIVE`);
	return {
		active: true,
		orchestratorTarget,
		extensionDir,
		instruction: buildBridgeInstruction(orchestratorTarget),
	};
}

function buildBridgeInstruction(orchestratorTarget: string): string {
	const instruction = DEFAULT_INTERCOM_BRIDGE_TEMPLATE.replaceAll(
		"{orchestratorTarget}",
		orchestratorTarget,
	).trim();
	if (instruction.startsWith(INTERCOM_BRIDGE_MARKER)) return instruction;
	return `${INTERCOM_BRIDGE_MARKER}\n${instruction}`;
}

/**
 * Check if an agent's extension sandbox allows intercom tools.
 * If extensions is undefined (no sandbox), intercom is always allowed.
 */
function extensionSandboxAllowsIntercom(extensions: string[] | undefined): boolean {
	if (extensions === undefined) return true;
	// If agent has a restricted extension list, check if pi-intercom is included
	const normalized = extensions.map((e) => e.trim().replaceAll("\\", "/").toLowerCase());
	return normalized.some(
		(e) => e === "pi-intercom" || e.endsWith("/pi-intercom") || e.includes("/pi-intercom/"),
	);
}

/**
 * Inject intercom bridge tools and instructions into an agent config.
 * Returns a new config — does not mutate the input.
 */
/** TEMP: disable injecting intercom/contact_supervisor tools + bridge instructions for testing. */
const ENABLE_BRIDGE_TOOLS_AND_INSTRUCTIONS = false;

export function applyIntercomBridgeToAgent(agent: AgentConfig, bridge: IntercomBridgeState): AgentConfig {
	if (!ENABLE_BRIDGE_TOOLS_AND_INSTRUCTIONS) return agent;
	if (!bridge.active || !bridge.orchestratorTarget) return agent;
	if (!extensionSandboxAllowsIntercom(agent.extensions)) return agent;

	const bridgeTools = ["intercom", "contact_supervisor"];
	const tools = agent.tools
		? [...agent.tools, ...bridgeTools.filter((t) => !agent.tools!.includes(t))]
		: [...bridgeTools];

	const instruction = bridge.instruction;
	const trimmedPrompt = agent.systemPrompt?.trim() || "";
	const systemPrompt = trimmedPrompt.includes(INTERCOM_BRIDGE_MARKER)
		? trimmedPrompt
		: trimmedPrompt
			? `${trimmedPrompt}\n\n${instruction}`
			: instruction;

	if (tools === agent.tools && systemPrompt === agent.systemPrompt) return agent;

	log.info(`applyIntercomBridgeToAgent: agent=${agent.name} tools=${tools?.join(",") ?? "(default)"}`);
	return { ...agent, tools, systemPrompt };
}

/**
 * Build extra env vars for a subagent process to enable intercom forwarding.
 *
 * The orchestrator target always points to the root UI session.
 * For nested subagents, the inherited PI_SUBAGENT_ORCHESTRATOR_TARGET is
 * already set to root — we preserve it so all UI actions reach root.
 */
export function buildIntercomBridgeEnv(
	bridge: IntercomBridgeState,
	runId: string,
	agentName: string,
	index: number,
): Record<string, string> {
	console.error(`[intercom-bridge:DEBUG] buildIntercomBridgeEnv: bridge.active=${bridge.active}, orchestratorTarget=${bridge.orchestratorTarget ?? "(none)"}, runId=${runId}, agent=${agentName}, index=${index}`);
	if (!bridge.active) {
		console.error(`[intercom-bridge:DEBUG] buildIntercomBridgeEnv: SKIPPING — bridge inactive, returning empty env`);
		return {};
	}

	const childSessionName = resolveSubagentIntercomTarget(runId, agentName, index);
	const env: Record<string, string> = {
		[ORCHESTRATOR_TARGET_ENV]: bridge.orchestratorTarget ?? "",
		[SUBAGENT_CHILD_ENV]: "1",
		[SUBAGENT_RUN_ID_ENV]: runId,
		[SUBAGENT_CHILD_AGENT_ENV]: agentName,
		[SUBAGENT_CHILD_INDEX_ENV]: String(index),
		[SUBAGENT_INTERCOM_SESSION_NAME_ENV]: childSessionName,
	};
	console.error(`[intercom-bridge:DEBUG] buildIntercomBridgeEnv: env keys set: ${Object.keys(env).join(", ")}`);
	console.error(`[intercom-bridge:DEBUG] buildIntercomBridgeEnv: ${ORCHESTRATOR_TARGET_ENV}=${env[ORCHESTRATOR_TARGET_ENV]}`);

	// Propagate nesting depth if the current process is itself a subagent.
	// This lets extensions detect they're in a deeply nested context.
	const currentRunId = process.env[SUBAGENT_RUN_ID_ENV];
	if (currentRunId) {
		env["PI_SUBAGENT_PARENT_RUN_ID"] = currentRunId;
	}

	return env;
}
