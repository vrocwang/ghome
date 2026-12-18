# 三套布局

在 `nav.yaml` 里改一行，push 就换：

```yaml
layout: grid        # 精致卡片（默认）：每组一张卡，描述和标签都显示
layout: dashboard   # 紧凑密集：行高更小、分组带色条、隐藏描述，服务多时用
layout: list        # 单列：每组一行，链接横向排成芯片，最省纵向空间
```

三套布局共用同一份内容，只是密度和呈现方式不同。

**grid**（默认）——每组一张卡，描述和标签都显示：

![grid 布局](layout-grid.png)

**dashboard**——紧凑密集，分组带顶部色条：

![dashboard 布局](layout-dashboard.png)

**list**——每组一行，链接横向排成芯片：

![list 布局](layout-list.png)

| | grid | dashboard | list |
| --- | --- | --- | --- |
| 卡片最小列宽 | 320px | 262px | — |
| **内容区 ≥1240px 时每行** | **3 组** | **4 组** | 1 组 |
| 链接描述 | 显示 | 隐藏 | 隐藏 |
| 链接标签（`tags`） | 显示 | 隐藏 | 隐藏 |
| 分组色条 | 图标底 + 悬停描边 | 顶部渐变条 | 图标底 |
| 适合 | 十几到几十个入口 | 上百个入口 | 每组的链接都很短 |

> **`tags` 与 `description` 的区别值得说清**：两者都进搜索索引，所以在 dashboard / list /
> 窄屏下虽然看不见，输入关键词照样能筛出对应链接。`tags` 在服务端上限 8 个（超了会警告并
> 截断），渲染时全部画出来、必要时换行；标签列表是整个链接行里最先被压缩的一列。

**自动换行，组数没有上限。** 用的是 `repeat(auto-fill, minmax(<最小列宽>, 1fr))`，所以：

- 能放几列由内容区宽度决定：`floor((宽度 + 间距) / (最小列宽 + 间距))`。默认内容区是
  `--max-width`（1240px）减去左右 padding 44px = 1196px，于是 grid 是 3 列、dashboard 是 4 列。
- 超出的分组自动排到下一行，不需要配任何东西。
- 窗口变窄时列数跟着减少；**≤640px 一律压成单列**，不管选的哪套布局。
- 想一屏放更多就调 `style.width`（比如 `1600`），列数随之增加。

实测 8 个分组（视口宽度 → 列数 / 行数）：

| 视口 | grid | dashboard | list |
| --- | --- | --- | --- |
| 1240px 以上 | 3 列 / 3 行 | 4 列 / 2 行 | 1 列 / 8 行 |
| 1100px | 3 列 / 3 行 | 3 列 / 3 行 | 1 列 / 8 行 |
| 900px | 2 列 / 4 行 | 3 列 / 3 行 | 1 列 / 8 行 |
| 700px | 1 列 / 8 行 | 2 列 / 4 行 | 1 列 / 8 行 |
| 600px | 1 列 / 8 行 | 1 列 / 8 行 | 1 列 / 8 行 |

**置顶区**（`pinned: true`）是另一条独立的网格：最小列宽 158px、间距 10px，同样自动换行
（dashboard 下是 136px）。置顶的链接**不再出现在它所属的分组里**（避免同一个入口出现两次）；
如果某个分组因此变空，该分组会被隐藏。

**分组配色**：给分组一个 `color`，它的图标底和卡片悬停描边就会带上这个色；dashboard 布局下
还会变成顶部色条。

不管选哪套，页面上的能力都一样：搜索过滤、`↑`/`↓` 选择、`Enter` 打开、每个链接的 `hotkey`、
置顶区、状态灯、分组配色。

## 只改 CSS 的布局变体

分类长短不齐时，`group` 的高度会把同一行其他组也撑高。除了上面的内嵌布局，仓库根还有四个
互相独立的**纯 CSS** 布局模板，不需要改 Go 或 JS：

- [`custom.sections.css`](../custom.sections.css)：每组占满一行，组标题在左，链接在右侧自动排成多列；组顺序不变，短组保持紧凑。
- [`custom.grouped-wall.css`](../custom.grouped-wall.css)：用 `display: contents` 把组卡片拆成“组标题 + 统一链接磁贴”。
- [`custom.columns.css`](../custom.columns.css)：CSS 多列瀑布流，空间更紧，但组顺序变成列优先；单个特别长的卡片仍可能造成列间空白。
- [`custom.wide.css`](../custom.wide.css)：只把链接数量达到阈值的组拉满整行并在组内分列，适合只有一个异常大组的情况（依赖 `:has()`）。

`nav.yaml` 的 `style.customCss` 当前指向 [`custom.css`](../custom.css)。换布局有两种等价方式，
选其一，push 后都会照常由 webhook 拉取并生效：

1. 把对应模板复制成 `custom.css`（也可以直接编辑 `custom.css`）；`nav.yaml` 不用动。

   ```bash
   cp custom.columns.css custom.css
   ```

2. 直接改 `nav.yaml` 里指向的 CSS 文件；`nav.yaml` 本身也在 git 里：

   ```yaml
   style:
     customCss: "custom.columns.css"
   ```

两种方式都只加载 `style.customCss` 指到的那一个文件。仓库里的 `custom.css` 当前是 sections
模板的副本；如果让 `nav.yaml` 指向别的模板，它就会被忽略。
