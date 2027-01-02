/**
 * 小程序平台 SDK 接口
 */
export interface SDK {
  request: Function;
  httpRequest?: Function; // 针对钉钉小程序
  getSystemInfoSync?: Function; // 已弃用，保留兼容性
  canIUse?: Function; // 检查API是否可用
  getDeviceInfo?: Function; // 新 API
  getWindowInfo?: Function; // 新 API
  getAppBaseInfo?: Function; // 新 API
  onError?: Function;
  onUnhandledRejection?: Function;
  onPageNotFound?: Function;
  onMemoryWarning?: Function;
  // App / 小游戏全局生命周期（小游戏没有 App()，用全局 onShow/onHide）
  onAppShow?: Function;
  onAppHide?: Function;
  offAppShow?: Function;
  offAppHide?: Function;
  onShow?: Function;
  onHide?: Function;
  offShow?: Function;
  offHide?: Function;
  getLaunchOptionsSync?: Function;
  getEnvInfoSync?: Function;
  getAccountInfoSync?: Function;
  getUpdateManager?: Function;
  showModal?: Function;
  // Performance API
  getPerformance?: Function; // 获取性能管理器
  // Storage API
  setStorageSync?: Function;
  getStorageSync?: Function;
  getStorageInfoSync?: Function;
  removeStorageSync?: Function;
  // Network Status API
  getNetworkType?: Function;
  onNetworkStatusChange?: Function;
  offNetworkStatusChange?: Function;
  // Off handlers for cleanup
  offError?: Function;
  offUnhandledRejection?: Function;
  offPageNotFound?: Function;
  offMemoryWarning?: Function;
}

/**
 * 小程序平台类型
 */
export type AppName =
  'wechat' | 'alipay' | 'bytedance' | 'dingtalk' | 'qq' | 'swan' | 'kuaishou' | 'unknown';

/** 可显式配置的小程序宿主平台。`unknown` 仅供自动检测结果使用。 */
export type MiniappPlatform = Exclude<AppName, 'unknown'>;

export type DetectedPlatform = { sdk: SDK; name: AppName };

export type MiniappStorageApiName = 'getStorageSync' | 'setStorageSync' | 'removeStorageSync';

/**
 * 系统信息接口
 */
export interface SystemInfo {
  brand: string;
  model: string;
  pixelRatio: number;
  screenWidth: number;
  screenHeight: number;
  windowWidth: number;
  windowHeight: number;
  statusBarHeight: number;
  language: string;
  version: string;
  system: string;
  platform: string;
  fontSizeSetting: number;
  SDKVersion: string;
  benchmarkLevel?: number;
  albumAuthorized?: boolean;
  cameraAuthorized?: boolean;
  locationAuthorized?: boolean;
  microphoneAuthorized?: boolean;
  notificationAuthorized?: boolean;
  bluetoothEnabled?: boolean;
  locationEnabled?: boolean;
  wifiEnabled?: boolean;
  safeArea?: {
    left: number;
    right: number;
    top: number;
    bottom: number;
    width: number;
    height: number;
  };
}

/** 小程序账号信息（appId / 版本），一次会话内静态。 */
export interface MiniProgramAccountInfo {
  appId: string;
  version: string;
}
