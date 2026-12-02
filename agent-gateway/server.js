import http from "node:http";
import https from "node:https";
import { StringDecoder } from "node:string_decoder";

const host = "127.0.0.1";
const port = Number(process.env.AGENT_GATEWAY_PORT ?? 18979);
const maxBodyBytes = Number(process.env.AGENT_GATEWAY_MAX_BODY_BYTES ?? 32 * 1024 * 1024);
const maxObservedBytes = 256 * 1024;
const previewCharacters = 50;
const upstream = new URL(process.env.AGENT_GATEWAY_UPSTREAM ?? "https://tower-ai.yottastudios.com/zi/proxy");
let nextRequestId = 0;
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

// 输出带本机时间的日志
function logMessage(level, message) {
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}.${String(now.getMilliseconds()).padStart(3, "0")}`;
  console[level](`[${date} ${time}] ${message}`);
}

// 收集原文前五十个字符
function createPreview() {
  const decoder = new StringDecoder("utf8");
  let text = "";
  let count = 0;

  // 截取预览字符
  function append(value) {
    for (const character of value) {
      if (count >= previewCharacters) break;
      text += character;
      count += 1;
    }
  }

  return {
    // 收集数据块预览
    add(chunk, encoding) {
      if (count >= previewCharacters || chunk == null) return;
      let bytes;
      if (typeof chunk === "string") {
        bytes = Buffer.from(chunk, typeof encoding === "string" && Buffer.isEncoding(encoding) ? encoding : "utf8");
      } else if (ArrayBuffer.isView(chunk)) {
        bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      } else {
        return;
      }
      // 截取预览字符
      append(decoder.write(bytes.subarray(0, (previewCharacters - count) * 4)));
    },
    // 获取原文预览
    finish() {
      if (count < previewCharacters) {
        // 截取预览字符
        append(decoder.end());
      }
      return text;
    },
  };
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
  // 限制日志字段格式
  const model = safeLabel(payload?.model);
  const messageCount = Array.isArray(payload?.messages) ? payload.messages.length : 0;
  const metadata = { model, messageCount };
  if (payload?.model !== "gemini-4-hydrogen" || !Array.isArray(payload.messages)) {
    return { body, inserted: 0, metadata };
  }
  const messages = [];
  let inserted = 0;
  for (const message of payload.messages) {
    if (message?.role === "user" && messages.at(-1)?.role === "tool") {
      messages.push({ role: "assistant", content: "The tool results were received." });
      inserted += 1;
    }
    messages.push(message);
  }
  if (inserted === 0) return { body, inserted, metadata };
  payload.messages = messages;
  return { body: Buffer.from(JSON.stringify(payload)), inserted, metadata };
}

// 限制日志字段格式
function safeLabel(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.:/-]{1,100}$/.test(value) ? value : "unknown";
}

// 提取响应中的结构信息
function observePayload(payload, observation) {
  if (!payload || typeof payload !== "object") return;
  if (payload.error) observation.streamError = true;
  if (!Array.isArray(payload.choices)) return;
  for (const [choiceIndex, choice] of payload.choices.entries()) {
    if (choice?.finish_reason) {
      // 限制日志字段格式
      observation.finish = safeLabel(choice.finish_reason);
    }
    const message = choice?.delta ?? choice?.message;
    if (!Array.isArray(message?.tool_calls)) continue;
    for (const [toolIndex, tool] of message.tool_calls.entries()) {
      const name = tool?.function?.name;
      if (typeof name !== "string") continue;
      const key = `${choice?.index ?? choiceIndex}:${tool?.index ?? toolIndex}`;
      if (!observation.tools.has(key) && observation.tools.size >= 50) continue;
      const previous = observation.tools.get(key) ?? "";
      observation.tools.set(key, (previous + name).slice(0, 100));
    }
  }
}

// 观察响应结构并保持流式透传
function observeResponse(response, observation) {
  const encoding = String(response.headers["content-encoding"] ?? "identity").toLowerCase();
  if (encoding !== "identity") {
    observation.skipped = "compressed";
    return;
  }
  const eventStream = String(response.headers["content-type"] ?? "")
    .toLowerCase()
    .includes("text/event-stream");
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let dropping = false;

  // 解析单个响应片段
  function observeText(text) {
    if (!text || text === "[DONE]") return;
    try {
      // 提取响应中的结构信息
      observePayload(JSON.parse(text), observation);
    } catch {
      observation.parseErrors += 1;
    }
  }

  // 按事件边界解析响应
  function consume(text) {
    pending += text;
    if (eventStream) {
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const frame = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        if (!dropping && frame.length <= maxObservedBytes) {
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n");
          // 解析单个响应片段
          observeText(data);
        } else {
          observation.skipped = "oversized";
        }
        dropping = false;
      }
    }
    if (pending.length > maxObservedBytes) {
      observation.skipped = "oversized";
      pending = eventStream ? pending.slice(-3) : "";
      dropping = true;
    }
  }

  response.on("data", (chunk) => {
    if (!eventStream && dropping) return;
    // 按事件边界解析响应
    consume(decoder.write(chunk));
  });
  response.on("end", () => {
    // 按事件边界解析响应
    consume(decoder.end());
    if (!eventStream && !dropping) {
      // 解析单个响应片段
      observeText(pending);
    }
  });
}

// 转发请求并流式返回响应
function forward(req, res, body, observation) {
  const target = new URL(`${upstream.pathname.replace(/\/+$/, "")}${req.url}`, upstream.origin);
  // 移除逐跳请求头
  const headers = forwardedHeaders(req.headers);
  if (body) headers["content-length"] = String(body.length);
  const transport = target.protocol === "https:" ? https : http;
  const outgoing = transport.request(target, { method: req.method, headers }, (response) => {
    // 移除逐跳请求头
    const responseHeaders = forwardedHeaders(response.headers);
    res.writeHead(response.statusCode ?? 502, responseHeaders);
    if (observation.inspectResponse) {
      // 观察响应结构并保持流式透传
      observeResponse(response, observation);
    }
    response.pipe(res);
    response.on("error", () => res.destroy());
  });
  outgoing.on("error", (error) => {
    // 限制日志字段格式
    const code = safeLabel(error.code);
    // 输出带本机时间的日志
    logMessage("error", `请求 #${observation.id} 上游连接失败: ${code}`);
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
  const observation = {
    id: ++nextRequestId,
    model: "unknown",
    messageCount: 0,
    inserted: 0,
    tools: new Map(),
    finish: "unknown",
    streamError: false,
    skipped: "none",
    parseErrors: 0,
    inspectResponse: false,
  };
  // 收集原文前五十个字符
  const requestPreview = createPreview();
  // 收集原文前五十个字符
  const responsePreview = createPreview();
  const originalWrite = res.write;
  const originalEnd = res.end;
  res.write = function (chunk, ...args) {
    // 收集数据块预览
    responsePreview.add(chunk, args[0]);
    return originalWrite.call(this, chunk, ...args);
  };
  res.end = function (...args) {
    // 收集数据块预览
    responsePreview.add(args[0], args[1]);
    return originalEnd.apply(this, args);
  };
  let requestLogged = false;

  // 输出请求体预览
  function logRequestPreview() {
    if (requestLogged) return;
    requestLogged = true;
    // 获取原文预览
    const preview = requestPreview.finish();
    // 输出带本机时间的日志
    logMessage("log", `请求 #${observation.id} 入参=${preview ? JSON.stringify(preview) : "(空)"}`);
  }

  req.on("data", (chunk) => {
    // 收集数据块预览
    requestPreview.add(chunk);
  });
  req.on("end", () => {
    // 输出请求体预览
    logRequestPreview();
  });
  req.on("aborted", () => {
    // 输出请求体预览
    logRequestPreview();
  });
  res.on("finish", () => {
    // 获取原文预览
    const preview = responsePreview.finish();
    // 输出带本机时间的日志
    logMessage("log", `响应 #${observation.id} 返回=${preview ? JSON.stringify(preview) : "(空)"}`);
    // 限制日志字段格式
    const names = [...observation.tools.values()].map((name) => safeLabel(name));
    // 输出带本机时间的日志
    logMessage(
      "log",
      `响应 #${observation.id} HTTP=${res.statusCode} 耗时=${Date.now() - started}ms 工具=${names.join(",") || "无"} 结束=${observation.finish} 流错误=${observation.streamError} 跳过=${observation.skipped} 解析失败=${observation.parseErrors}`,
    );
  });
  res.on("close", () => {
    if (!res.writableFinished) {
      // 获取原文预览
      const preview = responsePreview.finish();
      // 输出带本机时间的日志
      logMessage("log", `响应 #${observation.id} 返回=${preview ? JSON.stringify(preview) : "(空)"}`);
      // 输出带本机时间的日志
      logMessage("log", `响应 #${observation.id} 连接中断 耗时=${Date.now() - started}ms`);
    }
  });
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (!path.startsWith("/v1/") || !req.url?.startsWith("/v1/")) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Unknown gateway path" }));
    return;
  }
  if (req.method !== "POST" || path !== "/v1/chat/completions") {
    // 输出带本机时间的日志
    logMessage("log", `请求 #${observation.id} 方法=${req.method} 类型=其他`);
    // 转发请求并流式返回响应
    forward(req, res, undefined, observation);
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
      observation.model = result.metadata.model;
      observation.messageCount = result.metadata.messageCount;
      observation.inserted = result.inserted;
      observation.inspectResponse = true;
      // 输出带本机时间的日志
      logMessage(
        "log",
        `请求 #${observation.id} 模型=${observation.model} 消息=${observation.messageCount} 兼容改写=${observation.inserted}`,
      );
      // 转发请求并流式返回响应
      forward(req, res, result.body, observation);
    } catch {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Invalid JSON request body" }));
    }
  });
});

server.requestTimeout = 120_000;
server.listen(port, host, () => {
  // 输出带本机时间的日志
  logMessage("log", `Agent gateway listening on http://${host}:${port}`);
});
