import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { launchPdfBrowser } from '../launch.ts'

it.each(['retained', 'remounted'])('restores the reading sidebar across file switches with %s document bodies', async mode => {
  const entry = new URL('../../surfaces/client/viewer/fixtures/sidebar-file-switch.web.fixture.tsx', import.meta.url)
  const bundle = await build({ entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
    format: 'iife', platform: 'browser', loader: { '.css': 'text' } })
  const browser = await launchPdfBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1120, height: 740 } })
    page.setDefaultTimeout(5_000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    // A real origin provides the session storage used by the sidebar layout.
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html',
      body: '<meta charset="utf-8"><div id="root"></div>' }))
    await page.goto('http://localhost/?' + mode)
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })

    const reader = page.locator('.dsh-pdf-reader:visible')
    const file = (label: string) => page.getByRole('button', { name: label, exact: true })
    const bookmarks = reader.getByRole('tab', { name: 'Bookmarks', exact: true })
    const searchTab = reader.getByRole('tab', { name: 'Search', exact: true })
    const query = reader.getByRole('textbox', { name: 'Search', exact: true })
    const hits = reader.locator('.dsh-pdf-search-hit')
    await expect.poll(() => bookmarks.getAttribute('aria-selected')).toBe('true')
    expect(await bookmarks.getAttribute('aria-expanded')).toBe('false')
    await searchTab.click()
    await query.fill('alpha')
    await query.press('Enter')
    await expect.poll(() => hits.count()).toBe(1)
    const result = await hits.first().textContent()
    await searchTab.click()

    await file('beta.pdf').click()
    await expect.poll(() => bookmarks.getAttribute('aria-selected')).toBe('true')
    expect(await bookmarks.getAttribute('aria-expanded')).toBe('false')
    await searchTab.click()
    expect(await query.inputValue()).toBe('')
    expect(await hits.count()).toBe(0)
    await file('alpha.pdf').click()
    await expect.poll(() => searchTab.getAttribute('aria-selected')).toBe('true')
    expect(await searchTab.getAttribute('aria-expanded')).toBe('false')
    await searchTab.click()
    await expect.poll(() => query.inputValue()).toBe('alpha')
    expect(await hits.first().textContent()).toBe(result)

    await bookmarks.click()
    await reader.getByRole('button', { name: 'Add PDF bookmark', exact: true }).click()
    const name = reader.getByRole('textbox', { name: 'Bookmark name', exact: true })
    await name.fill('Unsubmitted name')
    await file('beta.pdf').click()
    await expect.poll(() => searchTab.getAttribute('aria-expanded')).toBe('true')
    expect(await query.inputValue()).toBe('')
    await file('alpha.pdf').click()
    await expect.poll(() => bookmarks.getAttribute('aria-expanded')).toBe('true')
    expect(await name.count()).toBe(0)
    expect(await reader.locator('.dsh-pdf-bookmark-row').count()).toBe(0)
    const indexTab = reader.getByRole('tab', { name: 'Index', exact: true })
    await indexTab.click()
    await file('beta.pdf').click()
    await expect.poll(() => searchTab.getAttribute('aria-selected')).toBe('true')
    await file('alpha.pdf').click()
    await expect.poll(() => indexTab.getAttribute('aria-selected')).toBe('true')
    expect(await indexTab.getAttribute('aria-expanded')).toBe('true')
    expect(errors).toEqual([])
  } finally { await browser.close() }
})
