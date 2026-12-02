import assert from "node:assert/strict";
import test from "node:test";
import { readWorkbenchStream } from "../src/workbench-stream.js";

function stream(input: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(input)) {
        controller.enqueue(Uint8Array.of(byte));
      }
      controller.close();
    },
  });
}

test.describe("web / workbench stream", () => {
  test("workbench displays deltas across UTF-8 and frame boundaries", async () => {
    const partial: string[] = [];
    const result = await readWorkbenchStream(stream(
      ': heartbeat\r\n\r\nevent: delta\r\ndata: {"delta":"项目"}\r\n\r\n' +
      'event: delta\ndata: {"delta":"完成"}\n\n' +
      'event: done\ndata: {"text":"项目完成"}\n\n',
    ), (text) => partial.push(text));
    assert.deepEqual(partial, ["项目", "项目完成"]);
    assert.equal(result, "项目完成");
  });

  test("workbench does not accept a truncated response as complete", async () => {
    const partial: string[] = [];
    await assert.rejects(
      readWorkbenchStream(stream('event: delta\ndata: {"delta":"部分"}\n\n'), (text) => partial.push(text)),
      /中断/,
    );
    assert.deepEqual(partial, ["部分"]);
  });

  test("workbench surfaces explicit errors from the server", async () => {
    await assert.rejects(
      readWorkbenchStream(stream('event: error\ndata: {"message":"Connection unavailable"}\n\n'), () => {}),
      /Connection unavailable/,
    );
  });
});
