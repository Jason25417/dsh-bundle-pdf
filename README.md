# DSH PDF Reader

English | [中文](README.zh.md)

Read PDFs alongside your [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) conversation. Let the model find relevant passages, annotate them, navigate to the source, and return to your previous reading position.

## Features

- **Read and navigate**: continuous scrolling, zoom, thumbnails, text search, and multi-step back history with selectable destinations.
- **Annotate and bookmark**: highlights, underlines, strikeouts, comments, draggable and resizable notes, and editing of the PDF's built-in bookmark tree.
- **Translate and explain**: word meanings, pronunciation and examples; phrase and sentence translations; questions attached to multiple text passages or image regions, sent together to the current conversation.
- **Agent control**: read, search, annotate, edit bookmarks and fill existing AcroForm fields in the same draft as the user.
- **Save and recover**: undo/redo, draft recovery, save/save as, and source-file conflict detection.
- **Signed PDFs**: signed or possibly signed files remain editable, but saving rewrites the PDF and invalidates any existing signature. The plugin does not verify signature authenticity. Certification signatures that forbid changes require an additional confirmation; use Save as first if you need to preserve the verifiable original.
- **OCR and retrieval**: region capture, text recognition and experimental semantic search with your own embedding service. Use the reader’s Index tab to build, check or delete each model’s index for the current PDF. Disk-backed indexes include scanned-page text and image descriptions, resume interrupted work, and survive restarts and annotation-only saves.
- **Input shortcuts**: in explanation, comment and note editors, **Enter** saves, **Shift+Enter** inserts a newline, and **Esc** cancels.
- **Low-zoom reading**: below **50%** zoom the reader is browse-only. Scrolling, search, links and annotations remain available, but text selection and copy are disabled until you zoom back to 50%.

## Screenshots

Click a screenshot to open it at full resolution.

- **Find passages by meaning**\
  If you only remember the gist or aren't sure the book covers a topic, enable semantic search and ask in your own words. The model can find related passages, mark them, and take you there.

  [![Chat beside the highlighted exam analogy and its comment marker on page 47](docs/screenshots/reader-overview.png)](docs/screenshots/reader-overview.png)

- **Ask about multiple passages**\
  When several passages or figures leave you with questions, add a question to each text selection or cropped screenshot in Explanation mode and send them together to the current chat.

  [![Two numbered PDF selections and their questions in the explanation list](docs/screenshots/explanation-mode.png)](docs/screenshots/explanation-mode.png)

- **Jump back through your history**\
  Lost your place after several jumps? Pick an earlier reading position from the back menu and go straight there.

  [![Back history showing four earlier reading positions while page 156 is open](docs/screenshots/navigation-history.png)](docs/screenshots/navigation-history.png)

- **Create bookmarks from a scanned table of contents**\
  When a scanned book has no bookmarks, the model reads its table of contents, matches the page numbers, and creates a clickable bookmark tree.

  [![Scanned textbook with the generated chapter and section bookmarks in the sidebar](docs/screenshots/scanned-pdf-bookmarks.png)](docs/screenshots/scanned-pdf-bookmarks.png)

- **Translate scanned text**\
  Can't select text on a scanned page? Draw a box around the passage. The reader recognizes the text first, then shows the translation in the sidebar. The built-in translation engine follows the conversation model by default. To use a dedicated model, choose **Specify model** under **Translation model source** in PDF settings. You can also ask the model to translate directly in chat, and it will use the appropriate tools.

  [![Scanned textbook beside the recognized Chinese text and English translation](docs/screenshots/scanned-pdf-translation.png)](docs/screenshots/scanned-pdf-translation.png)

## Install

Use the npm package name below, not a GitHub URL. The source repository does not include `dist/`; installing it directly leaves the entry files missing and prevents the plugin from loading.

- **GUI**: open **Plugins → Add plugin**, enter `@dylanl1/dsh-plugin-pdf`, install, then click **Enable now**.

- **CLI**: replace `<profile>` with your profile:

  ```sh
  dsh plugin --profile <profile> add @dylanl1/dsh-plugin-pdf
  ```

  For Desktop, install its bundled CLI through **Manage dsh Command…** in the app menu. Launch Desktop once, fully quit it, install with `--profile desktop`, then reopen it. A separately npm-installed CLI cannot manage Desktop's plugins.

