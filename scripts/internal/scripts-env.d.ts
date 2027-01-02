declare module 'sentry-miniapp-taro-host' {
  export const document: Document;
  export const MutationObserver: typeof globalThis.MutationObserver;
}

interface Window {
  rrwebReplay?: {
    Replayer: new (
      events: unknown[],
      options?: { root?: HTMLElement; speed?: number },
    ) => {
      play(timeOffset?: number): void;
      pause(timeOffset?: number): void;
      destroy(): void;
      setConfig(config: Record<string, unknown>): void;
      getCurrentTime(): number;
      on(event: string, listener: (...args: any[]) => void): void;
    };
  };
}
