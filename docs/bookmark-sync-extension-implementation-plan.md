# 浏览器书签 → ghome 同步扩展：详细实施与审核计划

- 状态：已实现 v0.1.1；核心链路、真实 Forgejo Contents API、本地真实 ghome Forgejo 源/webhook 与 Chrome 故障恢复均已验证；部署级验收余项见实现仓库 `docs/STATUS.md`
- 日期：2026-12-24
- 产品依据：[项目计划](bookmark-sync-extension-plan.md)
- 源码仓库：<https://git.xhupo.com/simon/ghome-bookemarks2forgejo.git>
- 目标：把已确认的产品规则拆成可执行的数据模型、模块、状态机、测试和里程碑

本文回答“怎么实现、按什么顺序做、做到什么算完成”。产品取舍以项目计划为准；本文补充工程实现细节和审核结果。
实现已推送到源码仓库（v0.1.0）；当前进展与未验证项以实现仓库的 `docs/STATUS.md` 为准。

## 1. 交付范围与不变量

### 1.1 v1 必须交付

1. Chrome Manifest V3 扩展，可 `load unpacked` 安装；不发布商店，不做 Firefox。
2. 配置任意 Forgejo HTTP(S) 仓库、branch、`nav.yaml` 路径和 token；仓库 URL 可解析，也可手动编辑各字段。
3. 选择“书签栏”下任意层级的子文件夹作为根目录；嵌套组名用 `/`，直属书签组名默认为 `书签栏/未分类`。
4. 接管范围可设为“全部组”或“仅选定组”；范围外组原样保留。
5. 书签变化后生成持久化待确认差异；自动打开可编辑审阅窗口；点击“确认并同步”以前绝不 PUT。
6. 组和链接可以逐项勾选是否纳入本次；未勾选的变更保留为待处理；组名、链接标题、`private` 等字段可以覆盖编辑。
7. 新链接、新建组默认 `private: true`，确认前可改。
8. 首次同步迁移远端旧元数据：唯一匹配的自动预填，歧义由用户选择；确认后按 Chrome ID 保存覆盖层。
9. 保留 `nav.yaml` 的全部非 `groups` 顶层配置和接管范围外组。
10. 处理冲突、网络失败、token 失效、离线、重启和导入；不静默覆盖、不重复提交。

### 1.2 实现不变量

- **确认门禁**：从书签事件到已有写入的代码路径中，不存在“生成完直接 PUT”的分支。
- **冻结语义**：用户确认的是一份已经展示的 `groups` 结果；重试不得从新书签重新生成或扩大该批次。
- **身份语义**：已确认元数据按 Chrome 文件夹/书签 ID 关联，不按名称或 URL 猜。
- **所有权语义**：扩展只写受管组；非 `groups` 顶层字段和未接管组从当前远端文档保留。
- **单一修改者**：只有 service worker 修改状态并发起 Forgejo 写请求；UI 通过消息提交意图。
- **可恢复语义**：待确认草稿、已确认写意图和最后成功快照都在 `chrome.storage.local` 中，service worker 被回收不丢。

### 1.3 边界处理

- `nav.yaml` 不存在时，不自动创建。首次同步审阅中明确显示“将新建文件”，用户确认后按 M0 验证的 Forgejo 创建方式执行。
- 根目录缺失或读取失败：停止生成差异，要求重新选根目录，不能当作空目录。
- `private` 是 ghome 的展示访问控制，不是对仓库读者的加密。
- v1 不做多浏览器/多 profile 协调；同一时间只有一个扩展写者。

## 2. 技术选型与架构决定

| 编号 | 决定 | 理由 |
| --- | --- | --- |
| D1 | TypeScript 严格模式 + React + Vite，多页面入口 | 审阅表单状态复杂；React 便于做可测试的受控表单。构建保持普通 MV3 产物 |
| D2 | 包管理用 npm，提交 `package-lock.json` | 独立仓库需要可复现构建；与当前实现一致 |
| D3 | YAML 用支持 Document API 的 `yaml` | 需要保留未修改顶层节点并把差异控制到 `groups` |
| D4 | 测试用 Vitest + Playwright；真实扩展使用 unpacked 构建 | 核心纯函数可快测，浏览器能力单独做 E2E |
| D5 | service worker 是唯一状态修改者和 Forgejo 调用者 | MV3 页面可能关闭；避免 UI 与后台各发一次写请求 |
| D6 | 所有关键状态放 `chrome.storage.local`，token 单独存放 | SW 被回收后仍可恢复；导出状态时不带 token |
| D7 | 使用 optional host permissions，用户保存仓库后按需申请 | 支持用户自定义 Forgejo 地址，不默认申请所有站点 |
| D8 | 审阅用独立扩展窗口，不用 action popup 承载表单 | 多组多字段编辑容易被失焦关闭；action popup 只显示状态 |
| D9 | 不维护服务器；所有推进由 Chrome 事件、用户操作或 alarm 触发 | 个人单机使用即可 |
| D10 | 源码在独立仓库；本计划文档继续留在 ghome docs | 已确认 |

### 2.1 权限

- 必选：`bookmarks`、`storage`、`alarms`。只有实现系统通知降级时才使用 `notifications`，并尽量按需申请。
- `optional_host_permissions`：声明 `http://*/*` 和 `https://*/*`，在保存 Forgejo 地址的用户手势中只请求该地址的 origin。
- 不申请 `tabs`、`history`、`downloads` 等与功能无关权限；不注入 content script。
- 网络请求只由 service worker 发出，目标限定为已配置的 Forgejo 地址。

### 2.2 运行约束

- 以实现时的 Chrome stable 为目标，M0 记录实际版本；不维护旧版兼容矩阵。
- 审阅窗口自动打开用 `chrome.windows.create`/聚焦现有窗口；如果目标 Chrome 不允许后台自动聚焦，M0 必须记录并改用“系统通知 + 角标 + 用户点击打开审阅窗口”，不能降级成静默同步。
- `chrome.alarms` 只保证最终恢复，不保证秒级；1–3 秒 debounce 用内存 timer，另存待处理时间戳和 alarm 兜底。

## 3. 代码模块划分

