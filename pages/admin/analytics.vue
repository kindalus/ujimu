<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type {
  AdminSessionResponse,
  AdminSpecialist,
  AdminSpecialistsResponse,
  ComponentMeasures,
  ComponentMeasuresWindow,
  ContentGapCandidate,
  MonthlyVisitorsResponse,
  MultiSourceQuestion,
  QuestionAnalyticsResponse,
  RecentQuestionAnalytics
} from '../../utils/admin-ui'
import { combineComponentMeasures, formatMeasureRate, readAdminApiError } from '../../utils/admin-ui'

const session = ref<AdminSessionResponse>({ authenticated: false, admin: false })
const sessionPending = ref(true)
const specialists = ref<AdminSpecialist[]>([])
const selectedSpecialistId = ref('all')
const monthlyVisitors = ref<MonthlyVisitorsResponse | undefined>()
const analyticsCandidates = ref<ContentGapCandidate[]>([])
const recentQuestions = ref<RecentQuestionAnalytics[]>([])
const multiSourceQuestions = ref<MultiSourceQuestion[]>([])
const componentMeasures = ref<ComponentMeasures | null>(null)
const componentMeasuresLoaded = ref(false)
const COMPONENTS_ROLLOUT_AT = '2026-12-06T21:53:00.000Z'
const analyticsPending = ref(false)
const analyticsError = ref('')
const pending = ref(false)
const feedback = ref('')
const errorMessage = ref('')
const currentMonth = new Date().toISOString().slice(0, 7)

const selectedSpecialist = computed(() =>
  specialists.value.find((specialist) => specialist.id === selectedSpecialistId.value)
)
const noContextRecentCount = computed(() => recentQuestions.value.filter((question) => question.outcome === 'insufficient_context').length)
const unreviewedGapCount = computed(() => analyticsCandidates.value.filter((candidate) => !candidate.reviewedAt).length)
const visitorBars = computed(() => {
  const value = monthlyVisitors.value?.distinctVisitors ?? 0
  return [{ label: monthlyVisitors.value?.month ?? currentMonth, value, height: value > 0 ? 120 : 12 }]
})
const includesPreComponentsPeriod = computed(() =>
  Boolean(
    componentMeasures.value
      && (componentMeasures.value.current.since < COMPONENTS_ROLLOUT_AT
        || componentMeasures.value.previous.since < COMPONENTS_ROLLOUT_AT)
  )
)
const componentMeasureWindows = computed(() => {
  if (!componentMeasures.value) return []
  return [
    {
      key: 'current',
      title: 'Últimos 30 dias',
      range: formatWindowRange(componentMeasures.value.current),
      rows: buildComponentMeasureRows(componentMeasures.value.current)
    },
    {
      key: 'previous',
      title: '30 dias anteriores',
      range: formatWindowRange(componentMeasures.value.previous),
      rows: buildComponentMeasureRows(componentMeasures.value.previous)
    }
  ]
})

onMounted(() => {
  void loadAdminSession()
})

async function loadAdminSession(): Promise<void> {
  sessionPending.value = true
  try {
    const response = await fetch('/api/admin/session')
    session.value = response.ok
      ? ((await response.json()) as AdminSessionResponse)
      : { authenticated: false, admin: false }
    if (session.value.admin) {
      await loadSpecialists()
      await Promise.all([loadMonthlyVisitors(), loadQuestionAnalytics()])
    }
  } catch {
    session.value = { authenticated: false, admin: false }
  } finally {
    sessionPending.value = false
  }
}

async function loadSpecialists(): Promise<void> {
  const response = await fetch('/api/admin/specialists')
  if (!response.ok) throw new Error('Failed to load specialists.')
  const payload = (await response.json()) as AdminSpecialistsResponse
  specialists.value = payload.specialists
}

function selectSpecialist(specialistId: string): void {
  selectedSpecialistId.value = specialistId
  void loadQuestionAnalytics()
}

