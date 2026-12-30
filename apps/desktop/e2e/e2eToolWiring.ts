// Shared E2E tool-surface wiring. Mirrors the production boot registrations
// (main/index.ts) without the window/IPC shell, then seeds the real bundled
// plugin packs. No dummy packs and no legacy core stubs.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installVcRuntimePath, vcRuntimeDirs } from '../src/main/tools/vcRuntime'
import {
  registerSkillTools,
  registerSkillAuthorTool,
  registerPluginTools,
  registerBrowserTools,
  registerFileSearchTools,
  registerDesktopTools,
} from '../src/main/tools/index'
import { registerArtifactImportTools } from '../src/main/tools/artifactImportTools'
import { registerChatReactionTools } from '../src/main/tools/chatReactionTools'
import { CORE_TOOLS } from '../src/main/tools/adapters'
import { register, isRegistered } from '../src/main/tools/registry'
import { setBridgeDataRoot } from '../src/main/agent/bridgePolicy'
import { seedBundledPlugins } from '../src/main/seedPlugins'
import { loadEnabledPackBackends } from '../src/main/pluginRuntime'
import { registerFamilyToolsForTest, syncFamilyRegistrations } from '../src/main/tools/familyTools'

/** Register the implemented host tool families exactly once per process. */
export function registerE2eHostTools(): void {
  // Mirror main/index.ts: prepend the staged VC++ runtime dir before any
  // native load (fff_c.dll imports VCRUNTIME140.dll → os error 126 on clean
  // Windows machines without the redistributable).
  //
  // Here dir must work in BOTH modes:
  //  - bundled CJS (out/main/toolsE2e.js): __dirname = apps/desktop/out/main
  //  - unbundled ESM via tsx (e2e/e2eToolWiring.ts): import.meta.url =
  //    apps/desktop/e2e/e2eToolWiring.ts; its own dir is one level up from
  //    desktop, so map it onto the out/main layout vcRuntimeDirs expects.
  const hereDir =
    typeof __dirname === 'string'
      ? __dirname
      : join(dirname(fileURLToPath(import.meta.url)), '..', 'out', 'main')
  installVcRuntimePath(
    vcRuntimeDirs({ dirname: hereDir, resourcesPath: process.resourcesPath }),
  )
  registerSkillTools()
  registerSkillAuthorTool()
  registerPluginTools()
  registerBrowserTools()
  registerFileSearchTools()
  registerDesktopTools()
  registerArtifactImportTools()
  registerChatReactionTools()
  // process.kill is deliberately never bridged. Keep the real host def in the
  // registry so the E2E deny-list assertion exercises its fail-closed fn.
  const kill = CORE_TOOLS.find((d) => d.name === 'process.kill')
  if (kill && !isRegistered(kill.name)) register(kill)
}

/** Seed the REAL bundled packs, load their backends, sync family declarations. */
export async function prepareE2ePluginBundle(dataRoot: string): Promise<void> {
  setBridgeDataRoot(dataRoot)
  seedBundledPlugins(dataRoot)
  await loadEnabledPackBackends(dataRoot)
  await registerFamilyToolsForTest()
  await syncFamilyRegistrations(dataRoot)
}
