import { useEffect, useRef, useState } from 'react'
import type { PdfIndexInventory } from '../../../contracts/indexing.js'
import { ToolbarIcon } from '../viewer/components/ToolbarIcon.js'
import { DocumentIndexSettings } from './DocumentIndexSettings.js'
import type { ReaderIndexingControl } from '../viewer/index.js'

/** Keep staged settings mounted while inspecting only the visible document. */
export function DocumentIndexPanel({ control, active, contentVersion, t }: {
  control: ReaderIndexingControl
  active: boolean
  contentVersion?: string
  t(key: string): string
}) {
  const cache = control.cache
  const [inventory, setInventory] = useState<PdfIndexInventory>()
  const [checking, setChecking] = useState(true)
  const [readFailed, setReadFailed] = useState(false)
  const [deleteFailed, setDeleteFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [confirm, setConfirm] = useState<string>()
  const [deleting, setDeleting] = useState(false)
  const deletion = useRef<AbortController | undefined>(undefined)
  const reading = useRef<AbortController | undefined>(undefined)
  const refreshAfterDelete = useRef(false)
  const refreshButton = useRef<HTMLButtonElement>(null)
  const deleteButton = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    setDeleting(false)
    return () => { deletion.current?.abort(); deletion.current = undefined; refreshAfterDelete.current = false }
  }, [active, cache?.identity])
  useEffect(() => {
    if (!active || !cache) {
      setInventory(undefined); setConfirm(undefined); setReadFailed(false); setDeleteFailed(false); setChecking(false)
      return
    }
    if (deletion.current) { refreshAfterDelete.current = true; return }
    const controller = new AbortController()
    reading.current = controller
    setChecking(true)
    setReadFailed(false)
    void cache.inspect(controller.signal).then(value => {
      if (controller.signal.aborted) return
      setChecking(false)
      setInventory(value)
      setConfirm(id => value.indexes.some(row => row.id === id) ? id : undefined)
    }, () => {
      if (controller.signal.aborted) return
      setChecking(false); setReadFailed(true); setInventory(undefined); setConfirm(undefined)
    })
    return () => controller.abort()
  }, [active, cache?.inspect, cache?.revision, contentVersion, refresh])
  async function remove(id: string) {
    if (!cache || deletion.current) return
    const controller = new AbortController()
    reading.current?.abort()
    deletion.current = controller
    setChecking(false)
    setDeleting(true)
    setDeleteFailed(false)
    try {
      const result = await cache.remove(id, controller.signal)
      if (controller.signal.aborted) return
      setInventory(result)
      refreshButton.current?.focus()
    } catch {
      if (!controller.signal.aborted) setDeleteFailed(true)
    } finally {
      if (deletion.current === controller) deletion.current = undefined
      if (!controller.signal.aborted) {
        setConfirm(undefined); setDeleting(false)
        if (refreshAfterDelete.current) { refreshAfterDelete.current = false; setRefresh(value => value + 1) }
      }
    }
  }
  function cancel() {
    setConfirm(undefined)
    requestAnimationFrame(() => deleteButton.current?.focus())
  }
  const current = inventory?.indexes.find(row => row.id === inventory.currentKey)
  const unavailable = !!inventory?.unavailableReason || current?.state === 'unavailable'
  const task = control.taskState
  const idle = !task || task === 'ready'
  const repair = current?.state === 'damaged' && task !== 'queued' && task !== 'running' ? control.onRebuild : undefined
  const settings: ReaderIndexingControl = { ...control,
    enabled: control.enabled && !unavailable,
    disabled: control.disabled || !!cache && (!inventory || readFailed),
    updateDisabled: (control.updateDisabled ?? control.disabled) || !!cache && (!inventory || readFailed),
    onStart: repair ?? control.onStart,
    onRebuild: unavailable || repair || cache && !current && idle ? undefined : control.onRebuild,
    label: repair ? t('reader.indexing.rebuild') : idle && current ? t(current.state === 'reusable' ? 'reader.indexing.update'
      : current.state === 'incomplete' ? 'reader.indexing.resume' : 'reader.indexing.start') : control.label,
    statusLabel: unavailable ? ''
      : task === 'ready' ? t('reader.indexing.start') : control.statusLabel,
  }
  return <>
    {active && cache && <section className="dsh-pdf-index-inventory" aria-label={t('reader.indexing.cached')}>
      <div className="dsh-pdf-index-inventory-heading">
        <h4>{t('reader.indexing.cached')}{!!inventory?.indexes.length &&
          <span className="dsh-pdf-index-count">{inventory.indexes.length}</span>}</h4>
        <button type="button" ref={refreshButton} className="dsh-pdf-index-icon"
          aria-label={t('reader.indexing.refresh')} title={t('reader.indexing.refresh')} aria-disabled={deleting}
          onClick={() => { if (!deleting) { setDeleteFailed(false); setRefresh(value => value + 1) } }}>
          <ToolbarIcon name="reload" />
        </button>
      </div>
      {readFailed && <p role="alert">{t('reader.indexing.inspectFailed')}</p>}
      {deleteFailed && <p role="alert">{t('reader.indexing.deleteFailed')}</p>}
      {checking && !inventory?.indexes.length && <p role="status">{t('reader.indexing.checking')}</p>}
      {inventory?.unavailableReason && <p>{t(`reader.indexing.reason.${inventory.unavailableReason}`)}</p>}
      {!checking && inventory?.indexes.length === 0 && <p role="status">{t('reader.indexing.empty')}</p>}
      {!!inventory?.indexes.length && <ul>{inventory.indexes.map(index => {
        const sources = [t('reader.nativeText'), ...(index.policy.indexScanPages ? [t('reader.indexing.scanShort')] : []),
          ...(index.policy.indexImageDescriptions ? [t('reader.indexing.imageDescriptions')] : [])]
        const range = index.fromPage === index.toPage ? String(index.fromPage) : `${index.fromPage}–${index.toPage}`
        const pages = t('reader.indexing.pageRange').replace('{range}', range)
        const separator = index.model.lastIndexOf('/') + 1
        return <li key={index.id}>
          <span className="dsh-pdf-index-state" data-state={checking ? 'checking' : index.state}
            title={!checking && index.reason === 'ready' ? t('reader.indexing.reason.ready') : undefined}>
            {t(checking ? 'reader.indexing.checking' : `reader.indexing.state.${index.state}`)}
          </span>
          <button type="button" className="dsh-pdf-index-icon dsh-pdf-index-delete" hidden={confirm === index.id}
            aria-label={t('reader.indexing.delete')} title={t('reader.indexing.delete')} disabled={deleting}
            onClick={event => { deleteButton.current = event.currentTarget; setDeleteFailed(false); setConfirm(index.id) }}>
            <ToolbarIcon name="discard" />
          </button>
          <div className="dsh-pdf-index-model" title={index.model}>
            {separator > 0 && <span>{index.model.slice(0, separator)}<wbr /></span>}
            <strong>{index.model.slice(separator)}</strong>
          </div>
          <div className="dsh-pdf-index-meta">
            <span>{pages}</span><span>{sources.join(' · ')}</span>
          </div>
          {!checking && index.reason !== 'ready' && index.reason !== inventory.unavailableReason &&
            <p className="dsh-pdf-index-reason">{t(`reader.indexing.reason.${index.reason}`)}</p>}
          {confirm === index.id && <div className="dsh-pdf-index-delete-confirm" role="group"
            aria-label={`${t('reader.indexing.confirmDelete')} · ${index.model} · ${pages}`}
            onKeyDown={event => { if (event.key === 'Escape' && !deleting) { event.stopPropagation(); cancel() } }}>
            <p><strong>{index.model} · {pages}</strong><br />{t('reader.indexing.deleteHelp')}</p>
            <button type="button" autoFocus disabled={deleting} onClick={cancel}>{t('reader.cancel')}</button>
            <button type="button" disabled={deleting} onClick={() => { void remove(index.id) }}>{t('reader.indexing.confirmDelete')}</button>
          </div>}
        </li>
      })}</ul>}
    </section>}
    <DocumentIndexSettings control={settings} reusable={current?.state === 'reusable'} t={t} />
  </>
}
