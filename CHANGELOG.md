# Changelog

All notable user-visible changes to this project are documented here. Versions follow the package version in `package.json`.

## [Unreleased]

### Fixed

- Error and warning text in the reader, index settings, and evidence cards now follows the host theme and stays readable in dark mode.

## [0.1.13] - 2026-12-15

### Added

- None.

### Changed

- Manage each PDF’s embedding indexes in the reader’s Index tab. Inspect reuse status, start or resume indexing, and delete individual caches. Semantic search reads completed indexes. Opening a PDF no longer starts a build.
- Updated for DeepSeek Harness 0.3.x (tested on 0.3.0-rc.2): React 19 client runtime compatibility, Host migration to ctx.modelController and ctx.desktopFiles, and native tool registry compatibility.

### Fixed

- None.

### Breaking

- Requires DeepSeek Harness >=0.3.0-rc.1 <0.4.0-0. DeepSeek Harness 0.2.x is no longer supported by this release; remain on 0.1.12 for 0.2.x deployments.

### Migration

- Upgrade DeepSeek Harness to 0.3.0-rc.1 or newer before updating @dylanl1/dsh-plugin-pdf to 0.1.13.

### Known issues

- PDFs that are both encrypted and signed remain read-only. For scanned text or symbols without a usable Unicode mapping, use an image region or explicit OCR to gather evidence.

## [0.1.12] - 2026-12-10

### Added

- PDF settings now let you choose a dedicated DSH model for text translation. Translation follows the current conversation model by default.

### Changed

- New PDFs open with Bookmarks selected and the reading sidebar collapsed. Switching back to a PDF restores its selected section and whether it was expanded.

### Fixed

- Sticky notes and annotation comment cards stay at their drop position while the move is saved. Card actions and bookmark controls stay in place during a write.
- Starting or reapplying the PDF plugin leaves saved draft baselines on disk. When a PDF opens, the default JSON backend and file-backed SQLite read its draft and associated baseline by key.
- Double-clicking a word stops at the edge of its line or at a visible gap between words, even when the extracted PDF text omits the line break or space.
- Selected text stays visible while using the selection toolbar to copy, highlight or translate it.

### Breaking

- None.

### Migration

- None.

### Known issues

- PDFs that are both encrypted and signed remain read-only. For scanned text or symbols without a usable Unicode mapping, use an image region or explicit OCR to gather evidence.

## [0.1.11] - 2026-11-29

### Changed

- Pages that mix readable native text with undecodable glyphs (such as LaTeX math symbols) retain their native PDFium text layer and native selection instead of replacing the entire page with local OCR.
- Selection evidence, text annotations and navigation validate the selected character range rather than rejecting the whole page; automatic scan-page indexing OCR now runs only on pages with no readable native text.
- Semantic indexing overlaps sliced page extraction with embedding requests.
- Stored `local-ocr` evidence is marked stale.

### Fixed

- Active text selections cancel cleanly when scrolled out of the rendered viewport.
- Native PDFium text extraction emits `U+FFFD` with glyph bounds for undecodable characters so extracted offsets align with native selection geometry.

### Breaking

- None.

### Migration

- None.

### Known issues

- Encrypted PDFs that are also signed remain on the stricter protected-document path and are not made editable by the ordinary signed-PDF policy.
- Selections that directly include undecodable glyphs without a valid PDF Unicode mapping cannot produce character-level native text evidence; select an image region or run explicit OCR for those symbols.

## [0.1.10] - 2026-11-21

### Added

- A baseline-backed Working Copy model shared by the Reader and agent tools, with explicit baseline mismatch choices instead of silently discarding operations.
- Background model opening of protected PDFs through the same Host baseline provider used by the Reader.
- Signature-risk reporting for files whose signature structures cannot be conclusively inspected.

### Changed

- Signed and possibly signed PDFs remain editable. Saving rewrites the PDF and invalidates any existing signature instead of treating the file as read-only.
- Reader feedback that does not block reading now lives in the activity rail: read-only, encrypted, signature, conflict, position and error notices, including the unlock-editing action. Password, reload and Save As prompts remain dialogs.
- Certification signatures with DocMDP permission 1 require an additional explicit confirmation before saving.
- Working Copy identity, baseline resources, operation sets and rendered content contexts now have separate lifecycle contracts.

### Breaking

- None.

### Migration

- No stored-data migration is required. Applications that assumed every signed PDF was read-only should use the reported signature state and save warning instead.

### Known issues

- Encrypted PDFs that are also signed remain on the stricter protected-document path and are not made editable by the ordinary signed-PDF policy.

## [0.1.9] - 2026-11-21

Native packages only; the plugin package did not reach the registry. Superseded by 0.1.10.

## [0.1.8] - 2026-11-13

### Added

- Public OCR, image-understanding, translation and embedding extension SDKs.
- Native PDFium packages for the supported platforms and clean-install package verification.
- Shared Reader/agent drafts, built-in bookmark editing, AcroForm filling and persistent semantic indexes.
