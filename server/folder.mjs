import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'

const execute = promisify(execFile)

// Only the native chooser runs here. No command, path or script comes from the browser.
function chooser(platform) {
  if (platform === 'darwin')
    return ['/usr/bin/osascript', ['-e', `try
  return POSIX path of (choose folder with prompt "Nexo · 选择项目文件夹")
on error number -128
  return ""
end try`]]
  if (platform === 'win32')
    return [
      join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', `
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
        try {
          if ($dialog.ShowDialog() -eq 'OK') { [Console]::WriteLine($dialog.SelectedPath) }
        } finally { $dialog.Dispose() }
      `],
    ]
  if (platform === 'linux')
    return ['/usr/bin/zenity', ['--file-selection', '--directory', '--title=Nexo · 选择项目文件夹']]
  return null
}

let pending = false
export async function pickFolder(platform = process.platform, run = execute) {
  if (pending) throw new Error('请先完成已打开的文件夹选择。')
  const command = chooser(platform)
  if (!command) throw new Error('请手动输入文件夹路径。')
  pending = true
  try {
    const [file, args] = command
    const { stdout } = await run(file, args, { encoding: 'utf8', timeout: 180000, windowsHide: true })
    return stdout.replace(/\r?\n$/, '')
  } catch (err) {
    if (platform === 'linux' && err.code === 1 && !err.stderr?.trim()) return ''
    throw new Error('系统文件夹选择器不可用或已超时，请粘贴文件夹路径。')
  } finally {
    pending = false
  }
}
