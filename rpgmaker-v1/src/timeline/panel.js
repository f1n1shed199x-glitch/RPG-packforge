// Timeline Event, Multi-View Filter, Drag Manual Ordering, Bidirectional Navigation,
// and Planned Plot Rules Editor Panel (T01 + T02 + T03)
// Pure safe DOM APIs (zero innerHTML).

import { createEvidenceReader } from '../characters/evidence.js'
import { DAYS } from '../characters/schedule.js'
import {
  listEventCandidatesFromDoc,
  parseRawTimeHint,
  removeTimelineEvent,
  upsertTimelineEvent
} from './events.js'
import {
  analyzeParticipantRemovalImpact,
  buildTimelineIndex,
  filterTimelineEvents,
  importEventCandidates,
  reorderUndeterminedEvent
} from './index.js'
import {
  ANNOUNCEMENT_CHANNEL_LABELS,
  ANNOUNCEMENT_CHANNELS,
  CONDITION_KIND_LABELS,
  CONDITION_KINDS,
  CONDITION_OPERATOR_LABELS,
  CONDITION_OPERATORS,
  createPlannedDraftFromHistory,
  evaluateEventRules,
  evaluateTimelineRules
} from './rules.js'

function el(tag, text = '', className = '') {
  const node = document.createElement(tag)
  if (text) node.textContent = text
  if (className) node.className = className
  return node
}

function parseOptionalInt(value) {
  const s = String(value ?? '').trim()
  if (!s) return undefined
  const n = Number(s)
  return Number.isInteger(n) ? n : NaN
}

