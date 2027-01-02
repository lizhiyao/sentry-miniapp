export const requiredExports = [
  'Integrations',
  'SDK_VERSION',
  'Transports',
  'addBreadcrumb',
  'captureException',
  'captureMessage',
  'init',
  'logger',
  'miniappStackParser',
  'setUser',
  'startSpan',
];

export const platformContracts = [
  { globalName: 'wx', platform: 'wechat', requestMethod: 'request', statusKey: 'statusCode' },
  { globalName: 'my', platform: 'alipay', requestMethod: 'httpRequest', statusKey: 'status' },
  { globalName: 'tt', platform: 'bytedance', requestMethod: 'request', statusKey: 'statusCode' },
  { globalName: 'dd', platform: 'dingtalk', requestMethod: 'httpRequest', statusKey: 'statusCode' },
  { globalName: 'qq', platform: 'qq', requestMethod: 'request', statusKey: 'statusCode' },
  { globalName: 'swan', platform: 'swan', requestMethod: 'request', statusKey: 'statusCode' },
  { globalName: 'ks', platform: 'kuaishou', requestMethod: 'request', statusKey: 'statusCode' },
  {
    globalName: 'kwaigame',
    platform: 'kuaishou',
    requestMethod: 'request',
    statusKey: 'statusCode',
  },
];

export const hostRuntimeModes = [
  'native-builtins',
  'native-query-only',
  'native-query-readonly',
  'core-query-readonly',
  'writable-query-nonconfigurable',
  'missing-url',
  'partial-url',
  'partial-url-search-params',
  'invalid-query-encoding',
  'frozen-request',
  'unreadable-browser',
  'missing-reflect',
  'partial-reflect',
  'missing-builtins',
  'partial-encoder',
];
