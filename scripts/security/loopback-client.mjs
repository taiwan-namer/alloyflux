/**
 * 僅允許對固定 loopback 服務埠發出請求；拒絕外部 URL／非 loopback／外部重新導向。
 */

export class LoopbackClientError extends Error {
  constructor(message) {
    super(message);
    this.name = "LoopbackClientError";
  }
}

/**
 * @param {string} baseUrl e.g. http://127.0.0.1:8765
 * @param {string} path
 */
export function assertLoopbackTarget(baseUrl, path = "/") {
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new LoopbackClientError(`invalid base URL: ${baseUrl}`);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new LoopbackClientError(`protocol not allowed: ${base.protocol}`);
  }
  if (base.hostname !== "127.0.0.1") {
    throw new LoopbackClientError(`host must be 127.0.0.1, got ${base.hostname}`);
  }
  if (!base.port) {
    throw new LoopbackClientError("explicit port required");
  }
  const target = new URL(path, base);
  if (target.hostname !== "127.0.0.1") {
    throw new LoopbackClientError(`target host must be 127.0.0.1, got ${target.hostname}`);
  }
  if (target.port !== base.port) {
    throw new LoopbackClientError("port mismatch");
  }
  return target;
}

/**
 * @param {string} baseUrl
 * @param {string} path
 * @param {RequestInit & { maxRedirects?: number }} [init]
 */
export async function loopbackFetch(baseUrl, path, init = {}) {
  const target = assertLoopbackTarget(baseUrl, path);
  const maxRedirects = init.maxRedirects ?? 0;
  const { maxRedirects: _m, ...rest } = init;
  const res = await fetch(target, { ...rest, redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location") || "";
    if (maxRedirects <= 0) {
      throw new LoopbackClientError(`redirect refused (maxRedirects=0): ${loc}`);
    }
    let next;
    try {
      next = new URL(loc, target);
    } catch {
      throw new LoopbackClientError(`bad redirect location: ${loc}`);
    }
    if (next.hostname !== "127.0.0.1" || next.port !== target.port) {
      throw new LoopbackClientError(`external redirect blocked: ${next.href}`);
    }
    return loopbackFetch(baseUrl, next.pathname + next.search, {
      ...rest,
      maxRedirects: maxRedirects - 1,
    });
  }
  return res;
}
