import { REPLAY_STYLES } from './frame';

export interface ReplaySelectorQuery {
  in(page: object): ReplaySelectorQuery;
  selectViewport(): { fields(fields: object): ReplaySelectorQuery };
  selectAll(selector: string): { fields(fields: object): ReplaySelectorQuery };
  exec(callback: (results: unknown) => void): unknown;
}

export interface ReplayHost {
  createSelectorQuery(): ReplaySelectorQuery;
}

export interface ReplayPage {
  route?: string;
  renderer?: string;
}

export interface ReplayQueryTarget {
  cancel: (() => void) | undefined;
  reason: string | undefined;
}

/** 查询当前微信 WebView 页面的视口与标记节点，自带 2 秒超时与取消释放。 */
export function queryWechatPage(
  host: ReplayHost,
  page: ReplayPage,
  selector: string,
  target: ReplayQueryTarget,
): Promise<unknown> {
  return new Promise<unknown>((resolve) => {
    let owner: ReplayQueryTarget | undefined = target;
    let complete: ((value: unknown) => void) | undefined = resolve;
    const finish = (value: unknown): void => {
      if (!complete) return;
      clearTimeout(timeout);
      if (owner) owner.cancel = undefined;
      owner = undefined;
      const done = complete;
      complete = undefined;
      done(value);
    };
    const timeout = setTimeout(() => {
      if (owner) owner.reason = 'query_timeout';
      finish(undefined);
    }, 2000);
    owner.cancel = () => finish(undefined);
    try {
      const query = host.createSelectorQuery().in(page);
      query.selectViewport().fields({ size: true, scrollOffset: true });
      query.selectAll(selector).fields({
        dataset: true,
        mark: true,
        rect: true,
        size: true,
        computedStyle: [...REPLAY_STYLES],
      });
      query.exec(finish);
    } catch (_error) {
      if (owner) owner.reason = 'query_failed';
      finish(undefined);
    }
  });
}
