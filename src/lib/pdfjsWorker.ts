/**
 * pdfjs worker 单例（预览与 agent 文档提取共用，0.39.47 抽到 lib）。
 *
 * pdfjs 对外部传入的 workerPort 只用不还：loadingTask.destroy() 销毁文档传输层，
 * 但 terminate 不到这个 Worker 本体。这里自持 **PDFWorker 包装层**并经
 * `getDocument({ worker })` 传入，而不是设 GlobalWorkerOptions.workerPort——
 * 后者创建的包装层会被任务 destroy 打上 _pendingDestroy，快速切换文件时下一次
 * getDocument 会撞上 "the worker is being destroyed"。自持实例任务碰不到。
 */
let pdfWorker: import("pdfjs-dist").PDFWorker | null = null;
let pdfWorkerRaw: Worker | null = null;

export async function acquirePdfWorker(pdfjs: typeof import("pdfjs-dist")) {
  if (pdfWorker) return pdfWorker;
  const PdfWorkerImpl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?worker&inline")).default;
  // pdfjs 的 d.ts 由 JSDoc 生成，把 constructor 的 port 误标成 null|undefined，
  // 运行时签名是 port?: Worker——这里按真实签名重述一遍
  type PdfWorkerCtor = new (params: {
    name?: string;
    port?: Worker;
    verbosity?: number;
  }) => import("pdfjs-dist").PDFWorker;
  const PDFWorkerC = pdfjs.PDFWorker as unknown as PdfWorkerCtor;
  pdfWorkerRaw = new PdfWorkerImpl();
  pdfWorker = new PDFWorkerC({ port: pdfWorkerRaw });
  return pdfWorker;
}

/** 预览整体关闭时 terminate worker：只有线程真死掉，其堆内的字体/图片缓存才归还。 */
export function releasePdfWorker(): void {
  pdfWorker?.destroy();
  pdfWorkerRaw?.terminate();
  pdfWorker = null;
  pdfWorkerRaw = null;
}
