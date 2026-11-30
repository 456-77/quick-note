/**
 * xsAI 依赖的两个较新 Web API 兜底：
 * - Promise.withResolvers（Chrome 119+，部分安卓 WebView 可能偏旧）
 * - TextDecoderStream（Chrome 105+）
 *
 * 只在缺失时安装，桌面 WebView2 不生效；放在 engine 之前 import 即可。
 */

type Resolvers<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const promiseCtor = Promise as unknown as { withResolvers?: <T>() => Resolvers<T> };
if (typeof promiseCtor.withResolvers !== "function") {
  promiseCtor.withResolvers = function withResolvers<T>(): Resolvers<T> {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

if (
  typeof globalThis.TextDecoderStream === "undefined" &&
  typeof globalThis.TransformStream !== "undefined"
) {
  class TextDecoderStreamPolyfill extends TransformStream<Uint8Array, string> {
    constructor(label?: string) {
      const decoder = new TextDecoder(label);
      super({
        transform(chunk, controller) {
          const text = decoder.decode(chunk, { stream: true });
          if (text) controller.enqueue(text);
        },
        flush(controller) {
          const text = decoder.decode();
          if (text) controller.enqueue(text);
        },
      });
    }
  }
  (globalThis as unknown as { TextDecoderStream: typeof TextDecoderStreamPolyfill }).TextDecoderStream =
    TextDecoderStreamPolyfill;
}
