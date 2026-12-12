// Logs carry only the status and a code: any integer, or one of these strings.
const KNOWN_CODES = new Set(['UNKNOWN_WEBHOOK', 'UNKNOWN_MESSAGE', 'THREAD_LOCKED']);

export function safeCode(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && KNOWN_CODES.has(value)) return value;
}

/** A 4xx that a retry will not fix. 408 and 429 are transient. */
export function isPermanentClientError(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function errMessage(error: unknown): string {
  const e = error as { status?: unknown; code?: unknown } | null;
  const status = e?.status;
  const code = safeCode(e?.code);
  return typeof status === 'number' && Number.isInteger(status)
    ? 'HTTP ' + status + (code === undefined ? '' : ' (' + code + ')')
    : 'internal error';
}

// 10008 is Unknown Message.
export function isUnknownMessage(error: unknown): boolean {
  const value = error as { status?: number; code?: number | string } | null;
  return value?.status === 404 && (value.code === 10008 || value.code === '10008' || value.code === 'UNKNOWN_MESSAGE');
}

export class WebhookError extends Error {
  constructor(
    readonly status: number,
    readonly code?: number | string,
  ) {
    super('webhook execute failed');
  }

  // 10015 is Unknown Webhook.
  get isUnknownWebhook(): boolean {
    return this.status === 404 && (this.code === 10015 || this.code === 'UNKNOWN_WEBHOOK');
  }

  get isUnknownMessage(): boolean {
    return isUnknownMessage(this);
  }
}
