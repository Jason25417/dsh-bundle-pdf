# DSH PDF 阅读器

[English](README.md) | 中文

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 中一边对话，一边阅读 PDF。让模型查找相关原文、添加标注、跳转定位，再回到之前的阅读位置。

## 功能

- **阅读与导航**：连续滚动、缩放、缩略图、文字搜索，以及可选择历史位置的多级回退。
- **标注与书签**：高亮、下划线、删除线、批注、可拖动和调整尺寸的便签；编辑 PDF 内置书签及其层级。
- **翻译与解释**：单词释义、音标和例句；短语与句子翻译；收集多段文字或图像区域，分别提问后发送给当前会话。
- **模型操作**：读页、检索、标注、编辑书签和填写已有 AcroForm 表单，与用户共用草稿。
- **已签名 PDF**：已确认或可能带签名的文件仍可编辑，但保存会重写 PDF 并使任何现有签名失效。插件不验证签名真伪；声明禁止修改的认证签名需要额外确认。如需保留可验证原件，请先使用“另存为”。
- **保存与恢复**：撤销／重做、草稿恢复、保存／另存为和源文件冲突检测。
- **OCR 与检索**：区域截图、文字识别，以及基于自配 embedding 模型的语义搜索（实验功能）。在阅读器「索引」标签手动建立索引，查看各模型缓存能否复用，或逐份删除。索引持久化到磁盘，支持扫描页文字、图像描述、失败续建，重启或仅保存标注后继续复用。
- **输入快捷键**：解释问题、批注和便签输入框按 **Enter** 保存，**Shift+Enter** 换行，**Esc** 取消。
- **低缩放浏览**：缩放低于 **50%** 时进入纯浏览模式，仍可滚动、搜索、打开链接和查看标注，但暂不提供文字选择或复制；放大到 50% 即恢复。

## 功能演示

点击截图查看原尺寸。

- **按语义找原文**\
  只记得大意，或不确定书里有没有讲过？启用语义检索后，用自己的话问模型，它会按意思查找相关段落，还能帮你标记并跳转。

  [![左侧是对话，右侧是第 47 页被高亮的考试类比和批注标记](docs/screenshots/reader-overview.png)](docs/screenshots/reader-overview.png)

- **多处疑问一起问**\
  读到几处不懂的内容时，可以在解释模式里给每段选文或区域截图分别写下问题，再一起发到当前会话。

  [![带编号的 PDF 选段及解释材料列表中的两个问题](docs/screenshots/explanation-mode.png)](docs/screenshots/explanation-mode.png)

- **多级回退**\
  跳了几次页，想回到刚才读的地方？打开回退菜单，选中之前的位置就能直接回去。

  [![第 156 页打开的回退菜单，列出了四个历史阅读位置](docs/screenshots/navigation-history.png)](docs/screenshots/navigation-history.png)

- **扫描目录转书签**\
  扫描版的书没有书签时，可以让模型读取目录、校准页码，生成可点击跳转的多级书签。

  [![扫描版教材及侧栏中自动生成的章节书签](docs/screenshots/scanned-pdf-bookmarks.png)](docs/screenshots/scanned-pdf-bookmarks.png)

- **翻译扫描页文字**\
  扫描页的文字选不中？框住要翻译的段落，插件会先识别文字，再在侧栏显示译文。内置翻译引擎默认跟随当前会话模型。要为翻译指定模型，请在 PDF 设置的「翻译模型来源」中选择「指定模型」。也可以直接在会话里要求模型进行翻译，模型会调用相应的工具进行处理。

  [![扫描版教材及翻译侧栏中的中文原文和英文译文](docs/screenshots/scanned-pdf-translation.png)](docs/screenshots/scanned-pdf-translation.png)

## 安装

请使用下方 npm 包名安装，不要使用 GitHub 链接。源码仓库不含 `dist/`，直接安装会因缺少入口文件而无法启用插件。

- **GUI**：打开 **插件 → 添加插件**，输入 `@dylanl1/dsh-plugin-pdf`，安装后点击 **立即启用**。

- **CLI**：将 `<profile>` 替换为所用 profile：

  ```sh
  dsh plugin --profile <profile> add @dylanl1/dsh-plugin-pdf
  ```

  Desktop 用户需通过应用菜单的 **管理 dsh 命令…** 安装自带 CLI。先启动一次 Desktop，再完全退出，以 `--profile desktop` 安装后重新打开；单独通过 npm 安装的 CLI 不能管理桌面版插件。

