// Parent-death watchdog for a Code Mode child process.
//
// The Code Mode child is started by the DSH process and may spin in a
// synchronous loop, so it cannot observe its own IPC disconnect. This small
// detached process is started by the Code Mode child with a pipe on fd 3:
// - when fd 3 reaches EOF, the Code Mode child exited and the watchdog exits;
// - if the DSH parent PID disappears while the child is still alive, the
//   watchdog kills the child and exits.
import fs from 'node:fs'

const dshParentPid = Number(process.argv[2])
const childPid = Number(process.argv[3])
const validPid = (pid) => Number.isInteger(pid) && pid > 0
let exiting = false
const exit = (code = 0) => {
  if (exiting) return
  exiting = true
  process.exit(code)
}
const killChild = () => {
  if (!validPid(childPid)) return
  try { process.kill(childPid, 'SIGKILL') } catch { /* already gone */ }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

if (!validPid(childPid) || !validPid(dshParentPid)) {
  exit(0)
}

const timer = setInterval(() => {
  if (!alive(dshParentPid)) {
    killChild()
    exit(0)
  }
}, 100)
timer.unref?.()

const buffer = Buffer.alloc(64)
const readPipe = () => {
  if (exiting) return
  fs.read(3, buffer, 0, buffer.length, null, (error, bytesRead) => {
    if (exiting) return
    if (error) {
      if (error.code === 'EAGAIN') {
        setTimeout(readPipe, 20)
        return
      }
      exit(0)
    }
    if (bytesRead === 0) {
      exit(0)
    }
    readPipe()
  })
}
try {
  readPipe()
} catch {
  exit(0)
}
process.on('SIGTERM', () => exit(0))
process.on('SIGINT', () => exit(0))
