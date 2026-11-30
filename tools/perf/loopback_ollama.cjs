const http = require("http");

function startLoopbackOllama(port = 19434, modelName = "qwen3:1.7b") {
  const servedApproveNonces = new Set();
  const server = http.createServer((req, res) => {
    const url = req.url || "/";
    if (req.method === "GET" && (url === "/api/tags" || url.startsWith("/api/tags?"))) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          models: [
            {
              name: modelName,
              model: modelName,
              modified_at: "2026-11-30T00:00:00Z",
              size: 1400000000,
              digest: "8f68893c685c",
              details: {
                format: "gguf",
                family: "qwen3",
                parameter_size: "1.7B",
                quantization_level: "Q4_K_M",
              },
            },
          ],
        })
      );
      return;
    }

    if (req.method === "GET" && url.startsWith("/api/ps")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ models: [] }));
      return;
    }

    if (req.method === "POST" && url.startsWith("/api/show")) {
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model_info: { "general.architecture": "qwen3", "qwen3.context_length": 32768 },
          details: { parameter_size: "1.7B", quantization_level: "Q4_K_M" },
        })
      );
      return;
    }

    if (req.method === "POST" && url.startsWith("/api/chat")) {
      let body = "";
      req.on("data", (c) => (body += c.toString()));
      req.on("end", () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {}
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        const lastMsg = messages.length ? messages[messages.length - 1] : null;
        const lastContent = String(lastMsg?.content || "");
        const nonceMatch = lastContent.match(/\[APPROVE_TOOL:([^\]]+)\]/);
        const nonce = nonceMatch ? nonceMatch[1] : null;
        const isFreshApproveTurn = Boolean(
          lastMsg && lastMsg.role === "user" && nonce && !servedApproveNonces.has(nonce)
        );
        const isPostApproveToolTurn = lastMsg && lastMsg.role === "tool";

        res.writeHead(200, { "Content-Type": "application/x-ndjson" });

        // Deterministic tool-approval trigger for J5: emits edit_file ONCE per nonce so ToolApprovalModal opens
        // AND the executed edit links to the host turn checkpoint so TurnChangesSummaryCard ("Review") renders.
        if (isFreshApproveTurn) {
          servedApproveNonces.add(nonce);
          const line = JSON.stringify({
            model: modelName,
            created_at: new Date().toISOString(),
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  function: {
                    name: "edit_file",
                    arguments: {
                      path: "_perf_diff_fixture/module_0.ts",
                      old_text: 'export const item_0_1 = "baseline_value_1";',
                      new_text: 'export const item_0_1 = "approved_edit_value_1";',
                    },
                  },
                },
              ],
            },
            done: true,
            done_reason: "stop",
          });
          res.end(line + "\n");
          return;
        }

        if (isPostApproveToolTurn) {
          const line = JSON.stringify({
            model: modelName,
            created_at: new Date().toISOString(),
            message: { role: "assistant", content: "Approved command executed cleanly." },
            done: true,
            done_reason: "stop",
          });
          res.end(line + "\n");
          return;
        }

        // Steady deterministic token stream (~35 tok/s) until client aborts or 250 chunks
        const tokens = [
          "Lock-free ", "ring ", "buffers ", "rely ", "on ", "atomic ", "acquire-release ",
          "memory ", "ordering ", "to ", "avoid ", "mutex ", "contention ", "across ", "threads. ",
          "\n\n```cpp\n", "std::atomic<size_t> head{0}, tail{0};\n", "```\n\n",
          "Cache-line ", "padding ", "prevents ", "false ", "sharing ", "between ", "producer ", "and ", "consumer. ",
        ];
        let idx = 0;
        let closed = false;
        req.on("close", () => {
          closed = true;
        });

        const timer = setInterval(() => {
          if (closed || res.writableEnded) {
            clearInterval(timer);
            return;
          }
          if (idx >= 260) {
            clearInterval(timer);
            res.end(
              JSON.stringify({
                model: modelName,
                created_at: new Date().toISOString(),
                message: { role: "assistant", content: "" },
                done: true,
                done_reason: "stop",
              }) + "\n"
            );
            return;
          }
          const tok = tokens[idx % tokens.length];
          idx++;
          res.write(
            JSON.stringify({
              model: modelName,
              created_at: new Date().toISOString(),
              message: { role: "assistant", content: tok },
              done: false,
            }) + "\n"
          );
        }, 28);
      });
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

module.exports = { startLoopbackOllama };

if (require.main === module) {
  const port = Number(process.argv[2] || 19434);
  startLoopbackOllama(port).then(() => console.log(`Loopback Ollama listening on 127.0.0.1:${port}`));
}
