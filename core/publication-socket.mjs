import { createServer } from "node:http";
import { chmodSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { check } from "./policy.mjs";
import { secureFolder, directory, publish } from "./publication.mjs";

export async function listenPublication(root, options = {}) {
  directory(root);
  const runtime = options.runtime ?? "/run/nac-publisher";
  secureFolder(runtime, 0o710);
  const socket = join(runtime, "publish.sock");
  check(Buffer.byteLength(socket) <= 102);
  let active = false;
  const server = createServer(
    {
      maxHeaderSize: 4096,
      headersTimeout: 5000,
      requestTimeout: 10000,
      connectionsCheckingInterval: 1000,
    },
    async (req, res) => {
      const stop = new AbortController();
      res.on("close", () => stop.abort());
      const send = (code, result = {}) => {
        res.writeHead(code, {
          "content-type": "application/json",
          connection: "close",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify(result));
      };
      if (active) return send(409);
      active = true;
      let consumed = false;
      try {
        check(
          req.method === "POST" &&
            req.url === "/publish" &&
            /^application\/json(?:;\s*charset=utf-8)?$/i.test(
              req.headers["content-type"] ?? "",
            ) &&
            !req.headers["content-encoding"],
        );
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          check(bytes <= 150000);
          chunks.push(chunk);
        }
        const body = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            Buffer.concat(chunks),
          ),
        );
        send(
          200,
          await publish(root, body, {
            ...options,
            signal: stop.signal,
            onConsumed() {
              consumed = true;
            },
          }),
        );
      } catch {
        if (consumed) send(502, { outcome: "uncertain" });
        else send(403);
      } finally {
        active = false;
      }
    },
  );
  server.maxConnections = 8;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(65000);
  server.listen(socket);
  try {
    await once(server, "listening");

    const info = lstatSync(socket);
    check(
      info.isSocket() &&
        info.uid === process.getuid() &&
        info.gid === lstatSync(runtime).gid,
    );
    chmodSync(socket, 0o660);
    return server;
  } catch (error) {
    server.close();
    throw error;
  }
}
