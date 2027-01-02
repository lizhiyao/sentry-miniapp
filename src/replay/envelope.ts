import type { DsnComponents } from '@sentry/core';
import type { eventWithTime } from '@rrweb/types';
import {
  createEnvelope,
  createEventEnvelopeHeaders,
  getSdkMetadataForEnvelopeHeader,
  utf8ByteLength,
} from '../index';
import type { MiniappClient, ReplayEvent } from '../index';

/** 构造单个回放分段的 Sentry envelope，复用主 SDK 的元数据与编码工具。 */
export function buildReplaySegmentEnvelope(
  client: MiniappClient,
  dsn: DsnComponents,
  replayId: string,
  segmentId: number,
  mode: 'session' | 'buffer',
  startTimestampMs: number,
  href: string | undefined,
  errorIds: string[],
  events: eventWithTime[],
) {
  const recording = JSON.stringify({ segment_id: segmentId }) + '\n' + JSON.stringify(events);
  const options = client.getOptions();
  const sdk = client.getSdkMetadata()?.sdk;
  const replayEvent: ReplayEvent = {
    type: 'replay_event',
    event_id: replayId,
    replay_id: replayId,
    segment_id: segmentId,
    replay_type: mode,
    replay_start_timestamp: startTimestampMs / 1000,
    timestamp: Date.now() / 1000,
    urls: href ? [href] : [],
    error_ids: errorIds,
    trace_ids: [],
    segment_names: [],
    platform: 'javascript',
    ...(sdk ? { sdk } : {}),
    tags: {
      'miniapp.replay.coverage': 'marked-nodes',
      'miniapp.replay.source': 'selector-query',
    },
    ...(options.release ? { release: options.release } : {}),
    ...(options.environment ? { environment: options.environment } : {}),
  };
  return createEnvelope(
    createEventEnvelopeHeaders(
      replayEvent,
      getSdkMetadataForEnvelopeHeader(replayEvent),
      options.tunnel,
      dsn,
    ),
    [
      [{ type: 'replay_event' }, replayEvent],
      [{ type: 'replay_recording', length: utf8ByteLength(recording) }, recording],
    ],
  );
}
