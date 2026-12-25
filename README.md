# 技能市场（dsh-skillmaket）

在 DSH 中发现、安装、解锁和发布技能的独立插件。技能内容来自 [SkillPie](https://skillpie.cn) 与 [Skillhub](https://skillhub.cn)，本插件只保留技能市场功能，不包含插件市场、TokenBank 或微小券功能。

## 功能

- 左侧栏打开「技能市场」，用顶部复选框选择「全部」「SkillPie」「Skillhub」展示来源；「全部」表示合并展示两个市场。
- 按分类、热度、免费/付费筛选技能；双源合并时分别读取两个市场的列表，单个来源失败仍展示另一个来源。
- 对话输入框输入 `/` 搜索技能，查看详情后安装、更新或解锁。
- Skillhub 技能使用其公开接口匿名浏览、搜索和安装，无需 SkillPie 登录。
- SkillPie 付费技能可用积分解锁，会员覆盖的技能直接安装。
- 页头「登录」按钮打开统一登录弹窗：可以登录 SkillPie 账号来解锁付费技能、管理积分会员并发布技能，也可以登录 SkillHub 账号。
- SkillHub 登录支持手机号验证码（由插件宿主代为请求），也支持粘贴在 SkillHub 官网登录后创建的 Personal API Token；浏览和安装 SkillHub 技能本身仍不需要登录。

## 安装

- 从 npm 安装：`dsh plugin --profile <profile> add dsh-skillmaket`
- 在工作区目录 `dsh-skillmaket` 中用 DSH 的 `plugin_manager install_bundle` 安装

安装并启用后刷新 DSH 页面：

- 左侧栏出现「技能市场」入口（图标与面板 key 为 `skillmaket`）。
- 对话输入框输入 `/` 可搜索市场里的技能。

## 宿主路由

插件宿主半导出 Cordis `apply` 函数，向 DSH 本地 Web 服务注册：

```text
POST /dsh-skillmaket/api
```

客户端只把该接口用于技能市场的账户、列表、安装、解锁、发布等技能动作。

## 配置

`Config` 保持原技能市场约定：

```yaml
baseUrl: https://skillpie.cn   # SkillPie 服务地址
skillhubBaseUrl: https://api.skillhub.cn   # Skillhub 公开 API 地址
skillRoot: ...                 # 本地技能根目录；省略时使用 DSH 的技能目录规则
```

## 数据与迁移

- 账户凭据记录为 `dsh-skillmaket/identity`，包含 SkillPie 的 `skillhub` 段和 SkillHub 的 `skillhubSession` 段；首次使用时会尝试读取旧 `dsh-skillhub/identity`、`dsh-skillpie/identity` 记录并迁移 SkillPie 登录态。
- SkillHub 手机验证码登录由宿主携带上游 Cookie 完成；验证成功后尝试用该会话创建个人 API Token 一并保存，创建失败时以 Cookie 会话兜底。也可以直接粘贴 Token 登录，Token 只保存在本机凭据记录中，不返回给面板。
- 已安装技能的元数据文件名为 `.dsh-skillmaket.json`，同时兼容读取旧 `.dsh-skillhub.json`、`.dsh-skillpie.json`。
- 浏览器本地缓存使用 `dsh-skillmaket.*` 前缀。

## 许可

[MIT](./LICENSE)