async function loadMonthlyVisitors(): Promise<void> {
  try {
    const response = await fetch(`/api/admin/analytics/visitors?month=${encodeURIComponent(currentMonth)}`)
    if (!response.ok) throw new Error('Failed to load visitors.')
    monthlyVisitors.value = (await response.json()) as MonthlyVisitorsResponse
  } catch {
    monthlyVisitors.value = undefined
  }
}

async function loadQuestionAnalytics(): Promise<void> {
  if (specialists.value.length === 0) {
    analyticsCandidates.value = []
    recentQuestions.value = []
    multiSourceQuestions.value = []
    componentMeasures.value = null
    componentMeasuresLoaded.value = false
    return
  }

  analyticsPending.value = true
  analyticsError.value = ''
  try {
    const ids = selectedSpecialistId.value === 'all'
      ? specialists.value.map((specialist) => specialist.id)
      : [selectedSpecialistId.value]
    const results = await Promise.all(ids.map(async (specialistId) => {
      const response = await fetch(`/api/admin/analytics/questions?specialistId=${encodeURIComponent(specialistId)}`)
      if (!response.ok) throw new Error('Failed to load analytics.')
      return (await response.json()) as QuestionAnalyticsResponse
    }))
    analyticsCandidates.value = results
      .flatMap((result) => result.candidates)
      .sort((left, right) => right.countLast30Days - left.countLast30Days)
    recentQuestions.value = results
      .flatMap((result) => result.recentQuestions)
      .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
      .slice(0, 12)
    multiSourceQuestions.value = results
      .flatMap((result) => result.multiSourceQuestions)
      .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
    componentMeasures.value = combineComponentMeasures(results.map((result) => result.componentMeasures ?? null))
    componentMeasuresLoaded.value = true
  } catch {
    analyticsError.value = 'Não foi possível carregar as lacunas de conteúdo.'
    analyticsCandidates.value = []
    recentQuestions.value = []
    multiSourceQuestions.value = []
    componentMeasures.value = null
    componentMeasuresLoaded.value = false
  } finally {
    analyticsPending.value = false
  }
}

async function reviewCandidate(candidate: ContentGapCandidate): Promise<void> {
  await runAdminAction(async () => {
    const response = await fetch(`/api/admin/analytics/questions/${encodeURIComponent(candidate.fingerprint)}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ specialistId: candidate.specialistId })
    })
    if (!response.ok) throw new Error(await readAdminApiError(response))
    feedback.value = 'Lacuna marcada como revista.'
    await loadQuestionAnalytics()
  })
}

async function curateMultiSourceQuestion(question: MultiSourceQuestion, decision: 'ignored' | 'derived'): Promise<void> {
  if (decision === 'derived' && !window.confirm('Criar uma síntese derivada e validada para esta pergunta?')) return
  await runAdminAction(async () => {
    const response = await fetch(`/api/admin/analytics/questions/${encodeURIComponent(question.id)}/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision })
    })
    if (!response.ok) throw new Error(await readAdminApiError(response))
    feedback.value = decision === 'ignored' ? 'Pergunta ignorada.' : 'Derivação agendada.'
    await loadQuestionAnalytics()
  })
}

async function retryDerivation(question: MultiSourceQuestion): Promise<void> {
  await runAdminAction(async () => {
    const response = await fetch(`/api/admin/analytics/questions/${encodeURIComponent(question.id)}/retry`, {
      method: 'POST'
    })
    if (!response.ok) throw new Error(await readAdminApiError(response))
    feedback.value = 'Derivação novamente agendada.'
    await loadQuestionAnalytics()
  })
}

function derivationStatus(question: MultiSourceQuestion): string {
  if (question.decision === 'ignored') return 'Ignorada'
  if (question.job?.status === 'queued') return 'Na fila'
  if (question.job?.status === 'running') return 'Em processamento'
  if (question.job?.status === 'succeeded') return 'Derivada'
  if (question.job?.status === 'failed') return 'Falhou'
  return question.decision === 'derived' ? 'Derivação registada' : ''
}

