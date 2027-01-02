import { captureException, withScope } from '@sentry/core';
import type { WrappedFunction } from '@sentry/core';
import type { OwnerToken } from './owner';

type SentryMarkedFunction = WrappedFunction & { __sentry__?: boolean };

/**
 * 包装函数以捕获异常
 */
export function wrap<T extends WrappedFunction = WrappedFunction>(
  fn: T,
  options: {
    mechanism?: {
      data?: Record<string, string | boolean>;
      handled?: boolean;
      type?: string;
    };
  } = {},
  owner?: OwnerToken,
  finish?: () => void,
): T {
  if (typeof fn !== 'function') {
    return fn;
  }

  let target: WrappedFunction = fn;
  const marked = fn as SentryMarkedFunction;
  try {
    // We don't wanna wrap it twice
    if (owner) {
      // 每次调度有独立 owner；不能沿用原函数上的首次绑定。
      if (marked.__sentry__ && typeof fn.__sentry_original__ === 'function') {
        target = fn.__sentry_original__;
      }
    } else {
      if (marked.__sentry__) return fn;
      if (fn.__sentry_wrapped__) return fn.__sentry_wrapped__ as T;
    }
  } catch (_e) {
    // Just accessing custom props in some environments
    // can cause a "Permission denied" exception.
    // Bail on wrapping and return the function as-is.
    if (!owner) return fn;
  }

  const sentryWrapped: WrappedFunction = function (this: unknown, ...args: unknown[]): unknown {
    try {
      return Function.prototype.apply.call(target, this, args);
    } catch (ex) {
      const capture = (): void => {
        // 用 withScope 临时 fork 一个 scope：事件处理器只作用于本次 captureException，用完即弃。
        // 绝不能用 getCurrentScope().addEventProcessor——那会把处理器永久挂在当前 scope 上，给之后
        // 每个 unrelated 事件都盖上本次的 mechanism/arguments（尤其把未处理错误误标成 handled:true，
        // 进而虚高 crash-free 率）。
        withScope((scope) => {
          scope.addEventProcessor((event) => ({
            ...event,
            extra: {
              ...event.extra,
              arguments: args,
            },
          }));

          // mechanism 交给 core 的 EventHint 处理：prepareEvent 会在 LinkedErrors 等 client
          // processors 前把 mechanism 标到原始异常上；否则带 Error.cause 时，scope processor
          // 阶段 values[0] 已经可能是 prepend 进来的 cause，落点会错。
          captureException(ex, options.mechanism ? { mechanism: options.mechanism } : undefined);
        });
      };
      try {
        if (owner) owner.run(capture);
        else capture();
      } catch (_captureError) {
        /* SDK 捕获失败不能替换原业务异常。 */
      }
      throw ex;
    } finally {
      finish?.();
    }
  };

  // Accessing some objects may throw
  try {
    const srcProps = target as unknown as Record<string, unknown>;
    const dstProps = sentryWrapped as unknown as Record<string, unknown>;
    for (const property in target) {
      if (Object.prototype.hasOwnProperty.call(target, property)) {
        dstProps[property] = srcProps[property];
      }
    }
  } catch (_oO) {
    // no-empty
  }

  try {
    if (owner) sentryWrapped.prototype = target.prototype;
    else {
      target.prototype = target.prototype || {};
      sentryWrapped.prototype = target.prototype;
      Object.defineProperty(target, '__sentry_wrapped__', {
        enumerable: false,
        value: sentryWrapped,
      });
    }
  } catch (_error) {
    /* 冻结的业务函数仍可透明调用，不要求写原函数。 */
  }

  // Signal that this function has been wrapped/filled already
  Object.defineProperties(sentryWrapped, {
    __sentry__: {
      enumerable: false,
      value: true,
    },
    __sentry_original__: {
      enumerable: false,
      value: target,
    },
  });

  // Restore original function name
  try {
    const descriptor = Object.getOwnPropertyDescriptor(sentryWrapped, 'name') as PropertyDescriptor;
    if (descriptor.configurable) {
      Object.defineProperty(sentryWrapped, 'name', {
        get(): string {
          return target.name;
        },
      });
    }
  } catch (_oO) {
    // no-empty
  }

  return sentryWrapped as T;
}

const ERROR_TYPE_PREFIX =
  /^(?:Uncaught\s+)?(Error|Exception|[A-Za-z_$][\w.$]*(?:Error|Exception)):\s*/i;

function normalizeErrorMessage(message: string): string {
  return message.trim().replace(ERROR_TYPE_PREFIX, '').replace(/\s+/g, ' ');
}

