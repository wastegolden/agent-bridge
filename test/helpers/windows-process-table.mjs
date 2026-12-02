import { spawnSync } from 'node:child_process';
import path from 'node:path';

// Test the host permission independently of the lineage implementation. Restricted Windows
// jobs can own and terminate their children even when CIM process enumeration is denied.
let restrictedWindows;
export function lacksProcessTableAccess() {
  if (process.platform !== 'win32') return false;
  if (restrictedWindows === undefined) {
    const probe = spawnSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command',
        "try { Get-CimInstance Win32_Process -Filter 'ProcessId=4' -ErrorAction Stop | Out-Null } catch { if ($_.Exception.HResult -eq -2147217405 -or $_.CategoryInfo.Category -eq 'PermissionDenied') { exit 77 }; exit 1 }"],
      { windowsHide: true, timeout: 10000 });
    restrictedWindows = probe.status === 77;
  }
  return restrictedWindows;
}