async function runAdminAction(action: () => Promise<void>): Promise<void> {
  pending.value = true
  feedback.value = ''
  errorMessage.value = ''
  try {
    await action()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : 'Não foi possível concluir a operação.'
  } finally {
    pending.value = false
  }
}

function specialistName(specialistId: string): string {
  return specialists.value.find((specialist) => specialist.id === specialistId)?.name || specialistId
}

function questionWhen(value: string): string {
  if (!value) return '—'
  return new Intl.DateTimeFormat('pt-PT', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value))
}

function formatWindowRange(window: ComponentMeasuresWindow): string {
  return `de ${window.since.slice(0, 10)} a ${window.until.slice(0, 10)}`
}

const EXCERPT_FAILURE_LABELS: Record<string, string> = {
  unsupported_ref: 'referência não suportada',
  not_found: 'artigo não encontrado',
  ambiguous: 'ambígua',
  structure_unknown: 'estrutura desconhecida',
  source_unavailable: 'fonte indisponível'
}

function formatExcerptFailures(failures: Record<string, number>): string {
  const entries = Object.entries(failures)
    .filter(([, count]) => count > 0)
    .sort(([left], [right]) => left.localeCompare(right))
  if (entries.length === 0) return '0'
  return entries
    .map(([reason, count]) => `${EXCERPT_FAILURE_LABELS[reason] ?? reason}: ${count.toLocaleString('pt-PT')}`)
    .join(' · ')
}

function buildComponentMeasureRows(window: ComponentMeasuresWindow): Array<{ label: string; value: string }> {
  return [
    { label: 'Respostas sem contexto', value: formatMeasureRate(window.insufficientContext, window.questions) },
    { label: 'Respostas fundamentadas com clarificação (a reduzir)', value: formatMeasureRate(window.answeredWithClarification, window.answeredMeasured) },
    { label: 'Respostas sem contexto com clarificação', value: formatMeasureRate(window.insufficientWithClarification, window.insufficientMeasured) },
    { label: 'Clarificações seguidas de clique', value: formatMeasureRate(window.clarificationsClicked, window.clarificationsShown) },
    { label: 'Cliques sem ligação (sem clarificação anterior ou depois de 30 min)', value: window.unpairedClicks.toLocaleString('pt-PT') },
    { label: 'Becos sem saída resolvidos depois de clarificar', value: formatMeasureRate(window.deadEndsResolved, window.insufficientWithClarification) },
    { label: 'Cliques que acabaram sem contexto', value: formatMeasureRate(window.clarificationDeadEnds, window.pairedClicks) },
    { label: 'Respostas com prazos', value: formatMeasureRate(window.answersWithDeadlines, window.answeredMeasured) },
    { label: 'Aberturas de excertos (primeira por página)', value: window.excerptOpens.toLocaleString('pt-PT') },
    { label: 'Excertos indisponíveis', value: formatExcerptFailures(window.excerptFailures) },
    { label: 'Componentes válidos · meta 95%', value: formatMeasureRate(window.receivedComponents, window.receivedComponents + window.invalidComponents) },
    { label: 'Sem registo', value: window.unrecorded.toLocaleString('pt-PT') },
    { label: 'Componentes desligados', value: window.componentsOff.toLocaleString('pt-PT') }
  ]
}
</script>

