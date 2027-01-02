import {
  Integrations,
  Transports,
  captureException,
  init,
  logger,
  miniappStackParser,
  type MiniappOptions,
  type MiniappPlatform,
  type PerformanceIntegrationOptions,
} from 'sentry-miniapp';
import {
  getWechatPageReplay,
  wechatPageReplayIntegration,
  type WechatPageReplayOptions,
} from 'sentry-miniapp/replay';

declare const options: MiniappOptions;
const replayOptions: WechatPageReplayOptions = { intervalMs: 500 };
init({ integrations: [wechatPageReplayIntegration(replayOptions)] });
getWechatPageReplay()?.capture();
const miniappPlatform: MiniappPlatform = 'wechat';
const performanceOptions: PerformanceIntegrationOptions = {};

init(options);
init({ miniappPlatform });
captureException(new Error('consumer type probe'));
logger.info('consumer type probe');
Integrations.performanceIntegration(performanceOptions);
const frameFilename: string = Integrations.normalizeMiniappFrameFilename(
  'WAService/pages/index.js',
);
void frameFilename;
void Transports.createMiniappTransport;
void miniappStackParser;
