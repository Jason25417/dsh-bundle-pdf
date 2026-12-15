import { useEffect, useId, useRef, useState } from 'react'
import type { PdfDocumentIndexPolicy } from '../../../contracts/indexing.js'
import type { ReaderIndexingControl } from '../viewer/controllers/use-reader-indexing.js'
import { ToolbarIcon } from '../viewer/components/ToolbarIcon.js'

/** Document-local content switches; engine choices and connections stay in Settings. */
export function DocumentIndexSettings({ control, reusable = false, t }: {
  control: ReaderIndexingControl
  reusable?: boolean
  t(key: string): string
}) {
  const id = useId()
  const configuration = control.configuration
  const [draft, setDraft] = useState<Partial<PdfDocumentIndexPolicy>>()
  const [failure, setFailure] = useState<{ message: string; defaults: boolean }>()
  const mounted = useRef(true)
  const attempt = useRef(0)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; attempt.current++ } }, [])
  const value = configuration ? { ...configuration.value.policy, ...draft } : undefined
  async function persist(policy?: PdfDocumentIndexPolicy) {
    if (!configuration || configuration.disabled || configuration.saving) return
    const sequence = ++attempt.current
    if (policy) setDraft(Object.fromEntries(Object.entries(policy).filter(([key, value]) =>
      configuration.value.policy[key as keyof PdfDocumentIndexPolicy] !== value)))
    setFailure(undefined)
    try {
      const accepted = policy ? await configuration.configure(policy) : await configuration.useDefaults()
      if (mounted.current && sequence === attempt.current) {
        if (accepted) setDraft(undefined)
        else setFailure({ defaults: !policy, message: t('reader.indexing.settingsNotSaved') })
      }
    } catch (error) {
      if (mounted.current && sequence === attempt.current) setFailure({ defaults: !policy,
        message: error instanceof Error ? error.message : String(error) })
    }
  }
  const disabled = !configuration || configuration.disabled || configuration.saving
  const active = control.taskState === 'queued' || control.taskState === 'running'
  const interrupted = control.taskState === 'failed' || control.taskState === 'cancelled'
  const maintenance = reusable && !active && !interrupted
  const pendingSettings = !!draft || !!failure
  const showStatus = !!control.statusLabel && control.statusLabel !== t('reader.indexing.start')
    && !maintenance && (control.statusLabel !== control.label || control.disabled)
  const canRebuild = control.enabled && !active && control.onRebuild
  const task = <>
    {showStatus && <p className="dsh-pdf-index-settings-heading" role="status">{control.statusLabel}</p>}
    {control.progress && <div className="dsh-pdf-index-task-progress">{control.progress}</div>}
    {control.enabled && !active && !maintenance && <button type="button" className="dsh-pdf-index-primary-action"
      disabled={control.disabled || pendingSettings} onClick={control.onStart}>{control.label}</button>}
    {control.onCancel && <button type="button" className="dsh-pdf-index-secondary-action"
      onClick={control.onCancel}>{t('reader.indexing.cancel')}</button>}
    {canRebuild && <button type="button" className="dsh-pdf-index-secondary-action"
      disabled={(control.updateDisabled ?? control.disabled) || pendingSettings}
      onClick={control.onRebuild}>{t('reader.indexing.rebuild')}</button>}
  </>
  const sources = [t('reader.nativeText'), ...(value?.indexScanPages ? [t('reader.indexing.scanShort')] : []),
    ...(value?.indexImageDescriptions ? [t('reader.indexing.imageDescriptions')] : [])]
  return <section className="dsh-pdf-index-settings" aria-label={t('reader.indexing.title')}>
    {!maintenance && task}
    {failure && <div className="dsh-pdf-index-settings-error" role="alert">
      <span>{t('reader.indexing.settingsNotSaved')}{failure.message !== t('reader.indexing.settingsNotSaved') && ' ' + failure.message}</span>
      <button type="button" className="dsh-pdf-index-secondary-action" disabled={disabled}
        onClick={() => { void persist(failure.defaults ? undefined : value) }}>{t('reader.indexing.retrySettings')}</button>
    </div>}
    {configuration && value && <details className="dsh-pdf-index-content-disclosure">
      <summary aria-labelledby={`${id}-content`} aria-describedby={`${id}-sources`}>
        <span id={`${id}-content`}>{t('reader.indexing.content')}</span>
        <span id={`${id}-sources`} className="dsh-pdf-index-source-summary">{sources.join(' · ')}</span>
        <ToolbarIcon name="chevronDown" />
      </summary>
      <div className="dsh-pdf-index-settings-content">
        <div className="dsh-pdf-index-options" role="group" aria-label={t('reader.indexing.content')}>
          <label className="dsh-pdf-index-option">
            <input type="checkbox" checked={value.indexScanPages} disabled={disabled}
              aria-labelledby={`${id}-scan-title`} aria-describedby={`${id}-scan-help`}
              onChange={event => { void persist({ ...value, indexScanPages: event.target.checked }) }} />
            <span className="dsh-pdf-index-option-copy">
              <span id={`${id}-scan-title`} className="dsh-pdf-index-option-title">
                <span className="dsh-pdf-index-option-full-title">{t('reader.indexing.scanPages')}</span>
                <span className="dsh-pdf-index-option-short-title" aria-hidden="true">{t('reader.indexing.scanShort')}</span>
              </span>
              <span id={`${id}-scan-help`} className="dsh-pdf-index-option-help">{t('reader.indexing.scanHelp')}</span>
            </span>
          </label>
          <label className="dsh-pdf-index-option">
            <input type="checkbox" checked={value.indexImageDescriptions} disabled={disabled}
              aria-labelledby={`${id}-image-title`} aria-describedby={`${id}-image-help`}
              onChange={event => { void persist({ ...value, indexImageDescriptions: event.target.checked }) }} />
            <span className="dsh-pdf-index-option-copy">
              <span id={`${id}-image-title`} className="dsh-pdf-index-option-title">{t('reader.indexing.imageDescriptions')}</span>
              <span id={`${id}-image-help`} className="dsh-pdf-index-option-help">{t('reader.indexing.imageHelp')}</span>
            </span>
          </label>
        </div>
        <button type="button" className="dsh-pdf-index-secondary-action" disabled={disabled}
          onClick={() => { void persist() }}>{t('reader.indexing.useDefaults')}</button>
        {control.onUpdate && <button type="button" className="dsh-pdf-index-secondary-action"
          disabled={(control.updateDisabled ?? control.disabled) || pendingSettings}
          onClick={control.onUpdate}>{t('reader.indexing.applyUpdate')}</button>}
      </div>
    </details>}
    {configuration?.saving && <p className="dsh-pdf-index-save-status" role="status">{t('reader.indexing.savingSettings')}</p>}
    {maintenance && task}
  </section>
}
