import { requestResponse } from './request';
/**
 * Error thrown by the API client. It is a real Error subclass so that
 * `err instanceof Error` at call sites sees the server's message instead of
 * falling back to a generic hint.
 */
export class ApiError extends Error {
  status: number;
  detail?: any;

  constructor(status: number, message: string, detail?: any) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

export async function readApiErrorResponse(response: Response): Promise<ApiError> {
  // Response bodies are one-shot streams. Read exactly once, then decide
  // whether the payload is JSON or plain text. Calling json() and then text()
  // on the same response masks the real backend error with "body stream
  // already read".
  const rawBody = await response.text();
  let errorData: any = {};

  if (rawBody) {
    try {
      errorData = JSON.parse(rawBody);
    } catch {
      errorData = { detail: rawBody };
    }
  }

  const detail = errorData?.detail;
  const nestedMessage =
    detail &&
    typeof detail === 'object' &&
    !Array.isArray(detail) &&
    detail.error &&
    typeof detail.error.message === 'string'
      ? detail.error.message
      : detail &&
          typeof detail === 'object' &&
          !Array.isArray(detail) &&
          typeof detail.message === 'string'
        ? detail.message
        : undefined;

  const errorMsg =
    (typeof detail === 'string' && detail) ||
    nestedMessage ||
    (typeof errorData?.message === 'string' && errorData.message) ||
    (typeof errorData?.error?.message === 'string' && errorData.error.message) ||
    `请求失败 (${response.status})`;

  return new ApiError(response.status, errorMsg, errorData);
}

function isAuthLoginRequest(url: string): boolean {
  return /\/api\/auth\/login(?:[?#]|$)/.test(url);
}

class ApiClient {
  private onUnauthorizedCallback?: () => void;

  public setOnUnauthorized(cb: () => void) {
    this.onUnauthorizedCallback = cb;
  }

  private async request<T>(url: string, options: RequestInit = {}): Promise<T> {
    const defaultHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    const config: RequestInit = {
      ...options,
      credentials: 'include',
      headers: {
        ...defaultHeaders,
        ...(options.headers as Record<string, string> || {}),
      },
    };

    try {
      const response = await requestResponse(url, config);

      if (response.status === 401) {
        if (isAuthLoginRequest(url)) {
          // A failed login carries the server's own reason (wrong password,
          // temporarily locked, ...). Do not rewrite it as "session expired".
          throw await readApiErrorResponse(response);
        }
        if (this.onUnauthorizedCallback && !window.location.pathname.startsWith('/login')) {
          this.onUnauthorizedCallback();
        }
        throw new ApiError(401, '未登录或登录已过期，请重新登录');
      }

      if (!response.ok) {
        throw await readApiErrorResponse(response);
      }

      // Handle 204 No Content
      if (response.status === 204) {
        return {} as T;
      }

      return await response.json();
    } catch (err: any) {
      if (err instanceof ApiError || err?.status) {
        throw err;
      }
      throw new ApiError(0, err?.message || '网络连接异常，请检查 NAS 服务端状态');
    }
  }

  public get<T>(url: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>(url, { method: 'GET', signal });
  }

  public post<T>(url: string, body?: any): Promise<T> {
    return this.request<T>(url, {
      method: 'POST',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  public put<T>(url: string, body?: any): Promise<T> {
    return this.request<T>(url, {
      method: 'PUT',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  public delete<T>(url: string): Promise<T> {
    return this.request<T>(url, { method: 'DELETE' });
  }
}

export const api = new ApiClient();