独立仓库建议布局：

```text
src/
  manifest.json
  background/
    index.ts              # 绑定 Chrome 事件、注册 alarm、启动恢复
    lifecycle.ts          # onStartup/onInstalled、导入开始/结束、alarm 合并
    router.ts             # 类型化消息路由
    sync-controller.ts    # 状态机、触发、确认、写入、恢复
  core/
    types.ts              # Settings/Scope/Overlay/Snapshot/Pending/Approved
    bookmarks.ts          # 书签树 → 扁平关系
    mapper.ts             # 关系 → 目标 groups 和默认值
    validate.ts           # ghome 字段契约校验
    diff.ts               # 基线 vs 目标 → 待确认实体变化
    selection.ts          # 组/条目的本次纳入合并
    migration.ts          # 首次远端字段匹配
    remote-ledger.ts      # 远端 groups 摘要、key 账本、冲突恢复匹配
    yaml-merge.ts         # YAML Document 解析与局部替换
  forgejo/
    repo-url.ts           # 仓库 URL 解析与校验
    client.ts             # Contents API、错误分类、脱敏
  storage/
    state-store.ts        # 版本化状态和原子保存
    message-bus.ts        # UI ↔ SW 类型
  ui/
    options/              # 仓库、根目录、接管范围、迁移
    review/               # 待确认与字段编辑
    popup/                # 状态、待处理数、入口
  shared/
    errors.ts
    hashing.ts
  assets/
tests/
  unit/
  integration/
  e2e/
  fixtures/
```

### 3.1 依赖方向

`ui → shared`；`background → core + storage + forgejo`；`core` 不依赖 `chrome.*` 和 DOM；`forgejo` 不依赖 `ui`。
chrome API 通过接口注入，测试用 fake 实现代替。

### 3.2 只通过消息改变状态

UI 不得直接调用 Forgejo，也不得独立推进写状态。UI 消息至少包括：

- `SAVE_CONFIG`、`REQUEST_HOST_PERMISSION`（权限调用仍须由 UI 的用户手势触发）
- `SELECT_ROOT`、`SET_SCOPE`、`START_MIGRATION`
- `SAVE_DRAFT_EDIT`、`CONFIRM_REVIEW`、`OPEN_REVIEW`
- `RETRY_APPROVED`、`EXPORT_STATE`、`IMPORT_STATE`、`RESET_STATE`

service worker 先校验消息对应 batchId / 状态版本，再修改状态；重复点击确认必须幂等。

## 4. 持久化模型

### 4.1 数据形状（示意）

```ts
type GroupKey = `folder:${string}` | `direct:${string}` | `remote:${string}`;
type LinkKey = `bookmark:${string}` | `remoteLink:${string}`;
type ContextKey = string;              // 完整目标配置 + rootFolderId 的稳定摘要

type Scope =
  | { mode: 'all' }
  | { mode: 'selected'; managedGroupKeys: GroupKey[] };

interface SyncContext {
  contextKey: ContextKey;
  target: { baseUrl: string; owner: string; repo: string; branch: string; path: string };
  rootFolderId: string;
  directGroupName: string;            // 写入为 书签栏/<directGroupName>
  scope: Scope;
  debounceMs: number;
  committedOverlay: Record<GroupKey | LinkKey, Override>;
  snapshot: PublishedSnapshot | null;
  pending: PendingBatch | null;
  approved: ApprovedWrite | null;
  dirtyGeneration: number;            // 冻结审阅期间的新变化，见 5.10
  importing: boolean;                 // 导入期间的写门；只在当前浏览器会话内有效
}

interface Override {
  name?: string;                      // group name 或 link title 的覆盖值
  icon?: string;
  description?: string;
  color?: string;
  private?: boolean;
  tags?: string[];
  hotkey?: string;
  newTab?: boolean;
  pinned?: boolean;
  probe?: boolean;
}

interface PublishedGroup {
  key: GroupKey;                      // folder:<id>、direct:<rootId> 或 remote:<uuid>
  source: 'bookmark' | 'remote';
  folderId?: string;
  name: string;
  fields: Override;
  links: PublishedLink[];
}

interface PublishedSnapshot {
  sha: string | null;                 // 最近一次写入/读取拿到的 blob sha
  groups: PublishedGroup[];           // 含未接管组的规范值
  wholeGroupsDigest: string;           // 完整 groups 规范化后的摘要，用于确认/冲突
  capturedAt: number;
}

interface PendingBatch {
  id: string;
  generation: number;
  baseSnapshotDigest: string;
  createdAt: number;
  frozen: boolean;                    // 打开审阅或开始编辑后不再吸收新事件
  changes: PendingChange[];           // 组/链接级别；每项带 checked
  edits: Record<string, Override>;    // 尚未确认的字段编辑
  selected: Record<string, boolean>;
  migrationProposal?: MigrationProposal; // 首次匹配结果，确认成功后才提升
}

interface ApprovedWrite {
  batchId: string;
  contextKey: ContextKey;
  target: { baseUrl: string; owner: string; repo: string; branch: string; path: string };
  targetId: string;
  approvedGroups: unknown;            // 用户确认后的 groups 候选（冻结）
  baseGroupsDigest: string;
  createdAt: number;
  attempts: number;
  state: 'approved' | 'writing' | 'failed' | 'conflict';
}
```

实际状态以 `ContextKey` 为顶层命名空间；`token` 放在独立 key，不进入导出 JSON。`contextKey` 的输入必须包括完整
目标配置（baseUrl、owner、repo、branch、path）和 `rootFolderId`，不是只用 owner/repo 或当前路径名称。切换
根目录或目标时旧 context 整体暂停并保留，不把旧 scope/snapshot/pending/approved 解释成新 context 的删除。
`approved` 存在或正在写时禁止切换；已存在的 `ApprovedWrite` 同时冻结完整 target，只写它获批时的那一个目标。

状态对象写入前做 schema 验证和备份升级；任何一次对状态修改都通过 service worker 队列串行化。`dirtyGeneration`
和当前已冻结 batch 分开持久化，不能用一个 `pending` 槽位同时承载“正在看”和“后来发生”的变化。

### 4.2 身份 key

