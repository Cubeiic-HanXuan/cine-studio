import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  isPrivateAddress,
  resolvePublic,
  safeFetch,
} from "../server/network.js";
import { containedPath } from "../server/media.js";

test("private, mapped, reserved and DNS-resolved private addresses are rejected", async () => {
  for (const ip of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "169.254.169.254",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "fc00::1",
    "fe80::1",
    "2002:7f00:1::",
  ])
    assert.equal(isPrivateAddress(ip), true, ip);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
  await assert.rejects(
    resolvePublic("https://example.test", {
      lookup: async () => [{ address: "10.0.0.1", family: 4 }],
    }),
    /私有/,
  );
  await assert.rejects(resolvePublic("file:///etc/passwd"));
  await assert.rejects(resolvePublic("http://user:password@example.com"));
  assert.throws(() => containedPath("/tmp/safe", "../../outside"), /越界/);
});
test("stream downloads enforce byte limits and redirect budgets", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/loop") {
      res.writeHead(302, { location: "/loop" });
      res.end();
    } else {
      res.writeHead(200);
      res.end("x".repeat(4096));
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    await assert.rejects(safeFetch(base), /私有/);
    await assert.rejects(
      safeFetch(base + "/loop", { allowPrivate: true, redirects: 1 }),
      /重定向/,
    );
    const response = await safeFetch(base, {
      allowPrivate: true,
      maxBytes: 1024,
    });
    await assert.rejects(response.arrayBuffer(), /超出/);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
