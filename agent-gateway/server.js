import http from "node:http";
import https from "node:https";

const host = "127.0.0.1";
const port = Number(process.env.AGENT_GATEWAY_PORT ?? 18979);
const maxBodyBytes = Number(process.env.AGENT_GATEWAY_MAX_BODY_BYTES ?? 32 * 1024 * 1024);
const upstream = new URL(process.env.AGENT_GATEWAY_UPSTREAM ?? "https://tower-ai.yottastudios.com/zi/proxy");
const hopHeaders = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid AGENT_GATEWAY_PORT");
if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new Error("Invalid AGENT_GATEWAY_MAX_BODY_BYTES");
if (
  !["http:", "https:"].includes(upstream.protocol) ||
  upstream.username ||
  upstream.password ||
  upstream.search ||
  upstream.hash
) {
  throw new Error("Invalid AGENT_GATEWAY_UPSTREAM");
}

// 移除逐跳请求头
function forwardedHeaders(headers) {
  const excluded = new Set(hopHeaders);
  for (const name of String(headers.connection ?? "").split(",")) excluded.add(name.trim().toLowerCase());
  return Object.fromEntries(
    Object.entries(headers).filter(([name, value]) => value !== undefined && !excluded.has(name.toLowerCase())),
  );
}

// 补齐工具结果后的兼容消息
function rewriteMessages(body) {
  const payload = JSON.parse(body.toString("utf8"));
  if (payload.model !== "gemini-4-hydrogen" || !Array.isArray(payload.messages)) return { body, inserted: 0 };
  const messages = [];
  let inserted = 0;
  for (const message of payload.messages) {
    if (message?.role === "user" && messages.at(-1)?.role === "tool") {
      messages.push({ role: "assistant", content: "The tool results were received." });
      inserted += 1;
    }
    messages.push(message);
  }
  if (inserted === 0) return { body, inserted };
  payload.messages = messages;
  return { body: Buffer.from(JSON.stringify(payload)), inserted };
}

// 转发请求并流式返回响应
function forward(req, res, body, inserted, started) {
  const target = new URL(`${upstream.pathname.replace(/\/+$/, "")}${req.url}`, upstream.origin);
  // 移除逐跳请求头
  const headers = forwardedHeaders(req.headers);
  if (body) headers["content-length"] = String(body.length);
  const transport = target.protocol === "https:" ? https : http;
  const outgoing = transport.request(target, { method: req.method, headers }, (response) => {
    // 移除逐跳请求头
    const responseHeaders = forwardedHeaders(response.headers);
    res.writeHead(response.statusCode ?? 502, responseHeaders);
    response.pipe(res);
    response.on("error", () => res.destroy());
    response.on("end", () => {
      console.log(
        `${req.method} ${target.pathname} ${response.statusCode} ${Date.now() - started}ms bridges=${inserted}`,
      );
    });
  });
  outgoing.on("error", (error) => {
    console.error(`Upstream connection failed: ${error.code ?? "UNKNOWN"}`);
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    if (!res.destroyed) res.end(JSON.stringify({ error: "Tower upstream connection failed" }));
  });
  req.on("aborted", () => outgoing.destroy());
  res.on("close", () => {
    if (!res.writableFinished) outgoing.destroy();
  });
  if (body) outgoing.end(body);
  else req.pipe(outgoing);
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (!path.startsWith("/v1/") || !req.url?.startsWith("/v1/")) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Unknown gateway path" }));
    return;
  }
  if (req.method !== "POST" || path !== "/v1/chat/completions") {
    // 转发请求并流式返回响应
    forward(req, res, undefined, 0, started);
    return;
  }
  const encoding = String(req.headers["content-encoding"] ?? "identity").toLowerCase();
  if (encoding !== "identity") {
    res.writeHead(415, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Compressed request bodies are not supported" }));
    req.resume();
    return;
  }
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size <= maxBodyBytes) chunks.push(chunk);
    else chunks.length = 0;
  });
  req.on("error", () => res.destroy());
  req.on("end", () => {
    if (size > maxBodyBytes) {
      res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Request body exceeds gateway limit" }));
      return;
    }
    try {
      // 补齐工具结果后的兼容消息
      const result = rewriteMessages(Buffer.concat(chunks));
      // 转发请求并流式返回响应
      forward(req, res, result.body, result.inserted, started);
    } catch {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Invalid JSON request body" }));
    }
  });
});

server.requestTimeout = 120_000;
server.listen(port, host, () => console.log(`Agent gateway listening on http://${host}:${port}`));
