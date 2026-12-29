import assert from 'node:assert/strict'

// Windows 的 child.kill 会强制终止进程。用 IPC 触发同一信号处理器，
// 并解除 IPC 引用，避免测试通道本身让原本会 exit 13 的子进程存活。
if (process.channel) {
  process.once('message', signal => process.emit(signal))
  process.channel.unref()
}

// 只记账，不替换时钟。仅检查最终退出会漏掉跨轮累积、停机时才释放的 interval。
const { setInterval, clearInterval } = globalThis
const active = new Set()
let peak = 0
globalThis.setInterval = (...args) => {
  const timer = setInterval(...args)
  active.add(timer)
  peak = Math.max(peak, active.size)
  return timer
}
globalThis.clearInterval = timer => {
  active.delete(timer)
  clearInterval(timer)
}
process.on('exit', () => {
  assert.ok(peak <= 1, 'polling intervals accumulated across waits')
  assert.equal(active.size, 0, 'interval left after shutdown')
})