function getPlatformErrorMessage(stack: string): string {
  const lines = stack
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const markerIndex = lines.indexOf('MiniProgramError');
  const markerMessage = markerIndex >= 0 ? lines[markerIndex + 1] : undefined;
  if (
    markerMessage &&
    !markerMessage.startsWith('at ') &&
    !/^\s*[^@]*@.+:\d+(?::\d+)?\s*$/.test(markerMessage)
  ) {
    return normalizeErrorMessage(markerMessage);
  }

  const typedMessage = lines.find(
    (line) => ERROR_TYPE_PREFIX.test(line) && normalizeErrorMessage(line).length > 0,
  );

  if (typedMessage) {
    return normalizeErrorMessage(typedMessage);
  }

  const message = lines.find(
    (line) =>
      line !== 'MiniProgramError' &&
      !line.startsWith('at ') &&
      !/^\s*[^@]*@.+:\d+(?::\d+)?\s*$/.test(line),
  );
  return message ? normalizeErrorMessage(message) : '';
}

function getPlatformErrorType(stack: string): string | undefined {
  for (const line of stack.split('\n')) {
    const match = ERROR_TYPE_PREFIX.exec(line.trim());
    if (match?.[1]) {
      return match[1];
    }
  }

  return undefined;
}

function getObjectErrorType(error: { name?: unknown; constructor?: unknown }): string | undefined {
  try {
    const name = error.name;
    if (typeof name === 'string' && name) {
      return name;
    }
  } catch (_error) {
    // 某些宿主对象不允许读取 name，继续尝试构造器名称。
  }

  try {
    const constructor = error.constructor;
    const constructorName = typeof constructor === 'function' ? constructor.name : undefined;
    // 与 core 的 error.name || error.constructor.name 语义对齐，但不把普通 Object
    // 等构造器误当成异常类型。
    return constructorName && ERROR_TYPE_PREFIX.test(`${constructorName}: `)
      ? constructorName
      : undefined;
  } catch (_error) {
    return undefined;
  }
}

export interface ErrorDetails {
  message: string;
  stack: string;
  type?: string;
}