- 分组：来自书签的用 `folder:<folderId>`；根目录直属书签组用 `direct:<rootFolderId>`；只有远端存在、
  不能从书签生成的组用 `remote:<uuid>`。直属组可被单独选中、保留元数据并成为删除候选，不借用根目录 ID 冒充文件夹。
- 链接：来自书签的用 `bookmark:<bookmarkId>`；迁移期只有远端的链接用 `remoteLink:<uuid>`。
- 覆盖层、scope、snapshot、pending、approved 都属于同一个 `contextKey` 命名空间；切换目标仓库/根目录时不把旧值
  静默套到新对象上。
- 书签删除再新建得到新 ID，不继承旧元数据。文件夹/书签标题和 URL 修改保留同一 ID 的元数据，审阅中显示差异。

### 4.3 状态转移必须满足

1. 只有 `ApprovedWrite` 可以进入 PREFLIGHT/PUT；`PendingBatch` 本身永远不能。写任何请求前断言
   `approved.contextKey === state.contextKey`，且其冻结 target 与当前配置一致。
2. `publishedSnapshot` 只在确认写入成功（含“响应丢失但远端内容等于已确认结果”）后更新。
3. 待确认草稿与 `ApprovedWrite` 分开；确认后新书签变化只能生成新 batch。冻结期间的新事件另存为
   `dirtyGeneration`，当前 batch 不被改写。
4. scope 变化不改变已发布快照，也不直接发 PUT；它只重算 pending diff。
5. 清理内存变量不会清掉待确认或已确认状态；重启从 storage 恢复。
6. 任何错误都保留当前阶段和用户可重试的信息，不能把本地基线提前推进。
7. `importing === true` 时，确认、PREFLIGHT、PUT、重试调度所有写入口都必须拒绝/排队；重启会清理遗留的
   `importing`，恢复后先核对已确认写是否已落盘。

## 5. 核心流程设计

### 5.1 书签模型和映射

1. 读取 `chrome.bookmarks.getSubTree(rootFolderId)`；取根下直接链接和递归文件夹，按 `index` 排序。
2. 每个文件夹生成一个 group（相对根目录的 `父目录/子目录`）；根目录直属链接归入 `书签栏/<directGroupName>`。
3. 空文件夹、没有链接的组默认不输出；若整个结果为 0 个链接，视为无效并不提交。
4. 新链接/new group 初始覆盖值为 `private: true`；已有 ID 从已确认覆盖层取。无覆盖时 `icon` 等字段省略。
5. 覆盖 `name` 为空字符串时回退到文件夹名或书签标题；其他空值表示不写该字段。
6. 仅在映射完成后由 `validate.ts` 检查 ghome 实际约束；不提前修改远端。

**排序和部分接管**：全部组模式下，组与链接顺序都取书签 `index`。仅选定组模式下，未接管组的相对顺序和内容保持；
受管组按其现有槽位的相对顺序依次替换，新增受管组追加到末尾。这个规则必须由预览和 golden test 明确，避免每次同步重排未接管组。

### 5.2 首次迁移

- 第一次看到某个目标仓库时，读取当前 `nav.yaml`，按映射后的组路径和组内链接 URL 做匹配。
- 匹配唯一时把远端字段填进 `MigrationProposal`（随 `PendingBatch` 保存）；它只是草稿，不是已确认覆盖层。
  多个候选中不能唯一确定时，审阅界面要求用户选择或保留为未接管。
- 迁移确认前不修改 `committedOverlay`、快照或远端；只有这次同步成功（包括响应丢失但远端内容核对成功）时，
  才在同一个状态转换中提升为已确认覆盖层并清掉 proposal。取消、关闭或失败都不能提前污染确认基线。
- 如果用户在迁移后清空某个覆盖值，后续同步不能再从远端旧值重新填回；远端旧值只能由新的明确迁移动作引入。
- 未接管组做普通字段保留，不把它们误加到当前接管范围。

### 5.3 接管范围

- `all`：`groups` 全由扩展接管；当前远端里不能由书签生成的组/链接作为删除候选，必须逐次确认。
- `selected`：只管理 `managedGroupKeys` 对应组（文件夹组、直属组或用户显式绑定的远端组）；其余组的字段、
  成员和顺序原样保留。
- 首次安装默认 `selected` 且为空，直到用户显式选择。
- “仅选定组”下出现新的书签文件夹时，只显示“新组未接管”提示，不自动加入范围；用户要在范围设置里加。
- 修改范围只重算草稿。移出范围后停止管理，远端保留最后已确认内容；加入范围先以当前远端为基线。
- `selected` 中一个 folder ID 被删除时仍留在范围里，作为“要删除的组”候选；用户把它移出范围即取消管理。
- 根目录直属链接对应的 `direct:<rootFolderId>` 组也进入同样的范围、快照、覆盖层和确认流程；它没有文件夹 ID，
  但可以在“仅选定组”模式中独立选择。
- 更换根目录或目标仓库会切换到新的 `contextKey`，旧 context 的 pending/approved/scope 不参与新 context 的计算。
  有已确认写请求尚未完成时禁止切换。旧 context 的状态保留，切回时可以继续或显式丢弃。

### 5.4 差异与逐次选择

- 差异以实体为最小条目：组字段、组新增/删除、链接新增/删除/移动、链接字段和组内顺序。每项有 stable key、
  基线值、目标值、`checked`；默认都勾选，取消后保留待处理，不更新基线。
- 选择不是直接改 YAML 文本。`selection.ts` 先把被勾选的条目转换成有依赖关系的操作，再应用到基线生成候选：
  - 链接字段修改可以独立勾选；新增链接必须连带其目标组的创建，移入/移出必须把源组和目标组作为同一个移动操作；
  - 删除组里最后一个链接会使组在 ghome 归一化后变空并被丢掉，因此组删除是必选依赖，UI 必须显示，不能靠
    “空组自动消失”完成用户未同意的删除；
  - 重排已有链接是组级原子操作（数组的序关系不能逐条拆开）；新增链接的插入位置随其新增操作一起生效。
