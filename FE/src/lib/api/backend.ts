export const BACKEND_API_BASE_URL =
  process.env.NEXT_PUBLIC_BACKEND_API_BASE_URL ?? "/api/backend";

const SERVER_BACKEND_API_BASE_URL =
  process.env.BACKEND_API_BASE_URL ??
  `${process.env.BACKEND_ORIGIN ?? "http://127.0.0.1:8000"}/api`;

export class BackendApiError extends Error {
  readonly code?: string;
  readonly fields: Record<string, string>;
  constructor(
    message: string,
    public readonly status: number,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "BackendApiError";
    const data = details && typeof details === "object" ? details as Record<string, unknown> : {};
    this.code = typeof data.code === "string" ? data.code : undefined;
    this.fields = data.fields && typeof data.fields === "object"
      ? Object.fromEntries(Object.entries(data.fields).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
  }
}

export interface BackendFetchOptions extends Omit<RequestInit, "body"> {
  authToken?: string;
  body?: unknown;
}

let csrfRequest: Promise<string> | undefined;

async function ensureCsrfToken(): Promise<string> {
  if (!csrfRequest) {
    csrfRequest = fetch(getBackendUrl("/csrf/"), { credentials: "include", cache: "no-store" })
      .then(async response => {
        if (!response.ok) throw new BackendApiError("Không thể khởi tạo phiên bảo mật. Vui lòng thử lại.", response.status);
        const data: { csrf_token?: string } = await response.json();
        if (!data.csrf_token) throw new BackendApiError("Không thể khởi tạo phiên bảo mật.", 503);
        return data.csrf_token;
      }).finally(() => { csrfRequest = undefined; });
  }
  return csrfRequest;
}

function getBackendUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;

  if (typeof window === "undefined") {
    const publicBase = process.env.NEXT_PUBLIC_BACKEND_API_BASE_URL;
    const serverBase =
      publicBase && /^https?:\/\//i.test(publicBase)
        ? publicBase
        : SERVER_BACKEND_API_BASE_URL;

    return `${serverBase}${normalizedPath}`;
  }

  return `${BACKEND_API_BASE_URL}${normalizedPath}`;
}

function readBrowserCookie(name: string): string | null {
  if (typeof document === "undefined") {
    return null;
  }

  const cookie = document.cookie
    .split("; ")
    .find((value) => value.startsWith(`${name}=`));

  return cookie ? decodeURIComponent(cookie.split("=").slice(1).join("=")) : null;
}

function isJsonBody(body: unknown): boolean {
  return (
    body !== undefined &&
    body !== null &&
    typeof body !== "string" &&
    !(body instanceof FormData) &&
    !(body instanceof URLSearchParams) &&
    !(body instanceof Blob)
  );
}

async function parseErrorDetails(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("application/json")) {
    return response.json().catch(() => null);
  }

  return response.text().catch(() => null);
}

export async function fetchBackendJson<T>(
  path: string,
  options: BackendFetchOptions = {},
): Promise<T> {
  const { authToken: _legacyToken, body, headers: inputHeaders, ...requestOptions } = options;
  const headers = new Headers(inputHeaders);

  headers.set("Accept", "application/json");

  let csrfToken = readBrowserCookie("csrftoken");
  const isMutating = requestOptions.method && ["POST", "PUT", "PATCH", "DELETE"].includes(requestOptions.method.toUpperCase());

  if (isMutating && !csrfToken && typeof window !== "undefined") {
    csrfToken = await ensureCsrfToken();
  }

  if (csrfToken && !headers.has("X-CSRFToken")) {
    headers.set("X-CSRFToken", csrfToken);
  }

  const requestBody = isJsonBody(body) ? JSON.stringify(body) : (body as BodyInit);
  if (isJsonBody(body) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  if (typeof window !== "undefined") {
    const currency = localStorage.getItem("app_currency") || "VND";
    const language = localStorage.getItem("app_language") || "vi";
    if (!headers.has("X-Currency")) headers.set("X-Currency", currency);
    if (!headers.has("Accept-Language")) headers.set("Accept-Language", language);
  }

  const sendRequest = () => fetch(getBackendUrl(path), {
    cache: "no-store",
    credentials: "include",
    ...requestOptions,
    body: requestBody,
    headers,
  });
  let response = await sendRequest();
  if (response.status === 403 && isMutating && typeof window !== "undefined") {
    const failure = await response.clone().json().catch(() => null);
    if (failure?.code === "csrf_failed") {
      headers.set("X-CSRFToken", await ensureCsrfToken());
      response = await sendRequest();
    }
  }

  if (!response.ok) {
    const details = await parseErrorDetails(response);
    const message = response.status < 500 && details && typeof details === "object" && "detail" in details && typeof details.detail === "string"
      ? details.detail : "Không thể hoàn tất yêu cầu. Vui lòng thử lại.";
    throw new BackendApiError(
      message,
      response.status,
      details,
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}
