export class HttpApiError extends Error {
  status: number;
  code?: string;
  retryAfterSeconds?: number;

  constructor(
    message: string,
    options: {
      status: number;
      code?: string;
      retryAfterSeconds?: number;
    }
  ) {
    super(message);
    this.name = 'HttpApiError';
    this.status = options.status;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

function parseRetryAfterHeader(res: Response): number | undefined {
  const headerVal = res.headers.get('retry-after');
  if (!headerVal) return undefined;
  const numeric = Number(headerVal.trim());
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.ceil(numeric);
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    if (diffSec > 0) return diffSec;
  }
  return undefined;
}

function extractErrorMeta(
  res: Response,
  obj: Record<string, unknown> | null
): { code?: string; retryAfterSeconds?: number } {
  const code =
    obj && typeof obj.code === 'string' && obj.code.trim()
      ? obj.code.trim()
      : res.status === 429
        ? 'RESOURCE_EXHAUSTED'
        : undefined;

  let retryAfterSeconds: number | undefined;
  if (obj && typeof obj.retryAfterSeconds === 'number' && Number.isFinite(obj.retryAfterSeconds) && obj.retryAfterSeconds > 0) {
    retryAfterSeconds = Math.ceil(obj.retryAfterSeconds);
  } else {
    retryAfterSeconds = parseRetryAfterHeader(res);
  }

  return { code, retryAfterSeconds };
}

export async function parseJsonResponse<T = Record<string, unknown>>(
  res: Response,
  fallbackError?: string
): Promise<T> {
  const rawText = await res.text();
  const trimmed = rawText.trim();
  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  const looksLikeHtml =
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<');

  if (!trimmed) {
    if (!res.ok) {
      throw new HttpApiError(
        fallbackError || `Server returned an empty error response (HTTP ${res.status}).`,
        {
          status: res.status,
          code: res.status === 429 ? 'RESOURCE_EXHAUSTED' : undefined,
          retryAfterSeconds: parseRetryAfterHeader(res),
        }
      );
    }
    return {} as T;
  }

  if (
    looksLikeHtml ||
    (contentType &&
      !contentType.includes('application/json') &&
      !contentType.includes('+json'))
  ) {
    let parsed: Record<string, unknown> | null = null;
    if (!looksLikeHtml) {
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
    if (!parsed) {
      if (res.status === 504 || res.status === 502 || res.status === 503) {
        throw new HttpApiError(
          `The server timed out or was temporarily unavailable (HTTP ${res.status}). Please try again.`,
          { status: res.status }
        );
      }
      if (res.status === 413) {
        throw new HttpApiError(
          'The uploaded audio file exceeds the server payload limit. Please try a smaller file.',
          { status: res.status }
        );
      }
      throw new HttpApiError(
        fallbackError ||
          `Server returned an unexpected ${looksLikeHtml ? 'HTML' : 'non-JSON'} response (HTTP ${res.status}). Check your connection and try again.`,
        { status: res.status, retryAfterSeconds: parseRetryAfterHeader(res) }
      );
    }
    if (!res.ok) {
      const meta = extractErrorMeta(res, parsed);
      throw new HttpApiError(
        (typeof parsed.error === 'string' && parsed.error) ||
          fallbackError ||
          `Request failed (HTTP ${res.status}).`,
        { status: res.status, ...meta }
      );
    }
    return parsed as T;
  }

  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    throw new HttpApiError(
      fallbackError ||
        `Invalid server response format (HTTP ${res.status}). Please try again.`,
      { status: res.status }
    );
  }

  if (!res.ok) {
    const errObj =
      data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
    const msg =
      (typeof errObj?.error === 'string' && errObj.error) ||
      (typeof errObj?.message === 'string' && errObj.message) ||
      fallbackError ||
      `Request failed (HTTP ${res.status}).`;
    const meta = extractErrorMeta(res, errObj);
    throw new HttpApiError(msg, { status: res.status, ...meta });
  }

  return data as T;
}
