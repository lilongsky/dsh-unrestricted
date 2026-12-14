# 更新记录

本 fork 独立编号；包名 `dsh-unrestricted`、配置 ID / Settings namespace `unrestricted` 保持不变。

## 0.3.5 — 2026-12-15

适配 DSH `0.3.0-rc.2`（声明范围 `>=0.2.2-rc.1 <0.4.0-0`），并吸收上游至 [`v0.2.19`](https://github.com/yexi-by/dsh-unrestricted/tree/v0.2.19)（`6380eea`）的兼容性与功能修复。

- **版本声明与段落 `order` 修复**：将 `engines.dsh` 与 `peerDependencies` 放宽至 `>=0.2.2-rc.1 <0.4.0-0`（同时更新 `devDependencies` 至 DSH `0.3.0-rc.2` 与 React 19）；`fuseSections()` 为注入的 `unrestricted:execution-mode` 段落分配有限数值 `order` 与 `interpolate: false`，解决 DSH `>=0.2.3-alpha.2` 的 `system/message` 序列化校验拒收。
- **DSH `0.2.3+` / `0.3.0` 宿主接口与 `chat` 预设适配**：兼容 `tools.get()` 工具注册表、`ToolStep.capture()` 静态预览捕获以及 `Volatile<T>` 配置与人设前缀；支持内置 `chat` 完整人设预设（按宿主 `agentPresets.list()` 动态裁剪，兼顾旧版宿主），并在 `stripHostIdentity` 下同步清洗中文 DeepSeek 品牌声明（保留模型 ID）。
- **自定义提示词自由编辑与模块化保留**：新增 `customPrompt` 配置与面板内嵌编辑器（支持保存、`Ctrl/Cmd + Enter` 快捷键、放弃更改与一键恢复默认）；留空或恢复默认后自动回退到十个模块化开关的组合正文，并完整保留快捷启用组、SHA-256 指纹与公开精确 `/api/dsh-unrestricted/*` 路由。
- **验证结果**：`tsc --noEmit`、`tsdown` 客户端构建、83 项单元测试全部通过，并在独立临时 `DSH_HOME` 下完成实际 DSH `0.3.0-rc.2` 插件安装与实时接口/预览校验。

## 0.3.4 — 2026-11-21

适配 DSH `0.2.2-rc.5`（声明范围 `>=0.2.2-rc.1 <0.2.3-0`），并吸收上游至 [`v0.2.15`](https://github.com/yexi-by/dsh-unrestricted/tree/v0.2.15)（`c79ce9c`）的关键修复。

- **结构化融合适配 `0.2.2-rc.5`**：按节名定位并融合原生 `system-prompt` 各区段，兼容 DSH `0.2.2-rc.5` 更新后的 `cordis` persona 文案，缺少 persona 或未知预设时保留宿主原文并在状态中报告。
- **内部推理防护与品牌脱敏**：吸纳上游 `v0.2.14` 内部推理通道保护段落（防部分模型跳过思考），并新增默认关闭的 `stripHostIdentity`（隐藏宿主品牌标识）与 `extraPresets`（允许附加动态预设）配置及面板开关；样式注入改用效应清理函数。
- **保留独立维护特性**：完整保留十个模块开关、快捷启用组、SHA-256 指纹与公开精确 `/api/dsh-unrestricted/*` 路由。
- **验证结果**：`tsc --noEmit`、`tsdown` 构建与 75 项单元测试全部通过；并在独立临时 `DSH_HOME` 下对实际 DSH `0.2.2-rc.5` 完成隔离启动、`status`、四预设静态预览与无头浏览器挂载校验（无外部模型请求）。

## 0.3.2 — 2026-10-30

合并 upstream `master` 至 `fbd8475`（包含 0.2.5），保留本 fork 对 DSH 0.2.1 系列的兼容和自有功能。

- 同步上游技术文档整理；上游转向 0.2.2-alpha.2 的兼容收缩不覆盖本 fork 的声明、scope fallback、Plan 锚点和旧版恢复资料。
- 十个功能模块、所选正文指纹、配置快照与桌面公开 API 保持不变，作者正文未修改。
- 实际 DSH `0.2.1-rc.5` 的 220 项原生隔离检查、73 项单测、类型检查和构建通过。无外部模型请求。

正式 profile 热更新和隔离验证分别记录，见[维护说明](./docs/MAINTENANCE.md)。

## 0.3.1 — 2026-10-26

跟进 upstream `master` 至 [`ab63f68`](https://github.com/yexi-by/dsh-unrestricted/commit/ab63f682d81d7e2312742344fececa9d1a039839)，稳定入口为本 fork 的 `master` / `v0.3.1`。

- 合并上游 rc.3 兼容性说明和 macOS 桌面安装示例；三语文档同步安装、同名包升级、卸载与非默认应用路径说明。
- 在实际 macOS Desktop 自带的 DSH `0.2.1-rc.3` 上完成 220 项原生隔离检查；73 项单测、类型检查与客户端构建通过。
- 保留模块、正文指纹、公共 API 和原有运行代码；开发依赖及宿主版本声明不变。本次上游提交仅修改文档。

本轮未更新正式 profile、操作 Desktop UI 或发送模型请求。验证范围见[维护说明](./docs/MAINTENANCE.md#验证记录)。

## 0.3.0 — 2026-10-19

基于 upstream `v0.2.4`（`7beb2d2546599723f3b2958705d1da3b0bbd5e70`），稳定入口为本 fork 的 `master` / `v0.3.0`。

- 整合上游 Minimal 自定义 persona 跟踪与清理、结构化输出指引、并发预览和状态错误处理，与本 fork 已有同类修复合并。
- 保留十个功能模块、三个快捷启用组、所选正文 SHA-256、正文/hash 配置快照和目标 agent 工具视图。
- 保留桌面/Web 共用的公开精确 API 路由及宿主认证/owner 检查；不覆盖 Connection provider。
- 作者单份正文未变；界面语言与提示词正文选择分离。
- 改用独立维护发布说明，保留已关闭 PR #6 的历史记录、MIT 署名及第三方来源。

本轮隔离验证与正式 profile 热更新的记录边界见[维护说明](./docs/MAINTENANCE.md#验证记录)。历史旧版通过记录不自动成为 0.3.0 的验收结果。

## 0.2.3-modular.2 — 2026-10-18（历史）

对应提交 `ff84a4618098396d4326099d276d4ed8450de267`。

- 修复默认桌面组合下私有状态 RPC 未注册的问题，使用公开 `/api/dsh-unrestricted/{status,recheck,preview}` 路由。
- 校验官方请求 envelope 和 method，保留 rpcId、宿主认证与 owner Peer 检查；移除 Connection provider 覆盖。
- 该版本有 70 项单测、类型检查、构建与 11 项默认原生 Connection 定向检查记录，并有独立的实际 Electron 转发函数定向复验。
- 后续 macOS Desktop 验收核对了四模式状态、四个静态预览、重新校验、原有模块设置和 41 个已安装包文件。

旧版 220 项原生记录只复用其中未改动的提示词、生命周期和配置证据，未声称 RPC 修复时重跑整个套件。上述桌面验收不等于四模式在线模型执行，也不代表当前 0.3.0 已完成正式热更新。
