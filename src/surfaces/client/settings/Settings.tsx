import React, { useCallback, useId } from 'react'
import { MAX_EXPLANATION_INSTRUCTION_LENGTH } from '../../../shared/explanation-template.js'
import type { EngineJson, EngineKind } from '../../../engines/spi/index.js'
import { DshModelSettings } from './DshModelSettings.js'
import { EngineConfigurationFields } from './EngineConfigurationFields.js'
import { settingsLocales, type SettingsLocaleKey } from './locales.js'
import {
  fieldHints, fields, modelEngines, modelRouteKeys, promptFields, useSettingsEditor,
  type ConfigForm, type ConfigFormSnapshot, type Field, type SettingsProps,
} from './use-settings-editor.js'

export { settingsLocales } from './locales.js'
export type { ConfigForm, ConfigFormSnapshot, SettingsProps }

/** Revision-fenced automatic saves, with a local draft for incomplete edits. */
export function Settings({ t, ...props }: SettingsProps) {
  const tr = useCallback((key: SettingsLocaleKey): string => {
    const value = t(key)
    return value && value !== key ? value : settingsLocales.zh[key]
  }, [t])
  const {
    snapshot, editor, saving, notice, error, submitted, dirty, disabled,
    validation, configurations, modelErrors, legacyPromptActive, remoteDraft,
    rebuildingIndex, indexNotice, indexError, testingEmbedding, embeddingTest, embeddingTestError,
    descriptors, edit, requestSave, directories, changeModelMode, changeModelConfiguration,
    useSplitPrompts, loadLatest, keepChanges, restoreDefaults, testEmbeddingServer, rebuildIndex,
  } = useSettingsEditor(props, tr)
  const id = useId()

  const fieldRow = (field: Field, control: React.ReactNode, status?: React.ReactNode) => <div key={field} className="dsh-pdf-settings-field">
    <div className="dsh-pdf-settings-field-heading">
      <label id={`${id}-${field}-label`} htmlFor={`${id}-${field}`} className="dsh-pdf-settings-label">{tr(`settings.${field}`)}</label>
      {status}
    </div>
    {control}
    {fieldHints[field] && <small id={`${id}-${field}-hint`} className="dsh-pdf-settings-hint">{tr(fieldHints[field])}</small>}
    {submitted && validation[field] && <small id={`${id}-${field}-error`} className="dsh-pdf-settings-error" role="alert">{validation[field]}</small>}
  </div>
  const attributes = (field: Field) => ({
    id: `${id}-${field}`, disabled,
    'aria-invalid': submitted && Boolean(validation[field]),
    'aria-describedby': `${id}-${fieldHints[field] ? `${field}-hint` : 'prompts-hint'}${submitted && validation[field] ? ` ${id}-${field}-error` : ''}`,
    className: 'dsh-pdf-settings-control',
  })
  const engineFields = (kind: EngineKind, field: 'ocrEngine' | 'imageEngine' | 'translationEngine' | 'embeddingEngine') => {
    if (!editor) return null
    const engineId = editor.draft[field]
    const engines = descriptors(kind).filter(engine => kind === 'embedding' || engine.execution !== 'disabled')
    const selected = engines.find(engine => engine.id === engineId)
    const modelKind = (kind === 'image' || kind === 'translation') && engineId === modelEngines[kind] ? kind : undefined
    return <div className="dsh-pdf-settings-engine" role="group" aria-labelledby={`${id}-${field}-label`}>
      {fieldRow(field, <select {...attributes(field)} value={engineId}
        onChange={event => edit(field, event.target.value)}>
        {!selected && <option value={engineId} disabled>{tr('settings.unknownEngine')}: {engineId}</option>}
        {engines.map(engine => <option key={engine.id} value={engine.id}>{engine.id === 'dsh-model'
          ? tr('settings.translationDshModel') : engine.name}</option>)}
      </select>, selected && selected.execution !== 'disabled' && <small className="dsh-pdf-settings-engine-kind">{tr(selected.execution === 'local'
        ? 'settings.engineLocal' : selected.execution === 'service' ? 'settings.engineService' : 'settings.engineRemote')}</small>)}
      {!selected ? <p className="dsh-pdf-settings-hint" role="status">{tr('settings.engineMissing')}</p>
        : <div className="dsh-pdf-settings-engine-options">
          {modelKind && <DshModelSettings kind={modelKind} mode={editor.modes[modelKind]}
            config={configurations[modelKind]?.[selected.id] ?? {}} directory={directories[modelKind]}
            options={modelKind === 'image' ? props.modelOptions : props.translationModelOptions}
            prefix={`${id}-${modelKind === 'image' ? 'vision' : 'translation'}`} disabled={disabled} t={tr}
            error={submitted ? modelErrors[modelKind] : undefined}
            changeMode={mode => changeModelMode(modelKind, mode)} changeConfig={config => changeModelConfiguration(modelKind, config)} />}
          <EngineConfigurationFields descriptor={modelKind
            ? { ...selected, configurationFields: selected.configurationFields?.filter(field => !modelRouteKeys.includes(field.key)) }
            : selected} config={configurations[kind]?.[selected.id] ?? {}}
            prefix={`${id}-${kind}`} disabled={disabled} referenceHint={tr('settings.engineReference')}
            change={(key: string, value: EngineJson | undefined) => {
              const next = structuredClone(configurations), config = { ...next[kind]?.[selected.id] }
              if (value === undefined) delete config[key]; else config[key] = value
              next[kind] = { ...next[kind], [selected.id]: config }
              edit('engineConfigurations', JSON.stringify(next))
            }} />
        </div>}
    </div>
  }

  return <section aria-labelledby={`${id}-title`} className="dsh-pdf-settings">
    <header className="dsh-pdf-settings-header">
      <h2 id={`${id}-title`}>{tr('settings.title')}</h2>
    </header>
    {snapshot.status === 'loading' && <p role="status" className="dsh-pdf-settings-status">{tr('settings.loading')}</p>}
    {snapshot.status === 'unavailable' && <p role="status" className="dsh-pdf-settings-status">{tr('settings.unavailable')}</p>}
    {snapshot.status === 'ready' && !snapshot.writable && <p role="status" className="dsh-pdf-settings-status">{tr('settings.readOnly')}</p>}
    {editor && <form onSubmit={event => { event.preventDefault(); requestSave() }}
      onChangeCapture={event => {
        const target = event.target as unknown as HTMLInputElement
        requestSave(target.tagName === 'SELECT' || target.type === 'checkbox')
      }}
      onBlurCapture={event => {
        if (event.target.tagName === 'INPUT' || event.target.tagName === 'TEXTAREA') requestSave()
      }} className="dsh-pdf-settings-form">
      {editor.conflict && <div role="alert" className="dsh-pdf-settings-notice">
        <p>{tr('settings.conflict')}</p>
        {remoteDraft && <details><summary>{tr('settings.remoteChanges')}</summary><ul>
          {fields.filter(field => remoteDraft[field] !== editor.draft[field]).map(field => <li key={field}>{tr(`settings.${field}`)}: {String(editor.draft[field])} → {String(remoteDraft[field])}</li>)}
        </ul></details>}
        <div className="dsh-pdf-settings-notice-actions"><button type="button" disabled={disabled} className="dsh-pdf-settings-secondary" onClick={loadLatest}>{tr('settings.latest')}</button><button type="button" disabled={disabled} className="dsh-pdf-settings-secondary" onClick={keepChanges}>{tr('settings.keep')}</button></div>
        <small className="dsh-pdf-settings-hint">{tr('settings.keepHint')}</small>
      </div>}
      <div className="dsh-pdf-settings-group">
        <p className="dsh-pdf-settings-hint">{tr('settings.enginesHelp')}</p>
        {engineFields('ocr', 'ocrEngine')}
        {engineFields('image', 'imageEngine')}
        {engineFields('translation', 'translationEngine')}
        {engineFields('embedding', 'embeddingEngine')}
        {props.testEmbedding && <div className="dsh-pdf-settings-field">
          <div className="dsh-pdf-settings-field-heading">
            <button type="button" className="dsh-pdf-settings-secondary" disabled={disabled || saving || dirty || editor.conflict || testingEmbedding}
              onClick={() => { void testEmbeddingServer() }}>
              {tr(testingEmbedding ? 'settings.testingEmbedding' : 'settings.testEmbedding')}
            </button>
          </div>
          {embeddingTest && <p role="status" className="dsh-pdf-settings-status">{embeddingTest}</p>}
          {embeddingTestError && <p role="alert" className="dsh-pdf-settings-error">{embeddingTestError}</p>}
        </div>}
        {props.rebuildRetrievalIndex && <div className="dsh-pdf-settings-field">
          <div className="dsh-pdf-settings-field-heading">
            <button type="button" className="dsh-pdf-settings-secondary" disabled={disabled || saving || dirty || editor.conflict}
              aria-describedby={`${id}-rebuild-index-help`} onClick={() => { void rebuildIndex() }}>
              {tr(rebuildingIndex ? 'settings.rebuildingIndex' : 'settings.rebuildIndex')}
            </button>
          </div>
          <small id={`${id}-rebuild-index-help`} className="dsh-pdf-settings-hint">{tr('settings.rebuildIndexHelp')}</small>
          {indexNotice && <p role="status" className="dsh-pdf-settings-status">{indexNotice}</p>}
          {indexError && <p role="alert" className="dsh-pdf-settings-error">{indexError}</p>}
        </div>}
        {submitted && validation.engineConfigurations && <p role="alert" className="dsh-pdf-settings-error">{validation.engineConfigurations}</p>}
        {fieldRow('translationTimeoutMs', <input {...attributes('translationTimeoutMs')} type="number" min={1000} max={600000} step={1} value={editor.draft.translationTimeoutMs} onChange={event => edit('translationTimeoutMs', event.target.value)} />)}
      </div>
      <section className="dsh-pdf-settings-group" aria-labelledby={`${id}-navigation-title`}>
        <h3 id={`${id}-navigation-title`}>{tr('settings.navigation')}</h3>
        {fieldRow('historyCapacity', <input {...attributes('historyCapacity')} type="number" min={1} step={1} value={editor.draft.historyCapacity} onChange={event => edit('historyCapacity', event.target.value)} />)}
      </section>
      <section className="dsh-pdf-settings-group" aria-labelledby={`${id}-prompts-title`}>
        <h3 id={`${id}-prompts-title`}>{tr('settings.explanationPrompts')}</h3>
        <p id={`${id}-prompts-hint`} className="dsh-pdf-settings-hint">{tr('settings.explanationPromptsHelp')}</p>
        {legacyPromptActive && <div className="dsh-pdf-settings-notice" role="status">
          <p>{tr('settings.legacyPromptNotice')}</p>
          {validation.explanationPromptTemplate && <p role="alert" className="dsh-pdf-settings-error">{validation.explanationPromptTemplate}</p>}
          <button type="button" disabled={disabled} className="dsh-pdf-settings-secondary" onClick={useSplitPrompts}>{tr('settings.useSplitPrompts')}</button>
        </div>}
        {promptFields.map((field, index) => fieldRow(field,
          <textarea {...attributes(field)} rows={index === 0 ? 3 : 2}
            maxLength={MAX_EXPLANATION_INSTRUCTION_LENGTH}
            placeholder={tr((['settings.explanationGeneralDefault', 'settings.explanationTextDefault',
              'settings.explanationImageDefault'] as const)[index])}
            value={editor.draft[field]} onChange={event => edit(field, event.target.value)} />))}
      </section>
      {error && <div role="alert" className="dsh-pdf-settings-error dsh-pdf-settings-form-error">{error}
        <button type="button" disabled={disabled || saving || editor.conflict} onClick={() => requestSave()}>{tr('settings.retry')}</button>
      </div>}
      <div className="dsh-pdf-settings-footer">
        <div className="dsh-pdf-settings-footer-actions">
          <button type="button" disabled={disabled} className="dsh-pdf-settings-quiet" onClick={restoreDefaults}>{tr('settings.reset')}</button>
          <button type="button" disabled={disabled || saving || !dirty} className="dsh-pdf-settings-quiet" onClick={loadLatest}>{tr('settings.discard')}</button>
        </div>
        <span aria-live="polite" className="dsh-pdf-settings-save-status">{tr(saving ? 'settings.saving' : dirty ? 'settings.unsaved' : 'settings.current')}{notice && !dirty && !saving ? ` · ${notice}` : ''}</span>
      </div>
    </form>}
  </section>
}

export default Settings
