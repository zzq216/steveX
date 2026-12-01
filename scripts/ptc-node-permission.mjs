// PTC 工作进程的启动器（docs/离线运行代码工具设计方案.md §3.3）
//
// DSH 的 PTC 运行时把它当作 bootstrap 脚本启动（profile 里 launch: { kind: node-script, executable: node, bootstrapPath: 本文件 }）。
// 它再用 Node 权限模型启动真正的工作进程（@deepseek-ai/dsh-ptc-runtime-node/process）：
//   - 只许读 PTC 运行时自己的包目录：读不到 steveX/configs/environments/、~/.dsh 等任何别的文件
//   - 不许写文件、不许开子进程 / worker、不许加载原生插件（--permission 缺省全拒）
//   - 网络不在 Node 24 权限模型的范围内；环境变量 DSH 启动时已清到只剩 PATH 等几项
// 控制通道（fd 7）、标准输出 / 错误、参数（--max-old-space-size、消息上限）原样传下去，退出码原样传回。
// 只支持每次新开进程（executionMode: per-call）：保留 REPL 的模式要的是另一个入口。
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const entry = require.resolve('@deepseek-ai/dsh-ptc-runtime-node/process')
const packageDir = path.dirname(require.resolve('@deepseek-ai/dsh-ptc-runtime-node/package.json'))

const CONTROL_FD = 7
const stdio = ['ignore', 'inherit', 'inherit']
while (stdio.length < CONTROL_FD) stdio.push('ignore')
stdio.push(CONTROL_FD)

const child = spawn(process.execPath, [
  '--permission',
  `--allow-fs-read=${packageDir}`,
  ...process.execArgv,
  entry,
  ...process.argv.slice(2)
], { stdio, windowsHide: true })

child.on('error', (error) => {
  process.stderr.write(`ptc-node-permission: cannot start the PTC worker: ${error.message}\n`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0))
})
for (const signal of ['SIGTERM', 'SIGINT', 'SIGBREAK']) {
  process.on(signal, () => child.kill(signal))
}
