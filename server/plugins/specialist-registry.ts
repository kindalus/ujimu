import { defineNitroPlugin } from 'nitropack/runtime'
import { warmSemanticRetrieval } from '../utils/chat/semantic-retrieval'
import { registerWikiIndexerShutdown, scheduleWikiIndexStartup } from '../utils/ingestion/wiki-index'
import { scanRegistryRawSources } from '../utils/ingestion/registry'
import { scheduleDueBackgroundJobs } from '../utils/jobs/background'
import { ensureUjimuPiConfigDir } from '../utils/pi/paths'
import { ensureSpecialistConsultationPolicies } from '../utils/specialists/consultation-policy'
import { loadSpecialistRegistry } from '../utils/specialists/registry'

export default defineNitroPlugin(async (nitroApp) => {
  await ensureUjimuPiConfigDir()
  const snapshot = await loadSpecialistRegistry()
  await ensureSpecialistConsultationPolicies(snapshot.specialists)
  await scanRegistryRawSources(snapshot)
  scheduleDueBackgroundJobs()
  registerWikiIndexerShutdown(nitroApp)
  // The warm-up is idempotent and never throws; the startup pass waits for it so the two models never load together.
  void scheduleWikiIndexStartup({ waitForWarmup: warmSemanticRetrieval })
})
