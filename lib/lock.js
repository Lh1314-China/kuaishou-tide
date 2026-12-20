// lib/lock.js
/**
 * 进程内 single-flight 锁：定时任务与面板手动路由共用同一把锁，
 * 避免两边同时跑巡检/守护/发布互相踩状态文件。
 */
export function createLocks() {
  const held = new Set()
  return {
    tryAcquire(name) {
      const key = String(name ?? '')
      if (!key || held.has(key)) return false
      held.add(key)
      return true
    },
    release(name) {
      held.delete(String(name ?? ''))
    },
    isHeld(name) {
      return held.has(String(name ?? ''))
    },
  }
}

/**
 * 进程内互斥队列：按调用顺序串行执行（用于读通道 CDP 页互斥，避免串页）。
 * acquire() 返回 release 函数；run(fn) 自动 finally 释放，失败不泄漏锁。
 */
export function createMutex() {
  let busy = false
  const waiters = []
  const release = () => {
    const next = waiters.shift()
    if (next) next()
    else busy = false
  }
  const acquire = () => {
    if (!busy) {
      busy = true
      return Promise.resolve(release)
    }
    return new Promise((res) => {
      waiters.push(() => res(release))
    })
  }
  return {
    acquire,
    async run(fn) {
      const rel = await acquire()
      try {
        return await fn()
      } finally {
        rel()
      }
    },
  }
}