function readErrorString(error: object, key: 'message' | 'stack'): string {
  try {
    const value = (error as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : '';
  } catch (_error) {
    return '';
  }
}

export function getErrorDetails(value: unknown): ErrorDetails | undefined {
  try {
    if (typeof value === 'string') {
      const type = getPlatformErrorType(value);
      return type
        ? { message: getPlatformErrorMessage(value), stack: value, type }
        : { message: getPlatformErrorMessage(value), stack: value };
    }
    if (!value || typeof value !== 'object') {
      return undefined;
    }

    const error = value as { message?: unknown; name?: unknown; stack?: unknown };
    const rawMessage = readErrorString(error, 'message');
    const rawStack = readErrorString(error, 'stack');
    // 微信小游戏 Android 真机可能传入 { message: "MiniProgramError\n...\nat ...", stack: "" }。
    // stack 为空时，message 本身就是完整宿主堆栈，必须沿字符串路径解析。
    const embeddedStack = rawMessage.includes('\n') ? rawMessage : '';
    const stack = rawStack.trim() ? rawStack : embeddedStack;
    const platformMessage = embeddedStack ? getPlatformErrorMessage(embeddedStack) : '';
    const message =
      platformMessage ||
      (rawMessage ? normalizeErrorMessage(rawMessage) : getPlatformErrorMessage(stack));
    const type = getPlatformErrorType(stack) || getObjectErrorType(error);
    if (!message && !stack && !type) return undefined;
    return type ? { message, stack, type } : { message, stack };
  } catch (_error) {
    return undefined;
  }
}

/**
 * 安全地提取函数名称
 */
export function getFunctionName(fn: unknown): string {
  try {
    const name = (fn as { name?: unknown } | null | undefined)?.name;
    return typeof name === 'string' && name ? name : '<anonymous>';
  } catch (_e) {
    return '<anonymous>';
  }
}

/**
 * 用新值填充对象属性，保留原始值的引用
 */
export interface FillResult {
  replaced: boolean;
  restore: () => void;
}

function replacePropertyValue(
  source: Record<string, unknown>,
  name: string,
  value: unknown,
  enumerable: boolean,
): boolean {
  try {
    source[name] = value;
    if (source[name] === value) return true;
  } catch (_e) {
    // 部分小程序真机把原生 API 暴露为 accessor，直接赋值可能抛错或被 setter 忽略。
  }

  try {
    Object.defineProperty(source, name, {
      configurable: true,
      enumerable,
      value,
      writable: true,
    });
    return source[name] === value;
  } catch (_e) {
    // 不可配置的宿主属性无法安全替换。
    return false;
  }
}

export function fill(
  source: Record<string, unknown>,
  name: string,
  replacementFactory: (original: Function) => unknown,
): FillResult | undefined {
  try {
    if (!(name in source)) return undefined;
  } catch (_e) {
    // 宿主 Proxy 可能拒绝 has 检查；无法确认属性存在时不尝试修改。
    return undefined;
  }

  let hadOwnProperty = false;
  let descriptorInspected = false;
  let originalDescriptor: PropertyDescriptor | undefined;
  try {
    hadOwnProperty = Object.prototype.hasOwnProperty.call(source, name);
    originalDescriptor = hadOwnProperty ? Object.getOwnPropertyDescriptor(source, name) : undefined;
    descriptorInspected = true;
  } catch (_e) {
    // 宿主代理可能不允许读取 descriptor；仍可继续尝试普通赋值。
  }
  let original: unknown;
  try {
    original = source[name];
  } catch (_e) {
    // 无法安全读取原值时不能建立可恢复的包装。
    return undefined;
  }
  if (typeof original !== 'function') return undefined;
  const wrapped = replacementFactory(original);
  // factory 可拒绝无法透明包装的宿主。不要修改函数 prototype：Proxy 会把写入
  // 转发到原函数，清理时恢复 source 属性也无法撤销这种业务对象变更。
  if (wrapped === undefined || wrapped === original) return undefined;

  const enumerable = originalDescriptor?.enumerable ?? true;
  const replaced = replacePropertyValue(source, name, wrapped, enumerable);

  return {
    replaced,
    restore: () => {
      if (!replaced) return;

      // 身份读取失败时无法证明当前属性仍由我们拥有。此时宁可保留透明 wrapper，
      // 也不能进入恢复 fallback 覆盖宿主或第三方后来安装的实现。
      try {
        if (source[name] !== wrapped) return;
      } catch (_e) {
        return;
      }

      try {
        if (!descriptorInspected) {
          replacePropertyValue(source, name, original, enumerable);
        } else if (hadOwnProperty && originalDescriptor) {
          Object.defineProperty(source, name, originalDescriptor);

          // accessor 可能把值保存在宿主内部；恢复 descriptor 后再尽力恢复原始值。
          if (source[name] !== original && originalDescriptor.set) {
            source[name] = original;
          }
        } else {
          delete source[name];

          // 若赋值命中了继承的 setter，删除自有属性后还需恢复其内部值。
          if (source[name] !== original) {
            source[name] = original;
          }
        }
      } catch (_e) {
        // 宿主拒绝精确恢复 descriptor 时，至少尽力恢复原始函数。
        replacePropertyValue(source, name, original, enumerable);
      }
    },
  };
}

export function createFunctionWrapper(
  original: Function,
  invoke: (original: Function, receiver: unknown, args: unknown[]) => unknown,
): Function | undefined {
  if (typeof Proxy === 'function') {
    try {
      const reflectGet = typeof Reflect !== 'undefined' ? Reflect.get : undefined;
      if (typeof reflectGet === 'function') {
        if (
          !Object.getOwnPropertyDescriptor(original, '__sentry_original__') &&
          !Object.isExtensible(original)
        ) {
          return undefined;
        }
        return new Proxy(original, {
          apply: invoke,
          getOwnPropertyDescriptor(target, key) {
            const descriptor = Object.getOwnPropertyDescriptor(target, key);
            if (key === '__sentry_original__' && !descriptor && Object.isExtensible(target)) {
              // Core 通过自有属性识别包装；不写入宿主，也不增加其枚举键。
              return { value: target, configurable: true, enumerable: false, writable: false };
            }
            return descriptor;
          },
          get(target, key, receiver) {
            if (key === '__sentry_original__') {
              // Core FunctionToString 用这个公开标记识别原函数。虚拟读取避免写入
              // 宿主函数；已有不可配置属性仍须遵守 Proxy 的 get 不变量。
              const descriptor = Object.getOwnPropertyDescriptor(target, key);
              if (
                !descriptor ||
                descriptor.configurable ||
                ('value' in descriptor ? descriptor.writable : descriptor.get)
              ) {
                return target;
              }
            }
            return reflectGet(target, key, receiver);
          },
        });
      }
    } catch (_error) {
      // 无法建立透明代理时只跳过这个观测点。
      return undefined;
    }
  }

  // 缺透明代理能力时保留普通函数的调用包装。带扩展成员的宿主函数须原样保留，
  // 复制属性快照无法保留动态更新、setter 和退订后的业务写入。
  try {
    const standardKeys = ['name', 'length', 'prototype', 'arguments', 'caller'];
    if (
      Object.getPrototypeOf(original) !== Function.prototype ||
      Object.getOwnPropertyNames(original).some((key) => !standardKeys.includes(key)) ||
      Object.getOwnPropertySymbols(original).length > 0
    ) {
      return undefined;
    }
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      return invoke(original, this, args);
    };
    Object.defineProperties(wrapper, {
      __sentry_original__: { value: original },
      name: { value: original.name, configurable: true },
      length: { value: original.length, configurable: true },
    });
    return wrapper;
  } catch (_error) {
    return undefined;
  }
}
