import { createDom } from '../../../../support/dom.ts'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import React, { act } from 'react'
import { AnnotationColorBar } from '../../../../../src/surfaces/client/viewer/components/AnnotationColorBar.tsx'
import { AnnotationList, type AnnotationListViewState } from '../../../../../src/surfaces/client/viewer/components/AnnotationList.tsx'
import { BookmarkPanel } from '../../../../../src/surfaces/client/viewer/components/BookmarkPanel.tsx'
import { ExplanationQuestionEditor } from '../../../../../src/surfaces/client/viewer/components/ExplanationQuestionEditor.tsx'
import { FloatingToolbar } from '../../../../../src/surfaces/client/viewer/components/FloatingToolbar.tsx'
import { FloatingStatusRail } from '../../../../../src/surfaces/client/viewer/components/FloatingStatusRail.tsx'
import { OcrTranscriptPanel } from '../../../../../src/surfaces/client/viewer/components/OcrTranscriptPanel.tsx'
import { ReadingSidebar, type ReadingSidebarSection } from '../../../../../src/surfaces/client/viewer/components/ReadingSidebar.tsx'
import { ReaderNoteEditor } from '../../../../../src/surfaces/client/viewer/components/ReaderNoteEditor.tsx'
import { ScreenshotPreview } from '../../../../../src/surfaces/client/viewer/components/ScreenshotPreview.tsx'
import { SplitActionControl } from '../../../../../src/surfaces/client/viewer/components/SplitActionControl.tsx'
import { TranslationPanel } from '../../../../../src/surfaces/client/viewer/components/TranslationPanel.tsx'
import { ToolbarTooltip } from '../../../../../src/surfaces/client/viewer/components/ToolbarTooltip.tsx'
import { TranslationError, type TranslationResult } from '../../../../../src/engines/translation/sdk/index.ts'
import type { HostOcrRecognition } from '../../../../../src/surfaces/client/adapters/remote/host-ocr-api.ts'
import type { ReaderDocument, ReaderOutlineItem } from '../../../../../src/surfaces/client/viewer/ports/reader-document.ts'
import { HIGHLIGHT_QUICK_COLORS_KEY } from '../../../../../src/surfaces/client/viewer/model/highlight-colors.ts'

async function withDom(run: (dom: Window & typeof globalThis, container: HTMLElement,
  render: (element: React.ReactElement) => Promise<void>) => Promise<void>) {
  const { dom, restore: restoreDom, install: installDom } = createDom('<!doctype html><html><body><div id="root"></div></body></html>', { globals: [] })

  const values = { window: dom, document: dom.document, navigator: dom.navigator,
    HTMLElement: dom.HTMLElement, HTMLDialogElement: dom.HTMLDialogElement, Node: dom.Node, Element: dom.Element,
    Event: dom.Event, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent,
    CustomEvent: dom.CustomEvent, StorageEvent: dom.StorageEvent, localStorage: dom.localStorage,
    MutationObserver: dom.MutationObserver, getComputedStyle: dom.getComputedStyle.bind(dom),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true }
  installDom(values)
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.getElementById('root')!
  const rootView = createRoot(container)
  const render = async (element: React.ReactElement) => {
    await act(async () => { rootView.render(element); await Promise.resolve() })
  }
  try { await run(dom, container, render) }
  finally {
    await act(async () => { rootView.unmount() })
    restoreDom()

  }
}

const t = (key: string) => key

test('OCR transcript surfaces clipboard denial and clears it after a successful retry', async () => {
  await withDom(async (dom, container, render) => {
    const result: HostOcrRecognition = {
      documentId: 'doc', page: 2, revision: 1, contentVersion: 'v1', text: 'Recognized text', status: 'partial',
      source: { backendId: 'local', backendVersion: '1' }, geometry: { status: 'none' }, warnings: [],
    }
    await render(React.createElement(OcrTranscriptPanel, { result, region: true, t }))
    assert.match(container.textContent ?? '', /reader\.ocrPartial/)
    const copy = container.querySelector<HTMLButtonElement>('button')!
    await act(async () => { copy.click() })
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /reader\.ocrCopyFailed/)
    Object.defineProperty(dom.navigator, 'clipboard', { configurable: true,
      value: { writeText: async () => { throw new Error('permission denied') } } })
    await act(async () => { copy.click(); await Promise.resolve() })
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /reader\.ocrCopyFailed/)
    let copied = ''
    Object.defineProperty(dom.navigator, 'clipboard', { configurable: true,
      value: { writeText: async (text: string) => { copied = text } } })
    await act(async () => { copy.click(); await Promise.resolve() })
    assert.equal(copied, result.text)
    assert.equal(container.querySelector('[role="alert"]'), null)
  })
})

test('split action menu closes on Escape and outside pointer while preserving the main action', async () => {
  await withDom(async (dom, container, render) => {
    let actions = 0
    await render(React.createElement('div', { className: 'dsh-pdf-reader' },
      React.createElement(SplitActionControl, {
        label: 'Highlight', actionLabel: 'Apply highlight', menuLabel: 'Pick highlight color',
        action: React.createElement('span', null, 'marker'), onAction: () => { actions++ },
        children: close => React.createElement('button', { type: 'button', onClick: close }, 'Yellow'),
      })))
    const main = container.querySelector<HTMLButtonElement>('.dsh-pdf-split-action-main')!
    const trigger = container.querySelector<HTMLButtonElement>('.dsh-pdf-split-action-trigger')!
    await act(async () => { trigger.click() })
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')
    await act(async () => { dom.document.dispatchEvent(new dom.KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })) })
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.equal(dom.document.activeElement, trigger)
    await act(async () => { trigger.click() })
    await act(async () => { dom.document.body.dispatchEvent(new dom.Event('pointerdown', { bubbles: true })) })
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    await act(async () => { main.click() })
    assert.equal(actions, 1)
  })
})

