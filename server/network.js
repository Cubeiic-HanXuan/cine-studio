import http from "node:http";
import https from "node:https";
import net from "node:net";
import dns from "node:dns/promises";
import { Readable, Transform } from "node:stream";

export function isPrivateAddress(address) {
  let ip = String(address)
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (ip.startsWith("::ffff:")) {
    ip = ip.slice(7);
    if (!ip.includes(".")) {
      const chunks = ip.split(":");
      if (chunks.length !== 2) return true;
      const n = parseInt(chunks[0], 16) * 65536 + parseInt(chunks[1], 16);
      ip = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
    }
  }
  if (net.isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && [0, 168].includes(b)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && [18, 19].includes(b))
    );
  }
  if (net.isIP(ip) === 6) {
    // 仅允许全球单播 2000::/3，排除文档和转换地址；其余特殊网段默认拒绝。
    return (
      !/^[23][0-9a-f]{3}:/.test(ip) ||
      /^2001:(db8|0):/.test(ip) ||
      ip.startsWith("2002:")
    );
  }
  return true;
}
export async function resolvePublic(
  url,
  { allowPrivate = false, lookup = dns.lookup } = {},
) {
  const parsed = new URL(url);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  )
    throw new Error("仅允许不含凭据的 HTTP(S) 地址");
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(hostname)
    ? [{ address: hostname, family: net.isIP(hostname) }]
    : await lookup(hostname, { all: true, verbatim: true });
  if (
    !addresses.length ||
    (!allowPrivate && addresses.some((a) => isPrivateAddress(a.address)))
  )
    throw new Error("不允许访问私有或保留网络地址");
  return { parsed, address: addresses[0] };
}

// DNS 解析结果固定到本次连接；每次重定向重新验证。响应体也受总时限与字节上限约束。
export async function safeFetch(
  url,
  {
    timeout = 120000,
    maxBytes = 512 * 1024 * 1024,
    allowPrivate = false,
    redirects = 4,
    headers = {},
    method = "GET",
    body,
  } = {},
) {
  const { parsed, address } = await resolvePublic(url, { allowPrivate });
  const response = await new Promise((resolve, reject) => {
    const transport = parsed.protocol === "https:" ? https : http;
    const req = transport.request(
      parsed,
      {
        method,
        headers,
        lookup: (_host, opts, cb) =>
          opts?.all
            ? cb(null, [address])
            : cb(null, address.address, address.family),
      },
      (res) => resolve({ req, res }),
    );
    const timer = setTimeout(() => req.destroy(new Error("下载超时")), timeout);
    timer.unref();
    req.on("error", reject);
    req.on("close", () => clearTimeout(timer));
    req.end(body);
  });
  const { req, res } = response;
  if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
    req.destroy();
    if (!redirects || !res.headers.location)
      throw new Error("重定向过多或无效");
    return safeFetch(new URL(res.headers.location, parsed).href, {
      timeout,
      maxBytes,
      allowPrivate,
      redirects: redirects - 1,
      headers,
      method,
      body,
    });
  }
  if (Number(res.headers["content-length"]) > maxBytes) {
    req.destroy();
    throw new Error("下载文件超出大小限制");
  }
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      cb(bytes > maxBytes ? new Error("下载文件超出大小限制") : null, chunk);
    },
  });
  res.on("error", (e) => limiter.destroy(e));
  limiter.on("error", () => req.destroy());
  limiter.on("close", () => {
    if (!res.complete) req.destroy();
  });
  res.pipe(limiter);
  const h = new Headers();
  for (const [key, value] of Object.entries(res.headers))
    if (value !== undefined)
      h.set(key, Array.isArray(value) ? value.join(", ") : value);
  return new Response(Readable.toWeb(limiter), {
    status: res.statusCode,
    headers: h,
  });
}

export function accessGuard({ host, port, token = "" }) {
  const local = ["127.0.0.1", "localhost", "::1"].includes(host);
  if (!local && !token) throw new Error("非本机监听必须设置 CINE_ACCESS_TOKEN");
  return (req, res, next) => {
    const incomingHost = String(req.headers.host || "").toLowerCase();
    if (
      local &&
      ![`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(
        incomingHost,
      )
    )
      return res.status(403).json({ error: "不允许的 Host" });
    if (
      req.headers.origin &&
      req.headers.origin !==
        `${req.secure ? "https" : "http"}://${req.headers.host}`
    )
      return res.status(403).json({ error: "不允许跨站请求" });
    if (req.headers["sec-fetch-site"] === "cross-site")
      return res.status(403).json({ error: "不允许跨站请求" });
    if (
      token &&
      !req.sessionAuthenticated &&
      req.path !== "/api/session" &&
      !/^\/(?:$|index.html$|[\w.-]+\.(?:js|css)$)/.test(req.path)
    )
      return res
        .status(401)
        .json({ error: "请先登录工作台", code: "LOGIN_REQUIRED" });
    next();
  };
}