- 组勾选只是 UI 的批量开关，底层仍按上述依赖闭包执行。只勾选部分子项时显示半选；不满足依赖的确认按钮禁用并说明
  原因及需补选的组/条目。`全部取消` 等于零个操作、不改基线、不发请求。
- 生成候选后先按 ghome 规则归一化（空组丢弃等），再次比较用户实际勾选项和最终差异。若归一化引入未勾选的变化，
  必须禁用确认或要求补选，不能提交“看起来选了 A、实际改了 B”的结果。
- 重试、重开窗口、部分确认后，未确认的项必须还能重现。`selection.ts` 用表驱动测试固定：取消组、取消新增链接、
  取消删除、取消移动、取消改名、重排、最后链接删除、跨组移动、依赖闭合、取消全部等于基线。

### 5.5 写入候选的 YAML 合成

- 用 `yaml` 的 `parseDocument` 保留未修改节点；只替换/插入已确认的受管组，非 `groups` 顶层字段直接复用当前文档节点。
- 未接管组直接复用当前文档中的节点，避免序列化改写它们的引号、换行、注释和未知字段。
- 受管组按用户确认的字段生成，保留 ghome 可接受的字段子集；所有布尔值写 YAML `true`/`false`，不写字符串。
- 顶层注释尽量保留；被替换的组内部注释不保证保留。文档要明确“保留语义，非逐字节”，并用 fixtures 固定这个边界。
- 无变化比较用规范化的节点/对象，而不是字符串等值：同一语义的引号、换行差异不应产生提交。

### 5.6 ghome 校验契约

实现 `validate.ts`，至少覆盖当前 ghome 的结构性规则：

- 组名、链接名非空（按 ghome 的 trim 规则）；URL 必须有 scheme；`javascript:`、`data:`、`vbscript:`、`blob:` 被拒；
  http(s) 必须有 host。
- 布尔字段只接受 YAML 真正的 `true`/`false`，不能写 `"true"`、`yes`、`1`。
- `tags` 最多 8 个；`hotkey` 按 ghome 的单字符规则；`icon`、`color` 按 ghome 可用值规则；空组会被 ghome 丢弃。
- `groups` 为空或无任何有效链接视为非法；不改写未知顶层字段。
- 当前 ghome 解析器（`internal/nav/nav.go`）是契约来源；维护 `tests/fixtures/ghome-nav` 的接受/拒绝样本。
  M4 用真实 ghome 运行一次关键场景，发现偏差要修校验器而不是放宽测试。
- 提交前在本地跑校验；非法字段在审阅 UI 就地提示并禁止确认，不能先把坏 YAML 写进仓库。

### 5.7 Forgejo 客户端

- 仓库 URL 支持 `https://host/[subpath]/owner/repo[.git]`：去掉末尾 `.git`，按最后两段拆 owner/repo，其余为 baseUrl；
  手动字段可覆盖解析结果。SSH URL 不能直接调 Contents API，要求用户填 HTTP(S) 地址。
- 读取：`GET /api/v1/repos/{owner}/{repo}/contents/{path}?ref={branch}`；路径逐段 URL 编码；解码 base64 为 UTF-8。
- 更新：`PUT /api/v1/repos/{owner}/{repo}/contents/{path}`，body 含 base64 content、当前 sha、branch、message。
- 错误分类：认证/权限（401/403）、未找到（404）、冲突（409/422，以 M0 实测为准）、限流（429）、服务端（5xx）、
  网络失败、内容解析失败。错误对象只保留安全摘要，绝不包含 token 或 Authorization header。
- 只对 5xx、429、网络错误做退避重试；鉴权/校验失败立即停止。对 SHA 冲突先 GET 判断是否等于本次已确认结果。
- 新建文件走 M0 验证过的创建方式；必须由首次同步确认触发，不能在浏览器启动或配置保存时自动创建。

### 5.8 远端身份账本与写入状态机

**远端组身份账本。** ghome 的 group 没有 ID，不能按名字、顺序或 URL 临时猜“这是哪个受管组”。快照必须同时保存：
完整 `groups` 的规范化摘要、每组稳定 key、每组规范化内容摘要和 `capturedAt`。正常路径只有三种建立/使用映射的方式：

1. 首次迁移由用户确认的显式映射，写入 `MigrationProposal` 并随成功确认提升；
2. 扩展上一次成功写入（或响应丢失后核对的已确认候选）携带的 key 账本；
3. 冲突恢复界面中用户重新选择的映射，且需要重新确认后才生效。

每次 GET 后计算完整 `groups` 的规范化摘要：等于快照则按账本一一对应；等于已确认候选则把“响应丢失”判为成功并
采用候选的账本；两者都不等就是冲突，停止写入并展示差异。**冲突时不能用名称/URL/位置自动重认。** 顶层配置
或注释改动不影响 `groups` 摘要，可以带着最新远端顶层字段继续；但任何 `groups` 变化（包括未接管组被手工改）
都需要先经过显式冲突恢复。这样宁可让用户再确认，也不会把未接管组/手工组替换或删除。

```text
书签事件 → detect/persist → PENDING（审阅窗）
    PENDING --用户编辑/勾选--> PENDING
    PENDING --确认并同步--> APPROVED（冻结 groups）
    APPROVED --GET 核对基线--> PREFLIGHT
    PREFLIGHT --远端完整 groups 摘要等于快照--> WRITING
    PREFLIGHT --冲突--> CONFLICT（展示差异，不覆盖）
    WRITING --200/201 或内容核对成功--> SYNCED（更新快照）
    WRITING --5xx/429/网络--> FAILED（保留已确认内容，可重试同一份）
```

关键实现点：

- GET 比对完整 `groups` 的规范化摘要，不把非 `groups` 顶层字段的手工改动当作冲突；写回时使用远端最新顶层字段。
- 远端 `groups` 已被改动时停止；只有完整 `groups` 等于已确认候选时，才把“响应丢失”判为成功。
- PUT 成功响应缺失时，下一次 GET 做内容比较，不再次盲写。
- 重试/恢复期间，新的书签事件只能新建待确认 batch，不能扩展现有 APPROVED。
- `chrome.storage.local` 中保存 `approved`/`attempts`；启动和 alarm 唤醒时恢复，不依赖内存 Promise。
- 写操作互相串行；UI 的确认按钮在 APPROVED/WRITING 状态禁用，后台仍需防重复消息。

