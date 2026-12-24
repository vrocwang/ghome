# 浏览器书签 → ghome 自动同步扩展：项目计划

- 状态：草案，尚未实现
- 日期：2026-12-24
- 目标：把浏览器里维护的书签，安全、可重复地同步到 Forgejo 配置仓的 `nav.yaml`
- 关联：[README](../README.md)、[nav.example.yaml](../nav.example.yaml)

## 1. 背景

现在新增或整理一个浏览器书签后，要经历“导出书签 → 转换成 YAML → 覆盖 Forgejo 的 `nav.yaml`”三步。
真正的事实来源是浏览器，而转换和覆盖是重复劳动。

ghome 已经具备自动更新链路：`nav.yaml` 变更 push 到 Forgejo 后，webhook 或轮询会让页面更新，
`style.customCss` 指向的样式文件也随之更新。缺的只是“书签变化 → 生成 `nav.yaml` 并写回配置仓”这一段。

## 2. 目标与非目标

### 2.1 目标

1. 监听选定的浏览器书签目录，自动把文件夹层级和书签转换成 `groups` / `links`。
2. 通过 Forgejo API 更新配置仓中的 `nav.yaml`；书签变化后无需手动导出、转换和上传。
3. 保留 `nav.yaml` 中非书签配置，尤其是 `site`、`style`、`style.customCss`、`layout`、`search`、`status`。
4. 保留已有人工维护的分组/链接元数据：`icon`、`description`、`tags`、`hotkey`、`newTab`、`pinned`、`probe`、`private` 等。
5. 没有变化时不提交；发生冲突时不静默覆盖；网络失败、token 失效能明确提示。
6. 浏览器重启、离线后恢复时能自动核对并补齐同步。

### 2.2 非目标

- 不做 `nav.yaml` → 浏览器书签的反向同步。
- 不修改 ghome 服务端，不直接调用 ghome；推送后仍由现有 webhook/轮询触发重载。
- 不生成或管理 `custom.css`。
- 不读取浏览器历史记录，不同步指定根目录之外的书签。
- 不替代 ghome 的私密链接权限模型。扩展写入 `private: true` 只是保留 / 生成配置字段，访问控制仍由 ghome 负责。
- v1 不承诺 Chrome 之外的浏览器；Firefox 作为后续里程碑。

## 3. 已确认的约束

- `nav.yaml` 顶层有 `site`、`layout`、`style`、`search`、`status`、`groups`。扩展只能重写 `groups`，
  其他顶层配置从远端文件读取后原样保留。
- `style.customCss` 当前指向 `custom.css`。生成器绝不能把它删掉或替换成模板文件名。
- `nav.yaml` 里可能有 `private: true`、`tags`、`hotkey`、`pinned` 等浏览器书签没有的字段；
  简单重建 `groups` 会丢失这些信息，甚至会把原本私密的链接变成公开。
- ghome 使用 `style.customCss` 指向的文件，可能不是 `custom.css`；这不影响扩展，扩展只写 `nav.yaml`。
- 浏览器书签只提供标题、URL、文件夹和顺序，不提供描述、标签、热键、图标、私有标记。
- Forgejo 的访问 token 与 ghome 的 `GHOME_FORGE_TOKEN` 要分开：扩展需要仓库写权限，应当使用独立的最小权限 token。
- 扩展运行在浏览器里，浏览器没开时不会同步；下次启动要全量对账。

## 4. 推荐方案

**浏览器书签是 `groups` 的唯一来源；扩展负责生成 `groups` 并保留其余配置。**

```text
Chrome 书签事件
  → 3 秒 debounce
  → 读取配置仓当前 nav.yaml（拿到 sha）
  → 从书签目录生成 groups
  → 合并已有元数据
  → 与原文件比较
  → 有变化才 PUT（带 sha）
  → Forgejo push / webhook
  → ghome 重载 nav.yaml
```

v1 采用单向同步：浏览器 → Forgejo。手动修改 `groups` 会在下一次同步被覆盖；手动修改 `site`、`style` 等
非书签配置会被保留。若以后需要双向同步，再单独设计冲突合并。

