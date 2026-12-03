import "./dom-setup.js";
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import LocalAgentProfile from "../src/LocalAgentProfile.js";

test.describe("web / local Agent profile", () => {
  test.afterEach(() => cleanup());

  test("edits saved local data and sends only editable fields to the current project", async (context) => {
    const area = "/api/workbench/board/projects/fixture-project/local-agent";
    const updatedAt = "2026-12-03T10:00:00.000Z";
    const initial = { name: "验收 Agent", role: "Review", instructions: "Local checklist", updatedAt };
    const note = { id: "existing-note", title: "验收测试", content: "<script>Plain text</script>", updatedAt };
    const updates: Array<{ url: string; body: unknown }> = [];
    context.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
      if (!init?.method) return Response.json({ profile: initial, notes: [note] });
      const body = JSON.parse(String(init.body));
      updates.push({ url: input, body });
      return Response.json(input === area ? { ...body, updatedAt } : { ...note, ...body });
    });

    render(React.createElement(LocalAgentProfile, { projectId: "fixture-project" }));
    const role = await screen.findByLabelText("Agent 职责");
    fireEvent.change(role, { target: { value: "Proof review" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 Agent 配置" }));
    await screen.findByText("已保存 Agent 配置。");
    assert.deepEqual(updates[0], { url: area, body: { name: initial.name, role: "Proof review", instructions: initial.instructions } });

    fireEvent.click(screen.getByRole("button", { name: `打开 ${note.title}` }));
    const content = screen.getByLabelText("正文") as HTMLTextAreaElement;
    assert.equal(content.value, note.content);
    assert.equal(document.querySelector("script"), null);
    fireEvent.change(content, { target: { value: "A changed local line\n" } });
    fireEvent.click(screen.getByRole("button", { name: "保存文档" }));
    await screen.findByText("已保存本地文档。");
    assert.deepEqual(updates[1], { url: `${area}/notes/existing-note`, body: { title: note.title, content: "A changed local line\n" } });
  });
});
