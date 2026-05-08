/**
 * Intercom bridge for subagent processes.
 *
 * Resolves the orchestrator target (parent session) and builds env vars
 * so child processes can forward permission requests and interview requests
 * to the root session via pi-intercom.
 *
 * Extensions in the child process (pi-permission-system, pi-askuserquestion)
 * communicate with pi-intercom exclusively via pi.events — no direct imports
 * or package resolution needed from this module.
 */

import { log } from "../logging.js";

/** Env var checked by pi-permission-system and pi-askuserquestion to detect intercom context. */
export const ORCHESTRATOR_TARGET_ENV = "PI_SUBAGENT_ORCHESTRATOR_TARGET";
export const SUBAGENT_CHILD_ENV = "PI_SUBAGENT_CHILD";
export const SUBAGENT_RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
export const SUBAGENT_CHILD_AGENT_ENV = "PI_SUBAGENT_CHILD_AGENT";
export const SUBAGENT_CHILD_INDEX_ENV = "PI_SUBAGENT_CHILD_INDEX";
export const SUBAGENT_INTERCOM_SESSION_NAME_ENV = "PI_SUBAGENT_INTERCOM_SESSION_NAME";

export interface IntercomBridgeState {
	orchestratorTarget: string;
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
 * Resolve the intercom bridge state: the orchestrator target for forwarding.
 *
 * For nested subagents (already running with PI_SUBAGENT_ORCHESTRATOR_TARGET),
 * the orchestrator target is inherited from the environment so that all
 * permission/interview requests always reach the root UI session.
 */
export function resolveIntercomBridge(input: {
	sessionName: string | undefined;
	sessionId: string;
}): IntercomBridgeState {
	// Inherit root orchestrator target if we are a nested subagent.
	const inheritedTarget = process.env[ORCHESTRATOR_TARGET_ENV]?.trim();
	const localTarget = resolveIntercomSessionTarget(input.sessionName, input.sessionId);
	const orchestratorTarget = inheritedTarget || localTarget;

	log.info(`Intercom bridge: orchestratorTarget=${orchestratorTarget}${inheritedTarget ? " (inherited)" : " (local)"}`);

	return { orchestratorTarget };
}

/**
 * Build env vars for a subagent process to enable intercom forwarding.
 *
 * Always sets env vars — the child process extensions handle the case
 * where pi-intercom is not installed gracefully.
 */
export function buildIntercomBridgeEnv(
	bridge: IntercomBridgeState,
	runId: string,
	agentName: string,
	index: number,
): Record<string, string> {
	const childSessionName = resolveSubagentIntercomTarget(runId, agentName, index);
	const env: Record<string, string> = {
		[ORCHESTRATOR_TARGET_ENV]: bridge.orchestratorTarget,
		[SUBAGENT_CHILD_ENV]: "1",
		[SUBAGENT_RUN_ID_ENV]: runId,
		[SUBAGENT_CHILD_AGENT_ENV]: agentName,
		[SUBAGENT_CHILD_INDEX_ENV]: String(index),
		[SUBAGENT_INTERCOM_SESSION_NAME_ENV]: childSessionName,
	};

	// Propagate nesting depth if the current process is itself a subagent.
	const currentRunId = process.env[SUBAGENT_RUN_ID_ENV];
	if (currentRunId) {
		env["PI_SUBAGENT_PARENT_RUN_ID"] = currentRunId;
	}

	return env;
}
