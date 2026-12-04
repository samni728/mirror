import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const temp = mkdtempSync(path.join(tmpdir(), "mirror-inventory-"));
const configPath = path.join(temp, "config.json");
const evidencePath = path.join(temp, "evidence.json");
process.env.MIRROR_DATA_DIR = path.join(temp, "db");
process.env.MIRROR_BOARD_NEXUS_INVENTORY_CONFIG_FILE = configPath;
process.env.MIRROR_BOARD_NEXUS_EVIDENCE_FILE = evidencePath;
const { createWorkbenchProject, getWorkbenchBoard } = await import("../dist/store.js");
const { readBoardTaskEvidence } = await import("../dist/project-board-nexus-evidence.js");
const { refreshBoardInventory } = await import("../dist/workbench-nexus-inventory.js");
const { readNexusTaskInventories } = await import("../dist/workbench-nexus.js");
test.after(() => rmSync(temp, { recursive: true, force: true }));

test.describe("server / NexusDock inventory reconciliation", () => {
  test("one read session updates exact IDs and retains last verified records on a denied node", async () => {
    const accountId = "fixture-workspace";
    const project = createWorkbenchProject(accountId, { name: "Project", model: "auto", folder: "", instructions: "", memory: "" });
    const nodes = [{ nodeId: "node_first", name: "First" }, { nodeId: "node_second", name: "Second" }];
    const taskId = "tsk_0123456789abcdef";
    const priorAt = "2026-12-03T09:00:00Z";
    const updatedAt = "2026-12-03T10:00:00Z";
    const prior = { id: taskId, title: "Original task", status: "blocked", phase: "execute", review: "not_started",
      observedAt: priorAt, updatedAt: priorAt, completedSteps: 4, totalSteps: 5 };
    const config = { accountId, url: "https://fixture.nexus.example/mcp", token: "fixture-token", nodes };
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    writeFileSync(evidencePath, JSON.stringify([
      { accountId, projectId: project.id, tasks: [{ ...prior, nodeId: nodes[0].nodeId }] },
      { accountId, projectId: null, sources: nodes.map((node) => ({ ...node, state: "read", observedAt: priorAt,
        limitReached: false, tasks: [prior] })) },
    ]), { mode: 0o600 });
    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (url, request) => {
      assert.equal(String(url), config.url);
      assert.equal(request.headers.get("authorization"), "Bearer fixture-token");
      const rpc = JSON.parse(request.body);
      calls.push(rpc);
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      const result = rpc.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} } } :
        rpc.params.arguments.node_id === nodes[1].nodeId ? { isError: true, structuredContent: { code: "MCP_SCOPE_DENIED" } } :
          { structuredContent: { action: "list", count: 1, tasks: [{ id: taskId, title: prior.title, status: "completed",
            phase: "closeout", review_status: "pass", updated_at: updatedAt, completed_step_count: 5, step_count: 5 }] } };
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    };
    try {
      assert.equal(await refreshBoardInventory(() => accountId), true);
      assert.equal(calls.filter(({ method }) => method === "initialize").length, 1);
      assert.deepEqual(calls.filter(({ method }) => method === "tools/call").map(({ params }) => params.arguments),
        nodes.map(({ nodeId }) => ({ action: "list", node_id: nodeId, limit: 100 })));
      const saved = JSON.parse(readFileSync(evidencePath, "utf8"))[1].sources;
      assert.equal(saved[0].tasks[0].review, "pass");
      assert.equal(saved[1].state, "unavailable");
      assert.equal(saved[1].authorization, "device_access");
      assert.equal(saved[1].tasks[0].observedAt, priorAt);
      const { projects, tasks } = getWorkbenchBoard(accountId);
      const board = await readBoardTaskEvidence(accountId, projects, tasks);
      assert.equal(board.boardTasks[0].status, "completed");
      assert.equal(board.boardTasks[0].available, false);
      assert.equal(board.unassigned[0].nodeId, nodes[1].nodeId);
      assert.equal(board.unassigned[0].status, "blocked");
    } finally {
      globalThis.fetch = original;
    }
  });

  test("checks active and blocked tasks when the recent list is capped", async () => {
    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (_url, request) => {
      const { id, method, params } = JSON.parse(request.body);
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "initialize") return Response.json({ jsonrpc: "2.0", id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } });
      calls.push(params.arguments);
      const count = params.arguments.status ? 1 : 100;
      return Response.json({ jsonrpc: "2.0", id, result: { structuredContent: { action: "list", count, tasks: [] } } });
    };
    try {
      const results = await readNexusTaskInventories({ url: new URL("https://fixture.nexus.example/mcp"), token: "fixture" }, ["node_first"]);
      assert.deepEqual(calls.map(({ status }) => status), [undefined, "active", "blocked"]);
      assert.equal(results.get("node_first").limited, true);
      assert.equal(results.get("node_first").pages.length, 3);
    } finally {
      globalThis.fetch = original;
    }
  });
});