export function createTimelinePanel({
  session,
  apply,
  onStatus,
  onOpenCharacter,
  onFocusMap,
  onOpenRelease,
  confirmImpact
}) {
  const $ = id => document.getElementById(id)
  const dialog = $('timelineDialog')
  const countsEl = $('timelineCounts')
  const releaseOpenBtn = $('timelineReleaseOpenBtn')
  const candidatesEl = $('timelineCandidates')
  const importAllBtn = $('evtImportAllBtn')
  const diagnosticsEl = $('timelineDiagnostics')
  const orderedEl = $('timelineGroupOrdered')
  const relativeEl = $('timelineGroupRelative')
  const pendingEl = $('timelineGroupPending')
  const unknownEl = $('timelineGroupUnknown')

  // Multi-view filter controls (T02)
  const filterCharSelect = $('tlFilterChar')
  const filterMapSelect = $('tlFilterMap')
  const filterChapterSelect = $('tlFilterChapter')
  const filterTimeGroupSelect = $('tlFilterTimeGroup')
  const filterDateFromInput = $('tlFilterDateFrom')
  const filterDateToInput = $('tlFilterDateTo')
  const filterQueryInput = $('tlFilterQuery')
  const filterResetBtn = $('tlFilterReset')

  const titleInput = $('evtTitle')
  const kindSelect = $('evtKind')
  const timeTypeSelect = $('evtTimeType')
  const timeRawInput = $('evtTimeRaw')
  const parseHintBtn = $('evtParseHintBtn')
  const precisionSelect = $('evtPrecision')

  const exactBox = $('evtExactBox')
  const exactYear = $('evtExactYear')
  const exactMonth = $('evtExactMonth')
  const exactDay = $('evtExactDay')
  const exactHour = $('evtExactHour')

  const rangeBox = $('evtRangeBox')
  const startYear = $('evtStartYear')
  const startMonth = $('evtStartMonth')
  const startDay = $('evtStartDay')
  const endYear = $('evtEndYear')
  const endMonth = $('evtEndMonth')
  const endDay = $('evtEndDay')

  const relativeBox = $('evtRelativeBox')
  const anchorSelect = $('evtAnchorId')
  const relDirSelect = $('evtRelDir')
  const offsetAmountInput = $('evtOffsetAmount')
  const offsetUnitSelect = $('evtOffsetUnit')
  const offsetVagueInput = $('evtOffsetVague')

  const unknownNote = $('evtUnknownNote')

  const participantsBox = $('evtParticipants')
  const mapSelect = $('evtMapId')
  const locationInput = $('evtLocationText')
  const causesBox = $('evtCauses')
  const effectsBox = $('evtEffects')
  const evidenceListEl = $('evtEvidenceList')
  const addEvidenceBtn = $('evtAddEvidenceBtn')
  const statusEl = $('evtStatus')

  // T03 Planned plot rule controls
  const draftFromHistoryBtn = $('evtDraftFromHistoryBtn')
  const historyRuleNote = $('evtHistoryRuleNote')
  const plannedRulesSection = $('evtPlannedRulesSection')
  const rulesDiagEl = $('evtRulesDiagnostics')
  const sourceHistorySelect = $('evtSourceHistoryId')
  const triggerModeSelect = $('evtTriggerMode')
  const triggerFixedBox = $('evtTriggerFixedBox')
  const triggerFixedDayInput = $('evtTriggerFixedDay')
  const triggerRecurringBox = $('evtTriggerRecurringBox')
  const triggerPeriodDaysInput = $('evtTriggerPeriodDays')
  const triggerStartDayInput = $('evtTriggerStartDay')
  const triggerAnchoredBox = $('evtTriggerAnchoredBox')
  const triggerAnchorEventSelect = $('evtTriggerAnchorEvent')
  const triggerAnchorOffsetInput = $('evtTriggerAnchorOffset')
  const triggerLogicSelect = $('evtTriggerLogic')
  const conditionsListEl = $('evtConditionsList')
  const addConditionBtn = $('evtAddConditionBtn')

  const foreshadowEnabledInput = $('evtForeshadowEnabled')
  const foreshadowLeadDaysInput = $('evtForeshadowLeadDays')
  const foreshadowSpeakerSelect = $('evtForeshadowSpeaker')
  const foreshadowMapSelect = $('evtForeshadowMap')
  const foreshadowTextInput = $('evtForeshadowText')

  const announcementEnabledInput = $('evtAnnouncementEnabled')
  const announcementChannelSelect = $('evtAnnouncementChannel')
  const announcementLeadDaysInput = $('evtAnnouncementLeadDays')
  const announcementTitleInput = $('evtAnnouncementTitle')
  const announcementTextInput = $('evtAnnouncementText')

  const overridesListEl = $('evtOverridesList')
  const addOverrideBtn = $('evtAddOverrideBtn')

  const aftermathSummaryInput = $('evtAftermathSummary')
  const aftermathFlagsListEl = $('evtAftermathFlagsList')
  const addAftermathFlagBtn = $('evtAddAftermathFlagBtn')
  const aftermathAffinityListEl = $('evtAftermathAffinityList')
  const addAftermathAffinityBtn = $('evtAddAftermathAffinityBtn')
  const aftermathRelListEl = $('evtAftermathRelList')
  const addAftermathRelBtn = $('evtAddAftermathRelBtn')
  const aftermathUnlocksBox = $('evtAftermathUnlocks')

  const newBtn = $('evtNewBtn')
  const saveBtn = $('evtSaveBtn')
  const deleteBtn = $('evtDeleteBtn')
  const closeBtn = $('timelineClose')

  let task = null
  let editingId = null
  let draftEvidence = []
  let draftConditions = []
  let draftOverrides = []
  let draftAftermathFlags = []
  let draftAftermathAffinity = []
  let draftAftermathRels = []
  let draggingUnknownId = null
  let filters = {
    characterId: '',
    mapId: '',
    chapterKey: '',
    timeGroup: '',
    dateFrom: '',
    dateTo: '',
    timeQuery: ''
  }

  const isActive = () => Boolean(task && session.canApplyJob(task.token, { requireSameRev: true, requireSameEditSeq: true }))
  const reader = createEvidenceReader(session, isActive)

  function syncTimeBoxes() {
    const type = timeTypeSelect.value
    exactBox.hidden = type !== 'exact'
    rangeBox.hidden = type !== 'range'
    relativeBox.hidden = type !== 'relative'
    unknownNote.hidden = type !== 'unknown'
    offsetAmountInput.disabled = offsetVagueInput.checked
    if (offsetVagueInput.checked) offsetAmountInput.value = ''
  }

  function syncPlannedSectionVisibility() {
    const isPlanned = kindSelect.value === 'planned'
    if (historyRuleNote) historyRuleNote.hidden = isPlanned
    if (plannedRulesSection) plannedRulesSection.hidden = !isPlanned
    if (draftFromHistoryBtn) {
      const currentEvt = editingId ? session.state.doc?.events?.find(e => e.id === editingId) : null
      draftFromHistoryBtn.disabled = !(currentEvt && currentEvt.kind === 'history')
    }
    syncTriggerBoxes()
  }

  function syncTriggerBoxes() {
    if (!triggerModeSelect) return
    const mode = triggerModeSelect.value
    if (triggerFixedBox) triggerFixedBox.hidden = mode !== 'fixed_day'
    if (triggerRecurringBox) triggerRecurringBox.hidden = mode !== 'recurring'
    if (triggerAnchoredBox) triggerAnchoredBox.hidden = mode !== 'anchored'
  }

  function renderConditionsEditor() {
    if (!conditionsListEl) return
    const doc = session.state.doc
    conditionsListEl.replaceChildren()
    if (!draftConditions.length) {
      conditionsListEl.append(el('span', '尚无前置条件（仅支持声明式规则，不执行用户脚本）', 't01-muted'))
      return
    }
    draftConditions.forEach((cond, idx) => {
      const row = el('div', '', 't03-rule-row')
      row.dataset.condIndex = String(idx)

      const kindSel = document.createElement('select')
      kindSel.dataset.field = 'kind'
      for (const k of CONDITION_KINDS) kindSel.add(new Option(CONDITION_KIND_LABELS[k] || k, k))
      kindSel.value = CONDITION_KINDS.includes(cond.kind) ? cond.kind : 'flag'
      cond.kind = kindSel.value
      kindSel.onchange = () => {
        cond.kind = kindSel.value
        cond.targetId = ''
        cond.key = ''
        renderConditionsEditor()
        renderLiveRuleDiagnostics()
      }

      let targetNode
      if (cond.kind === 'affinity' || cond.kind === 'event_done' || cond.kind === 'location') {
        const sel = document.createElement('select')
        sel.dataset.field = 'targetId'
        sel.add(new Option('（请选择目标）', ''))
        if (cond.kind === 'affinity') {
          for (const ch of doc?.characters ?? []) sel.add(new Option(ch.name, ch.id))
        } else if (cond.kind === 'event_done') {
          for (const ev of doc?.events ?? []) {
            if (ev.id !== editingId) sel.add(new Option(ev.title, ev.id))
          }
        } else {
          for (const m of doc?.maps ?? []) sel.add(new Option(m.name, m.id))
        }
        if (cond.targetId && !Array.from(sel.options).some(o => o.value === cond.targetId)) {
          sel.add(new Option(`悬空/已删引用 (${cond.targetId})`, cond.targetId))
        }
        sel.value = cond.targetId || ''
        sel.onchange = () => {
          cond.targetId = sel.value
          renderLiveRuleDiagnostics()
        }
        targetNode = sel
      } else {
        const inp = document.createElement('input')
        inp.dataset.field = 'key'
        inp.placeholder = cond.kind === 'flag' ? '标记键名如 ferry_met' : cond.kind === 'item' ? '物品 ID' : '属性键名'
        inp.value = cond.key || ''
        inp.oninput = () => {
          cond.key = inp.value
          renderLiveRuleDiagnostics()
        }
        targetNode = inp
      }

      const opSel = document.createElement('select')
      opSel.dataset.field = 'operator'
      for (const op of CONDITION_OPERATORS) opSel.add(new Option(CONDITION_OPERATOR_LABELS[op] || op, op))
      opSel.value = CONDITION_OPERATORS.includes(cond.operator) ? cond.operator : 'eq'
      cond.operator = opSel.value
      opSel.onchange = () => {
        cond.operator = opSel.value
        renderLiveRuleDiagnostics()
      }

      const valInput = document.createElement('input')
      valInput.dataset.field = 'value'
      valInput.placeholder = '目标值（如 true / 20）'
      valInput.value = cond.value !== undefined && cond.value !== null ? String(cond.value) : ''
      valInput.oninput = () => {
        const raw = valInput.value.trim()
        if (raw === 'true') cond.value = true
        else if (raw === 'false') cond.value = false
        else if (raw !== '' && !Number.isNaN(Number(raw))) cond.value = Number(raw)
        else cond.value = raw
        renderLiveRuleDiagnostics()
      }

      const rmBtn = el('button', '删除')
      rmBtn.type = 'button'
      rmBtn.onclick = () => {
        draftConditions.splice(idx, 1)
        renderConditionsEditor()
        renderLiveRuleDiagnostics()
      }

      row.append(kindSel, targetNode, opSel, valInput, rmBtn)
      conditionsListEl.append(row)
    })
  }

  function renderOverridesEditor() {
    if (!overridesListEl) return
    const doc = session.state.doc
    overridesListEl.replaceChildren()
    if (!draftOverrides.length) {
      overridesListEl.append(el('span', '尚无日程覆盖规则', 't01-muted'))
      return
    }
    draftOverrides.forEach((ovr, idx) => {
      const row = el('div', '', 't03-rule-row t03-override-row')
      row.dataset.overrideIndex = String(idx)

      const charSel = document.createElement('select')
      charSel.dataset.field = 'characterId'
      charSel.add(new Option('选择角色', ''))
      for (const ch of doc?.characters ?? []) charSel.add(new Option(ch.name, ch.id))
      if (ovr.characterId && !Array.from(charSel.options).some(o => o.value === ovr.characterId)) {
        charSel.add(new Option(`悬空角色 (${ovr.characterId})`, ovr.characterId))
      }
      charSel.value = ovr.characterId || ''
      charSel.onchange = () => {
        ovr.characterId = charSel.value
        renderLiveRuleDiagnostics()
      }

      const mapSel = document.createElement('select')
      mapSel.dataset.field = 'mapId'
      mapSel.add(new Option('选择地图', ''))
      for (const m of doc?.maps ?? []) mapSel.add(new Option(m.name, m.id))
      if (ovr.mapId && !Array.from(mapSel.options).some(o => o.value === ovr.mapId)) {
        mapSel.add(new Option(`失效地图 (${ovr.mapId})`, ovr.mapId))
      }
      mapSel.value = ovr.mapId || ''

      const anchorSel = document.createElement('select')
      anchorSel.dataset.field = 'anchorId'
      const fillAnchors = () => {
        anchorSel.replaceChildren(new Option('选择地图锚点', ''))
        const targetMap = (doc?.maps ?? []).find(m => m.id === ovr.mapId)
        for (const obj of (targetMap?.objects ?? []).filter(o => o.kind === 'anchor')) {
          anchorSel.add(new Option(`${obj.label || obj.id} (${obj.x},${obj.y})`, obj.id))
        }
        if (ovr.anchorId && !Array.from(anchorSel.options).some(o => o.value === ovr.anchorId)) {
          anchorSel.add(new Option(`无效锚点 (${ovr.anchorId})`, ovr.anchorId))
        }
        anchorSel.value = ovr.anchorId || ''
      }
      fillAnchors()
      mapSel.onchange = () => {
        ovr.mapId = mapSel.value
        ovr.anchorId = ''
        fillAnchors()
        renderLiveRuleDiagnostics()
      }
      anchorSel.onchange = () => {
        ovr.anchorId = anchorSel.value
        renderLiveRuleDiagnostics()
      }

      const daySel = document.createElement('select')
      daySel.dataset.field = 'day'
      daySel.add(new Option('每日', ''))
      DAYS.forEach((dName, dIdx) => daySel.add(new Option(dName, String(dIdx))))
      daySel.value = Number.isInteger(ovr.day) ? String(ovr.day) : ''
      daySel.onchange = () => {
        ovr.day = daySel.value === '' ? undefined : Number(daySel.value)
        renderLiveRuleDiagnostics()
      }

      const startIn = document.createElement('input')
      startIn.type = 'number'
      startIn.dataset.field = 'startMinute'
      startIn.placeholder = '起(分)'
      startIn.value = String(ovr.startMinute ?? 480)
      startIn.oninput = () => {
        ovr.startMinute = Number(startIn.value)
        renderLiveRuleDiagnostics()
      }

      const endIn = document.createElement('input')
      endIn.type = 'number'
      endIn.dataset.field = 'endMinute'
      endIn.placeholder = '止(分)'
      endIn.value = String(ovr.endMinute ?? 720)
      endIn.oninput = () => {
        ovr.endMinute = Number(endIn.value)
        renderLiveRuleDiagnostics()
      }

      const prioIn = document.createElement('input')
      prioIn.type = 'number'
      prioIn.dataset.field = 'priority'
      prioIn.placeholder = '优先级'
      prioIn.value = String(ovr.priority ?? 10)
      prioIn.oninput = () => {
        ovr.priority = Number(prioIn.value)
        renderLiveRuleDiagnostics()
      }

      const rmBtn = el('button', '删除')
      rmBtn.type = 'button'
      rmBtn.onclick = () => {
        draftOverrides.splice(idx, 1)
        renderOverridesEditor()
        renderLiveRuleDiagnostics()
      }

      row.append(charSel, mapSel, anchorSel, daySel, startIn, endIn, prioIn, rmBtn)
      overridesListEl.append(row)
    })
  }

  function renderAftermathEditors() {
    const doc = session.state.doc

    if (aftermathFlagsListEl) {
      aftermathFlagsListEl.replaceChildren()
      if (!draftAftermathFlags.length) {
        aftermathFlagsListEl.append(el('span', '无标记变更', 't01-muted'))
      } else {
        draftAftermathFlags.forEach((f, idx) => {
          const row = el('div', '', 't03-rule-row')
          const keyIn = document.createElement('input')
          keyIn.dataset.field = 'key'
          keyIn.placeholder = '标记键名'
          keyIn.value = f.key || ''
          keyIn.oninput = () => {
            f.key = keyIn.value
            renderLiveRuleDiagnostics()
          }
          const valIn = document.createElement('input')
          valIn.dataset.field = 'value'
          valIn.placeholder = '值（true/false/数字/文本）'
          valIn.value = f.value === undefined ? 'true' : String(f.value)
          valIn.oninput = () => {
            const raw = valIn.value.trim()
            if (raw === 'true') f.value = true
            else if (raw === 'false') f.value = false
            else if (raw !== '' && !Number.isNaN(Number(raw))) f.value = Number(raw)
            else f.value = raw
            renderLiveRuleDiagnostics()
          }
          const rmBtn = el('button', '删除')
          rmBtn.type = 'button'
          rmBtn.onclick = () => {
            draftAftermathFlags.splice(idx, 1)
            renderAftermathEditors()
            renderLiveRuleDiagnostics()
          }
          row.append(keyIn, valIn, rmBtn)
          aftermathFlagsListEl.append(row)
        })
      }
    }

    if (aftermathAffinityListEl) {
      aftermathAffinityListEl.replaceChildren()
      if (!draftAftermathAffinity.length) {
        aftermathAffinityListEl.append(el('span', '无好感变更', 't01-muted'))
      } else {
        draftAftermathAffinity.forEach((a, idx) => {
          const row = el('div', '', 't03-rule-row')
          const charSel = document.createElement('select')
          charSel.dataset.field = 'characterId'
          charSel.add(new Option('选择角色', ''))
          for (const ch of doc?.characters ?? []) charSel.add(new Option(ch.name, ch.id))
          if (a.characterId && !Array.from(charSel.options).some(o => o.value === a.characterId)) {
            charSel.add(new Option(`悬空角色 (${a.characterId})`, a.characterId))
          }
          charSel.value = a.characterId || ''
          charSel.onchange = () => {
            a.characterId = charSel.value
            renderLiveRuleDiagnostics()
          }
          const deltaIn = document.createElement('input')
          deltaIn.type = 'number'
          deltaIn.step = '1'
          deltaIn.dataset.field = 'delta'
          deltaIn.placeholder = '好感增减（如 10）'
          deltaIn.value = Number.isFinite(a.delta) ? String(a.delta) : ''
          deltaIn.oninput = () => {
            a.delta = deltaIn.value === '' ? NaN : Number(deltaIn.value)
            renderLiveRuleDiagnostics()
          }
          const rmBtn = el('button', '删除')
          rmBtn.type = 'button'
          rmBtn.onclick = () => {
            draftAftermathAffinity.splice(idx, 1)
            renderAftermathEditors()
            renderLiveRuleDiagnostics()
          }
          row.append(charSel, deltaIn, rmBtn)
          aftermathAffinityListEl.append(row)
        })
      }
    }

    if (aftermathRelListEl) {
      aftermathRelListEl.replaceChildren()
      if (!draftAftermathRels.length) {
        aftermathRelListEl.append(el('span', '无关系变更', 't01-muted'))
      } else {
        draftAftermathRels.forEach((r, idx) => {
          const row = el('div', '', 't03-rule-row')
          const mkCharSel = (field, val) => {
            const sel = document.createElement('select')
            sel.dataset.field = field
            sel.add(new Option(field === 'fromId' ? '源角色' : '目标角色', ''))
            for (const ch of doc?.characters ?? []) sel.add(new Option(ch.name, ch.id))
            if (val && !Array.from(sel.options).some(o => o.value === val)) {
              sel.add(new Option(`悬空角色 (${val})`, val))
            }
            sel.value = val || ''
            sel.onchange = () => {
              r[field] = sel.value
              renderLiveRuleDiagnostics()
            }
            return sel
          }
          const labelIn = document.createElement('input')
          labelIn.dataset.field = 'label'
          labelIn.placeholder = '关系变化说明（如 结盟）'
          labelIn.value = r.label || ''
          labelIn.oninput = () => {
            r.label = labelIn.value
            renderLiveRuleDiagnostics()
          }
          const rmBtn = el('button', '删除')
          rmBtn.type = 'button'
          rmBtn.onclick = () => {
            draftAftermathRels.splice(idx, 1)
            renderAftermathEditors()
            renderLiveRuleDiagnostics()
          }
          row.append(mkCharSel('fromId', r.fromId), mkCharSel('targetId', r.targetId), labelIn, rmBtn)
          aftermathRelListEl.append(row)
        })
      }
    }
  }

  function renderLiveRuleDiagnostics() {
    if (!rulesDiagEl) return
    const doc = session.state.doc
    if (!doc || kindSelect.value !== 'planned') {
      rulesDiagEl.replaceChildren()
      rulesDiagEl.hidden = true
      return
    }
    try {
      const draft = buildEventFromForm()
      const res = evaluateEventRules(doc, { ...draft, id: editingId || 'evt_preview' })
      rulesDiagEl.replaceChildren()
      rulesDiagEl.hidden = false
      rulesDiagEl.dataset.ruleStatus = res.status
      if (res.status === 'ready') {
        rulesDiagEl.append(el('div', '剧情规则完整，可参与年表发行。', 't03-ok-note'))
      } else {
        for (const b of res.blockingIssues) {
          const item = el('div', `[阻塞·${b.code}] ${b.reason}`, 't03-issue-block')
          item.dataset.issueCode = b.code
          rulesDiagEl.append(item)
        }
        for (const p of res.pendingPrerequisites) {
          const item = el('div', `[待补·${p.code}] ${p.reason}`, 't03-issue-pending')
          item.dataset.issueCode = p.code
          rulesDiagEl.append(item)
        }
      }
    } catch (err) {
      rulesDiagEl.replaceChildren(el('div', err.message, 't03-issue-block'))
      rulesDiagEl.hidden = false
    }
  }

  function populateFilterControls(doc, index) {
    if (!filterCharSelect) return

    const prevChar = filters.characterId
    filterCharSelect.replaceChildren(new Option('全部人物', ''))
    for (const ch of doc.characters ?? []) {
      filterCharSelect.add(new Option(`${ch.name}${ch.role ? ' · ' + ch.role : ''}`, ch.id))
    }
    filterCharSelect.value = (doc.characters ?? []).some(c => c.id === prevChar) ? prevChar : ''
    filters.characterId = filterCharSelect.value

    const prevMap = filters.mapId
    filterMapSelect.replaceChildren(new Option('全部地图', ''))
    for (const m of doc.maps ?? []) {
      filterMapSelect.add(new Option(m.name, m.id))
    }
    filterMapSelect.value = (doc.maps ?? []).some(m => m.id === prevMap) ? prevMap : ''
    filters.mapId = filterMapSelect.value

    const prevChapter = filters.chapterKey
    filterChapterSelect.replaceChildren(new Option('全部章节', ''))
    for (const ch of index.chapters ?? []) {
      filterChapterSelect.add(new Option(ch.label, ch.key))
    }
    filterChapterSelect.value = (index.chapters ?? []).some(ch => ch.key === prevChapter) ? prevChapter : ''
    filters.chapterKey = filterChapterSelect.value

    filterTimeGroupSelect.value = filters.timeGroup
    filterDateFromInput.value = filters.dateFrom
    filterDateToInput.value = filters.dateTo
    filterQueryInput.value = filters.timeQuery
  }

  function renderEvidenceList() {
    evidenceListEl.replaceChildren()
    if (!draftEvidence.length) {
      evidenceListEl.append(el('span', '尚无绑定证据（可选）', 't01-muted'))
      return
    }
    draftEvidence.forEach((ref, idx) => {
      const row = el('div', '', 't01-evidence-row')
      const openBtn = el('button', `证据 ${idx + 1} · 修订 ${ref.revision} · [${ref.start}, ${ref.end})`)
      openBtn.type = 'button'
      openBtn.onclick = () => reader.open(ref)
      const rmBtn = el('button', '移除')
      rmBtn.type = 'button'
      rmBtn.onclick = () => {
        draftEvidence.splice(idx, 1)
        renderEvidenceList()
      }
      row.append(openBtn, rmBtn)
      evidenceListEl.append(row)
    })
  }

  function populateReferenceSelectors(doc, selectedEvent = null) {
    const currentId = selectedEvent?.id ?? editingId
    const chars = doc.characters ?? []
    const maps = doc.maps ?? []
    const events = doc.events ?? []

    // Participants checkboxes
    const chosenParticipants = new Set(selectedEvent?.participants ?? [])
    participantsBox.replaceChildren()
    if (!chars.length) {
      participantsBox.append(el('span', '尚无已登记人物', 't01-muted'))
    } else {
      for (const ch of chars) {
        const lbl = el('label', '', 't01-check-item')
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.value = ch.id
        cb.dataset.participantId = ch.id
        cb.checked = chosenParticipants.has(ch.id)
        lbl.append(cb, document.createTextNode(`${ch.name}${ch.role ? ' · ' + ch.role : ''} (${ch.id.slice(-6)})`))
        participantsBox.append(lbl)
      }
    }

    // Map selector
    mapSelect.replaceChildren(new Option('（无绑定地图）', ''))
    for (const m of maps) {
      mapSelect.add(new Option(`${m.name} (${m.id.slice(-6)})`, m.id))
    }
    mapSelect.value = selectedEvent?.mapId ?? ''

    // Time anchor selector
    anchorSelect.replaceChildren(new Option('（未指定 / 缺少锚点 -> 待解）', ''))
    for (const ev of events) {
      anchorSelect.add(new Option(`${ev.title} · ${ev.time?.raw ?? '不详'} (${ev.id.slice(-6)})`, ev.id))
    }
    const desiredAnchor = selectedEvent?.time?.anchorId ?? ''
    if (desiredAnchor && !events.some(e => e.id === desiredAnchor)) {
      anchorSelect.add(new Option(`已删除锚点 (${desiredAnchor})`, desiredAnchor))
    }
    anchorSelect.value = desiredAnchor

    // T03 Planned selectors
    if (sourceHistorySelect) {
      sourceHistorySelect.replaceChildren(new Option('（无关联源史实）', ''))
      for (const ev of events.filter(e => e.kind === 'history')) {
        sourceHistorySelect.add(new Option(`${ev.title} (${ev.id.slice(-6)})`, ev.id))
      }
      const shId = selectedEvent?.sourceHistoryId ?? ''
      if (shId && !Array.from(sourceHistorySelect.options).some(o => o.value === shId)) {
        sourceHistorySelect.add(new Option(`已删源史实 (${shId})`, shId))
      }
      sourceHistorySelect.value = shId
    }

    if (triggerAnchorEventSelect) {
      triggerAnchorEventSelect.replaceChildren(new Option('（未选择触发锚点 -> 待补）', ''))
      for (const ev of events) {
        if (ev.id !== currentId) {
          triggerAnchorEventSelect.add(new Option(`${ev.title} (${ev.id.slice(-6)})`, ev.id))
        }
      }
      const taId = selectedEvent?.trigger?.anchorEventId ?? ''
      if (taId && !Array.from(triggerAnchorEventSelect.options).some(o => o.value === taId)) {
        triggerAnchorEventSelect.add(new Option(`无效/已删锚点 (${taId})`, taId))
      }
      triggerAnchorEventSelect.value = taId
    }

    if (foreshadowSpeakerSelect) {
      foreshadowSpeakerSelect.replaceChildren(new Option('（不指定发言人）', ''))
      for (const ch of chars) foreshadowSpeakerSelect.add(new Option(ch.name, ch.id))
      const spId = selectedEvent?.foreshadow?.speakerId ?? ''
      if (spId && !Array.from(foreshadowSpeakerSelect.options).some(o => o.value === spId)) {
        foreshadowSpeakerSelect.add(new Option(`悬空角色 (${spId})`, spId))
      }
      foreshadowSpeakerSelect.value = spId
    }

    if (foreshadowMapSelect) {
      foreshadowMapSelect.replaceChildren(new Option('（不指定地图）', ''))
      for (const m of maps) foreshadowMapSelect.add(new Option(m.name, m.id))
      foreshadowMapSelect.value = selectedEvent?.foreshadow?.mapId ?? ''
    }

    if (announcementChannelSelect && !announcementChannelSelect.options.length) {
      for (const ch of ANNOUNCEMENT_CHANNELS) {
        announcementChannelSelect.add(new Option(ANNOUNCEMENT_CHANNEL_LABELS[ch] || ch, ch))
      }
    }

    // Causes, Effects & Aftermath Unlocks checkboxes (exclude self)
    const chosenCauses = new Set(selectedEvent?.causes ?? [])
    const chosenEffects = new Set(selectedEvent?.effects ?? [])
    const chosenUnlocks = new Set(selectedEvent?.aftermath?.unlockEventIds ?? [])
    causesBox.replaceChildren()
    effectsBox.replaceChildren()
    if (aftermathUnlocksBox) aftermathUnlocksBox.replaceChildren()

    const otherEvents = events.filter(ev => ev.id !== currentId)
    if (!otherEvents.length) {
      causesBox.append(el('span', '暂无其他事件可选', 't01-muted'))
      effectsBox.append(el('span', '暂无其他事件可选', 't01-muted'))
      if (aftermathUnlocksBox) aftermathUnlocksBox.append(el('span', '暂无其他事件可选', 't01-muted'))
    } else {
      for (const ev of otherEvents) {
        const cLbl = el('label', '', 't01-check-item')
        const cCb = document.createElement('input')
        cCb.type = 'checkbox'
        cCb.value = ev.id
        cCb.dataset.causeId = ev.id
        cCb.checked = chosenCauses.has(ev.id)
        cLbl.append(cCb, document.createTextNode(ev.title))
        causesBox.append(cLbl)

        const eLbl = el('label', '', 't01-check-item')
        const eCb = document.createElement('input')
        eCb.type = 'checkbox'
        eCb.value = ev.id
        eCb.dataset.effectId = ev.id
        eCb.checked = chosenEffects.has(ev.id)
        eLbl.append(eCb, document.createTextNode(ev.title))
        effectsBox.append(eLbl)

        if (aftermathUnlocksBox) {
          const uLbl = el('label', '', 't01-check-item')
          const uCb = document.createElement('input')
          uCb.type = 'checkbox'
          uCb.value = ev.id
          uCb.dataset.unlockEventId = ev.id
          uCb.checked = chosenUnlocks.has(ev.id)
          uCb.onchange = () => renderLiveRuleDiagnostics()
          uLbl.append(uCb, document.createTextNode(ev.title))
          aftermathUnlocksBox.append(uLbl)
        }
      }
    }

    addEvidenceBtn.disabled = !(doc.sources?.some(s => s.segments?.length))
  }

  function applyTimeHintToForm(hint) {
    if (!hint) return
    timeTypeSelect.value = hint.type || 'unknown'
    if (hint.raw) timeRawInput.value = hint.raw
    precisionSelect.value = hint.precision || 'unknown'
    exactYear.value = hint.date?.year ?? ''
    exactMonth.value = hint.date?.month ?? ''
    exactDay.value = hint.date?.day ?? ''
    exactHour.value = hint.date?.hour ?? ''
    startYear.value = hint.start?.year ?? ''
    startMonth.value = hint.start?.month ?? ''
    startDay.value = hint.start?.day ?? ''
    endYear.value = hint.end?.year ?? ''
    endMonth.value = hint.end?.month ?? ''
    endDay.value = hint.end?.day ?? ''
    if (hint.type === 'relative') {
      relDirSelect.value = hint.relation || 'after'
      offsetVagueInput.checked = Boolean(hint.offset?.vague || hint.offset?.amount == null)
      offsetAmountInput.value = offsetVagueInput.checked ? '' : String(hint.offset.amount)
      offsetUnitSelect.value = hint.offset?.unit || (offsetVagueInput.checked ? 'vague' : 'day')
    }
    syncTimeBoxes()
  }

  function loadPlannedFieldsIntoForm(evt) {
    const tr = evt?.trigger ?? null
    if (triggerModeSelect) triggerModeSelect.value = tr?.mode ?? ''
    if (triggerFixedDayInput) triggerFixedDayInput.value = tr?.day ?? ''
    if (triggerPeriodDaysInput) triggerPeriodDaysInput.value = tr?.intervalDays ?? ''
    if (triggerStartDayInput) triggerStartDayInput.value = tr?.startDay ?? ''
    if (triggerAnchorOffsetInput) triggerAnchorOffsetInput.value = tr?.offsetDays ?? '0'
    if (triggerLogicSelect) triggerLogicSelect.value = tr?.logic ?? 'all'
    draftConditions = Array.isArray(tr?.conditions) ? tr.conditions.map(c => ({ ...c })) : []

    const f = evt?.foreshadow ?? null
    if (foreshadowEnabledInput) foreshadowEnabledInput.checked = Boolean(f && f.enabled !== false)
    if (foreshadowLeadDaysInput) foreshadowLeadDaysInput.value = f?.leadDays ?? ''
    if (foreshadowTextInput) foreshadowTextInput.value = f?.text ?? ''

    const a = evt?.announcement ?? null
    if (announcementEnabledInput) announcementEnabledInput.checked = Boolean(a && a.enabled !== false)
    if (announcementChannelSelect) announcementChannelSelect.value = a?.channel ?? 'town'
    if (announcementLeadDaysInput) announcementLeadDaysInput.value = a?.leadDays ?? ''
    if (announcementTitleInput) announcementTitleInput.value = a?.title ?? ''
    if (announcementTextInput) announcementTextInput.value = a?.text ?? ''

    draftOverrides = Array.isArray(evt?.overrides) ? evt.overrides.map(o => ({ ...o })) : []

    const af = evt?.aftermath ?? null
    if (aftermathSummaryInput) aftermathSummaryInput.value = af?.summary ?? ''
    draftAftermathFlags = Array.isArray(af?.setFlags) ? af.setFlags.map(x => ({ ...x })) : []
    draftAftermathAffinity = Array.isArray(af?.affinityChanges) ? af.affinityChanges.map(x => ({ ...x })) : []
    draftAftermathRels = Array.isArray(af?.relationshipChanges) ? af.relationshipChanges.map(x => ({ ...x })) : []

    renderConditionsEditor()
    renderOverridesEditor()
    renderAftermathEditors()
    syncPlannedSectionVisibility()
    renderLiveRuleDiagnostics()
  }

  function loadEventIntoForm(evt, { isNewDraft = false } = {}) {
    const doc = session.state.doc
    editingId = isNewDraft ? null : (evt?.id ?? null)
    titleInput.value = evt?.title ?? ''
    kindSelect.value = evt?.kind ?? 'history'
    locationInput.value = evt?.locationText ?? ''
    draftEvidence = Array.isArray(evt?.evidence) ? evt.evidence.map(e => ({ ...e })) : []

    populateReferenceSelectors(doc, evt)

    if (evt?.time) {
      applyTimeHintToForm(evt.time)
      if (evt.time.type === 'relative') {
        anchorSelect.value = evt.time.anchorId ?? ''
      }
    } else {
      timeTypeSelect.value = 'exact'
      timeRawInput.value = ''
      precisionSelect.value = 'day'
      exactYear.value = exactMonth.value = exactDay.value = exactHour.value = ''
      startYear.value = startMonth.value = startDay.value = ''
      endYear.value = endMonth.value = endDay.value = ''
      anchorSelect.value = ''
      relDirSelect.value = 'after'
      offsetAmountInput.value = '1'
      offsetUnitSelect.value = 'day'
      offsetVagueInput.checked = false
      syncTimeBoxes()
    }

    loadPlannedFieldsIntoForm(evt)

    deleteBtn.disabled = !editingId
    renderEvidenceList()
    if (isNewDraft && evt?.sourceHistoryId) {
      statusEl.textContent = `已从史实生成独立剧情草稿（源史实 ID: ${evt.sourceHistoryId}，不改动原史实），请配置触发规则后保存`
    } else {
      statusEl.textContent = editingId ? `正在编辑事件：${evt.title}（ID: ${evt.id}）` : '新建年表事件'
    }

    for (const card of dialog.querySelectorAll('.t01-event-card')) {
      card.classList.toggle('is-selected', Boolean(editingId && card.dataset.eventId === editingId))
    }
  }

  function buildEventFromForm() {
    const type = timeTypeSelect.value
    const raw = timeRawInput.value.trim()
    const precision = precisionSelect.value

    let time
    if (type === 'exact') {
      const date = {}
      const y = parseOptionalInt(exactYear.value)
      const m = parseOptionalInt(exactMonth.value)
      const d = parseOptionalInt(exactDay.value)
      const h = parseOptionalInt(exactHour.value)
      if (Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d) || Number.isNaN(h)) {
        throw new Error('绝对时间字段必须为整数或留空')
      }
      if (y !== undefined) date.year = y
      if (m !== undefined) date.month = m
      if (d !== undefined) date.day = d
      if (h !== undefined) date.hour = h
      time = { type: 'exact', raw, precision, date }
    } else if (type === 'range') {
      const start = {}
      const end = {}
      const sy = parseOptionalInt(startYear.value)
      const sm = parseOptionalInt(startMonth.value)
      const sd = parseOptionalInt(startDay.value)
      const ey = parseOptionalInt(endYear.value)
      const em = parseOptionalInt(endMonth.value)
      const ed = parseOptionalInt(endDay.value)
      if ([sy, sm, sd, ey, em, ed].some(Number.isNaN)) {
        throw new Error('区间时间字段必须为整数或留空')
      }
      if (sy !== undefined) start.year = sy
      if (sm !== undefined) start.month = sm
      if (sd !== undefined) start.day = sd
      if (ey !== undefined) end.year = ey
      if (em !== undefined) end.month = em
      if (ed !== undefined) end.day = ed
      time = { type: 'range', raw, precision, start, end }
    } else if (type === 'relative') {
      const vague = Boolean(offsetVagueInput.checked)
      let amount = null
      if (!vague) {
        const parsed = parseOptionalInt(offsetAmountInput.value)
        if (parsed === undefined || Number.isNaN(parsed) || parsed < 0) {
          throw new Error('非模糊相对偏移请填写非负整数，或勾选「模糊偏移」')
        }
        amount = parsed
      }
      time = {
        type: 'relative',
        raw,
        precision: vague ? 'vague' : precision,
        anchorId: anchorSelect.value || null,
        relation: relDirSelect.value,
        offset: {
          amount,
          unit: offsetUnitSelect.value,
          vague
        }
      }
    } else {
      time = { type: 'unknown', raw: raw || '不详', precision: 'unknown' }
    }

    const participants = Array.from(participantsBox.querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value)
    const causes = Array.from(causesBox.querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value)
    const effects = Array.from(effectsBox.querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value)

    const out = {
      ...(editingId ? { id: editingId } : {}),
      title: titleInput.value.trim(),
      kind: kindSelect.value,
      time,
      participants,
      mapId: mapSelect.value || undefined,
      locationText: locationInput.value.trim() || undefined,
      causes,
      effects,
      evidence: draftEvidence.map(e => ({ ...e }))
    }

    if (out.kind === 'planned') {
      if (sourceHistorySelect?.value) out.sourceHistoryId = sourceHistorySelect.value

      const mode = triggerModeSelect?.value || ''
      if (mode) {
        const trigger = { mode }
        if (mode === 'fixed_day') {
          const dayVal = triggerFixedDayInput?.value?.trim() ?? ''
          trigger.day = dayVal === '' ? null : Number(dayVal)
        } else if (mode === 'recurring') {
          const pVal = triggerPeriodDaysInput?.value?.trim() ?? ''
          trigger.intervalDays = pVal === '' ? null : Number(pVal)
          const sVal = triggerStartDayInput?.value?.trim() ?? ''
          if (sVal !== '') trigger.startDay = Number(sVal)
        } else if (mode === 'anchored') {
          trigger.anchorEventId = triggerAnchorEventSelect?.value || null
          const oVal = triggerAnchorOffsetInput?.value?.trim() ?? ''
          trigger.offsetDays = oVal === '' ? 0 : Number(oVal)
        }
        if (mode === 'condition' || draftConditions.length > 0) {
          trigger.logic = triggerLogicSelect?.value === 'any' ? 'any' : 'all'
          trigger.conditions = draftConditions.map(c => ({ ...c }))
        }
        out.trigger = trigger
      }

      if (foreshadowEnabledInput?.checked) {
        const leadVal = foreshadowLeadDaysInput?.value?.trim() ?? ''
        out.foreshadow = {
          enabled: true,
          text: foreshadowTextInput?.value?.trim() ?? '',
          ...(leadVal !== '' ? { leadDays: Number(leadVal) } : {}),
          ...(foreshadowSpeakerSelect?.value ? { speakerId: foreshadowSpeakerSelect.value } : {}),
          ...(foreshadowMapSelect?.value ? { mapId: foreshadowMapSelect.value } : {})
        }
      }

      if (announcementEnabledInput?.checked) {
        const leadVal = announcementLeadDaysInput?.value?.trim() ?? ''
        out.announcement = {
          enabled: true,
          channel: announcementChannelSelect?.value || 'town',
          ...(announcementTitleInput?.value?.trim() ? { title: announcementTitleInput.value.trim() } : {}),
          text: announcementTextInput?.value?.trim() ?? '',
          ...(leadVal !== '' ? { leadDays: Number(leadVal) } : {})
        }
      }

      if (draftOverrides.length > 0) {
        out.overrides = draftOverrides.map(o => ({ ...o }))
      }

      const unlockEventIds = aftermathUnlocksBox
        ? Array.from(aftermathUnlocksBox.querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value)
        : []
      const summary = aftermathSummaryInput?.value?.trim() || ''
      if (
        summary ||
        draftAftermathFlags.length ||
        draftAftermathAffinity.length ||
        draftAftermathRels.length ||
        unlockEventIds.length
      ) {
        out.aftermath = {
          ...(summary ? { summary } : {}),
          ...(draftAftermathFlags.length ? { setFlags: draftAftermathFlags.map(f => ({ ...f })) } : {}),
          ...(draftAftermathAffinity.length ? { affinityChanges: draftAftermathAffinity.map(a => ({ ...a })) } : {}),
          ...(draftAftermathRels.length ? { relationshipChanges: draftAftermathRels.map(r => ({ ...r })) } : {}),
          ...(unlockEventIds.length ? { unlockEventIds } : {})
        }
      }
    }

    return out
  }

  function refreshTokenAfterCommit() {
    if (task) session.endJob(task.token)
    task = session.beginJob('timeline')
  }

  function commitManualReorder(sourceEventId, target, position = 'before') {
    if (!isActive()) {
      statusEl.textContent = '工程状态已变化，请关闭并重新打开年表面板'
      return
    }
    try {
      const res = reorderUndeterminedEvent(session.state.doc, sourceEventId, target, {
        position,
        projectId: task.token.projectId
      })
      if (!res.changed) return
      apply(res.doc)
      refreshTokenAfterCommit()
      renderOverview()
      statusEl.textContent = '已调整未定事件的手工排序（未写入任何日期）'
      if (onStatus) onStatus('已更新未定事件手工排序，请保存工程')
    } catch (error) {
      statusEl.textContent = error.message
    }
  }

  function renderEventCard(res, doc, index, ruleEval, { isUnknownGroup = false, groupIndex = 0, groupLength = 0 } = {}) {
    const evt = res.event
    const card = el('div', '', `t01-event-card t01-status-${res.status}`)
    card.dataset.eventId = evt.id
    card.dataset.status = res.status
    card.dataset.eventKind = evt.kind
    card.dataset.ruleStatus = ruleEval?.status ?? 'ready'
    if (editingId && evt.id === editingId) card.classList.add('is-selected')

    // Drag-and-drop manual ordering ONLY for undetermined (`unknown`) group!
    if (isUnknownGroup) {
      card.draggable = true
      card.dataset.manualRank = String(groupIndex)
      card.classList.add('t02-draggable')
      card.addEventListener('dragstart', e => {
        draggingUnknownId = evt.id
        card.classList.add('is-dragging')
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', evt.id)
        }
      })
      card.addEventListener('dragover', e => {
        if (!draggingUnknownId || draggingUnknownId === evt.id) return
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
        card.classList.add('is-drag-over')
      })
      card.addEventListener('dragleave', () => {
        card.classList.remove('is-drag-over')
      })
      card.addEventListener('drop', e => {
        e.preventDefault()
        card.classList.remove('is-drag-over')
        const sourceId = draggingUnknownId || e.dataTransfer?.getData('text/plain')
        draggingUnknownId = null
        if (!sourceId || sourceId === evt.id) return
        const currentIds = index.resolved.unknown.map(item => item.eventId)
        const srcIdx = currentIds.indexOf(sourceId)
        const dstIdx = currentIds.indexOf(evt.id)
        const position = srcIdx >= 0 && dstIdx >= 0 && srcIdx < dstIdx ? 'after' : 'before'
        commitManualReorder(sourceId, evt.id, position)
      })
      card.addEventListener('dragend', () => {
        draggingUnknownId = null
        card.classList.remove('is-dragging')
        for (const n of unknownEl.querySelectorAll('.is-drag-over')) n.classList.remove('is-drag-over')
      })
    } else {
      card.draggable = false
    }

    const top = el('div', '', 't01-event-top')
    const titleBtn = el('button', evt.title, 't01-event-title')
    titleBtn.type = 'button'
    titleBtn.onclick = () => loadEventIntoForm(evt)

    const kindBadge = el(
      'span',
      evt.kind === 'history' ? '史实' : '剧情计划',
      evt.kind === 'history' ? 't03-kind-badge is-history' : 't03-kind-badge is-planned'
    )
    const badge = el('span', res.displayText, 't01-badge')
    top.append(kindBadge, titleBtn, badge)

    if (evt.kind === 'planned' && ruleEval) {
      const rBadge = el(
        'span',
        ruleEval.status === 'blocked'
          ? `阻塞 (${ruleEval.blockingIssues.length})`
          : ruleEval.status === 'pending'
            ? `待补 (${ruleEval.pendingPrerequisites.length})`
            : '可发布',
        `t03-rule-badge is-${ruleEval.status}`
      )
      top.append(rBadge)
    }

    if (isUnknownGroup) {
      const sortBtns = el('span', '', 't02-sort-controls')
      const upBtn = el('button', '↑', 't02-mini-btn')
      upBtn.type = 'button'
      upBtn.title = '手工上移（不改日期）'
      upBtn.dataset.action = 'move-up'
      upBtn.disabled = groupIndex <= 0
      upBtn.onclick = () => commitManualReorder(evt.id, Math.max(0, groupIndex - 1))

      const downBtn = el('button', '↓', 't02-mini-btn')
      downBtn.type = 'button'
      downBtn.title = '手工下移（不改日期）'
      downBtn.dataset.action = 'move-down'
      downBtn.disabled = groupIndex >= groupLength - 1
      downBtn.onclick = () => commitManualReorder(evt.id, Math.min(groupLength - 1, groupIndex + 1))

      sortBtns.append(upBtn, downBtn)
      top.append(sortBtns)
    }

    card.append(top)

    const metaParts = [`原文时间：${res.raw}`]
    const chs = index.eventChaptersById.get(evt.id) ?? []
    if (chs.length) {
      metaParts.push(`章节：${chs.map(c => c.title).join('、')}`)
    }
    const locParts = []
    if (evt.mapId) locParts.push(doc.maps.find(m => m.id === evt.mapId)?.name ?? evt.mapId)
    if (evt.locationText) locParts.push(evt.locationText)
    if (locParts.length) metaParts.push(`地点：${locParts.join(' · ')}`)
    if (evt.causes?.length) {
      const causeNames = evt.causes.map(id => doc.events.find(e => e.id === id)?.title ?? id).join('、')
      metaParts.push(`前因：${causeNames}`)
    }
    if (evt.effects?.length) {
      const effNames = evt.effects.map(id => doc.events.find(e => e.id === id)?.title ?? id).join('、')
      metaParts.push(`后果：${effNames}`)
    }
    card.append(el('div', metaParts.join(' ｜ '), 't01-meta'))

    // Bidirectional jump chips: Event -> Character, Event -> Map, Event -> Source Evidence (T02)
    const linksBar = el('div', '', 't02-links-bar')
    for (const pid of evt.participants ?? []) {
      const ch = doc.characters.find(c => c.id === pid)
      const btn = el('button', `人物：${ch?.name ?? pid}`, 't02-link-chip t02-link-char')
      btn.type = 'button'
      btn.dataset.jumpCharacterId = pid
      btn.onclick = () => {
        if (onOpenCharacter) onOpenCharacter(pid)
      }
      linksBar.append(btn)
    }
    if (evt.mapId) {
      const m = doc.maps.find(item => item.id === evt.mapId)
      const mapBtn = el('button', `地图：${m?.name ?? evt.mapId}`, 't02-link-chip t02-link-map')
      mapBtn.type = 'button'
      mapBtn.dataset.jumpMapId = evt.mapId
      mapBtn.onclick = () => {
        if (onFocusMap) onFocusMap(evt.mapId)
      }
      linksBar.append(mapBtn)
    }
    for (let i = 0; i < (evt.evidence?.length ?? 0); i++) {
      const ref = evt.evidence[i]
      const srcBtn = el('button', `来源 ${i + 1} · [${ref.start}, ${ref.end})`, 't02-link-chip t02-link-source')
      srcBtn.type = 'button'
      srcBtn.dataset.evidenceIndex = String(i)
      srcBtn.onclick = () => reader.open(ref)
      linksBar.append(srcBtn)
    }
    if (linksBar.childElementCount > 0) {
      card.append(linksBar)
    }

    if (res.reason) {
      card.append(el('div', res.reason, 't01-reason'))
    }
    if (evt.kind === 'planned' && ruleEval && ruleEval.status !== 'ready') {
      const msg = ruleEval.blockingIssues[0]?.reason || ruleEval.pendingPrerequisites[0]?.reason
      if (msg) {
        card.append(el('div', `${ruleEval.status === 'blocked' ? '[阻塞发布]' : '[待补前提]'} ${msg}`, ruleEval.status === 'blocked' ? 't03-card-block' : 't03-card-pending'))
      }
    }
    return card
  }

  function renderOverview() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return

    const index = buildTimelineIndex(doc)
    const rulesEval = evaluateTimelineRules(doc)
    populateFilterControls(doc, index)

    // 1) Event candidates from sources
    candidatesEl.replaceChildren()
    const cands = listEventCandidatesFromDoc(doc)
    if (importAllBtn) importAllBtn.disabled = !cands.length
    if (!cands.length) {
      candidatesEl.append(el('p', '当前原文库暂无事件候选（可先在原文库解析，或直接在右侧手工新建事件）。', 't01-muted'))
    } else {
      for (const cand of cands) {
        const row = el('div', '', 't01-cand-row')
        row.dataset.candidateId = cand.candidateId
        const info = el('span', `${cand.rawSentence}（识别提示：${cand.timeHint.raw} / ${cand.timeHint.type}）`)
        const loadBtn = el('button', '载入表单')
        loadBtn.type = 'button'
        loadBtn.onclick = () => {
          editingId = null
          titleInput.value = cand.title
          kindSelect.value = 'history'
          locationInput.value = ''
          draftEvidence = cand.evidence.map(e => ({ ...e }))
          populateReferenceSelectors(session.state.doc, null)
          applyTimeHintToForm(cand.timeHint)
          loadPlannedFieldsIntoForm(null)
          deleteBtn.disabled = true
          renderEvidenceList()
          statusEl.textContent = `已从原文候选载入「${cand.title}」，保留原句与证据，请确认锚点后保存`
        }
        row.append(info, loadBtn)
        candidatesEl.append(row)
      }
    }

    // 2) Filtered view over full semantic timeline
    const filtered = filterTimelineEvents(doc, filters, index)
    const resolved = filtered.resolved
    countsEl.dataset.total = String(resolved.counts.total)
    countsEl.dataset.matched = String(filtered.counts.matched)
    countsEl.dataset.ordered = String(filtered.counts.ordered)
    countsEl.dataset.relativeOnly = String(filtered.counts.relativeOnly)
    countsEl.dataset.pending = String(filtered.counts.pendingResolution)
    countsEl.dataset.unknown = String(filtered.counts.unknown)
    countsEl.dataset.cycles = String(resolved.counts.cycles)
    countsEl.dataset.ruleBlocked = String(rulesEval.counts.blocked)
    countsEl.dataset.rulePending = String(rulesEval.counts.pending)
    const filterSuffix = filtered.counts.matched !== resolved.counts.total
      ? `（筛选命中 ${filtered.counts.matched} / ${resolved.counts.total}）`
      : ''
    countsEl.textContent = `事件总数 ${resolved.counts.total}${filterSuffix} · 史实 ${rulesEval.counts.history} / 剧情 ${rulesEval.counts.planned} · 已确定时间序 ${filtered.counts.ordered} · 仅相对/部分 ${filtered.counts.relativeOnly} · 待解 ${filtered.counts.pendingResolution} · 未定/不详 ${filtered.counts.unknown} · 规则待补 ${rulesEval.counts.pending} / 阻塞 ${rulesEval.counts.blocked}`

    diagnosticsEl.replaceChildren()
    if (!resolved.issues.length) {
      diagnosticsEl.hidden = true
    } else {
      diagnosticsEl.hidden = false
      for (const issue of resolved.issues) {
        const p = el('p', `[${issue.code}] ${issue.message}`, issue.code.includes('CYCLE') ? 't01-diag-cycle' : 't01-diag-warn')
        p.dataset.issueCode = issue.code
        diagnosticsEl.append(p)
      }
    }

    const fillGroup = (container, items, emptyText, isUnknownGroup = false) => {
      container.replaceChildren()
      if (!items.length) {
        container.append(el('p', emptyText, 't01-muted'))
      } else {
        items.forEach((item, idx) => {
          container.append(renderEventCard(item, doc, index, rulesEval.byEventId.get(item.eventId), {
            isUnknownGroup,
            groupIndex: idx,
            groupLength: items.length
          }))
        })
      }
    }

    fillGroup(orderedEl, filtered.ordered, '暂无匹配的已确定日期事件', false)
    fillGroup(relativeEl, filtered.relativeOnly, '暂无匹配的仅相对/部分日期事件', false)
    fillGroup(pendingEl, filtered.pendingResolution, '暂无匹配的待解（缺锚或循环引用）事件', false)
    fillGroup(unknownEl, filtered.unknown, '暂无匹配的未定 / 不详事件', true)
  }

  function close() {
    reader.close()
    if (task) {
      session.cancelJob(task.token)
      task = null
    }
    editingId = null
    draftEvidence = []
    draftConditions = []
    draftOverrides = []
    draftAftermathFlags = []
    draftAftermathAffinity = []
    draftAftermathRels = []
    draggingUnknownId = null
    if (dialog?.open) dialog.close()
  }

  function open(options = {}) {
    if (!session.state.doc || session.state.doc.format !== 2) return
    close()
    task = session.beginJob('timeline')

    if (options.resetFilters) {
      filters = {
        characterId: '',
        mapId: '',
        chapterKey: '',
        timeGroup: '',
        dateFrom: '',
        dateTo: '',
        timeQuery: ''
      }
    }
    if (typeof options.characterId === 'string') filters.characterId = options.characterId
    if (typeof options.mapId === 'string') filters.mapId = options.mapId
    if (typeof options.chapterKey === 'string') filters.chapterKey = options.chapterKey

    const targetEvent = options.eventId
      ? session.state.doc.events.find(e => e.id === options.eventId) ?? null
      : null
    editingId = targetEvent?.id ?? null

    renderOverview()
    loadEventIntoForm(targetEvent)
    dialog.showModal()
  }

  // Wire filter controls
  const onFilterChange = () => {
    filters = {
      characterId: filterCharSelect?.value ?? '',
      mapId: filterMapSelect?.value ?? '',
      chapterKey: filterChapterSelect?.value ?? '',
      timeGroup: filterTimeGroupSelect?.value ?? '',
      dateFrom: filterDateFromInput?.value ?? '',
      dateTo: filterDateToInput?.value ?? '',
      timeQuery: filterQueryInput?.value ?? ''
    }
    renderOverview()
  }
  if (filterCharSelect) filterCharSelect.onchange = onFilterChange
  if (filterMapSelect) filterMapSelect.onchange = onFilterChange
  if (filterChapterSelect) filterChapterSelect.onchange = onFilterChange
  if (filterTimeGroupSelect) filterTimeGroupSelect.onchange = onFilterChange
  if (filterDateFromInput) filterDateFromInput.oninput = onFilterChange
  if (filterDateToInput) filterDateToInput.oninput = onFilterChange
  if (filterQueryInput) filterQueryInput.oninput = onFilterChange
  if (filterResetBtn) {
    filterResetBtn.onclick = () => {
      filters = {
        characterId: '',
        mapId: '',
        chapterKey: '',
        timeGroup: '',
        dateFrom: '',
        dateTo: '',
        timeQuery: ''
      }
      renderOverview()
    }
  }

  if (importAllBtn) {
    importAllBtn.onclick = () => {
      if (!isActive()) {
        statusEl.textContent = '工程状态已变化，请关闭并重新打开年表面板'
        return
      }
      try {
        const res = importEventCandidates(session.state.doc, null, task.token.projectId)
        if (res.created.length > 0 || res.updated.length > 0) {
          apply(res.doc)
          refreshTokenAfterCommit()
          renderOverview()
          if (editingId) {
            loadEventIntoForm(session.state.doc.events.find(e => e.id === editingId) ?? null)
          } else if (res.created[0]) {
            loadEventIntoForm(res.created[0])
          }
          const msg = `导入完成：新增 ${res.created.length} 条，合并补充 ${res.updated.length} 条，跳过重复 ${res.skipped.length} 条（当前共 ${res.totalEvents} 条）`
          statusEl.textContent = msg
          if (onStatus) onStatus(msg)
        } else {
          const msg = `重复导入核对完成：新增 0 条，跳过已存在 ${res.skipped.length} 条（未新增重复事件）`
          statusEl.textContent = msg
          if (onStatus) onStatus(msg)
        }
      } catch (error) {
        statusEl.textContent = error.message
      }
    }
  }

  if (releaseOpenBtn) {
    releaseOpenBtn.onclick = () => {
      if (onOpenRelease) {
        close()
        onOpenRelease()
      }
    }
  }

  // T03: Generate independent planned draft from current history event
  if (draftFromHistoryBtn) {
    draftFromHistoryBtn.onclick = () => {
      if (!editingId) return
      try {
        const draft = createPlannedDraftFromHistory(session.state.doc, editingId)
        loadEventIntoForm(draft, { isNewDraft: true })
      } catch (error) {
        statusEl.textContent = error.message
      }
    }
  }

  kindSelect.onchange = () => {
    syncPlannedSectionVisibility()
    renderLiveRuleDiagnostics()
  }
  if (triggerModeSelect) {
    triggerModeSelect.onchange = () => {
      syncTriggerBoxes()
      renderLiveRuleDiagnostics()
    }
  }
  for (const input of [
    triggerFixedDayInput, triggerPeriodDaysInput, triggerStartDayInput,
    triggerAnchorEventSelect, triggerAnchorOffsetInput, triggerLogicSelect,
    sourceHistorySelect, foreshadowEnabledInput, foreshadowLeadDaysInput,
    foreshadowSpeakerSelect, foreshadowMapSelect, foreshadowTextInput,
    announcementEnabledInput, announcementChannelSelect, announcementLeadDaysInput,
    announcementTitleInput, announcementTextInput, aftermathSummaryInput
  ]) {
    if (!input) continue
    input.addEventListener('change', renderLiveRuleDiagnostics)
    input.addEventListener('input', renderLiveRuleDiagnostics)
  }

  if (addConditionBtn) {
    addConditionBtn.onclick = () => {
      draftConditions.push({ id: `cond_${draftConditions.length + 1}`, kind: 'flag', key: '', operator: 'eq', value: true })
      renderConditionsEditor()
      renderLiveRuleDiagnostics()
    }
  }
  if (addOverrideBtn) {
    addOverrideBtn.onclick = () => {
      draftOverrides.push({
        id: `ovr_${draftOverrides.length + 1}`,
        characterId: '',
        mapId: '',
        anchorId: '',
        startMinute: 480,
        endMinute: 720,
        priority: 10
      })
      renderOverridesEditor()
      renderLiveRuleDiagnostics()
    }
  }
  if (addAftermathFlagBtn) {
    addAftermathFlagBtn.onclick = () => {
      draftAftermathFlags.push({ key: '', value: true })
      renderAftermathEditors()
      renderLiveRuleDiagnostics()
    }
  }
  if (addAftermathAffinityBtn) {
    addAftermathAffinityBtn.onclick = () => {
      draftAftermathAffinity.push({ characterId: '', delta: 10 })
      renderAftermathEditors()
      renderLiveRuleDiagnostics()
    }
  }
  if (addAftermathRelBtn) {
    addAftermathRelBtn.onclick = () => {
      draftAftermathRels.push({ fromId: '', targetId: '', label: '' })
      renderAftermathEditors()
      renderLiveRuleDiagnostics()
    }
  }

  timeTypeSelect.onchange = syncTimeBoxes
  offsetVagueInput.onchange = syncTimeBoxes

  parseHintBtn.onclick = () => {
    const raw = timeRawInput.value.trim()
    const hint = parseRawTimeHint(raw)
    applyTimeHintToForm(hint)
    statusEl.textContent = `已按原文「${hint.raw}」更新提示（类型：${hint.type}，精度：${hint.precision}），未补全未知年份或模糊偏移`
  }

  addEvidenceBtn.onclick = () => {
    if (!isActive()) {
      statusEl.textContent = '工程状态已变化，请关闭并重新打开年表面板'
      return
    }
    reader.open(null, ref => {
      if (!draftEvidence.some(e => JSON.stringify(e) === JSON.stringify(ref))) {
        draftEvidence.push(ref)
      }
      renderEvidenceList()
    })
  }

  newBtn.onclick = () => loadEventIntoForm(null)

  saveBtn.onclick = async () => {
    if (!isActive()) {
      statusEl.textContent = '工程或版本已变化，请关闭并重新打开年表面板'
      return
    }
    try {
      const eventInput = buildEventFromForm()

      // T02: If editing an existing event and removing one or more participants, show impact list first!
      if (editingId && confirmImpact) {
        const prevEvent = session.state.doc.events.find(e => e.id === editingId)
        const nextPartSet = new Set(eventInput.participants ?? [])
        const removedIds = (prevEvent?.participants ?? []).filter(pid => !nextPartSet.has(pid))
        if (removedIds.length > 0) {
          const impact = analyzeParticipantRemovalImpact(session.state.doc, editingId, removedIds)
          const lines = impact.removed.map(
            item => `人物「${item.characterName}」将取消与事件「${impact.eventTitle}」的双向关联（该人物关联事件数 ${item.totalLinkedEventsBefore} → ${item.totalLinkedEventsAfter}）`
          )
          if (impact.willHaveZeroParticipants) {
            lines.push(`事件「${impact.eventTitle}」移除后将不再包含任何参与人物`)
          }
          const ok = await confirmImpact({
            title: '确认移除事件参与者（影响清单）',
            summary: `即将从事件「${impact.eventTitle}」移除 ${impact.removed.length} 位参与者，确认后可通过主界面「撤销」恢复。`,
            lines,
            confirmText: '确认移除并保存'
          })
          if (!ok || !isActive()) {
            statusEl.textContent = '已取消移除参与者'
            return
          }
        }
      }

      const { doc: nextDoc, event: savedEvt } = upsertTimelineEvent(
        session.state.doc,
        eventInput,
        task.token.projectId
      )
      apply(nextDoc)
      refreshTokenAfterCommit()
      renderOverview()
      loadEventIntoForm(savedEvt)
      statusEl.textContent = `已保存事件「${savedEvt.title}」，请保存工程`
      if (onStatus) onStatus(`已更新年表事件「${savedEvt.title}」，请保存工程`)
    } catch (error) {
      statusEl.textContent = error.message
    }
  }

  deleteBtn.onclick = () => {
    if (!editingId) return
    if (!isActive()) {
      statusEl.textContent = '工程或版本已变化，请关闭并重新打开年表面板'
      return
    }
    try {
      const deletedTitle = titleInput.value.trim() || editingId
      const nextDoc = removeTimelineEvent(session.state.doc, editingId, task.token.projectId)
      apply(nextDoc)
      refreshTokenAfterCommit()
      renderOverview()
      loadEventIntoForm(null)
      statusEl.textContent = `已删除事件「${deletedTitle}」（依赖该锚点的相对事件已自动转为待解）`
      if (onStatus) onStatus(`已删除年表事件「${deletedTitle}」，请保存工程`)
    } catch (error) {
      statusEl.textContent = error.message
    }
  }

  closeBtn.onclick = dialog.oncancel = close

  return { open, close }
}