test('translation panel handles provider cancellation and shows partial-result warnings and preference failures', async () => {
  await withDom(async (_dom, container, render) => {
    const selection = { text: 'word', pages: [1], targetLanguage: 'en' }
    const base = { selection, engineName: 'Test', onClose() {}, t }
    await render(React.createElement(TranslationPanel, { ...base,
      translate: async () => { throw new TranslationError('cancelled', 'cancelled by provider') } }))
    assert.match(container.querySelector('.dsh-pdf-translation-status')?.textContent ?? '', /reader\.translation\.cancelled/)

    const result: TranslationResult = { text: 'translation', status: 'partial',
      warnings: ['max-tokens', 'backend-note'], detectedSourceLanguage: 'xx',
      source: { engineId: 'test', engineVersion: '1', instanceId: 'test', configurationRevision: '1' } }
    await render(React.createElement(TranslationPanel, { ...base, selection: { ...selection },
      translate: async () => result, rememberTargetLanguage: async () => { throw new Error('storage offline') } }))
    assert.match(container.textContent ?? '', /reader\.translation\.detectedLanguage xx/)
    assert.match(container.textContent ?? '', /reader\.translation\.partial/)
    assert.match(container.textContent ?? '', /reader\.translation\.warningMaxTokens/)
    assert.match(container.textContent ?? '', /reader\.translation\.warningUnknown backend-note/)
    const french = container.querySelector<HTMLButtonElement>('button[aria-label="reader.translation.language.fr"]')!
    assert.ok(french)
    await act(async () => { french.click(); await Promise.resolve() })
    assert.match(container.querySelector('.dsh-pdf-translation-preference.is-error')?.textContent ?? '',
      /reader\.translation\.languageSaveFailed/)
  })
})

test('screenshot preview reports modal failure and handles native cancellation', async () => {
  await withDom(async (dom, container, render) => {
    const errors: unknown[] = []
    let closes = 0
    const image = { blob: new Blob(['image'], { type: 'image/png' }), width: 10, height: 10, page: 1 }
    const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL
    const originalClipboardItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem')
    URL.createObjectURL = () => 'blob:preview'
    URL.revokeObjectURL = () => {}
    const prototype = dom.HTMLDialogElement.prototype
    const originalShow = prototype.showModal, originalClose = prototype.close
    prototype.showModal = function () { throw new Error('modal unavailable') }
    prototype.close = function () { this.removeAttribute('open') }
    try {
      const props = { image, t, onError: (error: unknown) => errors.push(error), onClose: () => { closes++ } }
      await render(React.createElement(ScreenshotPreview, props))
      assert.equal(closes, 1)
      assert.match(String(errors[0]), /reader\.screenshot\.previewFailed/)
      prototype.showModal = function () { this.setAttribute('open', '') }
      await render(React.createElement(ScreenshotPreview, { ...props, image: { ...image } }))
      // A new component instance is required after a failed showModal request.
      await render(React.createElement('div'))
      await render(React.createElement(ScreenshotPreview, props))
      const dialog = container.querySelector<HTMLDialogElement>('dialog')!
      assert.equal(dialog.open, true)
      await act(async () => { dialog.dispatchEvent(new dom.KeyboardEvent('keydown', {
        bubbles: true, cancelable: true, key: 'Tab',
      })) })
      assert.equal(dom.document.activeElement, dialog, 'a modal without visible tab stops retains keyboard focus')
      Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true,
        value: class { static supports() { return true }; constructor(_data: unknown) {} } })
      Object.defineProperty(dom.navigator, 'clipboard', { configurable: true,
        value: { write: async () => { throw new Error('clipboard permission denied') } } })
      await act(async () => { dialog.querySelector<HTMLButtonElement>('.dsh-pdf-screenshot-actions button')!.click() })
      assert.match(dialog.querySelector('[role="alert"]')?.textContent ?? '', /reader\.screenshot\.copyFailed/)
      assert.equal(errors.length, 2)
      await act(async () => { dialog.dispatchEvent(new dom.Event('cancel', { cancelable: true })) })
      assert.equal(closes, 2)
      assert.equal(dialog.open, false)
    } finally {
      prototype.showModal = originalShow
      prototype.close = originalClose
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
      if (originalClipboardItem) Object.defineProperty(globalThis, 'ClipboardItem', originalClipboardItem)
      else Reflect.deleteProperty(globalThis, 'ClipboardItem')
    }
  })
})