建议先实现 Chromium / Chrome / Edge 的 Manifest V3 扩展；Firefox 在核心同步逻辑稳定后再适配。

## 5. 数据模型与映射

### 5.1 默认映射（建议）

配置一个“书签根目录”（通过扩展选项选择，默认不选，首次安装不自动写文件）。

- 根目录下的每个文件夹 → 一个 `group`
- 文件夹内的直接书签 → `links`
- 子文件夹 → 单独成组，组名使用相对根目录的路径，如 `父目录 / 子目录`
- 根目录直属的书签 → 归入一个可配置名称的组，默认叫 `未分类`
- 组顺序和链接顺序按浏览器中的 `index` 保存，使用稳定排序
- 没有链接的分组不输出；空文件夹忽略

| 来源 | 写到 `nav.yaml` |
| --- | --- |
| 文件夹名称 | `groups[].name` |
| 书签标题 | `links[].name`（为空时用 URL） |
| 书签 URL | `links[].url` |
| 书签顺序 | `groups[].links` 顺序 |
| 文件夹路径 | 嵌套组的组名（用 ` / ` 分隔） |
| 书签图标 | 不读取 favicon；由 ghome 的 `icon` 自动解析兜底 |
| 书签描述 | 扩展不提供；保留已有 `description`，新书签为空 |

### 5.2 必须保留的人工字段

书签无法表达以下字段，所以每次同步前先读取远端 `nav.yaml`，建立索引，再生成新 `groups`：

- 顶层：`site`、`layout`、`style`、`search`、`status`
- 分组级：`icon`、`description`、`color`、`private`
- 链接级：`icon`、`description`、`tags`、`hotkey`、`newTab`、`pinned`、`probe`、`private`

推荐匹配规则：

- 链接按 `组名 + URL` 合并现有字段；同组重复 URL 要按顺序或书签 ID 消歧
- 分组按组名合并现有字段
- 未匹配到的新书签使用 ghome 默认行为（例如不写 `icon`、`private: false`）
- 原有但不在书签里的链接会从 `groups` 中移除；这正是“浏览器是唯一来源”的代价，M0 必须确认

**安全要求**：如果现有配置里有 `private: true`，对应的书签必须能保留该标记。对于新书签，扩展要提供
“设为私密”的入口或只允许同步明确标记为公开的书签目录，不能默认把所有新书签发布为公开。

### 5.3 扩展自己的元数据（M3）

书签 API 没有自定义字段，因此扩展需要保存一份按书签 ID / URL 的覆盖层：

```json
{
  "bookmarkId": "123",
  "url": "https://example.com/admin",
  "private": true,
  "tags": ["admin"],
  "hotkey": "a"
}
```

优先级：扩展元数据 > `nav.yaml` 现有字段 > 默认值。这样既能在扩展里给新书签标注高级字段，
也不会在重新同步时丢失手工编辑的字段。

## 6. 系统架构

完全前端，不需要服务器：

- **Service worker**：同步调度、事件去抖、重试、状态管理
- **Bookmark reader**：读取 `chrome.bookmarks.getTree` / 监听书签事件
- **Mapper**：书签树 → ghome `groups`，处理排序、嵌套、过滤
- **YAML reconciler**：解析远端 `nav.yaml`，只替换 `groups`，保留其他顶层配置和可保留的元数据
- **Forgejo client**：GET 当前文件、PUT 新文件、处理 SHA / 409 / 429 / token 错误
- **Metadata store**：`chrome.storage.local` 保存设置、覆盖层和最后同步状态
- **Options / Popup UI**：仓库设置、目录选择、预览、同步、错误状态

建议技术栈：TypeScript + Manifest V3 + 原生 `fetch`；YAML 使用能处理引号、多行字符串和非 ASCII 的库
（优先使用支持 Document API 的 `yaml`，而不是手写序列化）。测试用 Vitest + 浏览器扩展端到端测试。