### 5.9 自动打开和人工审阅

- 书签事件后延迟 1–3 秒合并，保存 pending，再开/聚焦单例审阅窗口。没有差异、没有受管范围或正在导入时不弹。
- 审阅窗口展示每组字段、链接增删改、旧值/新值；提供组/条目勾选、字段编辑、校验错误、YAML 预览。
- 确认按钮只在有选中变动、校验通过、未在写入时可用；关闭窗口/“稍后处理”均不 PUT。
- 审阅开始后冻结当前差异；之后的书签变化只提示有新变更并进入下一批，不混入当前已显示批次。
- action popup 只显示待处理数、上次状态、打开审阅/选项的入口。自动打开失败时降级为系统通知+角标，仍要求用户打开并确认。

### 5.10 生命周期与冻结期间的新变化

- **启动全量对比**：在 `chrome.runtime.onStartup` 和 `onInstalled` 注册后，对已选根目录和当前 context 做一次完整
  diff。浏览器关闭期间或 Chrome 同步带来的变化会生成待确认差异，绝不直接 PUT。事件监听器必须在任何 await 前注册。
- **导入生命周期**：`bookmarks.onImportBegan` 时持久化 `importing=true`，取消防抖 timer，禁止自动化审阅和确认；
  同时取消后续重试调度，所有确认、PREFLIGHT、PUT 入口检查并拒绝。已经发出的在途 PUT 任其结束并按结果记账，
  但不发起下一次重试；导入期间没有 PUT。`onImportEnded` 后清除状态、重新读取完整书签树并只生成一批待确认差异，
  再恢复仍保留的已确认写。导入过程中丢事件也不能漏掉最终状态。
- **启动清理导入标志**：`importing` 只在当前浏览器会话有效。Chrome 在导入中途退出时可能不会再发送
  `onImportEnded`，因此 `onStartup` 必须清除遗留 `importing`（按新会话对账），恢复未完成的确认前先做
  GET/哈希核对，不自动按旧结果重放。不能因为标志残留而永久禁用确认。
- **冻结后的事件**：当前 `PendingBatch` 一旦打开审阅或发生用户编辑，就保持不变。新事件只递增并持久化
  `dirtyGeneration`，记录“有新变更”，不覆盖当前草稿。SW 被回收后这两份状态都要能恢复。
- **当前批解决后的重算**：确认成功并更新快照后，用新快照和当前书签树生成下一份 pending，未确认项与新变化自然合并；
  当前批“稍后处理”时不清除 pending 和 dirtyGeneration。用户若要刷新冻结草稿，必须明确接受丢弃未确认编辑，
  或先确认当前批；不能静默替换表单。
- **重复触发幂等**：启动、安装、alarm、导入结束可能同时请求重算；使用 generation 和单例调度合并，不能连续创建
  多个审阅窗口或把同一事件累加成多次提交。

## 6. UI 最低规格

### 6.1 选项页

- 目标仓库：粘贴 URL 或填 baseUrl/owner/repo/branch/path；保存时申请该 origin 权限；token 为密码框、可清除。
- “测试连接”：GET 文件并显示当前 sha/标题/最后提交（若 API 返回）；不发写请求。
- 书签根目录：文件夹树选择器，允许书签栏下任意子目录，默认不选。
- 直属组名：一个输入框，最终显示为 `书签栏/<组名>`。
- 接管范围：全部组/仅选定组多选，保存前展示影响范围；范围变化只进入待确认。
- 更换目标仓库或根目录：创建/切换到新的 `contextKey`，旧 context 的待确认和范围不带到新上下文；
  有已确认写请求未完成时禁止切换。
- 数据管理：导出/导入本地状态（不含 token），重置前提示；显示待处理数和手动触发核对。

### 6.2 审阅窗口

- 顶部：目标仓库、分支/路径、上次同步时间、待处理总数、是否有新变化。
- 分组卡：组名/图标/描述/颜色/private 编辑区，勾选框（含半选），子链接列表。
- 链接行：标题、URL、icon、description、tags、hotkey、newTab、pinned、probe、private 编辑区；URL 只读来自浏览器。
- 所有字段的默认值、覆盖值、清空后的回退结果要可见；组级 private 覆盖整组时明确提示。
- 首次迁移的映射、字段候选值在本窗口中确认；只有本次写入成功才进入已确认覆盖层。
- 新增/修改/删除清晰区分；危险删除需要确认；`全部组` 下未由书签生成的删除候选明确标成风险。
- 选择有依赖时在对应组/条目旁说明（例如“删除最后一个链接将同时删除此组”）；不满足依赖的组合不能确认。
- 审阅冻结后有新变化时显示“有待重算的新变更”，不静默改动表单；明确提供稍后处理或刷新草稿的选择。
- 底部：`确认并同步`、`稍后处理`、`查看 YAML`；不可确认时显示原因，不用 alert 代替字段错误。

## 7. 测试与验收

### 7.1 单元测试（必须先行）

- 映射：任意层级子文件夹、默认直属组 `书签栏/未分类`、`/` 嵌套、空组、排序、重复 URL/标题。
- 身份与覆盖：改名、移动、换组、删除重加、标题/URL 改动、覆盖清空回退；新组/新链接默认 private。
- 首次迁移：唯一匹配、歧义、同组重复 URL、同名组、用户手选、未接管组。
- 迁移事务：确认前不改 `committedOverlay`/快照；取消、校验失败、PUT 失败不解封 proposal；成功后原子提升。
- 范围：all/selected、范围更改、选中小组合法性、新文件夹在 selected 下不自动纳管。
- 直属组：`direct:<rootFolderId>` 可单独纳入/移出范围，改名覆盖、删除候选、换根后旧 context 不误删。
- 选择代数：组勾选含子项、子项独立、半选、取消删除、取消移动、重排、最后链接删除、跨组移动、
  依赖闭合、不合法组合被禁用、取消全部结果严格等于基线。
