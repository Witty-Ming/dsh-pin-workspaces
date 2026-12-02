# dsh-pin-workspaces

把工作区置顶到侧栏最前。DSH 原生只有「会话置顶」（会话行 hover 的图钉，置顶后在所属工作区分组内排最前），没有工作区级别的置顶；这个插件补的就是后者。

## 用法

1. 鼠标移到侧栏某个工作区行上，行内「加号」左侧会出现**图钉按钮**，点一下即置顶；置顶后图钉常显并变成强调色。
2. 也可以在该工作区标题上右键，菜单里多出 **置顶工作区**（已置顶时是 **取消置顶工作区**）。
3. 置顶的工作区按置顶先后排在列表最前，最近置顶的在最上面。
4. 置顶的工作区在侧栏里用强调色显示（标题与文件夹图标），和普通工作区一眼分得开。
5. 取消置顶后，该工作区落到置顶区之下的第一位。
6. DSH 新建工作区（比如新建会话时自动登记一个新目录）时，它会被 DSH 插到列表最前；插件会自动把置顶项压回前排，新工作区落在置顶区之后。
7. 顺序持久化，DSH 重启后自动恢复。
8. 没有置顶的工作区按「最近交流」自动排序：哪个工作区里最近有新对话（宿主侧的会话事件，或浏览器里在编辑区回车发送），它就排到置顶区之后的第一位，其余按同一规则依次往后；一个都没置顶时仍按 DSH 自己的顺序，插件不干预。
9. **设置 → 工作区置顶** 里能看到当前置顶清单，也可以逐条取消置顶。

## 状态与接口

- 状态文件：`%USERPROFILE%\.dsh\dsh-pin-workspaces\state.json`（`$DSH_HOME` 存在时以它为准），结构为 `{ "version": 1, "pinnedWorkspaceIds": [...] }`，最近置顶的在前。删掉这个文件即清空全部置顶。
- 本地路由（同源，浏览器半侧用）：`GET /dsh-pin-workspaces/state`、`POST /dsh-pin-workspaces/pin`、`POST /dsh-pin-workspaces/unpin`、`POST /dsh-pin-workspaces/active`（请求体 `{ "workspaceId": "..." }`）、`POST /dsh-pin-workspaces/reconcile`、`POST /dsh-pin-workspaces/order`（请求体 `{ "workspaceIds": [...] }`，浏览器半侧算好的完整顺序；集合与当前工作区不一致时返回 409 `stale-order`，由客户端刷新后重发；空数组表示「不再置顶任何一个，恢复不干预」）。`/state` 同时返回 `workspaces`（`{ id, title, sessionIds }` 列表）：`sessionIds` 让浏览器半侧能把当前选中的会话映射回所属工作区。
- 顺序写入走宿主 `workspaceRegistry.insertBefore`，与拖拽排序是同一份持久顺序。
- 顺序看护：工作区注册表没有「持久顺序变了」的事件，插件每 0.6 秒对账一次（`DSH_PIN_WORKSPACES_WATCH_MS` 可改间隔，最小 20 毫秒），发现置顶项被挤出前排就重新压回去。DSH 新建工作区会把它插到最前，这一步就是靠看护纠正的。

## 图钉怎么摆位

浏览器半侧不往 DSH 的 DOM 树里插节点（那会和 React 渲染抢 DOM），而是挂一层 `position:fixed` 的透明叠加层，每个工作区行对应一个绝对定位的按钮：

- 位置每帧用 `requestAnimationFrame` 按行的 `getBoundingClientRect()` 重算，滚动、行展开动画、侧栏拖宽都同帧跟随，没有 600 毫秒采样造成的滞后。
- 水平锚点只取行右缘往左 86px，不测量行内按钮：行内「加号」和「⋯」只在 hover 时渲染，照着量会在鼠标进入的瞬间改变基准。
- 按钮默认 `pointer-events:none`，只有悬停行（`--hot`）或已置顶（`--on`）时才接收点击，不会挡住工作区行本身。

## 配色怎么来的

置顶行的强调色由浏览器半侧注入一段样式表实现：选择器是 `[data-row-key="workspace:<工作区 id>"]`，颜色取主题 token `--dsw-alias-state-business-primary`（跟随浅色/深色主题）。`data-row-key` 是侧栏工作区行的现有标记，不是公开契约；DSH 大版本升级后若这个标记变了，图钉和配色会失效，需要跟着改选择器（不影响置顶本身，右键菜单仍可用）。

## 已知限制

- 置顶项的排位由看护强制维持：把置顶项拖出前排会在 0.6 秒内被挪回去；把普通工作区拖到置顶区之前同样会被挪回置顶区之后。
- 活跃排序有两条来源：宿主侧监听 `session/event`（每个工作区各自 2 秒节流），浏览器侧在编辑区回车或点发送时上报（同一工作区 4 秒去重）。宿主重启到页面首次上报之间，非置顶区暂时保持原顺序，上报到位后立刻归位。
- 只处理工作区。会话置顶用 DSH 自带的会话行图钉，两者互不影响。
- 改完插件文件（或把插件禁用再启用）之后，**必须在 DSH 窗口按 Ctrl+R 重载页面**。宿主重载会让页面里的客户端模块图失效，页面不重载时这个插件会整个消失，连右键菜单都没了。

## 安装与卸载

```sh
dsh plugin --profile desktop add ./dsh-pin-workspaces
dsh plugin --profile desktop remove dsh-pin-workspaces
```

或在 DSH 应用内用 `plugin_manager` 的 `install_bundle` / `remove_bundle`。

## 开发与发布流程

本仓库是插件正本。DSH 桌面版实际加载的是 profile 里的安装副本（`~/.dsh/profiles/desktop`）。改完源码后需要重新打包并重装，再重启 DSH：

```sh
npm pack
dsh plugin --profile desktop add ./dsh-pin-workspaces-<版本>.tgz
```

宿主改动必须整进程重启；只有浏览器半侧改动时按 Ctrl+R 即可。

## 测试

```sh
node --test "test/*.test.mjs"
```

`host.test.mjs` 用假注册表跑顺序算法与路由；`client.test.mjs` 用最小 DOM 替身跑图钉定位、会话归属、悬停与菜单。

## 许可证

MIT，见 [LICENSE](./LICENSE)。