建议新建独立仓库（例如 `ghome-bookmark-sync`）；如果希望和 ghome 同仓，也可以放在 `extension/`，
这一点在 M0 决定。扩展只依赖 `nav.yaml` 的公开字段契约，不需要改 ghome 源码。

## 7. 同步流程与边界条件

### 7.1 触发时机

- 安装 / 更新后：只初始化，不自动写入，等用户确认首次同步
- 书签事件：`onCreated`、`onRemoved`、`onChanged`、`onMoved`、`onChildrenReordered`
- `onImportBegan` / `onImportEnded`：导入期间暂停，导入结束后全量重建
- 浏览器启动：全量对账（处理关闭期间或浏览器同步带来的变化）
- 可选的 `chrome.alarms` 定期核对（例如每 15 分钟或 1 小时），用来弥补事件丢失

事件处理使用 1–3 秒 debounce，避免一次移动/导入触发多次 API 请求。

### 7.2 一次同步

1. 确认没有正在进行的同步（防止并发写）
2. GET 当前 `nav.yaml`，解码 base64，保存 `sha` / `rev`
3. 读取书签树，生成 `groups`，合并已有元数据
4. 比较生成结果与远端内容；相同则只记录“无变化”
5. 本地校验：非空 `groups`、链接有合法协议、YAML 能解析；不合法则不提交
6. PUT 新内容，带当前 `sha`、branch 和提交信息
7. 记录 `lastSyncedAt`、`remoteSha`、提交链接 / 错误

提交信息建议包含扩展标识，例如 `chore: sync browser bookmarks`，可附生成模块版本；不要写入 token。

### 7.3 冲突、失败与重试

- **409 / SHA 冲突**：重新 GET，重新生成并比较；不自动覆盖他人的 `groups`。提示用户“远端已被修改，重试”
- **网络错误 / 5xx**：指数退避重试（如 2s、5s、15s、60s），保留上次状态；bookmark 再次变化时取消陈旧重试
- **429**：按 Retry-After / 退避等待，合并短时间内的多次变更
- **token 无效 / 权限不足**：停止自动重试，显示明确错误，不打印 token
- **YAML 校验失败**：不提交，保留远端旧文件；在 popup 显示具体字段
- **浏览器离线**：本地记录 `dirty`，online 后重新全量同步
- **多个浏览器 / 多个 profile**：默认不建议同时启用写权限；若同时写，靠 SHA 冲突发现，扩展提示冲突
- **扩展首次运行**：必须有“预览将生成的 YAML”和明确的首次同步确认

## 8. Forgejo 集成

使用 Forgejo Contents API：

- 读取：`GET /api/v1/repos/{owner}/{repo}/contents/{path}?ref={branch}`
- 更新：`PUT /api/v1/repos/{owner}/{repo}/contents/{path}`
  - body 至少包含 `content`（base64）、`sha`、`branch`、`message`
  - 对已有文件必须带 GET 拿到的 `sha`
- 如果 Forgejo 版本要求 JSON 包装或路径分隔符不同，在 M0 用真实实例确认；path 需逐段 URL 编码

配置项建议：Forgejo URL（可含子路径）、owner、repo、branch/ref、`nav.yaml` 的仓库内路径、token。
token 使用单独创建的仓库写权限 token（例如 `write:repository`，以实际版本为准），不复用 ghome 的
`GHOME_FORGE_TOKEN`，不写进 `nav.yaml` / 日志 / 提交历史。

扩展使用 Manifest 的 host permission，只申请目标 Forgejo origin；不要把 `*://*/*` 当作默认权限。
更新成功后不需要调用 ghome：现有 Forgejo webhook 会触发 ghome 重新拉取；若没配 webhook，ghome 的轮询
仍能在下一轮发现变化。

## 9. UI / UX

### 选项页

