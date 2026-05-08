import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type IntercomBridgeState,
  buildIntercomBridgeEnv,
  resolveIntercomBridge,
  resolveIntercomSessionTarget,
  resolveSubagentIntercomTarget,
  ORCHESTRATOR_TARGET_ENV,
  SUBAGENT_CHILD_ENV,
  SUBAGENT_RUN_ID_ENV,
  SUBAGENT_CHILD_AGENT_ENV,
  SUBAGENT_CHILD_INDEX_ENV,
  SUBAGENT_INTERCOM_SESSION_NAME_ENV,
} from "../../../extensions/subagent/intercom-bridge.js";

// ─── resolveIntercomSessionTarget ──────────────────────────────────────────

describe("resolveIntercomSessionTarget", () => {
  test("returns session name when provided", () => {
    expect(resolveIntercomSessionTarget("my-session", "session-abc12345")).toBe("my-session");
  });

  test("returns session name when provided (trimmed)", () => {
    expect(resolveIntercomSessionTarget("  my-session  ", "session-abc12345")).toBe("my-session");
  });

  test("falls back to subagent-chat prefix with session ID when no name", () => {
    expect(resolveIntercomSessionTarget(undefined, "session-abc12345-def6")).toBe(
      "subagent-chat-abc12345",
    );
  });

  test("falls back when name is empty string", () => {
    expect(resolveIntercomSessionTarget("", "session-abc12345-def6")).toBe(
      "subagent-chat-abc12345",
    );
  });

  test("strips session- prefix from sessionId for fallback", () => {
    expect(resolveIntercomSessionTarget(undefined, "session-xyz")).toBe("subagent-chat-xyz");
  });

  test("uses full sessionId when no session- prefix", () => {
    expect(resolveIntercomSessionTarget(undefined, "abc12345")).toBe("subagent-chat-abc12345");
  });
});

// ─── resolveSubagentIntercomTarget ─────────────────────────────────────────

describe("resolveSubagentIntercomTarget", () => {
  test("builds target from runId and agent name", () => {
    expect(resolveSubagentIntercomTarget("run123", "worker")).toBe("subagent-worker-run123");
  });

  test("includes index when provided", () => {
    expect(resolveSubagentIntercomTarget("run123", "worker", 0)).toBe("subagent-worker-run123-1");
    expect(resolveSubagentIntercomTarget("run123", "worker", 2)).toBe("subagent-worker-run123-3");
  });

  test("sanitizes special characters", () => {
    expect(resolveSubagentIntercomTarget("run-123", "My Agent!")).toBe(
      "subagent-my-agent-run-123",
    );
  });

  test("handles uppercase names", () => {
    expect(resolveSubagentIntercomTarget("run123", "WORKER")).toBe("subagent-worker-run123");
  });
});

// ─── resolveIntercomBridge ─────────────────────────────────────────────────

describe("resolveIntercomBridge", () => {
  test("returns orchestrator target from session name", () => {
    const bridge = resolveIntercomBridge({
      sessionName: "test",
      sessionId: "session-abc",
    });
    expect(bridge.orchestratorTarget).toBe("test");
  });

  test("inherits orchestrator target from env when in nested subagent", () => {
    process.env.PI_SUBAGENT_ORCHESTRATOR_TARGET = "root-session-name";
    try {
      const bridge = resolveIntercomBridge({
        sessionName: "child-session",
        sessionId: "session-nested",
      });
      expect(bridge.orchestratorTarget).toBe("root-session-name");
    } finally {
      delete process.env.PI_SUBAGENT_ORCHESTRATOR_TARGET;
    }
  });

  test("uses local session name when not in nested subagent", () => {
    const bridge = resolveIntercomBridge({
      sessionName: "parent-session",
      sessionId: "session-abc",
    });
    expect(bridge.orchestratorTarget).toBe("parent-session");
  });

  test("falls back to subagent-chat prefix when no session name", () => {
    const bridge = resolveIntercomBridge({
      sessionName: undefined,
      sessionId: "session-abc12345",
    });
    expect(bridge.orchestratorTarget).toBe("subagent-chat-abc12345");
  });
});

// ─── buildIntercomBridgeEnv ────────────────────────────────────────────────

describe("buildIntercomBridgeEnv", () => {
  test("returns all required env vars", () => {
    const bridge: IntercomBridgeState = {
      orchestratorTarget: "root-session",
    };
    const env = buildIntercomBridgeEnv(bridge, "run123", "worker", 0);
    expect(env[ORCHESTRATOR_TARGET_ENV]).toBe("root-session");
    expect(env[SUBAGENT_CHILD_ENV]).toBe("1");
    expect(env[SUBAGENT_RUN_ID_ENV]).toBe("run123");
    expect(env[SUBAGENT_CHILD_AGENT_ENV]).toBe("worker");
    expect(env[SUBAGENT_CHILD_INDEX_ENV]).toBe("0");
    expect(env[SUBAGENT_INTERCOM_SESSION_NAME_ENV]).toBe("subagent-worker-run123-1");
  });

  test("propagates parent run ID when current process is a subagent", () => {
    process.env.PI_SUBAGENT_RUN_ID = "parent-run-456";
    try {
      const bridge: IntercomBridgeState = {
        orchestratorTarget: "root-session",
      };
      const env = buildIntercomBridgeEnv(bridge, "child-run-789", "worker", 0);
      expect(env["PI_SUBAGENT_PARENT_RUN_ID"]).toBe("parent-run-456");
    } finally {
      delete process.env.PI_SUBAGENT_RUN_ID;
    }
  });

  test("does not set parent run ID when not in subagent context", () => {
    const bridge: IntercomBridgeState = {
      orchestratorTarget: "root-session",
    };
    const env = buildIntercomBridgeEnv(bridge, "run123", "worker", 0);
    expect(env["PI_SUBAGENT_PARENT_RUN_ID"]).toBeUndefined();
  });

  test("uses correct session name with index", () => {
    const bridge: IntercomBridgeState = {
      orchestratorTarget: "root-session",
    };
    const env = buildIntercomBridgeEnv(bridge, "run123", "worker", 3);
    expect(env[SUBAGENT_INTERCOM_SESSION_NAME_ENV]).toBe("subagent-worker-run123-4");
  });
});
