/**
 * 写盘网关（P1）：所有 agent 触发的磁盘写入串行执行，并用轻量 lease 占位。
 *
 * 为什么现在就要：未来 Rust agent 也会通过同一个网关写盘；先有一个唯一入口，
 * 避免「两个 run 同时读改写同一篇笔记」互相覆盖。P1 只有一个 run，但语义先立住。
 */

let writeChain: Promise<unknown> = Promise.resolve();

/** 串行执行一次仓库写入；前一次失败不会卡住后续任务。 */
export function enqueueVaultWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = writeChain.then(task, task);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const leases = new Map<string, string>();

/** 尝试占用一篇笔记；同一路径已被别的 owner 占用时返回 false。 */
export function tryAcquirePath(path: string, owner: string): boolean {
  const current = leases.get(path);
  if (current !== undefined && current !== owner) return false;
  leases.set(path, owner);
  return true;
}

export function releasePath(path: string, owner: string): void {
  if (leases.get(path) === owner) leases.delete(path);
}
