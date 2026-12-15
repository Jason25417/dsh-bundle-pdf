import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { createPdfModelOptions } from '../../../src/surfaces/host/routes/model-options.js'
import { launchPdfBrowser } from '../launch.js'

it('saves a text-only translation model independently of the image model and can return to the session', async () => {
  const entry = new URL('../support/model-settings.fixture.tsx', import.meta.url)
  const bundle = await build({ entryPoints: [fileURLToPath(entry)], write: false, bundle: true, format: 'iife', platform: 'browser' })
  const browser = await launchPdfBrowser()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const requests: object[] = []
    const signal = new AbortController().signal
    const readModels = createPdfModelOptions(() => ({ async catalog() {
      return { groups: [{ id: 'fixture', name: 'Configured provider', models: [
        { id: 'text', name: 'Text only', reasoning: { defaultEffort: 'low',
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
        { id: 'vision', name: 'Visual' },
      ] }], failures: [] }
    } }), () => ({ async resolveModelInfo(_provider, model) {
      return { inputModalities: model === 'text' ? ['text'] : ['text', 'image'] }
    } }), signal)
    await page.route('http://localhost/settings', route => route.fulfill({ contentType: 'text/html',
      body: '<div id="root"></div><script src="/settings.js"></script>' }))
    await page.route('http://localhost/settings.js', route => route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0]!.text }))
    await page.route('http://localhost/api', async route => {
      const { method, payload } = route.request().postDataJSON()
      expect(method).toBe('pdf.model-options')
      requests.push(payload)
      await route.fulfill({ json: { ok: true, value: await readModels(payload, signal) } })
    })
    await page.goto('http://localhost/settings')
    const combo = (name: string) => page.getByRole('combobox', { name, exact: true })
    const textSource = combo('Translation model source'), imageSource = combo('Model source')
    const textModel = combo('Text model'), imageModel = combo('Visual model'), effort = combo('Reasoning effort')
    const selectedLabel = (control: ReturnType<typeof combo>) => control.locator('option:checked').textContent()
    const configs = () => page.evaluate(() => JSON.parse(localStorage.getItem('pdf-settings') ?? '{}').engineConfigurations)
    expect(await combo('Translation engine').inputValue()).toBe('dsh-model')
    expect(await textSource.inputValue()).toBe('follow')
    expect(await imageSource.inputValue()).toBe('follow')
    expect(requests).toEqual([])

    await textSource.selectOption('specified')
    await textModel.selectOption({ label: 'Text only' })
    await effort.selectOption({ label: 'High' })
    const translation = { provider: 'fixture', model: 'text', reasoningEffort: 'high' }
    await expect.poll(configs).toMatchObject({ translation: { 'dsh-model': translation } })
    expect(requests).toEqual([{ purpose: 'translation' }])
    expect(await imageSource.inputValue()).toBe('follow')

    await imageSource.selectOption('specified')
    await imageModel.selectOption({ label: 'Visual' })
    expect(await imageModel.getByRole('option', { name: 'Text only' }).count()).toBe(0)
    const image = { provider: 'fixture', model: 'vision' }
    await expect.poll(configs).toMatchObject({ image: { 'dsh-vision': image }, translation: { 'dsh-model': translation } })
    expect(requests).toEqual([{ purpose: 'translation' }, {}])

    await page.reload()
    await expect.poll(() => selectedLabel(textModel)).toBe('Text only')
    expect(await selectedLabel(effort)).toBe('High')
    await expect.poll(() => selectedLabel(imageModel)).toBe('Visual')
    await textSource.selectOption('follow')
    await expect.poll(configs).toEqual({ image: { 'dsh-vision': image } })
    await page.reload()
    expect(await textSource.inputValue()).toBe('follow')
    expect(await textModel.count()).toBe(0)
    await expect.poll(() => selectedLabel(imageModel)).toBe('Visual')
    expect(errors).toEqual([])
  } finally { await browser.close() }
})
