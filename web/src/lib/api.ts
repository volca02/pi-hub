export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Raw parsed body, when available. */
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body: unknown) {
    super(message || code || `HTTP ${status}`);
    this.status = status;
    this.code = code;
    this.body = body;
    this.name = "ApiError";
  }

  /** true when the error body was `{"error":{"code":"already_initialized"}}` */
  is(codeName: string): boolean {
    return this.code === codeName;
  }
}

const API = "/api/v1";

function readCookie(name: string): string | null {
  const prefix = name + "=";
  for (const part of document.cookie.split(";")) {
    const kv = part.trim();
    if (kv.startsWith(prefix)) return decodeURIComponent(kv.slice(prefix.length));
  }
  return null;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", ...(extraHeaders ?? {}) };
  let payload: BodyInit | undefined;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  if (method !== "GET" && method !== "HEAD") {
    const csrf = readCookie("hub_csrf");
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }

  let res: Response;
  try {
    // Accept both "/sessions" (prefixed here) and fully-qualified "/api/v1/..." paths.
    const url = path.startsWith("/api/") ? path : API + path;
    res = await fetch(url, {
      method,
      headers,
      body: payload,
      credentials: "include",
    });
  } catch (e) {
    throw new ApiError(0, "network_error", e instanceof Error ? e.message : "Network error", null);
  }

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    let code = "http_error";
    let message = res.statusText || `HTTP ${res.status}`;
    if (parsed && typeof parsed === "object") {
      const err = (parsed as { error?: unknown }).error;
      if (typeof err === "string") {
        code = err;
      } else if (err && typeof err === "object") {
        const o = err as { code?: unknown; message?: unknown };
        if (typeof o.code === "string") code = o.code;
        if (typeof o.message === "string") message = o.message;
      }
    }
    throw new ApiError(res.status, code, message, parsed);
  }

  return parsed as T;
}

export const api = {
  get: <T>(path: string, headers?: Record<string, string>) => request<T>("GET", path, undefined, headers),
  post: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
    request<T>("POST", path, body ?? {}, headers),
  patch: <T>(path: string, body?: unknown) => request<T>("PATCH", path, body ?? {}),
  del: <T>(path: string) => request<T>("DELETE", path),

  /* --- auth --- */
  init: (b: { username: string; email: string; password: string }) =>
    request<{ user: unknown }>("POST", `${API}/init`, b),
  login: (b: { identifier: string; password: string }) =>
    request<{ user: unknown }>("POST", `${API}/login`, b),
  logout: () => request<void>("POST", `${API}/logout`),
  me: () => request<{ user: import("../types").User }>("GET", `${API}/me`),
  version: () => request<{ version: string }>("GET", `${API}/version`),

  /* --- admin --- */
  users: () => request<{ users: import("../types").User[] }>("GET", `${API}/users`),
  createUser: (b: { username: string; email: string; password: string; role: string }) =>
    request<{ user: import("../types").User }>("POST", `${API}/users`, b),
  patchUser: (id: string, b: { password?: string; role?: string; disabled?: boolean }) =>
    request<{ user: import("../types").User }>("PATCH", `/users/${encodeURIComponent(id)}`, b),
  deleteUser: (id: string) => request<void>("DELETE", `/users/${encodeURIComponent(id)}`),
};

export function errMsg(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
