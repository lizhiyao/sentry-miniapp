import { getIsolationScope, type Scope, type Session } from '@sentry/core';

const ownedSessionKey = Symbol('miniapp.ownedSession');
type CapturedSession = { session: Session | undefined };
type SessionStrategy = 'capture' | 'current';
type OwnershipMetadata = {
  miniappSession?: { owner?: { [ownedSessionKey]: CapturedSession } | undefined };
};

/** Core 的两层 metadata merge 不复制 Symbol 键，holder 放在 merge 深度之外。 */
export function setOwnedScopeSession(
  scope: Scope,
  session: Session | undefined,
  strategy: SessionStrategy,
): void {
  scope.setSession(session);
  scope.setSDKProcessingMetadata({
    miniappSession: {
      owner: strategy === 'capture' ? { [ownedSessionKey]: { session } } : undefined,
    },
  });
}

/** SDK 操作明确捕获的空会话不能回落；普通业务 Scope 仍沿用 Core 的查找次序。 */
export function resolveScopeSession(
  current: Scope,
  isolation: Scope = getIsolationScope(),
): Session | undefined {
  const metadata = current.getScopeData().sdkProcessingMetadata as OwnershipMetadata;
  const captured = metadata.miniappSession?.owner?.[ownedSessionKey];
  return captured ? captured.session : (current.getSession() ?? isolation.getSession());
}
