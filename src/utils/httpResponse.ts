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
      throw new Error(
        fallbackError || `Server returned an empty error response (HTTP ${res.status}).`
      );
    }
    return {} as T;
  }

  if (looksLikeHtml || (contentType && !contentType.includes('application/json') && !contentType.includes('+json'))) {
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
        throw new Error(
          `The server timed out or was temporarily unavailable (HTTP ${res.status}). Please try again.`
        );
      }
      if (res.status === 413) {
        throw new Error(
          'The uploaded audio file exceeds the server payload limit. Please try a smaller file.'
        );
      }
      throw new Error(
        fallbackError ||
          `Server returned an unexpected ${looksLikeHtml ? 'HTML' : 'non-JSON'} response (HTTP ${res.status}). Check your connection and try again.`
      );
    }
    if (!res.ok) {
      throw new Error(
        (typeof parsed.error === 'string' && parsed.error) ||
          fallbackError ||
          `Request failed (HTTP ${res.status}).`
      );
    }
    return parsed as T;
  }

  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    throw new Error(
      fallbackError ||
        `Invalid server response format (HTTP ${res.status}). Please try again.`
    );
  }

  if (!res.ok) {
    const errObj = data as { error?: unknown; message?: unknown } | null;
    const msg =
      (typeof errObj?.error === 'string' && errObj.error) ||
      (typeof errObj?.message === 'string' && errObj.message) ||
      fallbackError ||
      `Request failed (HTTP ${res.status}).`;
    throw new Error(msg);
  }

  return data as T;
}