test('screenshot preview handles unavailable clipboard, OCR callback failures, and focus wrapping', async () => {
  await withDom(async (dom, container, render) => {
    const errors: unknown[] = []
    let closes = 0
    let ocrCalls = 0
    const image = { blob: new Blob(['image'], { type: 'image/png' }), width: 10, height: 10, page: 1 }
    const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL
    const originalClipboardItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem')
    URL.createObjectURL = () => 'blob:preview'
    URL.revokeObjectURL = () => {}
    const prototype = dom.HTMLDialogElement.prototype
    const originalShow = prototype.showModal, originalClose = prototype.close
    prototype.showModal = function () { this.setAttribute('open', '') }
    prototype.close = function () { this.removeAttribute('open') }
    try {
      const props = { image, t, onError: (error: unknown) => errors.push(error), onClose: () => { closes++ },
        onOcr: () => { ocrCalls++; throw new Error('ocr failed') } }
      await render(React.createElement(ScreenshotPreview, props))
      const dialog = container.querySelector<HTMLDialogElement>('dialog')!
      assert.equal(dialog.open, true)

      // No ClipboardItem support is a normal browser capability failure.
      Reflect.deleteProperty(globalThis, 'ClipboardItem')
      await act(async () => { dialog.querySelector<HTMLButtonElement>('.dsh-pdf-screenshot-actions button')!.click() })
      assert.match(dialog.querySelector('[role="alert"]')?.textContent ?? '', /reader\.screenshot\.clipboardUnavailable/)

      let copied = 0
      Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true,
        value: class { static supports() { return true }; constructor(_data: unknown) {} } })
      Object.defineProperty(dom.navigator, 'clipboard', { configurable: true,
        value: { async write() { copied++ } } })
      await act(async () => { dialog.querySelector<HTMLButtonElement>('.dsh-pdf-screenshot-actions button')!.click(); await Promise.resolve() })
      assert.equal(copied, 1)

      // With visible focusable controls, both tab directions wrap around.
      for (const element of [...dialog.querySelectorAll<HTMLElement>('button, a')])
        element.getClientRects = () => [{ width: 10, height: 10 } as DOMRect] as unknown as DOMRectList
      const controls = [...dialog.querySelectorAll<HTMLElement>('button, a')]
      const first = controls[0]!, last = controls.at(-1)!
      last.focus()
      await act(async () => { dialog.dispatchEvent(new dom.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Tab' })) })
      assert.equal(dom.document.activeElement, first)
      first.focus()
      await act(async () => { dialog.dispatchEvent(new dom.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Tab', shiftKey: true })) })
      assert.equal(dom.document.activeElement, last)

      const recognize = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
        .find(button => button.textContent === 'reader.screenshot.recognize')!
      await act(async () => { recognize.click() })
      assert.equal(ocrCalls, 1)
      assert.equal(closes, 1)
      assert.equal(errors.length, 2, 'unavailable clipboard and OCR callback errors are both surfaced')
    } finally {
      prototype.showModal = originalShow
      prototype.close = originalClose
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
      if (originalClipboardItem) Object.defineProperty(globalThis, 'ClipboardItem', originalClipboardItem)
      else Reflect.deleteProperty(globalThis, 'ClipboardItem')
    }
  })
})

test('page comment card stays attached above its mark and tolerates transient missing anchors', async () => {
  // The real component imports a CSS asset that Node cannot load. Its placement
  // logic uses measured DOM geometry, so only that non-executable asset is stubbed.
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) return { format: 'module', source: 'export default ""', shortCircuit: true }
      return nextLoad(url, context)
    },
  })
  const { AnnotationCommentCard } = await import('../../../../../src/surfaces/client/viewer/components/AnnotationCommentCard.tsx')
  await withDom(async (dom, _container, render) => {
    const rect = (left: number, top: number, width: number, height: number) => ({
      left, top, right: left + width, bottom: top + height, width, height,
      x: left, y: top, toJSON() {},
    }) as DOMRect
    function pointer(type: string, x: number, y: number) {
      const event = new dom.Event(type, { bubbles: true, cancelable: true })
      for (const [key, value] of Object.entries({ pointerId: 7, isPrimary: true, button: 0, clientX: x, clientY: y }))
        Object.defineProperty(event, key, { configurable: true, value })
      return event
    }
    const reader = dom.document.createElement('div')
    reader.className = 'dsh-pdf-reader'
    const viewport = dom.document.createElement('div')
    viewport.tabIndex = 0
    reader.append(viewport)
    dom.document.body.append(reader)
    reader.getBoundingClientRect = () => rect(0, 0, 500, 500)
    viewport.getBoundingClientRect = () => rect(0, 0, 500, 500)
    const heightDescriptor = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, 'offsetHeight')
    Object.defineProperty(dom.HTMLElement.prototype, 'offsetHeight', { configurable: true,
      get() { return this instanceof dom.HTMLElement && this.classList.contains('dsh-pdf-page-comment-card') ? 100 : 0 } })
    let anchor: DOMRect | null = rect(200, 450, 100, 20)
    let visible = 0
    const props = { viewport, getAnchor: () => anchor, label: 'Edit comment',
      children: React.createElement(React.Fragment, null,
        React.createElement('button', { type: 'button', 'data-comment-card-drag-handle': '' }, 'Move'),
        React.createElement('button', { type: 'button', className: 'edit-comment' }, 'Edit')),
      onVisible: () => { visible++ } }
    try {
      await render(React.createElement(AnnotationCommentCard, props))
      const card = reader.querySelector<HTMLElement>('.dsh-pdf-page-comment-card')!
      assert.equal(card.dataset.visible, 'true')
      assert.ok(Number.parseFloat(card.style.top) < 450, 'a narrow viewport places the card above the selected mark')
      assert.match(reader.querySelector('svg path[marker-end]')?.getAttribute('d') ?? '', /^M /)
      assert.equal(visible, 1)
      let committedMove: { x: number; y: number } | undefined
      const noteProps = { ...props, connector: false, cardKind: 'note' as const,
        sizeKey: 'document:note-1', resizeLabel: 'Resize note',
        prepareMove: (delta: { x: number; y: number }) => ({ target: [], save: async () => { committedMove = delta; return [] } }),
        placement: [] }
      await render(React.createElement(AnnotationCommentCard, noteProps))
      assert.equal(card.dataset.cardKind, 'note')
      assert.equal(reader.querySelector('svg.dsh-pdf-comment-connector'), null,
        'a standalone note card is placed beside its marker without a comment arrow')
      assert.equal(card.dataset.visible, 'true')
      for (const [x, y] of [[4, 4], [476, 4], [4, 476], [476, 476]]) {
        anchor = rect(x, y, 20, 20)
        await render(React.createElement(AnnotationCommentCard, noteProps))
        const left = Number.parseFloat(card.style.left), top = Number.parseFloat(card.style.top)
        assert.equal(card.dataset.visible, 'true', `a note opens at the ${x},${y} corner`)
        assert.ok(left >= 12 && left + Number.parseFloat(card.style.width) <= 488,
          'the opened note stays inside the horizontal reader edges')
        assert.ok(top >= 12 && top + 100 <= 488, 'the opened note stays inside the vertical reader edges')
      }
      anchor = rect(200, 450, 100, 20)
      const noteMoveHandle = card.querySelector<HTMLButtonElement>('[data-comment-card-drag-handle]')!
      await act(async () => {
        noteMoveHandle.dispatchEvent(pointer('pointerdown', 420, 200))
        noteMoveHandle.dispatchEvent(pointer('pointermove', 438, 217))
        noteMoveHandle.dispatchEvent(pointer('pointerup', 438, 217))
        await Promise.resolve()
      })
      assert.deepEqual(committedMove, { x: 18, y: 17 }, 'moving an open note commits its displacement to the owner')
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
      await act(async () => {
        noteMoveHandle.dispatchEvent(new dom.KeyboardEvent('keydown', {
          bubbles: true, cancelable: true, key: 'ArrowRight', shiftKey: true,
        }))
        await new Promise(resolve => setTimeout(resolve, 5))
      })
      assert.deepEqual(committedMove, { x: 10, y: 0 }, 'keyboard movement persists the note position')
      await render(React.createElement(AnnotationCommentCard, { ...noteProps,
        prepareMove: () => ({ target: [1, 1], save: async () => { throw new Error('storage unavailable') } }),
      }))
      await act(async () => {
        noteMoveHandle.dispatchEvent(new dom.KeyboardEvent('keydown', {
          bubbles: true, cancelable: true, key: 'ArrowDown',
        }))
        await new Promise(resolve => setTimeout(resolve, 5))
      })
      assert.equal(card.dataset.moving, undefined, 'failed keyboard persistence releases its moving state')
      anchor = rect(20, 20, 20, 20)
      await render(React.createElement(AnnotationCommentCard, noteProps))
      const originalCardBounds = card.getBoundingClientRect
      card.getBoundingClientRect = () => rect(Number.parseFloat(card.style.left), Number.parseFloat(card.style.top),
        Number.parseFloat(card.style.width), Number.parseFloat(card.style.height) || 130)
      const resize = card.querySelector<HTMLButtonElement>('[data-note-card-resize-handle]')!
      await act(async () => {
        resize.dispatchEvent(pointer('pointerdown', 250, 200))
        resize.dispatchEvent(pointer('pointermove', 290, 230))
        resize.dispatchEvent(pointer('pointerup', 290, 230))
      })
      const savedSize = JSON.parse(dom.localStorage.getItem('dsh-pdf:note-card-size:v1:document:note-1')!)
      assert.ok(savedSize.width >= 330, 'dragging the resize corner expands the note')
      assert.ok(savedSize.height >= 160)
      await act(async () => { resize.dispatchEvent(new dom.KeyboardEvent('keydown', {
        bubbles: true, cancelable: true, key: 'ArrowLeft', shiftKey: true,
      })) })
      assert.equal(JSON.parse(dom.localStorage.getItem('dsh-pdf:note-card-size:v1:document:note-1')!).width,
        savedSize.width - 10, 'keyboard resizing persists the new width')
      card.getBoundingClientRect = originalCardBounds
      await render(React.createElement(AnnotationCommentCard, props))
      await render(React.createElement(AnnotationCommentCard, noteProps))
      assert.equal(Number.parseFloat(card.style.width), savedSize.width - 10,
        'reopening the note restores its individually saved width')
      assert.equal(Number.parseFloat(card.style.height), savedSize.height,
        'reopening the note restores its individually saved height')
      await render(React.createElement(AnnotationCommentCard, props))
      const toolbar = dom.document.createElement('div')
      toolbar.className = 'dsh-pdf-annotation-toolbar'
      toolbar.dataset.visible = 'true'
      toolbar.getBoundingClientRect = () => rect(0, 350, 400, 100)
      reader.append(toolbar)
      await render(React.createElement(AnnotationCommentCard, props))
      assert.ok(Number.parseFloat(card.style.top) <= 238, 'the comment card moves above a lower toolbar')
      toolbar.remove()
      reader.getBoundingClientRect = viewport.getBoundingClientRect = () => rect(0, 0, 800, 500)
      anchor = rect(300, 200, 100, 20)
      const tallToolbar = dom.document.createElement('div')
      tallToolbar.className = 'dsh-pdf-annotation-toolbar'
      tallToolbar.dataset.visible = 'true'
      tallToolbar.getBoundingClientRect = () => rect(500, 100, 300, 400)
      reader.append(tallToolbar)
      await render(React.createElement(AnnotationCommentCard, props))
      assert.ok(Number.parseFloat(card.style.left) >= 12, 'the card stays clamped when neither vertical side fits')
      tallToolbar.remove()
      await render(React.createElement(AnnotationCommentCard, props))
      const initialLeft = Number.parseFloat(card.style.left)
      const initialTop = Number.parseFloat(card.style.top)
      const connector = reader.querySelector('svg path[marker-end]')!
      const initialPath = connector.getAttribute('d')
      const move = card.querySelector<HTMLButtonElement>('[data-comment-card-drag-handle]')!
      await act(async () => {
        move.dispatchEvent(pointer('pointerdown', 420, 200))
        move.dispatchEvent(pointer('pointermove', 360, 230))
        await new Promise(resolve => setTimeout(resolve, 5))
      })
      assert.equal(Number.parseFloat(card.style.left), initialLeft - 60, 'drag follows the pointer horizontally')
      assert.equal(Number.parseFloat(card.style.top), initialTop + 30, 'drag follows the pointer vertically')
      assert.notEqual(connector.getAttribute('d'), initialPath, 'the connector is redrawn to the moved card')
      await act(async () => {
        move.dispatchEvent(new dom.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }))
      })
      assert.equal(Number.parseFloat(card.style.left), initialLeft - 58, 'the accessible move handle supports arrow-key nudging')
      await act(async () => {
        move.dispatchEvent(new dom.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }))
      })
      assert.equal(Number.parseFloat(card.style.top), initialTop + 28, 'the accessible move handle supports vertical arrow-key nudging')
      await act(async () => {
        move.dispatchEvent(pointer('pointermove', -500, -500))
        await new Promise(resolve => setTimeout(resolve, 5))
        move.dispatchEvent(pointer('pointerup', -500, -500))
      })
      assert.ok(Number.parseFloat(card.style.left) >= 12, 'dragging cannot move the card beyond the reader edge')
      assert.ok(Number.parseFloat(card.style.top) >= 12, 'dragging cannot move the card above the reader')
      anchor = null
      await render(React.createElement(AnnotationCommentCard, props))
      assert.equal(card.dataset.visible, 'true', 'the missing anchor grace period avoids a zoom flash')
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)) })
      assert.equal(card.dataset.visible, 'false', 'a genuinely removed mark hides its editor')
      anchor = rect(200, 450, 100, 20)
      await render(React.createElement(AnnotationCommentCard, props))
      assert.equal(card.dataset.visible, 'true')
      anchor = null
      await render(React.createElement(AnnotationCommentCard, props))
      anchor = rect(200, 450, 100, 20)
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)) })
      assert.equal(card.dataset.visible, 'true', 'a rebound PageView keeps its in-page editor')
      const editorButton = card.querySelector<HTMLButtonElement>('.edit-comment')!
      editorButton.focus()
      viewport.removeAttribute('tabindex')
      anchor = rect(900, 200, 50, 20)
      await render(React.createElement(AnnotationCommentCard, props))
      assert.equal(card.dataset.visible, 'false')
      assert.notEqual(dom.document.activeElement, editorButton, 'a hidden comment editor must release focus')
    } finally {
      if (heightDescriptor) Object.defineProperty(dom.HTMLElement.prototype, 'offsetHeight', heightDescriptor)
      else Reflect.deleteProperty(dom.HTMLElement.prototype, 'offsetHeight')
      reader.remove()
    }
  })
})

