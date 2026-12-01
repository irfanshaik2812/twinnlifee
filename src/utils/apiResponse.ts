export class ApiRequestError extends Error {
  readonly status: number;
  readonly stage?: string;
  readonly errorCategory?: string;
  readonly retryable?: boolean;

  constructor(
    message: string,
    opts: { status: number; stage?: string; errorCategory?: string; retryable?: boolean },
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = opts.status;
    this.stage = opts.stage;
    this.errorCategory = opts.errorCategory;
    this.retryable = opts.retryable;
  }
}

export function resolveApiUrl(url: string, baseOverride?: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const rawBase =
    baseOverride !== undefined
      ? baseOverride
      : (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_API_BASE_URL || '';
  const cleanBase = rawBase.trim().replace(/\/+$/, '');
  if (!cleanBase) return url;
  const normalizedPath = url.startsWith('/') ? url : `/${url}`;
  return `${cleanBase}${normalizedPath}`;
}

export function summarizeNonJsonBody(
  rawText: string,
  url: string,
  status: number,
  contentType: string,
): string {
  const trimmed = rawText.trim();
  const looksLikeHtml =
    /^<!doctype\s+html/i.test(trimmed) ||
    /^<html[\s>]/i.test(trimmed) ||
    contentType.includes('text/html');

  if (looksLikeHtml) {
    const titleMatch = trimmed.match(/<title[^>]*>([^<]+)<\/title>/i);
    const titleHint = titleMatch?.[1]?.trim();
    const preview = trimmed.replace(/\s+/g, ' ').slice(0, 140);
    return (
      `Server returned an HTML page instead of JSON from ${url} (HTTP ${status}, Content-Type: ${contentType || 'unknown'}). ` +
      (titleHint ? `Page title: "${titleHint}". ` : '') +
      `Verify the Express backend is running and /api/* requests are not falling back to index.html (${preview}).`
    );
  }

  const preview = trimmed.replace(/\s+/g, ' ').slice(0, 180) || '(empty response body)';
  return `Server returned non-JSON response from ${url} (HTTP ${status}, Content-Type: ${contentType || 'unknown'}): ${preview}`;
}

export async function parseJsonApiResponse<T>(res: Response, requestUrl: string): Promise<T> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const rawText = await res.text();
  const isJsonContentType =
    contentType.includes('application/json') || contentType.includes('+json');
  const trimmed = rawText.trim();
  const looksLikeHtml =
    /^<!doctype/i.test(trimmed) || /^<html[\s>]/i.test(trimmed) || contentType.includes('text/html');

  let parsedJson: unknown = null;
  let jsonParseFailed = false;

  if (
    !looksLikeHtml &&
    trimmed.length > 0 &&
    (isJsonContentType || trimmed.startsWith('{') || trimmed.startsWith('['))
  ) {
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      jsonParseFailed = true;
    }
  }

  if (!res.ok) {
    let message = `Request failed (HTTP ${res.status})`;
    let stage: string | undefined;
    let errorCategory: string | undefined;
    let retryable: boolean | undefined;

    if (parsedJson && typeof parsedJson === 'object') {
      const errObj = parsedJson as {
        error?: string;
        message?: string;
        stage?: string;
        errorCategory?: string;
        retryable?: boolean;
      };
      if (errObj.error) message = errObj.error;
      else if (errObj.message) message = errObj.message;
      stage = errObj.stage;
      errorCategory = errObj.errorCategory;
      retryable = errObj.retryable;
    } else if (trimmed.length > 0) {
      message = summarizeNonJsonBody(rawText, requestUrl, res.status, contentType);
      errorCategory = looksLikeHtml ? 'html_error_response' : 'non_json_error_response';
    }

    throw new ApiRequestError(message, {
      status: res.status,
      stage,
      errorCategory,
      retryable,
    });
  }

  if (looksLikeHtml || (!isJsonContentType && parsedJson === null)) {
    throw new ApiRequestError(summarizeNonJsonBody(rawText, requestUrl, res.status, contentType), {
      status: res.status,
      errorCategory: looksLikeHtml ? 'unexpected_html_response' : 'non_json_response',
    });
  }

  if (jsonParseFailed || parsedJson === null) {
    throw new ApiRequestError(
      `Invalid JSON payload received from ${requestUrl} (HTTP ${res.status}, Content-Type: ${contentType || 'unknown'}).`,
      {
        status: res.status,
        errorCategory: 'invalid_json_response',
      },
    );
  }

  return parsedJson as T;
}
