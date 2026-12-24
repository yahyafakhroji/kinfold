// Absolute paths to the tools Windows ships. Bun on Windows resolves a bare
// program name through the current folder before PATH, so a powershell.exe or
// reg.exe planted in a cloned repo would run instead; every tool is therefore
// named by its full path under SystemRoot.

const DEFAULT_SYSTEM_ROOT = 'C:\\Windows'

/** Joined with backslashes whatever OS runs this, since the path is for Windows. */
export function windowsJoin(base: string, ...parts: string[]): string {
  return [base.replace(/[\\/]+$/, ''), ...parts].join('\\')
}

/** A drive or UNC root with no `..` part: anything else would turn a tool back into a path under the current folder. */
function isAbsoluteWindowsRoot(root: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(root) && !root.split(/[\\/]/).includes('..')
}

/** <systemRoot>\<relativePath>, with C:\Windows when systemRoot is unset, empty or not an absolute path. Never a bare name. */
export function windowsToolPath(systemRoot: string | undefined, relativePath: string): string {
  return windowsJoin(systemRoot !== undefined && isAbsoluteWindowsRoot(systemRoot) ? systemRoot : DEFAULT_SYSTEM_ROOT, relativePath)
}