test('question editor keyboard shortcuts save a nonempty question or cancel the draft', async () => {
  await withDom(async (dom, _container, render) => {
    // React's legacy input fallback asks for these methods in jsdom even
    // though modern browsers use native input events.
    const priorAttach = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, 'attachEvent')
    const priorDetach = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, 'detachEvent')
    Object.defineProperty(dom.HTMLElement.prototype, 'attachEvent', { configurable: true, value() {} })
    Object.defineProperty(dom.HTMLElement.prototype, 'detachEvent', { configurable: true, value() {} })
    const reader = dom.document.createElement('div')
    reader.className = 'dsh-pdf-reader'
    const viewport = dom.document.createElement('div')
    reader.append(viewport)
    dom.document.body.append(reader)
    const rect = { left: 0, top: 0, right: 500, bottom: 400, width: 500, height: 400,
      x: 0, y: 0, toJSON() {} } as DOMRect
    reader.getBoundingClientRect = viewport.getBoundingClientRect = () => rect
    let saves = 0, cancellations = 0
    try {
      await render(React.createElement(ExplanationQuestionEditor, {
        viewport, getAnchor: () => ({ ...rect, left: 100, top: 140, right: 200, bottom: 160,
          width: 100, height: 20 } as DOMRect), mode: 'new', index: 0,
        question: 'Why does this equation hold?', disabled: false, t,
        onChange() {}, onSave() { saves++ }, onCancel() { cancellations++ },
      }))
      const editor = reader.querySelector<HTMLElement>('.dsh-pdf-explanation-question-editor')!
      assert.ok(editor)
      const submit = new dom.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })
      await act(async () => { editor.dispatchEvent(submit) })
      assert.equal(submit.defaultPrevented, true)
      assert.equal(saves, 1)
      const newline = new dom.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', shiftKey: true })
      await act(async () => { editor.dispatchEvent(newline) })
      assert.equal(newline.defaultPrevented, false)
      assert.equal(saves, 1)
      await act(async () => { editor.dispatchEvent(new dom.KeyboardEvent('keydown', {
        bubbles: true, cancelable: true, key: 'Escape',
      })) })
      assert.equal(cancellations, 1)
    } finally {
      reader.remove()
      if (priorAttach) Object.defineProperty(dom.HTMLElement.prototype, 'attachEvent', priorAttach)
      else Reflect.deleteProperty(dom.HTMLElement.prototype, 'attachEvent')
      if (priorDetach) Object.defineProperty(dom.HTMLElement.prototype, 'detachEvent', priorDetach)
      else Reflect.deleteProperty(dom.HTMLElement.prototype, 'detachEvent')
    }
  })
})