- 写入合成：顶层字段/未接管组节点不被改写、先删组后插入、空组清理、注释与引号 roundtrip。
- 校验：全部 ghome 接受/拒绝 fixtures；`private` 非布尔、危险 URL、超限 tags/hotkey、空 groups。
- 状态机：没有确认没有 PUT、取消不写、确认后新事件不改冻结结果、幂等重复确认、409/422/429/5xx、
  401/403、离线、响应丢失、service worker 在每一步被杀掉后的恢复。
- 远端身份：完整 groups 摘要相等才自动对账；手工改名/重排/改未接管组时进入冲突，不能按名字或位置自动重认；
  顶层配置变化可以保留最新值继续；用户显式重新绑定后才建立新账本。
- context 隔离：换根目录/目标后旧 context 的 scope、pending、approved 不影响新 context；进行中的确认不切目标。
- 生命周期：`onStartup`/`onInstalled` 全量生成待确认；导入开始禁止弹窗/确认，结束后只生成一批；alarm 可恢复。
- 导入写门：已 APPROVED 待重试时开始导入不发起新 PUT，结束后恢复同一冻结内容；导入中杀浏览器再启动会清除
  遗留 `importing`、不丢 approved，并先核对远端再决定重试。
- 冻结并发：冻结期间事件只推进 `dirtyGeneration`，杀 SW 后当前 batch 和 dirty 标记都在；确认后新批包含未选项。
- 安全：错误和日志不含 token；导出 JSON 不含 token；网络请求只去已配置 Forgejo origin。

### 7.2 集成 / E2E

- mock Forgejo：任何 PUT 之前必须收到确认事件；检查 sha/base64/branch/commit message、请求次数和 header。
- 真实 Forgejo 测试仓：读取、更新、stale sha、只读 token、分支保护、404 新建确认、提交历史。
- Chrome unpacked 测试：创建/改名/移动/删除/排序触发审阅；编辑字段；勾选部分；取消；确认；确认期间再次改书签。
- 真实 Chrome 故障注入：通过可控 Forgejo mock/proxy 让 PUT 已生效但响应丢失；在确认落盘后、GET 后、PUT 后
  用 CDP 终止 service worker 或重载扩展。验证只产生一次有效提交、恢复后不重复确认、未选项不丢、冻结批不被改写。
- 重启/离线/导入：关闭 Chrome 后改书签再启动不自动写；导入触发合并；alarm 恢复后待确认不丢；真实浏览器中验证。
- 真实 ghome：确认后 webhook 触发，页面出现新链接；`style.customCss` 和顶层字段仍被加载。
- 手工验收：通知/自动打开审阅窗口、默认 private、组级 private 覆盖、冲突提示、token 不可见。

### 7.3 测试数据与环境

- fixture 覆盖：空文档、只有 groups、复杂顶层样式、注释/anchor/多行字符串、特殊书名、重复 URL、空文件夹、
  URL 含 `#?&`、中文/emoji、超长 tags、未知字段。
- 真实 token 只从环境变量或本地未跟踪文件读取，不能进仓库；测试仓和分支单独创建。
- 每个 bug 修复先加失败 fixture；核心状态机分支不靠人工判断覆盖。

## 8. 工作分解、依赖与工期

估算为一名开发者、不含等待评审和商店审核；范围已包含审阅、编辑和确认门禁。

| 阶段 | 任务 | 交付/完成条件 | 估算 | 依赖 |
| --- | --- | --- | --- | --- |
| M0 | 初始化独立仓库、脚手架与计划链接；记录目标 Chrome/Forgejo 版本 | 可构建空壳；API 探测记录 | 0.25 | — |
| M0 | Forgejo Contents API 探测：sha、分支、404 新建、409/422、权限、响应解码 | 测试仓结果；客户端错误分类有依据 | 0.5 | 仓库已建 |
| M0 | Chrome 能力探测：optional host permission、自动开审阅窗、alarm、CDP 终止 SW/响应丢失注入可行性 | 探测记录；失败有降级方案 | 0.25 | — |
| M1 | manifest、Vite 多入口、构建/检查、图标和权限声明 | unpacked 可安装，SW/选项/审阅/弹窗入口可加载 | 0.5 | M0 |
| M1 | 状态模型、contextKey/dirtyGeneration、schema 版本、storage 封装、导出/导入骨架 | fake storage 单测；切换 context 隔离；状态可序列化/恢复 | 0.75 | M1 脚手架 |
| M1 | SW 消息路由、队列、启动恢复、状态读取订阅 | UI 无直接写；重启不丢状态 | 0.5 | M1 状态 |
| M1 | 选项页：仓库 URL 解析、保存配置、申请权限、测试读取、根目录选择 | 能配置目标；发 GET 不写 | 1.0 | M1 路由 |
| M2 | 书签树读取、根目录映射、命名、默认值、排序 | fixtures 全过；空组/缺根不误写 | 0.75 | M1 |
| M2 | 覆盖层、MigrationProposal、首次迁移、歧义选择、接管范围、直属合成键、范围变更 | 迁移预览不写、确认成功才提升；范围外/直属组语义可测 | 0.75 | M2 映射 |
| M2 | diff、实体操作与依赖闭包、半选、重排与空组依赖、基线合成、冻结 batch | `selection.ts` 向量全过；不合法组合不可确认；确认前无写 API | 1.25 | M2 状态 |
| M2 | 审阅窗口：分组/链接编辑、校验、YAML 预览、依赖解释、自动打开/复用、角标/降级 | 能编辑并确认；可模拟通知/复用窗口；冻结期有新变化提示 | 1.25 | M2 diff/迁移 |
| M2 | 生命周期与写门：启动/安装/导入/结束、alarm、启动清理 importing、调度幂等 | 导入期间零新 PUT；重启不残留闸门；生命周期测试通过 | 0.5 | M2 状态 |
| M3 | Forgejo 客户端、仓库 URL 解析、错误脱敏、409/422/404 | 真实测试仓请求符合 M0 记录 | 0.5 | M0 |
| M3 | YAML 文档合并、未接管节点保留、候选校验 | roundtrip fixtures；非法候选不提交 | 0.75 | M2 + M3 |
| M3 | 远端身份账本 + 写入状态机：完整 groups 摘要/键绑定、核准候选冻结、GET、PUT、快照推进 | 不按名称猜身份；冲突/丢失响应用例全过；一次确认最多一次有效提交 | 1.25 | M2 + M3 |
| M3 | 失败/恢复：重试同一已确认内容、429/5xx、离线、SW 重启、冲突、response-lost | 故障注入矩阵通过 | 0.75 | M3 状态机 |
| M4 | 单元/契约测试补全、golden fixtures | 核心模块分支覆盖；校验器与 ghome 对齐 | 1.0 | M2/M3 |
| M4 | mock Forgejo 集成（含响应丢失）、真实 Forgejo 测试仓、真实 ghome/webhook | E2E 场景通过，日志无 token | 0.75 | M3 |
| M4 | Chrome E2E：自动打开/权限/重启/导入/真实终止 SW + 手工验收 | CDP 注入和持久上下文有记录；缺陷修复 | 0.75 | M1–M3 |
| M5 | 新仓库 README、安装/配置/故障排查/回滚、隐私说明 | 新用户可按文档安装 | 0.75 | M4 |
| M5 | 打包、版本号、最终验收清单、发布标签 | 可安装 zip；无未关闭 P0/P1 | 0.5 | M5 文档 |
| M5 | 代码审查与遗留问题记录 | 审查记录链接；风险所有者明确 | 0.25 | 全部 |