本插件自带一个小型 OCR 模型，支持中英文识别。在 PDF 设置中选择 **Local Tesseract OCR** 即可使用（默认选项）。

## 模型工具

- 文档：`pdf_current`、`pdf_open`、`pdf_close`、`pdf_info`、`pdf_status`。
- 阅读：`pdf_page_read`、`pdf_page_render`。
- 检索与证据：`pdf_keyword_search`、`pdf_semantic_search`、`pdf_evidence_read`。
- 标注：`pdf_annotation_list`、`pdf_annotation_create`、`pdf_annotation_update`、`pdf_annotation_delete`。
- 书签：`pdf_bookmark_list`、`pdf_bookmark_edit`。
- 表单：`pdf_form_inspect`、`pdf_form_fill`。
- 导航与保存：`pdf_page_jump`、`pdf_save`。
- 图像：`ocr_recognize`、`image_understand`。

`pdf_open` 只在后台打开文档；跳转需要阅读器已显示。模型编辑直接写入与 Reader 共用的草稿，覆盖保存原文件仍需用户确认。加密 PDF 首次可返回密码要求，随后用 `password` 重试；若返回 `baselineMismatch`，用 `baselineChoice: "adopt-current"` 或 `"retain-operations"` 明确选择。密码只保留在 Host 工作副本内存中，不会序列化。参数和示例见[工具文档](docs/agent-tools.md)与[工作副本抽象模型](docs/working-copy-model.md)。

## 扩展引擎

OCR、图像理解、翻译和 embedding 均支持第三方实现。将扩展写成独立的 DSH Host 插件，在 `peerDependencies` 中声明本包，通过公开 SDK 向对应服务注册后端，并安装到相同 Host profile，即可在 PDF 设置中选择。

参考 [`examples/`](examples/README.md) 中的 [`http-engines`](examples/http-engines)：一个提供 HTTP OCR 和图像理解后端的独立插件。接口与生命周期约定见[引擎扩展](docs/engine-extensions.md)。

## 架构

```mermaid
flowchart BT
  User["用户"]

  subgraph TS["TS 层"]
    direction BT
    Snapshot["快照渲染"]
    Ops["操作"]
    Src["源文件"]
    Copy["基线（即工作副本）"]
    Tools["模型工具"]
    Facade["facade"]
    Derived["派生数据层<br/>（带身份）"]
    subgraph Cordis["Cordis 服务"]
      direction LR
      Image["图像理解引擎"]
      Translation["翻译引擎"]
      OCR["OCR 引擎"]
      Embedding["embedding 引擎"]
    end
    subgraph Caps["PDF 原生能力"]
      direction LR
      RenderPage["渲染页面"]
      RenderForm["渲染 AcroForm"]
      PreviewSig["预览签名"]
      Outlines["内置书签"]
      More["…"]
    end
  end

  subgraph NativeLayer["原生层"]
    APIs["原生 API"]
  end

  Snapshot --> User
  Ops --> Snapshot
  Facade --> Snapshot
  Copy --> Ops
  Src --> Copy
  Caps --> Copy
  Caps --> Tools
  Facade --> Tools
  Cordis -->|就地调用| Facade
  Facade -->|补充或生成派生数据| Derived
  Derived --> Facade
  Cordis --> Derived
  APIs --> Caps
  Cordis ~~~ Snapshot
```

阅读器渲染共享工作副本的快照，并把编辑记录为该基线之上的操作。facade 同时服务于阅读器和模型工具，通过 Cordis 引擎服务补充或生成派生数据；PDF 原生能力向工作副本和模型工具提供渲染、表单、签名预览与书签读取。文档检查与写入在独立进程中运行，不占用渲染队列；运行时边界见[架构文档](docs/architecture.md)。

## 开发

先构建[固定版本的 PDFium SDK](https://github.com/dingyiliao/dsh-bundle-pdf/blob/main/native/pdfium/README.md)。

```sh
npm ci
DSH_PDFIUM_ROOT=/path/to/sdk npm run native:build
npm run build
```

检查与测试：`npm run check`、`npm run test:web`、`npm run test:coverage:project`。另见[语义检索配置与基准测试](docs/retrieval.md)、[打包与发布](docs/releasing.md)。

## 许可证

[MIT](LICENSE)。发布包附带所用原生组件及依赖的第三方许可证。
