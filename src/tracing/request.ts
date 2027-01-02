import {
  parseStringToURLObject,
  getHttpSpanDetailsFromUrlObject,
  getActiveSpan,
  hasSpansEnabled,
  SEMANTIC_ATTRIBUTE_EXCLUSIVE_TIME,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  SPAN_STATUS_OK,
  SPAN_STATUS_ERROR,
  getTraceData,
  setHttpStatus,
  spanIsIgnored,
  startInactiveSpan,
} from '@sentry/core';
import type { Client, Span } from '@sentry/core';
import type { collectUrlParts } from '../dataCollection';
import { automaticSpanAttributes } from '../spanDimensions';

const requestFields = ['url', 'method', 'data', 'header', 'headers', 'success', 'fail', 'complete'];

/** 保留业务扩展字段，补齐宿主会读取的非枚举／继承字段，避免重复触发 getter。 */
export function snapshotRequestOptions(
  options: Record<PropertyKey, unknown>,
  ensureActive: () => void,
): Record<PropertyKey, unknown> {
  const snapshot: Record<PropertyKey, unknown> = {};
  const keys =
    typeof Reflect !== 'undefined' && typeof Reflect.ownKeys === 'function'
      ? Reflect.ownKeys(options)
      : [...Object.getOwnPropertyNames(options), ...Object.getOwnPropertySymbols(options)];
  ensureActive();
  for (const key of new Set<PropertyKey>([...keys, ...requestFields])) {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    ensureActive();
    if (!descriptor?.enumerable && !(typeof key === 'string' && requestFields.includes(key)))
      continue;
    const present = descriptor !== undefined || key in options;
    ensureActive();
    if (!present) continue;
    const value = options[key];
    ensureActive();
    Object.defineProperty(snapshot, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return snapshot;
}

export type RequestSpanFinishOptions = {
  status: 'ok' | 'error';
  statusCode?: unknown;
  errorMessage?: string;
  durationMs: number;
  collectionEndReason?: string;
};

export type RequestSpan = {
  span: Span;
  standalone: boolean;
};

export function startRequestSpan(
  method: string,
  collected: ReturnType<typeof collectUrlParts>,
  enableStandaloneHttpSpans: boolean,
  client: Client | undefined,
): RequestSpan | null {
  try {
    if (!hasSpansEnabled()) return null;
    const parentSpan = getActiveSpan();
    if (!parentSpan && !enableStandaloneHttpSpans) return null;

    const { url, name } = collected;
    const serverAddress = extractHost(url);
    const spanName = `${method} ${name}`;
    const standalone = !parentSpan;
    const [, urlAttributes] = getHttpSpanDetailsFromUrlObject(
      parseStringToURLObject(url),
      'client',
      'auto.http.miniapp',
      { method },
      undefined,
      client,
    );
    const span = startInactiveSpan({
      name: spanName,
      op: 'http.client',
      parentSpan: parentSpan ?? null,
      attributes: automaticSpanAttributes(client, {
        ...urlAttributes,
        [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: 'auto.http.miniapp',
        // core 11 移除了数字 `kind`，OTEL SpanKind.CLIENT 改由 'sentry.kind' 属性表达。
        'sentry.kind': 'client',
        'http.request.method': method,
        'url.full': url,
        'server.address': serverAddress || undefined,
      }),
    });
    return { span, standalone };
  } catch (_e) {
    return null;
  }
}

export function injectTraceHeaders(
  options: Record<PropertyKey, unknown>,
  requestSpan: RequestSpan | null,
  propagateTraceparent: boolean,
): void {
  try {
    const header: Record<string, unknown> = {
      ...(isRecord(options['headers']) ? options['headers'] : {}),
      ...(isRecord(options['header']) ? options['header'] : {}),
    };
    // 调用方已有 trace 标识时整组传播由其管理，不能混入本地 span 的另一条 trace。
    if (hasHeader(header, 'sentry-trace') || hasHeader(header, 'traceparent')) return;

    let span = requestSpan?.span;
    // 忽略本地 HTTP 子 span 不应把已采样的父 trace 改为未采样；与 Core fetch / Browser XHR 一致。
    // 无父的 ignored segment 仍使用自身明确的未采样决策。
    if (span && spanIsIgnored(span) && getActiveSpan()) span = undefined;
    const traceData = getTraceData(
      span
        ? propagateTraceparent
          ? { span, propagateTraceparent: true }
          : { span }
        : propagateTraceparent
          ? { propagateTraceparent: true }
          : {},
    );
    const sentryTrace = traceData['sentry-trace'];
    if (!sentryTrace) return;

    header['sentry-trace'] = sentryTrace;

    if (traceData.baggage) {
      const baggageKey = findHeaderKey(header, 'baggage') || 'baggage';
      header[baggageKey] = mergeBaggageHeader(header[baggageKey], traceData.baggage);
    }

    if (propagateTraceparent && traceData.traceparent) {
      header['traceparent'] = traceData.traceparent;
    }

    // 支持微信用 header、支付宝用 headers
    options['header'] = header;
    options['headers'] = header;
  } catch (_e) {
    // 追踪头注入失败不影响请求
  }
}

export function finishRequestSpan(
  requestSpan: RequestSpan | null,
  options: RequestSpanFinishOptions,
): void {
  if (!requestSpan) return;

  try {
    const { span, standalone } = requestSpan;
    const statusCode = normalizeStatusCode(options.statusCode);
    if (statusCode !== undefined) {
      setHttpStatus(span, statusCode);
    } else {
      span.setStatus({
        code: options.status === 'error' ? SPAN_STATUS_ERROR : SPAN_STATUS_OK,
        message: options.status === 'error' ? options.errorMessage || 'error' : 'ok',
      });
    }
    if (options.collectionEndReason) {
      span.setAttribute('miniapp.collection_end_reason', options.collectionEndReason);
    }
    if (options.errorMessage) {
      span.setAttribute('error.message', options.errorMessage);
    }
    if (standalone) {
      span.setAttribute(SEMANTIC_ATTRIBUTE_EXCLUSIVE_TIME, Math.max(0, options.durationMs));
    }
    span.end();
  } catch (_e) {
    // ignore
  }
}

export function normalizeUrl(url: unknown): string {
  if (typeof url === 'string') {
    return url;
  }

  if (url === undefined || url === null) {
    return '';
  }

  return String(url);
}

/**
 * `@sentry/core` 的自请求识别依赖全局 `URL`。部分小游戏运行时没有完整实现该 API，且外层请求库
 * 可能通过浅拷贝丢失 transport 的对象身份标记，因此这里用同一组 DSN 约束做无 `URL` 回退。
 * 同时要求匹配 DSN 主机和 `sentry_key` 查询参数，不能仅按域名过滤业务请求。
 */
export function isSentryDsnRequestWithoutURL(url: string, client: Client | undefined): boolean {
  const dsnHost = client?.getDsn()?.host.toLowerCase();
  if (!dsnHost || !hasSentryKeyQueryParameter(url)) return false;

  const requestHost = extractHost(url).toLowerCase();
  return requestHost === dsnHost || requestHost.endsWith(`.${dsnHost}`);
}

function hasSentryKeyQueryParameter(url: string): boolean {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) return false;

  const fragmentStart = url.indexOf('#');
  if (fragmentStart !== -1 && fragmentStart < queryStart) return false;

  const search = url.slice(queryStart, fragmentStart === -1 ? undefined : fragmentStart);
  return /(^|[?&])sentry_key=/.test(search);
}

export function normalizeMethod(method: unknown): string {
  return typeof method === 'string' && method.trim() !== '' ? method.toUpperCase() : 'GET';
}

export function getResponseStatusCode(response: unknown, ensureActive: () => void): unknown {
  if (!response || typeof response !== 'object') {
    return undefined;
  }

  const record = response as { statusCode?: unknown; status?: unknown };
  const statusCode = record.statusCode;
  ensureActive();
  if (statusCode !== undefined && statusCode !== null) return statusCode;
  const status = record.status;
  ensureActive();
  return status;
}

export function isErrorStatusCode(statusCode: unknown): boolean {
  const normalizedStatusCode = normalizeStatusCode(statusCode);
  return normalizedStatusCode !== undefined && normalizedStatusCode >= 400;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasHeader(header: Record<string, unknown>, name: string): boolean {
  return findHeaderKey(header, name) !== undefined;
}

function findHeaderKey(header: Record<string, unknown>, name: string): string | undefined {
  const normalizedName = name.toLowerCase();
  return Object.keys(header).find((key) => key.toLowerCase() === normalizedName);
}

/** 只用于识别正文格式，不把请求/响应 headers 写入遥测。 */
function bodyContentType(headers: unknown): string | undefined {
  if (!isRecord(headers)) return undefined;
  const key = findHeaderKey(headers, 'content-type');
  const value: unknown = key === undefined ? undefined : headers[key];
  return typeof value === 'string' ? value : undefined;
}

export function readBodyContentType(
  options: Record<string, unknown>,
  ensureActive: () => void,
): string | undefined {
  for (const key of ['header', 'headers']) {
    const headers = options[key];
    ensureActive();
    const contentType = bodyContentType(headers);
    ensureActive();
    if (contentType !== undefined) return contentType;
  }
  return undefined;
}

function mergeBaggageHeader(existingBaggage: unknown, sentryBaggage: string): string {
  const existing =
    typeof existingBaggage === 'string'
      ? existingBaggage
      : Array.isArray(existingBaggage)
        ? existingBaggage.filter((item) => typeof item === 'string').join(',')
        : '';

  if (!existing) {
    return sentryBaggage;
  }

  const hasSentryBaggage = existing.split(',').some((item) => item.trim().startsWith('sentry-'));

  return hasSentryBaggage ? existing : `${existing},${sentryBaggage}`;
}

function normalizeStatusCode(statusCode: unknown): number | undefined {
  if (typeof statusCode === 'number' && Number.isFinite(statusCode)) {
    return statusCode;
  }

  if (typeof statusCode === 'string' && statusCode.trim() !== '') {
    const parsed = Number(statusCode);
    if (Number.isFinite(parsed)) return parsed;
  }

  return undefined;
}

function extractHost(url: string): string {
  try {
    const authorityMatch = url.match(/^https?:\/\/([^/?#\n]+)/i);
    if (!authorityMatch || !authorityMatch[1]) return '';

    const authority = authorityMatch[1].slice(authorityMatch[1].lastIndexOf('@') + 1);
    if (authority.startsWith('[')) {
      const closingBracket = authority.indexOf(']');
      return closingBracket === -1 ? '' : authority.slice(0, closingBracket + 1);
    }

    return authority.split(':', 1)[0] || '';
  } catch (_e) {
    return '';
  }
}