The plugin includes a small OCR model supporting Chinese and English. Select **Local Tesseract OCR** in PDF settings to use it (the default option).

## Agent tools

- Documents: `pdf_current`, `pdf_open`, `pdf_close`, `pdf_info`, `pdf_status`.
- Reading: `pdf_page_read`, `pdf_page_render`.
- Search and evidence: `pdf_keyword_search`, `pdf_semantic_search`, `pdf_evidence_read`.
- Annotations: `pdf_annotation_list`, `pdf_annotation_create`, `pdf_annotation_update`, `pdf_annotation_delete`.
- Bookmarks: `pdf_bookmark_list`, `pdf_bookmark_edit`.
- Forms: `pdf_form_inspect`, `pdf_form_fill`.
- Navigation and saving: `pdf_page_jump`, `pdf_save`.
- Images: `ocr_recognize`, `image_understand`.

`pdf_open` opens documents in the background; navigation requires a visible Reader. Agent edits go straight into the same draft as the Reader; overwriting the source still requires user approval. For protected PDFs, retry with the `password` parameter after a password-required error. If `baselineMismatch` is returned, pass `baselineChoice: "adopt-current"` or `"retain-operations"`; the password stays in Host memory and is never serialized. See the [tool documentation](docs/agent-tools.md) and [working-copy model](docs/working-copy-model.md) for parameters and boundaries.

## Extend engines

OCR, image understanding, translation and embedding support third-party implementations. Build an independent DSH Host plugin, declare this package as a peer dependency, register your backend with the corresponding service through the public SDK, and install it in the same Host profile. It then appears in PDF settings.

Start with [`http-engines`](examples/http-engines) in [`examples/`](examples/README.md), an independent plugin providing HTTP OCR and image-understanding backends. See [engine extensions](docs/engine-extensions.md) for API and lifecycle contracts.

## Architecture

```mermaid
flowchart BT
  User["User"]

  subgraph TS["TS layer"]
    direction BT
    Snapshot["Snapshot render"]
    Ops["Operations"]
    Src["Src file"]
    Copy["Baseline (i.e. Working copy)"]
    Tools["Model tools"]
    Facade["facade"]
    Derived["Derived data layer<br/>(with identity)"]
    subgraph Cordis["Cordis services"]
      direction LR
      Image["Image understanding engines"]
      Translation["Translation engines"]
      OCR["OCR engines"]
      Embedding["Embedding engines"]
    end
    subgraph Caps["Pdf native capabilities"]
      direction LR
      RenderPage["render page"]
      RenderForm["render acroform"]
      PreviewSig["preview signature"]
      Outlines["outlines"]
      More["..."]
    end
  end

  subgraph NativeLayer["Native layer"]
    APIs["Native APIs"]
  end

  Snapshot --> User
  Ops --> Snapshot
  Facade --> Snapshot
  Copy --> Ops
  Src --> Copy
  Caps --> Copy
  Caps --> Tools
  Facade --> Tools
  Cordis -->|call in place| Facade
  Facade -->|supplement derived data or generate derived data| Derived
  Derived --> Facade
  Cordis --> Derived
  APIs --> Caps
  Cordis ~~~ Snapshot
```

The Reader renders snapshots of the shared working copy and records edits as operations on that baseline. The facade serves both the Reader and model tools, completing or generating derived data through Cordis engine services, while PDF native capabilities feed the working copy and the tools. Document inspection and writes run in their own process, off the render queue; see the [architecture](docs/architecture.md) for the runtime boundaries.

## Development

Build the [pinned PDFium SDK](https://github.com/dingyiliao/dsh-bundle-pdf/blob/main/native/pdfium/README.md) first.

```sh
npm ci
DSH_PDFIUM_ROOT=/path/to/sdk npm run native:build
npm run build
```

Checks and tests: `npm run check`, `npm run test:web`, `npm run test:coverage:project`. See also [retrieval configuration and benchmarks](docs/retrieval.md) and [packaging and releases](docs/releasing.md).

## License

[MIT](LICENSE). Published packages include the third-party licenses for their native components and dependencies.