- Forgejo：地址、owner、repo、branch、`nav.yaml` 路径、token（密码框、可清除）
- “测试连接”：验证仓库可读且可写（尽量不实际提交）
- 书签根目录：可视化文件夹选择器
- 组名规则：嵌套分隔符、根目录直属书签的组名、是否跳过某些文件夹
- 操作按钮：`预览 YAML`（不提交）、`立即同步`
- 显示：上次同步时间、上次提交链接、当前错误、是否 offline
- 危险操作：清除 token、重置扩展元数据、停止自动同步

### Popup / 状态

- 正在同步 / 成功 / 无变化 / 待重试 / 失败
- “立即同步”按钮
- 上次同步的提交链接、错误摘要
- 有未处理的冲突时醒目标记

首次同步必须显示预览摘要（组数、链接数、将保留的字段），用户确认后第一次写入。

## 10. 安全与隐私

- 使用最小权限的 Forgejo 写 token；建议使用专用账号或专用 token，可随时撤销
- token 只存在扩展本地 storage，不写入日志、不发送给其他 origin
- 只请求配置的 Forgejo origin；不加载远程脚本，不使用 `eval`
- 书签目录可能包含内网地址；扩展不得上传到第三方
- 生成前校验 URL，跳过 `javascript:` 等 ghome 拒绝的协议
- `private` 字段不能因重建而丢失；默认新书签不能悄悄变成公开
- 可通过测试分支 / 预览模式先确认，再写主分支
- 如果将来发布到商店：准备最小权限说明、隐私政策、发布说明；内部自用则 load unpacked 即可

## 11. 里程碑与估算

估算为一个人开发、不含等待评审 / 商店审核；单位为人日。

| 阶段 | 内容 | 交付物 | 估算 |
| --- | --- | --- | --- |
| M0 立项与确认 | 浏览器范围、仓库位置、组映射、元数据策略、Forgejo 写权限实验 | 决策记录、测试仓、API 验证结果 | 1 |
| M1 扩展骨架 | MV3 manifest、service worker、选项页、书签树读取、设置存储 | 可安装扩展、可读选项、书签预览 | 2–3 |
| M2 核心同步 | YAML 生成、Forgejo GET/PUT、SHA、去重比较、debounce、重试、错误状态 | 能完成一次自动同步 | 3–4 |
| M3 元数据与安全 | 读取/合并 `private`、tags、hotkey 等；私有/元数据编辑入口；协议过滤 | 不丢字段、不会意外公开 | 2–3 |
| M4 验证与集成 | 单元测试、Forgejo 沙盒、真实 ghome webhook 验证、浏览器重启/离线测试 | 测试报告、脚本、修复 | 2–3 |
| M5 发布准备 | 安装说明、README、打包、权限评审、可选的 Firefox 适配 | 可安装发布包与文档 | 1–2 |

**建议总工期：约 2–3 周（12–16 人日）。** 如果 v1 不做扩展元数据编辑，可少约 2 天；如果同时做
Firefox 兼容，再加 2–3 天。

## 12. 测试计划

### 单元测试

- 文件夹递归、嵌套命名、空文件夹、组/链接顺序
- YAML 特殊字符：引号、冒号、换行、emoji、URL 中的特殊字符
- URL 过滤：`javascript:`、`data:`、空白、无效 URL、重复书签
- 元数据合并：同 URL 不同组、分组重命名、删除后重新添加
- 顶层字段保留：`style.customCss`、`site.footer`、`status` 等
- DOM 无关：一次同步纯函数输入 → 输出可断言
- 同步状态机：debounce、无变化、冲突、429、5xx、离线恢复

### 集成 / 端到端

- 用本地 mock Forgejo API 测 GET/PUT/409，检查请求中的 `sha`、base64、branch、提交信息
- 真实 Forgejo 测试仓：写文件、查看提交历史、权限失败
- 加载 Chrome 扩展（unpacked）：模拟 `chrome.bookmarks` 创建/修改/移动/删除，检查最终 `nav.yaml`
- 在配置仓真实运行 ghome：push 后 webhook 生效，页面链接正确；`custom.css` 仍被加载
- 浏览器重启、断网、token 过期、仓库分支保护、空书签根目录等场景
- 并发测试：两个扩展实例同时写，确认 409 被正确处理而不是静默覆盖

