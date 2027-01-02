import { createRequire } from 'node:module'
import type { BrowserWindow } from 'electron'
import { isTrustedSenderForEvent } from '../ipcSender'
import { submitBugReport, type BugReportSubmitResult } from './client'

const require = createRequire(import.meta.url)

export const BUG_REPORT_IPC_CHANNEL = 'bugReport:submit'

type ElectronIpcMain = typeof import('electron').ipcMain

let cachedIpcMain: ElectronIpcMain | null = null

function resolveIpcMain(override?: ElectronIpcMain): ElectronIpcMain {
  if (override) return override
  if (!cachedIpcMain) {
    cachedIpcMain = (require('electron') as { ipcMain: ElectronIpcMain }).ipcMain
  }
  return cachedIpcMain
}

export function registerBugReportIpc(
  getMainWindow: () => BrowserWindow | null,
  opts?: {
    ipcMain?: typeof import('electron').ipcMain
    submit?: typeof submitBugReport
  },
): void {
  const ipcMain = resolveIpcMain(opts?.ipcMain)
  const submit = opts?.submit ?? submitBugReport

  ipcMain.removeHandler?.(BUG_REPORT_IPC_CHANNEL)
  ipcMain.handle(
    BUG_REPORT_IPC_CHANNEL,
    async (e, params: unknown): Promise<BugReportSubmitResult> => {
      if (!isTrustedSenderForEvent(e, getMainWindow)) {
        return {
          ok: false,
          code: 'E_BUG_REPORT_UNTRUSTED_SENDER',
          message: 'Untrusted sender',
        }
      }
      return submit(params)
    },
  )
}