test('contextual toolbar hides when its actions cannot fit below the main toolbar', async () => {
  await withDom(async (dom, container, render) => {
    const viewport = dom.document.createElement('div')
    const bounds = { left: 0, top: 0, right: 300, bottom: 40, width: 300, height: 40,
      x: 0, y: 0, toJSON() {} } as DOMRect
    viewport.getBoundingClientRect = () => bounds
    const anchor = { ...bounds, left: 50, right: 100, top: 10, bottom: 20, width: 50, height: 10 } as DOMRect
    const descriptor = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, 'offsetHeight')
    Object.defineProperty(dom.HTMLElement.prototype, 'offsetHeight', { configurable: true, get() {
      return this instanceof dom.HTMLElement && this.classList.contains('dsh-pdf-context-toolbar') ? 60 : 0
    } })
    try {
      await render(React.createElement('div', { className: 'dsh-pdf-reader' },
        React.createElement(FloatingToolbar, {
          viewport,
          getAnchor: () => anchor,
          label: 'Actions',
          children: React.createElement('button', null, 'Explain'),
        })))
      assert.equal(container.querySelector<HTMLElement>('.dsh-pdf-context-toolbar')?.dataset.visible, 'false')
    } finally {
      if (descriptor) Object.defineProperty(dom.HTMLElement.prototype, 'offsetHeight', descriptor)
      else Reflect.deleteProperty(dom.HTMLElement.prototype, 'offsetHeight')
    }
  })
})