表中合计 **15.5 人日**，仍在项目计划中 11–16 人日的范围；关键路径为 M0 → M1 → M2 → M3 → M4。

### 8.1 闸门

- **G0 进入编码**：三项 M0 探测有结果；Chrome 行为有可用的降级方案；Forgejo API 错误语义已记录。
- **G1 进入写链路**：M2 的纯函数/选择向量和“确认前不发 PUT”的测试通过；界面字段和校验不可绕过。
- **G2 接真 Forgejo**：mock 的请求序列、SHA 处理、响应丢失、冲突重试全通过。
- **G3 宣布完成**：第 9 节验收项和真实 ghome/webhook 全部通过，没有未关闭的阻断问题。

## 9. 验收清单

- [ ] 独立仓库可构建、安装；运行时不写死目标仓库、分支、路径或 token。
- [ ] 任意层级子文件夹可作为根目录；嵌套用 `/`；直属组默认 `书签栏/未分类`。
- [ ] 切换全部组/仅选定组不直接写远端；未接管组原样保留；全部组的删除候选明确可见。
- [ ] 书签新增、改名、移动、删除、排序后生成待确认差异；确认前无写请求。
- [ ] 审阅窗口列出组和链接的差异；组名/链接标题/private 等可编辑；组可整体勾选、链接可单独勾选。
- [ ] 取消勾选后差异不丢；点击确认只提交所选的冻结批次；取消或关闭窗口不提交。
- [ ] 新链接和新建组默认 `private: true`，可在确认前修改；组级 private 的覆盖关系明确。
- [ ] 首次迁移按唯一匹配预填，歧义由用户选择；按 Chrome ID 保留并编辑覆盖层。
- [ ] 首次迁移和字段编辑只存在于待确认草稿；写入成功后才提升为已确认覆盖层，取消/失败不改基线。
- [ ] 切换目录/目标不把旧 context 当作删除；直属组的合成键可被范围选择并参与同步。
- [ ] 远端 groups 被手工改动时进入显式冲突，不按名称/位置自动重认；顶层字段改动可以保留最新值。
- [ ] 顶层配置和未接管组语义不变；不因注释/引号/格式差异产生无意义提交。
- [ ] 409/422、网络失败、429、401/403、离线、启动/导入、响应丢失、SW 回收都有状态和恢复路径；无静默覆盖。
- [ ] 导入期间不发起新 PUT，导入结束只生成一批待确认；导入中退出浏览器后启动能清除遗留闸门并核对已确认写。
- [ ] 审阅冻结期间有新事件时，当前勾选/编辑不被覆盖；真实 Chrome 中杀 SW 后可恢复并只提交一次。
- [ ] 真实 Forgejo 提交可由现有 webhook 触发 ghome 更新；自定义 CSS 仍加载。
- [ ] 导出/导入能恢复本地元数据；导出和日志不含 token；只访问配置的 Forgejo origin。
- [ ] 安装、配置、故障排查、回滚和隐私说明齐全。

## 10. 计划审核

### 10.1 审核范围与方法

审核对照产品计划中的已确认决策，检查三条链路是否闭合：**用户确认 → 冻结候选 → 远端写入 → 可恢复状态**；
同时检查未接管组、顶层配置、元数据覆盖层和 Chrome MV3 生命周期是否会被破坏。重点不是再确认产品偏好，而是找
会导致数据丢失、静默发布或无法恢复的实现缺口。

### 10.2 发现与处置