### 手工验收

- 在概览中确认没有多余提交（仅书签目录变化才提交）
- 隐私相关字段：`private: true`、私密分组在同步后仍不可见
- 所有操作都有可见的错误/成功反馈

## 13. 验收标准（DoD）

- [ ] 书签新增、改名、移动、删除后，在 debounce 后生成正确 `nav.yaml`
- [ ] `site`、`layout`、`style`、`style.customCss`、`search`、`status` 不被改动
- [ ] 分组的 `icon` / `description` / `color` / `private` 与链接的已有元数据保留（按约定规则）
- [ ] 书签没有变化时不会产生提交
- [ ] 新书签不会意外变成公开的私密链接；至少提供可操作的私密/元数据入口
- [ ] Forgejo 409 不会被静默覆盖，用户能看到冲突
- [ ] 断网、token 失效、浏览器重启、导入书签后能恢复并给出明确状态
- [ ] Forgejo push 能通过现有 webhook/轮询使 ghome 页面更新
- [ ] token 不出现在日志、提交信息、生成的 YAML 或截图里
- [ ] 有安装说明、选项说明、故障排查和回滚步骤

成功指标（无需遥测）：连续使用两周不需要手工导出；没有误删除顶层配置或私密标记；平均同步延迟小于
10 秒（webhook 正常时）。

## 14. 主要风险与应对

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 书签替换 `groups` 导致 `private` 等字段丢失 | 私密链接泄漏 | 先做元数据合并；提供私有标记入口；测试门禁 |
| 扩展 token 被窃 | 仓库被写 | 专用最小权限 token；不写日志；可撤销；限制 origin |
| 多个浏览器同时写 | 互相覆盖 / 冲突 | 单写者约定；SHA 冲突检测；显示冲突 |
| 书签目录嵌套规则不符合习惯 | 分组混乱 | 选项页预览、可配置分隔符/根目录组名 |
| YAML 序列化丢失注释/格式 | 人工维护困难 | 使用 Document API 尽量保留；文档说明语义保留；测试 fixtures |
| 浏览器关闭期间漏同步 | 旧数据 | 启动全量对账 + 可选定时核对 |
| Forgejo 分支保护 / token scope 不通 | 写入失败 | M0 先用真实实例验证；明确错误提示 |
| Chrome Store 审核 | 发布延迟 | 先内部 load unpacked；最小权限和隐私说明 |
| 生成非法配置 | ghome 拒绝，页面卡旧版 | 本地校验；失败不提交；必要时 ghome 告警 |

## 15. 待确认事项

1. 第一版支持哪些浏览器？建议 Chrome / Edge，Firefox 后续。
2. 扩展放在独立仓库，还是放进 ghome 的 `extension/`？
3. 书签根目录怎么选？嵌套文件夹是展开成“父 / 子”独立组，还是只取顶层？
4. 根目录直属书签的组名用什么？
5. 现有 `nav.yaml` 中人工维护的 `tags`、`hotkey`、`private` 是否都要迁移到扩展元数据？
6. 是否允许多个浏览器配置写同一个仓库？若不允，如何在文档里约束？
7. ghome 现有 webhook 是否已经在生产可用？如果没有，页面会按轮询生效。
8. 扩展是否要支持 `private` 文件夹/书签的专门入口？这是上线前必须回答的安全问题。

## 16. 后续迭代

- Firefox 版本与跨浏览器设置导入
- 从书签目录生成分组颜色 / 描述 / 图标（可选）
- 书签链接重复检测、URL 规范化
- 更细粒度的“只管部分组”模式，允许手工维护其他组
- 同步摘要通知、失败徽标、提交历史链接
- 可选的 ghome 侧接入说明：在配置仓 README 里记录扩展生成的约定

---

先完成 M0 的四个决定（浏览器、仓库位置、分组映射、私密字段策略），再开始写扩展骨架。