function SidebarInteractionFixture({ name }: { name: string }) {
  const [section, setSection] = React.useState<ReadingSidebarSection>('annotations')
  const [expanded, setExpanded] = React.useState(true)
  return React.createElement('div', { 'data-sidebar-document': name }, React.createElement(ReadingSidebar, {
    activeSection: section, onSectionChange: setSection, expanded, onExpandedChange: setExpanded,
    panels: { annotations: React.createElement('input', { 'aria-label': `Comment in ${name}`, defaultValue: 'Unsubmitted comment' }),
      search: React.createElement('input', { 'aria-label': `Search in ${name}` }) },
    pdf: null, currentPage: 1, pageInput: '1', navigating: false,
    onPageInputChange() {}, onPageInputSubmit() {}, onPageInputReset() {},
    onNavigatePage() {}, onStepPage() {}, onNavigateDestination() {}, t,
  }))
}

test('sidebar tabs own collapse and expansion while preserving panel contents and another PDF', async () => {
  await withDom(async (dom, container, render) => {
    await render(React.createElement(React.Fragment, null,
      React.createElement(SidebarInteractionFixture, { name: 'first' }),
      React.createElement(SidebarInteractionFixture, { name: 'second' })))
    const first = container.querySelector<HTMLElement>('[data-sidebar-document="first"]')!
    const second = container.querySelector<HTMLElement>('[data-sidebar-document="second"]')!
    const tab = (section: string) => first.querySelector<HTMLButtonElement>(`[role="tab"][aria-label="reader.sidebar.${section}"]`)!
    const annotations = tab('annotations'), search = tab('search')
    const main = first.querySelector<HTMLElement>('.dsh-pdf-sidebar-main')!
    const input = first.querySelector<HTMLInputElement>('input[aria-label="Comment in first"]')!
    assert.equal(first.querySelector('.dsh-pdf-sidebar-toggle, .dsh-pdf-sidebar-toggle-section'), null)
    assert.equal(annotations.getAttribute('aria-expanded'), 'true')
    input.value = 'Keep this unfinished comment'
    await act(async () => { annotations.focus(); annotations.click() })
    assert.equal(main.getAttribute('aria-hidden'), 'true')
    assert.equal(main.inert, true)
    assert.equal(annotations.getAttribute('aria-selected'), 'true', 'collapse retains the selected section')
    assert.equal(annotations.getAttribute('aria-expanded'), 'false')
    assert.equal(dom.document.activeElement, annotations, 'the controlling tab remains keyboard reachable after collapse')
    assert.equal(second.querySelector('[role="tab"][aria-selected="true"]')!.getAttribute('aria-expanded'), 'true')
    assert.equal(second.querySelector('.dsh-pdf-sidebar-main')!.getAttribute('aria-hidden'), 'false')
    await act(async () => { annotations.click() })
    assert.equal(annotations.getAttribute('aria-expanded'), 'true')
    assert.equal(main.inert, false)
    assert.equal(first.querySelector('input[aria-label="Comment in first"]'), input)
    assert.equal(input.value, 'Keep this unfinished comment')
    await act(async () => { search.focus(); search.click() })
    assert.equal(search.getAttribute('aria-expanded'), 'true', 'another section opens instead of collapsing')
    assert.equal(annotations.getAttribute('aria-expanded'), 'false')
    assert.equal(first.querySelector('[role="tabpanel"][hidden] input[aria-label="Comment in first"]'), input)
    await act(async () => { search.click() })
    assert.equal(main.inert, true)
    await act(async () => { annotations.click() })
    assert.equal(annotations.getAttribute('aria-expanded'), 'true', 'choosing a different tab while collapsed opens its section')
    assert.equal(input.value, 'Keep this unfinished comment')
    assert.equal(first.querySelector('[role="separator"]')!.getAttribute('tabindex'), '0')
  })
})