| 编号 | 审核发现 | 严重度 | 处置 |
| --- | --- | --- | --- |
| RV-01 | 只在生成差异时检查“确认”，若重试按新书签重新生成，确认后仍可能扩大提交 | 高 | 固化 `ApprovedWrite` 冻结结果；重试只用该结果，新事件只生成新 batch；状态机测试覆盖 |
| RV-02 | `chrome.storage.local` 不是事务，SW 被回收会造成内存锁和 Promise 丢失 | 高 | 用单一状态根、SW 串行队列、持久化 approved/attempts 和启动恢复；每步故障注入 |
| RV-03 | 仅选定组与部分勾选叠加时，顺序、移动、删除会互相矛盾 | 高 | 已定义操作及依赖闭包：移动连带源/目标组，删最后链接连带组删除，重排是组级原子；归一化后复核用户实际勾选，表驱动向量 |
| RV-04 | 未接管组若整体重序列化会改引号、注释或未知字段 | 高 | 未接管节点直接复用当前 YAML 节点；语义比较，不整文件重写；roundtrip fixtures |
| RV-05 | 远端可能被手工改 `groups`；不能只凭 timeout 或自己的 sha 判断安全 | 高 | GET 比较完整 `groups` 规范摘要；只有等于快照或已确认候选才继续；顶层字段可安全更新；其余冲突停止 |
| RV-06 | 自动打开审阅窗口依赖 Chrome 的后台窗口行为；失败时不能降级为静默写 | 中 | M0 实测；失败改用通知+角标+用户打开窗口，仍然必须确认 |
| RV-07 | TypeScript 校验器可能与 ghome Go 解析器漂移 | 中 | 维护接受/拒绝 fixtures；真实 ghome 做 M4 契约验证；以 ghome 为准 |
| RV-08 | 新文件夹在“仅选定组”模式下的归属可能被误解为自动接管 | 中 | 范围外新组只提示；加入范围需单独确认；UI 与测试都覆盖 |
| RV-09 | 本地覆盖层是手工元数据的唯一副本，卸载或清 storage 会丢 | 中 | 导出/导入 JSON、schema 版本与重置前警告；不包含 token |
| RV-10 | 自动重试可能重复提交或覆盖别人的手动修改 | 中 | 只重试同一冻结结果；先 GET 校验；429/5xx 退避；鉴权失败立即停 |
| RV-11 | 全量写 `groups` 可能误删手工组 | 中 | 全部组模式明确警告并列出删除候选；逐次确认；可改用仅选定组 |
| RV-12 | 首次迁移把同名/同 URL 的元数据配错，可能把私密字段配到别处 | 中 | 只自动唯一匹配，其余必须人工选择；确认前预览展示映射；无法确认不自动提交 |
| RV-13 | 令牌可能进日志/导出/错误正文 | 中 | token 独立存储；日志 redaction；导出白名单；测试扫描日志和导出 JSON |
| RV-14 | 仅选定组模式下，远端 group 没有 ID，按名字/顺序重认会替换未接管组 | 阻断 | 快照保存完整 groups 摘要和 key 账本；只有摘要相等或等于已确认候选才自动对应，否则冲突；显式重新绑定才建账本 |
| RV-15 | 首次迁移在确认前写入已确认覆盖层，取消后仍污染基线 | 阻断 | 迁移结果只作为 `MigrationProposal` 随 batch 保存；写入成功后与快照/覆盖层原子提升；失败、取消保留旧基线 |
| RV-16 | 换根目录/目标后，旧 scope/snapshot/pending/approved 可能被当作新 context 的删除或提交 | 阻断 | `contextKey` 包含完整 target + rootFolderId；旧 context 暂停保留；有批准写入时禁止切换；ApprovedWrite 冻结 target |
| RV-17 | 根目录直属书签组没有文件夹 ID，无法保存 key、覆盖层或纳入 selected 范围 | 高 | 增加 `direct:<rootFolderId>` 合成键；纳入范围、快照、覆盖层、删除候选和测试 |
| RV-18 | 计划承诺重启/导入后补齐，但没有 onStartup/onInstalled/onImport 生命周期实现路径 | 高 | 加入 lifecycle 控制器：启动/安装全量 diff；导入开始暂停，结束只生成一批；E2E 验证 SW 重启/导入 |
| RV-19 | 冻结审阅期间的新变化没有持久位置，可能覆盖当前编辑或丢失 | 高 | 单独持久化 `dirtyGeneration`；事件不改冻结 batch；当前批解决后按新快照重算，失败/重启可恢复 |
| RV-20 | 关键的 MV3 杀进程/响应丢失恢复只靠 fake storage 单测，未在真实 Chrome 验证 | 中 | M4 加真实持久上下文 E2E：CDP 终止 SW、mock 已提交但丢响应，断言一次有效提交、不丢未选项 |
| RV-21 | 导入期间只禁止弹窗/确认，却可能继续自动重试已 APPROVED 的写请求 | 阻断 | 所有写入口统一检查持久化 `importing`；在途 PUT 完成即记账但不重试；`onImportEnded` 后再恢复冻结内容 |
| RV-22 | `importing=true` 在导入中退出浏览器后没有 `onImportEnded`，确认会被永久禁用 | 阻断 | `onStartup` 按新会话清除遗留标志；恢复确认前先 GET 核对；补“导入中杀浏览器再启动”的测试 |

### 10.3 审核结论

**结论：第一版审核不通过；两轮修订后复审通过，可以进入 M0。** 初次审核发现的四项阻断
（远端身份账本、部分选择合成、迁移提案提前落盘、context 隔离）以及直属组合成键、生命周期、冻结期间新变化、
真实 Chrome 故障注入等缺口，已经写进数据模型、流程、测试和任务。第二轮复审又发现导入期间未真正挡住
已确认写的自动重试，以及导入中退出浏览器会残留 `importing` 闸门；两者已补入统一的写入口门禁和
`onStartup` 清理，并有对应测试。审核时实现尚未开始，因此这是对“计划是否足够具体、是否安全”的审查结论，
不是对实现质量的验收。

进入 M2 写链路前仍需以代码和测试证明 RV-03/RV-14 的规则：选择依赖、空组依赖、未接管组识别和上下文隔离。
进入 M3 前先用真实 Chrome 做响应丢失和 SW 终止的可重复试验；这两道 G1/G2 闸门不通过，不能开始写远端。

审核后仍保留的风险是技术性的，不是开放产品问题：

1. 目标 Chrome 是否能从书签事件自动聚焦审阅窗口；失败则使用通知+角标降级，但不自动写。
2. 目标 Forgejo 对过期 SHA、缺少文件创建、权限 scope 和响应编码的具体行为；M0 记录，不在代码里猜。
3. ghome 解析器与扩展校验器的一致性能否长期保持；靠 fixtures 和真实 ghome 回归约束。

## 11. 完成后的维护约定

- ghome 的 `internal/nav` 字段规则变更时，同步更新扩展校验器与 fixtures。
- Forgejo 升级后先跑 mock/真实 API 冒烟测试，再改错误分类。
- 扩展版本记录在提交信息和导出 schema 中；`schemaVersion` 不兼容时先迁移或拒绝加载，不能默默清空覆盖层。

---

实施顺序固定为：完成 M0 探测与仓库初始化，先写 M1 状态和 UI 框架，M2 只做差异/审阅不接 PUT，M3 才打开写链路。
任何阶段都不能绕过“确认 → 冻结 → GET 校验 → PUT → 更新快照”。
