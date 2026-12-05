import assert from "node:assert/strict";
import test from "node:test";
import { readNexusDockStatus, workbenchNexusEnabled } from "../dist/workbench-nexus.js";

test.describe("server / workbench NexusDock MCP status", () => {
  const envKeys = ["MIRROR_WORKBENCH_ONLY", "MIRROR_NEXUSDOCK_MCP_URL", "MIRROR_NEXUSDOCK_MCP_TOKEN"];
  const originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  const endpoint = "https://nexus.example/mcp";
  const token = "synthetic-nexus-only-token";

  test.beforeEach(() => {
    process.env.MIRROR_WORKBENCH_ONLY = "1";
    process.env.MIRROR_NEXUSDOCK_MCP_URL = endpoint;
    process.env.MIRROR_NEXUSDOCK_MCP_TOKEN = token;
  });

  test.afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function rpc(id, result) {
    return { jsonrpc: "2.0", id, result };
  }

  function server(onCall, { protocolVersion = "2025-11-25", sessionId } = {}) {
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      const headers = new Headers(init.headers);
      assert.equal(String(url), endpoint);
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(headers.get("authorization"), `Bearer ${token}`);
      assert.match(headers.get("accept"), /application\/json.*text\/event-stream/);
      assert.equal(headers.get("cookie"), null);
      assert.ok(init.signal instanceof AbortSignal);
      requests.push({ body, headers, signal: init.signal });
      if (body.method === "initialize") {
        assert.deepEqual(body.params.capabilities, {});
        return Response.json(rpc(body.id, { protocolVersion, capabilities: { tools: {} }, serverInfo: {name: "NexusDock", version: "1.0.0"} }), {
          headers: sessionId ? { "mcp-session-id": sessionId } : undefined,
        });
      }
      assert.equal(headers.get("mcp-protocol-version"), protocolVersion);
      assert.equal(headers.get("mcp-session-id"), sessionId ?? null);
      if (body.method === "notifications/initialized") {
        assert.equal(body.id, undefined);
        return new Response(null, { status: 202 });
      }
      assert.equal(body.method, "tools/call");
      assert.deepEqual(body.params, { name: "agentdock_context", arguments: {} });
      return onCall(body.id);
    };
    return requests;
  }

  test("disables access without isolation, dedicated credentials, and unambiguous HTTPS endpoint", async () => {
    globalThis.fetch = async () => assert.fail("must not perform network requests");
    for (const [key, values] of [
      ["MIRROR_WORKBENCH_ONLY", ["0", "true"]],
      ["MIRROR_NEXUSDOCK_MCP_TOKEN", ["", "bad token"]],
      ["MIRROR_NEXUSDOCK_MCP_URL", ["", "http://nexus.example/mcp", "https://user:nexus@example.org/mcp", `${endpoint}?key=value`, `${endpoint}#tab`]],
    ]) {
      const oldValue = process.env[key];
      for (const value of values) {
        process.env[key] = value;
        assert.equal(workbenchNexusEnabled(), false);
        await assert.rejects(readNexusDockStatus(), /未配置|不可用|disabled/i);
      }
      process.env[key] = oldValue;
    }
  });

  test("initializes and calls only the read-only context tool, returning minimal checked data", async () => {
    const requests = server(id => Response.json(rpc(id, {
      content: [{ type: "text", text: "extra private fixture text" }],
      structuredContent: {
        nodes: [{ name: "Nexus Mac", online: true, node_id: "private-id", context: { secret: "fixture" } }],
        shared: { notes: "private shared data" },
      },
    })), { protocolVersion: "2025-06-18", sessionId: "session-fixture" });
    assert.equal(workbenchNexusEnabled(), true);
    const status = await readNexusDockStatus();
    assert.ok(Number.isFinite(Date.parse(status.checkedAt)));
    assert.deepEqual(status.nodes, [{ name: "Nexus Mac", online: true }]);
    assert.deepEqual(Object.keys(status).sort(), ["checkedAt", "nodes"]);
    assert.deepEqual(requests.map(({body}) => body.method), ["initialize", "notifications/initialized", "tools/call"]);
    assert.ok(requests.every(({signal}) => signal === requests[0].signal));
  });

  test("handles an SSE reply with a notification before the correlated tool result", async () => {
    server(id => {
      const events = [
        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message" })}\r\n\r\n`,
        `data: ${JSON.stringify(rpc(id, { structuredContent: { nodes: [{ name: "Lab", online: false }] } }))}\r\n\r\n`,
      ];
      const stream = new ReadableStream({
        start(controller) {
          events.forEach(event => controller.enqueue(new TextEncoder().encode(event)));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    assert.deepEqual((await readNexusDockStatus()).nodes, [{ name: "Lab", online: false }]);
  });

  test("classifies NexusDock step-up errors without returning the challenge text", async () => {
    server(id => Response.json(rpc(id, {
      isError: true,
      content: [{ type: "text", text: "MCP_STEP_UP_REQUIRED: reply details https://secret.example/fixture" }],
    })));
    await assert.rejects(readNexusDockStatus(), { message: "NexusDock 连接需要在 NexusDock 中完成二次授权" });
  });

  test("surfaces safe errors without leaking denial details, redirects, or malformed responses", async () => {
    for (const reply of [
      () => new Response("secret scope text", { status: 401 }),
      () => new Response("redirect body", { status: 302, headers: { location: "https://untrusted.example/" } }),
      id => Response.json({ jsonrpc: "2.0", id, error: { code: -32001, message: "secret", data: { code: "MCP_STEP_UP_REQUIRED", verification_url: "https://secret.example" } } }),
      id => Response.json(rpc(id, { isError: true, content: [{type:"text", text:"secret"}], structuredContent: { nodes: [] } })),
      id => Response.json(rpc(id, { structuredContent: { nodes: [{ name: "Fixture", online: "false" }] } })),
      id => Response.json(rpc(id + 1, { structuredContent: { nodes: [] } })),
      id => Response.json(rpc(id, { structuredContent: { nodes: [] }, extension: "x".repeat(3 * 1024 * 1024) })),
    ]) {
      server(reply);
      await assert.rejects(readNexusDockStatus(), error => {
        assert.match(error.message, /NexusDock/);
        assert.doesNotMatch(error.message, /secret|untrusted|synthetic|example/i);
        return true;
      });
    }
  });
});
