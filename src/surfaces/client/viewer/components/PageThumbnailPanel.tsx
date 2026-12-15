import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReaderDocument } from '../ports/reader-document.js'
import { useVirtualRows } from '../controllers/use-virtual-rows.js'
import { ScrollablePanel } from './ScrollablePanel.js'

const rowHeight = 190
const maximumWidth = 108
const maximumHeight = 144
const twoColumnMinimumWidth = 268

export function thumbnailColumnCount(width: number): 1 | 2 {
  return width >= twoColumnMinimumWidth ? 2 : 1
}

function PageThumbnail({ pdf, pageNumber, t }: { pdf: ReaderDocument; pageNumber: number; t(key: string): string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    let render: ReturnType<Awaited<ReturnType<ReaderDocument['getPage']>>['render']> | undefined
    setFailed(false)
    void pdf.getPage(pageNumber).then(page => {
      if (cancelled || !canvas.current) return
      const natural = page.getViewport({ scale: 1 })
      const scale = Math.min(maximumWidth / natural.width, maximumHeight / natural.height)
      if (!(scale > 0) || !Number.isFinite(scale)) throw new Error('Invalid PDF thumbnail geometry')
      const viewport = page.getViewport({ scale })
      const renderViewport = page.getViewport({ scale: scale * Math.min(window.devicePixelRatio || 1, 2) })
      const node = canvas.current
      node.width = Math.max(1, Math.ceil(renderViewport.width))
      node.height = Math.max(1, Math.ceil(renderViewport.height))
      node.style.width = `${viewport.width}px`
      node.style.height = `${viewport.height}px`
      render = page.render({ canvas: node, viewport: renderViewport })
      return render.promise
    }).catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true; render?.cancel() }
  }, [pdf, pageNumber])

  return <span className="dsh-pdf-thumbnail-image">
    <canvas ref={canvas} aria-hidden="true" />
    {failed && <span className="dsh-pdf-thumbnail-error">{t('reader.sidebar.thumbnailUnavailable')}</span>}
  </span>
}

export interface PageThumbnailViewState {
  position?: { firstPage: number; offset: number; readingPage: number }
}

export function PageThumbnailPanel({ pdf, active, fileVisible = true, viewState, currentPage, followCurrentPage = true, onNavigatePage, t }: {
  pdf: ReaderDocument | null
  active: boolean
  fileVisible?: boolean
  viewState?: PageThumbnailViewState
  currentPage: number
  followCurrentPage?: boolean
  onNavigatePage(page: number): void
  t(key: string): string
}) {
  const count = pdf?.numPages ?? 0
  const [columns, setColumns] = useState(2)
  const rowCount = Math.ceil(count / columns)
  const visible = active && fileVisible
  const { root, start, end, scrollToRow, totalHeight } = useVirtualRows(rowCount, rowHeight, visible, 1)
  const measuredColumns = useRef(columns)
  const previous = useRef<{ pdf: ReaderDocument; view?: PageThumbnailViewState; columns: number } | undefined>(undefined)
  const resume = useRef<{ initialPage: number; readingPage: number } | undefined>(undefined)

  useLayoutEffect(() => {
    const element = root.current
    if (!visible || !element) return
    const update = () => {
      const style = getComputedStyle(element)
      const horizontalPadding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
      measuredColumns.current = thumbnailColumnCount(Math.max(0, element.clientWidth - horizontalPadding))
      setColumns(measuredColumns.current)
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    update()
    return () => { observer.disconnect() }
  }, [visible, root])

  useLayoutEffect(() => {
    if (!fileVisible || !pdf) {
      previous.current = undefined
      return
    }
    if (!active) {
      // Reopening the Pages section within a file follows the current reading page.
      if (viewState) delete viewState.position
      resume.current = undefined
      return
    }
    if (!root.current || measuredColumns.current !== columns) return
    const opening = previous.current?.pdf !== pdf || previous.current?.view !== viewState
    const reflow = previous.current?.columns !== columns
    previous.current = { pdf, view: viewState, columns }
    const position = viewState?.position
    if (opening) resume.current = position && position.readingPage !== currentPage
      ? { initialPage: currentPage, readingPage: position.readingPage } : undefined
    if (position && (opening || reflow)) {
      const row = Math.floor((Math.min(position.firstPage, count) - 1) / columns)
      root.current.scrollTop = Math.max(0, row * rowHeight + position.offset)
      return
    }
    if (!followCurrentPage) return
    if (currentPage === resume.current?.initialPage) return
    const resumed = currentPage === resume.current?.readingPage
    resume.current = undefined
    if (position) position.readingPage = currentPage
    // A remounted Reader briefly displays page 1 before navigation restores its page.
    if (!resumed) scrollToRow(Math.max(0, Math.floor((currentPage - 1) / columns)), !opening)
  }, [fileVisible, active, pdf, currentPage, columns, count, root, scrollToRow, followCurrentPage, viewState])

  return <ScrollablePanel ref={root} className="dsh-pdf-thumbnail-panel" title={t('reader.sidebar.pages')}
    verticalLabel={t('reader.verticalScroll')} horizontalLabel={t('reader.horizontalScroll')}
    scrollProps={{ className: 'dsh-pdf-thumbnail-scroll', 'aria-label': t('reader.sidebar.pages'), onScroll: event => {
      if (!visible || !viewState || !pdf) return
      const top = Math.max(0, event.currentTarget.scrollTop)
      viewState.position = { firstPage: Math.floor(top / rowHeight) * columns + 1, offset: top % rowHeight,
        readingPage: resume.current?.readingPage ?? currentPage }
    } }}>
    {pdf ? <>
      <div className="dsh-pdf-thumbnail-virtual" style={{ height: totalHeight }}>
        {Array.from({ length: end - start }, (_, offset) => {
          const row = start + offset
          return <div key={row} className={`dsh-pdf-thumbnail-grid-row${columns === 1 ? ' is-single' : ''}`}
            style={{ top: row * rowHeight, height: rowHeight }}>
            {Array.from({ length: Math.min(columns, count - row * columns) }, (_, column) => {
              const page = row * columns + column + 1
              return <button key={page} type="button" className={`dsh-pdf-thumbnail-tile${page === currentPage ? ' is-current' : ''}`}
                aria-current={page === currentPage ? 'page' : undefined}
                aria-label={`${t('reader.page')} ${page} / ${count}`} onClick={() => onNavigatePage(page)}>
                <PageThumbnail pdf={pdf} pageNumber={page} t={t} />
                <span className="dsh-pdf-thumbnail-number">{page}</span>
              </button>
            })}
          </div>
        })}
      </div>
    </> : <p className="dsh-pdf-sidebar-empty">{t('reader.loading')}</p>}
  </ScrollablePanel>
}