test('sidebar keyboard navigation opens sections, wraps focus and never toggles the current section closed', async () => {
  await withDom(async (dom, container, render) => {
    await render(React.createElement(SidebarInteractionFixture, { name: 'keyboard' }))
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    const key = async (target: HTMLButtonElement, value: string) => {
      await act(async () => { target.focus(); target.dispatchEvent(new dom.KeyboardEvent('keydown', { bubbles: true,
        cancelable: true, key: value })) })
    }
    const assertSelected = (index: number) => {
      assert.equal(dom.document.activeElement, tabs[index])
      assert.equal(tabs[index]!.getAttribute('aria-selected'), 'true')
      assert.equal(tabs[index]!.getAttribute('aria-expanded'), 'true')
      assert.equal(tabs.filter(tab => tab.tabIndex === 0).length, 1)
      const panel = dom.document.getElementById(tabs[index]!.getAttribute('aria-controls')!)!
      assert.equal(panel.hidden, false)
      assert.equal(panel.getAttribute('aria-labelledby'), tabs[index]!.id)
      assert.equal(container.querySelector<HTMLElement>('.dsh-pdf-sidebar-main')!.inert, false)
    }
    await act(async () => { tabs[2]!.click() })
    assert.equal(tabs[2]!.getAttribute('aria-expanded'), 'false')
    await key(tabs[2]!, 'ArrowDown'); assertSelected(3)
    const last = tabs.length - 1
    assert.equal(tabs.length, 7)
    await key(tabs[3]!, 'End'); assertSelected(last)
    await key(tabs[last]!, 'ArrowDown'); assertSelected(0)
    await key(tabs[0]!, 'ArrowUp'); assertSelected(last)
    await key(tabs[last]!, 'Home'); assertSelected(0)
    await key(tabs[0]!, 'Home'); assertSelected(0)
    await key(tabs[0]!, 'x'); assertSelected(0)
    await act(async () => { tabs[0]!.click() })
    assert.equal(tabs[0]!.getAttribute('aria-expanded'), 'false')
    await key(tabs[0]!, 'Home'); assertSelected(0)
  })
})

test('sidebar resize releases pointer capture and preview on collapse, cancel, blur and unmount', async () => {
  await withDom(async (dom, container, render) => {
    const preview: boolean[] = []
    const props = {
      activeSection: 'ocr' as const, onSectionChange() {}, expanded: true, onExpandedChange() {},
      panels: {}, pdf: null, currentPage: 1, pageInput: '1', navigating: false,
      onPageInputChange() {}, onPageInputSubmit() {}, onPageInputReset() {},
      onNavigatePage() {}, onStepPage() {}, onNavigateDestination() {},
      onResizeActiveChange: (active: boolean) => preview.push(active), t,
    }
    await render(React.createElement(ReadingSidebar, props))
    const divider = container.querySelector<HTMLElement>('.dsh-pdf-sidebar-divider')!
    let captured = false, releases = 0
    divider.setPointerCapture = () => { captured = true }
    divider.hasPointerCapture = () => captured
    divider.releasePointerCapture = () => { captured = false; releases++ }
    const pointer = (type: string, pointerId = 7) => {
      const event = new dom.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 240 })
      Object.defineProperty(event, 'pointerId', { value: pointerId })
      divider.dispatchEvent(event)
    }
    await act(async () => { pointer('pointerdown') })
    assert.equal(captured, true)
    await render(React.createElement(ReadingSidebar, { ...props, expanded: false }))
    assert.equal(releases, 1, 'collapsing the sidebar ends its active resize')
    await render(React.createElement(ReadingSidebar, props))
    await act(async () => { pointer('pointerdown'); pointer('pointercancel', 42) })
    assert.equal(captured, true, 'another pointer cannot end the current resize')
    await act(async () => {
      pointer('pointercancel')
      assert.equal(captured, false)
      assert.equal(preview.at(-1), true, 'the layout retains the preview until the last resize frame')
      dom.dispatchEvent(new dom.Event('blur'))
    })
    assert.equal(preview.at(-1), false, 'window blur clears a pending preview')
    await act(async () => {
      pointer('pointerdown')
      pointer('lostpointercapture')
      assert.equal(captured, false)
      pointer('pointerdown')
    })
    assert.equal(captured, true)
    await render(React.createElement('div'))
    assert.equal(releases, 4)
    assert.deepEqual(preview, [true, false, true, false, true, true, false])
  })
})

