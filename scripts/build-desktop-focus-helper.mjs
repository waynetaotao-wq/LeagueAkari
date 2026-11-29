// [lolps] 编译「对局时保持桌面干净」的小助手程序（仅 Windows）。
//
//   node scripts/build-desktop-focus-helper.mjs
//
// 用的是 Windows 自带的 .NET Framework C# 编译器，不需要安装任何开发工具。产物
// resources/akari-desktop-focus.exe 是提交进仓库的（和 elevate.exe、akari-updater.exe 一样）：
// 改了 src/main/shards/desktop-focus/helper/ 下的源码之后，必须重新运行这个脚本并把新的 exe
// 一起提交。产物里记着源码的指纹，helper-binary.test.ts 会核对两者是否一致。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const helperDir = path.join(root, 'src/main/shards/desktop-focus/helper')
const sourcePath = path.join(helperDir, 'DesktopFocusHelper.cs')
const manifestPath = path.join(helperDir, 'DesktopFocusHelper.manifest')
const outputPath = path.join(root, 'resources/akari-desktop-focus.exe')

/** 源码指纹：两份文件统一成 LF 换行后一起算，换行符不同的检出不会影响结果。 */
function sourceHash() {
  const normalized = [sourcePath, manifestPath]
    .map((file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'))
    .join('\n')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

if (process.platform !== 'win32') {
  console.error('This helper only builds on Windows (it needs the .NET Framework C# compiler).')
  process.exit(1)
}

const windowsDir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows'
const compiler = ['Framework64', 'Framework']
  .map((folder) => path.join(windowsDir, 'Microsoft.NET', folder, 'v4.0.30319', 'csc.exe'))
  .find((candidate) => fs.existsSync(candidate))
if (!compiler) {
  console.error('csc.exe of .NET Framework 4.x was not found under ' + windowsDir)
  process.exit(1)
}

const hash = sourceHash()
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-desktop-focus-'))
try {
  const buildInfoPath = path.join(workDir, 'BuildInfo.cs')
  fs.writeFileSync(
    buildInfoPath,
    [
      'namespace AkariDesktopFocus',
      '{',
      '    internal static class BuildInfo',
      '    {',
      `        public const string SourceHash = "akari-desktop-focus-source:${hash}";`,
      '    }',
      '}',
      ''
    ].join('\r\n')
  )
  const temporaryOutput = path.join(workDir, 'akari-desktop-focus.exe')
  execFileSync(
    compiler,
    [
      '/nologo',
      '/target:winexe',
      '/platform:anycpu',
      '/optimize+',
      '/debug-',
      '/warn:4',
      '/codepage:65001',
      `/win32manifest:${manifestPath}`,
      `/out:${temporaryOutput}`,
      '/reference:System.dll',
      '/reference:System.Drawing.dll',
      '/reference:System.Windows.Forms.dll',
      sourcePath,
      buildInfoPath
    ],
    { stdio: 'inherit' }
  )
  fs.copyFileSync(temporaryOutput, outputPath)
  console.log(`built ${path.relative(root, outputPath)} (${fs.statSync(outputPath).size} bytes)`)
  console.log(`source hash ${hash}`)
} finally {
  fs.rmSync(workDir, { recursive: true, force: true })
}
