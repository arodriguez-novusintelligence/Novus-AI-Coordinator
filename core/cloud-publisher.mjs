import { request } from "node:http";
import { lstatSync } from "node:fs";
import { check } from "./policy.mjs";

// Canal local al publicador. No transportar el ticket, los tokens ni el prompt.
export function publisher(socketPath) {
  check(
    typeof socketPath === "string" &&
      /^\/run\/nac-publisher\/[A-Za-z0-9_-]+\.sock$/.test(socketPath),
  );
  const owner = lstatSync("/run/nac-publisher");
  const socket = lstatSync(socketPath);
  check(
    owner.isDirectory() &&
      owner.uid !== process.getuid() &&
      !(owner.mode & 0o022) &&
      socket.isSocket() &&
      socket.uid !== process.getuid() &&
      !(socket.mode & 0o007),
  );
  return (payload, signal) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path: "/publish",
          method: "POST",
          signal,
          agent: false,
          headers: { "content-type": "application/json" },
        },
        (res) => {
          res.on("error", reject);
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > 4096) res.destroy(new Error("INVALID_RECEIPT"));
            else chunks.push(chunk);
          });
          res.on("end", () => {
            try {
              check(res.statusCode === 200 && res.complete);
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              reject(new Error("PUBLICATION_FAILED"));
            }
          });
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(payload));
    });
}