<template>
  <main class="adm-page" aria-labelledby="analytics-title" data-screen-label="Admin — Analytics">
    <div class="adm-pagehead">
      <div>
        <h1 id="analytics-title" class="adm-title">Analytics</h1>
        <p class="adm-sub">Sinais de produto e conteúdo, para revisão editorial. <strong>Não são usados como fonte de respostas do chat.</strong></p>
      </div>
      <select v-if="session.admin" class="field adm-filter" :value="selectedSpecialistId" :disabled="analyticsPending" @change="selectSpecialist(($event.target as HTMLSelectElement).value)">
        <option value="all">Todas as especialidades</option>
        <option v-for="specialist in specialists" :key="specialist.id" :value="specialist.id">{{ specialist.name }}</option>
      </select>
    </div>

    <section v-if="sessionPending" class="adm-card">
      <p class="adm-sub">A verificar permissões...</p>
    </section>

    <section v-else-if="!session.authenticated" class="adm-card adm-gate" role="alert">
      <span class="adm-gate-icon"><UjimuIcon name="user" /></span>
      <h2 class="adm-title">Tem de iniciar sessão para aceder à administração.</h2>
      <p class="adm-sub">Volte à página principal e entre com o código de acesso.</p>
    </section>

    <section v-else-if="!session.admin" class="adm-card adm-gate" role="alert">
      <span class="adm-gate-icon"><UjimuIcon name="user" /></span>
      <h2 class="adm-title">Não tem permissões de administração.</h2>
      <p class="adm-sub">Esta área está reservada a contactos autorizados.</p>
    </section>

    <template v-else>
      <div class="adm-statrow">
        <div class="adm-card adm-statcard">
          <span class="adm-stat-big">{{ monthlyVisitors?.distinctVisitors?.toLocaleString('pt-PT') ?? '—' }}</span>
          <span class="adm-stat-label">Visitantes distintos este mês</span>
        </div>
        <div class="adm-card adm-statcard">
          <span class="adm-stat-big">{{ noContextRecentCount }}</span>
          <span class="adm-stat-label">Perguntas recentes sem contexto suficiente</span>
        </div>
        <div class="adm-card adm-statcard">
          <span class="adm-stat-big">{{ unreviewedGapCount }}</span>
          <span class="adm-stat-label">Lacunas por rever</span>
        </div>
      </div>

      <div class="adm-card">
        <h2 class="adm-card-title">Visitantes distintos por mês</h2>
        <div class="chart">
          <div v-for="bar in visitorBars" :key="bar.label" class="chart-col">
            <span class="chart-val">{{ bar.value.toLocaleString('pt-PT') }}</span>
            <div class="chart-bar chart-bar--now" :style="{ height: `${bar.height}px` }" />
            <span class="chart-lbl">{{ bar.label }}</span>
          </div>
        </div>
        <p class="adm-foot-note">{{ currentMonth }} em curso. Os visitantes sem conta são estimados por browser.</p>
      </div>

      <p v-if="analyticsPending" class="adm-card adm-sub">A carregar analytics...</p>
      <p v-else-if="analyticsError" class="adm-src-error" role="alert">{{ analyticsError }}</p>

      <section v-if="componentMeasuresLoaded" class="adm-card" aria-labelledby="component-measures-title">
        <h2 id="component-measures-title" class="adm-card-title">Componentes nas respostas</h2>
        <p v-if="componentMeasuresLoaded && !componentMeasures" class="adm-sub">Medidas indisponíveis</p>
        <template v-else-if="componentMeasures">
          <p v-if="includesPreComponentsPeriod" class="adm-ingest-note">A janela inclui período anterior aos componentes</p>
          <div class="adm-twocol">
            <div v-for="windowPanel in componentMeasureWindows" :key="windowPanel.key">
              <p class="adm-card-note"><strong>{{ windowPanel.title }}</strong> · {{ windowPanel.range }}</p>
              <div class="adm-srcs">
                <div v-for="row in windowPanel.rows" :key="row.label" class="adm-src">
                  <div class="adm-src-meta">
                    <span class="adm-src-name">{{ row.label }}</span>
                  </div>
                  <span class="adm-ops-val">{{ row.value }}</span>
                </div>
              </div>
            </div>
          </div>
          <p class="adm-foot-note">O benchmark sem regressão é medido fora do produto.</p>
          <p class="adm-foot-note">A comparação inclui outras mudanças (pesquisa e indexação).</p>
          <p class="adm-foot-note">Os contadores diários de excertos usam dias de calendário UTC (31 dias na janela actual).</p>
        </template>
      </section>

      <section class="adm-card" aria-labelledby="multisource-title">
        <h2 id="multisource-title" class="adm-card-title">Perguntas com várias fontes</h2>
        <p class="adm-card-note">Respostas que exigiram mais de três páginas da wiki. A decisão é final por pergunta.</p>
        <div class="adm-feed">
          <div v-for="question in multiSourceQuestions" :key="question.id" class="adm-feed-row adm-gap">
            <div class="adm-gap-main">
              <span class="adm-feed-q">
                {{ question.questionText }}
                <span v-if="question.origin === 'clarification'" class="badge badge--mute">clique em opção</span>
              </span>
              <span class="adm-feed-meta">
                {{ specialistName(question.specialistId) }} · {{ question.consultedDocumentCount }} documentos · {{ questionWhen(question.occurredAt) }}
              </span>
              <span v-if="question.decision" class="adm-feed-meta">{{ derivationStatus(question) }}</span>
              <span v-if="question.job?.status === 'failed'" class="adm-src-error" role="alert">
                A derivação não foi concluída.
              </span>
            </div>
            <div v-if="!question.decision" class="adm-row-actions">
              <button class="btn btn--ghost btn--xs" type="button" :disabled="pending" @click="curateMultiSourceQuestion(question, 'ignored')">Ignorar</button>
              <button class="btn btn--primary btn--xs" type="button" :disabled="pending" @click="curateMultiSourceQuestion(question, 'derived')">Derivar</button>
            </div>
            <button v-else-if="question.job?.status === 'failed'" class="btn btn--ghost btn--xs" type="button" :disabled="pending" @click="retryDerivation(question)">
              Tentar novamente
            </button>
          </div>
          <p v-if="multiSourceQuestions.length === 0" class="adm-sub">Sem perguntas multi-fonte nesta especialidade.</p>
        </div>
      </section>

      <div class="adm-twocol">
        <div class="adm-card">
          <h2 class="adm-card-title">Perguntas recentes</h2>
          <div class="adm-feed">
            <div v-for="question in recentQuestions" :key="question.id" class="adm-feed-row">
              <span class="adm-feed-q">
                {{ question.questionText }}
                <span v-if="question.outcome === 'insufficient_context'" class="nocontext-tag nocontext-tag--inline">sem contexto</span>
                <span v-if="question.origin === 'clarification'" class="badge badge--mute">clique em opção</span>
              </span>
              <span class="adm-feed-meta">{{ specialistName(question.specialistId) }} · {{ questionWhen(question.occurredAt) }}</span>
            </div>
            <p v-if="recentQuestions.length === 0" class="adm-sub">Sem perguntas recentes nesta especialidade.</p>
          </div>
        </div>

        <div class="adm-card">
          <h2 class="adm-card-title">Lacunas de conteúdo repetidas</h2>
          <p class="adm-card-note">Perguntas sem contexto suficiente, agrupadas por tema.</p>
          <div class="adm-feed">
            <div v-for="candidate in analyticsCandidates" :key="candidate.fingerprint" class="adm-feed-row adm-gap" :class="{ 'adm-gap--done': candidate.reviewedAt }">
              <div class="adm-gap-main">
                <span class="adm-feed-q">{{ candidate.latestQuestion }}</span>
                <span class="adm-feed-meta">{{ specialistName(candidate.specialistId) }} · {{ candidate.countLast30Days }}× em 30 dias</span>
              </div>
              <button class="btn btn--ghost btn--xs" :class="{ 'btn--off': Boolean(candidate.reviewedAt) }" type="button" :disabled="pending || Boolean(candidate.reviewedAt)" @click="reviewCandidate(candidate)">
                <template v-if="candidate.reviewedAt"><UjimuIcon name="check" /> Revista</template>
                <template v-else>Marcar como revista</template>
              </button>
            </div>
            <p v-if="analyticsCandidates.length === 0" class="adm-sub">Sem lacunas registadas nesta especialidade.</p>
          </div>
        </div>
      </div>
    </template>

    <p v-if="feedback" class="feedback">{{ feedback }}</p>
    <p v-if="errorMessage" class="admin-error" role="alert">{{ errorMessage }}</p>
  </main>
</template>
