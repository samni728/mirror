/** Read the named events emitted by Mirror chat. Only a done event confirms completion. */
export async function readWorkbenchStream(
  body: ReadableStream<Uint8Array>,
  onText: (text: string) => void,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";

  function frame(value: string): string | undefined {
    const lines = value.split(/\r?\n/);
    const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
    if (event !== "delta" && event !== "done" && event !== "error") return;
    const data = lines.filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) return;
    const payload = JSON.parse(data);
    if (event === "error") throw new Error(payload.message || "生成失败。");
    if (event === "done") return typeof payload.text === "string" ? payload.text : text;
    if (typeof payload.delta === "string") {
      text += payload.delta;
      onText(text);
    }
  }

  try {
    while (true) {
      const result = await reader.read();
      buffer += result.done ? decoder.decode() : decoder.decode(result.value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      if (result.done) frames.push(buffer);
      for (const value of frames) {
        const completed = frame(value);
        if (completed !== undefined) return completed;
      }
      if (result.done) throw new Error("响应中断，请核对会话记录后再发送。");
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