test('activity popup returns focus on Escape and note color menu dismisses on Escape or outside pointer', async () => {
  await withDom(async (dom, container, render) => {
    await render(React.createElement(FloatingStatusRail, { statuses: [{ id: 'save', content: 'Saved' }], t }))
    const activity = container.querySelector<HTMLButtonElement>('.dsh-pdf-activity-trigger')!
    await act(async () => { activity.click() })
    assert.equal(activity.getAttribute('aria-expanded'), 'true')
    await act(async () => { activity.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    assert.equal(activity.getAttribute('aria-expanded'), 'false')
    assert.equal(dom.document.activeElement, activity)

    await render(React.createElement('div', { className: 'dsh-pdf-reader' }, React.createElement(ReaderNoteEditor, {
      mode: 'read', readOnly: false, editable: true, value: 'A note', color: '#ffd900',
      note: { id: 'note-1', page: 1, subtype: 'Text', contents: 'A note', flags: 4, supported: true, editable: true },
      textarea: React.createRef<HTMLTextAreaElement>(), t,
      onChange() {}, onColorChange() {}, onEdit() {}, onSave() {}, onCancel() {}, onDismiss() {}, onDelete() {},
    })))
    const color = container.querySelector<HTMLButtonElement>('.dsh-pdf-note-color')!
    await act(async () => { color.click() })
    assert.equal(color.getAttribute('aria-expanded'), 'true')
    const menu = container.querySelector<HTMLElement>('.dsh-pdf-note-color-popover')!
    await act(async () => { menu.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    assert.equal(color.getAttribute('aria-expanded'), 'false')
    await act(async () => { color.click() })
    await act(async () => { dom.document.body.dispatchEvent(new dom.Event('pointerdown', { bubbles: true })) })
    assert.equal(color.getAttribute('aria-expanded'), 'false')
  })
})

test('annotation previews cancel their shared page text request after the final visible consumer leaves', async () => {
  await withDom(async (_dom, _container, render) => {
    let textSignal: AbortSignal | undefined
    const pdf = { text(_page: number, signal: AbortSignal) {
      textSignal = signal
      return new Promise<never>(() => {})
    } }
    const mark = { id: 'highlight', page: 1, subtype: 'Highlight', flags: 4,
      supported: true, editable: true, rect: [10, 10, 30, 20] as [number, number, number, number],
      quadPoints: [10, 20, 30, 20, 10, 10, 30, 10] }
    await render(React.createElement('div', { className: 'dsh-pdf-panel-scroll' },
      React.createElement(AnnotationList, {
        annotations: [mark], pdf: pdf as never, onSelect() {}, onDeselect() {}, t,
      })))
    assert.ok(textSignal, 'a visible highlight requests its page text')
    assert.equal(textSignal.aborted, false)
    await render(React.createElement('div'))
    assert.equal(textSignal.aborted, true)
  })
})

test('annotation filters and list positions follow each open file when its body remounts', async () => {
  await withDom(async (dom, container, render) => {
    const first: AnnotationListViewState = {}, second: AnnotationListViewState = {}
    const marks = [{ id: 'note', page: 1, subtype: 'Text', flags: 4, contents: 'A note', supported: true, editable: true }]
    const open = (viewState: AnnotationListViewState) => render(React.createElement(AnnotationList, {
      viewState, annotations: marks, pdf: null, onSelect() {}, onDeselect() {}, t,
    }))
    const filter = () => container.querySelector('select')!
    const scroll = () => container.querySelector<HTMLElement>('.dsh-pdf-panel-scroll')!
    await open(first)
    await act(async () => { filter().value = 'Text'; filter().dispatchEvent(new dom.Event('change', { bubbles: true })) })
    await act(async () => { scroll().scrollTop = 27; scroll().dispatchEvent(new dom.Event('scroll')) })
    await render(React.createElement('div'))
    await open(second)
    assert.equal(filter().value, 'all')
    assert.equal(scroll().scrollTop, 0)
    await render(React.createElement('div'))
    await open(first)
    assert.equal(filter().value, 'Text')
    assert.equal(scroll().scrollTop, 27)
  })
})

test('outline leaves invalid named destinations disabled while retaining external links', async () => {
  await withDom(async (_dom, container, render) => {
    const outline: ReaderOutlineItem[] = [
      { title: 'First chapter', dest: [0, { name: 'Fit' }], items: [] },
      { title: 'Missing chapter', dest: 'missing', items: [] },
      { title: 'Reference website', url: 'https://example.com/', items: [] },
    ]
    const destinations: unknown[] = []
    const pdf = { numPages: 1, async getOutline() { return outline },
      async getDestination() { throw new Error('destination removed') }, async getPageIndex() { return 0 },
    } as unknown as ReaderDocument
    await render(React.createElement(BookmarkPanel, { pdf, active: true, currentPage: 1,
      onNavigateDestination: destination => { destinations.push(destination) }, t }))
    const valid = [...container.querySelectorAll<HTMLElement>('.dsh-pdf-bookmark-row')]
      .find(row => row.textContent?.includes('First chapter'))!
    await act(async () => { valid.click() })
    assert.deepEqual(destinations, [outline[0]!.dest], 'the entire valid row navigates')
    await act(async () => { valid.querySelector<HTMLButtonElement>('.dsh-pdf-bookmark-link')!.click() })
    assert.deepEqual(destinations, [outline[0]!.dest, outline[0]!.dest], 'button click does not navigate twice')
    assert.ok(container.querySelector('[title="destination removed"]'))
    const link = container.querySelector<HTMLAnchorElement>('a[href="https://example.com/"]')
    assert.equal(link?.textContent, 'Reference website')
    assert.equal(link?.rel, 'noopener noreferrer')
  })
})

test('quick-color storage reset and focused tooltip survive indirect browser events', async () => {
  await withDom(async (dom, container, render) => {
    dom.localStorage.setItem(HIGHLIGHT_QUICK_COLORS_KEY, JSON.stringify(['#ffff00']))
    await render(React.createElement(AnnotationColorBar, {
      value: '#ffff00', label: 'Palette', t, onQuickColor() {}, onPaletteColor() {},
    }))
    assert.equal(container.querySelectorAll('.dsh-pdf-highlight-swatch').length, 1)
    dom.localStorage.setItem(HIGHLIGHT_QUICK_COLORS_KEY, JSON.stringify(['#ffff00', '#ff9f0a']))
    await act(async () => { dom.dispatchEvent(new dom.StorageEvent('storage', { key: null })) })
    assert.equal(container.querySelectorAll('.dsh-pdf-highlight-swatch').length, 2)
    await render(React.createElement(ToolbarTooltip, { children: React.createElement('div', null,
      React.createElement('button', { 'data-tooltip': 'Zoom in' }, 'Zoom')) }))
    const button = container.querySelector<HTMLButtonElement>('button')!
    await act(async () => {
      button.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
      button.focus()
      await Promise.resolve()
    })
    assert.match(dom.document.body.querySelector('[role="tooltip"]')?.textContent ?? '', /Zoom in/)
    await act(async () => { dom.dispatchEvent(new dom.Event('scroll', { bubbles: true })) })
    assert.match(dom.document.body.querySelector('[role="tooltip"]')?.textContent ?? '', /Zoom in/)
    await act(async () => { button.blur(); await Promise.resolve() })
    await act(async () => { button.dispatchEvent(new dom.MouseEvent('pointerover', { bubbles: true })) })
    assert.match(dom.document.body.querySelector('[role="tooltip"]')?.textContent ?? '', /Zoom in/)
    button.getBoundingClientRect = () => ({ x: 20, y: 0, left: 20, top: 0, right: 40, bottom: 20,
      width: 20, height: 20, toJSON() {} }) as DOMRect
    await act(async () => { dom.dispatchEvent(new dom.Event('scroll', { bubbles: true })) })
    assert.equal(dom.document.body.querySelector('[role="tooltip"]'), null, 'a moving anchor hides its stale tooltip')
  })
})
