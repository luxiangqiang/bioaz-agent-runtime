import http from "node:http";

const port = Number(process.env.FAKE_OPENAI_PORT ?? 4010);

function completion(body: { stream?: boolean; messages?: Array<{ role?: string }> }) {
  const afterTool = body.messages?.some((message) => message.role === "tool");
  if (afterTool) return {
    finish: "stop",
    message: { role: "assistant", content: "已通过 get_current_time 获取并验证 Asia/Shanghai 当前时间。" },
    delta: { role: "assistant", content: "已通过 get_current_time 获取并验证 Asia/Shanghai 当前时间。" },
  };
  const toolCall = {
    id: "call_get_current_time",
    type: "function",
    function: { name: "get_current_time", arguments: "{\"timezone\":\"Asia/Shanghai\"}" },
  };
  return {
    finish: "tool_calls",
    message: { role: "assistant", content: null, tool_calls: [toolCall] },
    delta: { role: "assistant", content: "", tool_calls: [{ index: 0, ...toolCall }] },
  };
}

const server = http.createServer((request, response) => {
  if (request.method === "GET" && request.url === "/healthz") {
    response.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
    return;
  }
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
    response.writeHead(404).end(); return;
  }
  let raw = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => { raw += chunk; });
  request.on("end", () => {
    const body = JSON.parse(raw) as { stream?: boolean; messages?: Array<{ role?: string }> };
    console.log(`Fake model request stream=${String(body.stream)} roles=${body.messages?.map((message) => message.role).join(",") ?? "none"}`);
    const respond = () => {
      if (response.destroyed) return;
      const next = completion(body);
      const id = `chatcmpl-${Date.now()}`;
      const base = { id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "test-model" };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, choices: [{ index: 0, message: next.message, finish_reason: next.finish }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: next.delta, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: next.finish }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    };
    if (raw.includes("CANCEL_ME")) setTimeout(respond, 3_000);
    else respond();
  });
});

server.listen(port, "127.0.0.1", () => console.log(`Fake OpenAI listening on http://127.0.0.1:${port}/v1`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => server.close());
