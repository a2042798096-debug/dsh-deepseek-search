# Changelog

## 1.2.0

### Added

- 可配置网络代理（http/https，支持 basic auth）：配置新增顶层 `network` 段（`proxyURL`、`proxyTLSServername`、`proxyTLSInsecure`、`proxyBypass`），保存后立即生效，无需重启。
- TLS 代理的证书域名（SNI）覆盖、代理证书校验开关、逗号分隔的直连绕过域名后缀（`NO_PROXY` 风格）；不支持 socks，填了会被忽略并在“配置提示”里说明。
- 设置页新增“网络代理”卡片与“测试代理”按钮：显示每个探测点的状态、耗时、错误、出口 IP，以及 undici 缺失等警告。
- `GET /deepseek-search/config` 返回脱敏后的 `config.network`（密码遮成 `••••`）和当前代理状态 `network`（enabled/undiciAvailable/warning/proxy/bypass）。
- 新路由 `POST /deepseek-search/proxy-test`：用已保存的配置探测代理连通性与出口 IP。
- 离线测试与 CI 覆盖代理配置解析、脱敏回显与绕过规则。

### Changed

- README 新增“通过代理访问（可选）”一节，引擎总表补充“开代理后可用 DuckDuckGo 等境外引擎”的说明，并更新“关键字段”JSON 示例；`config.example.json` 在 `fetch` 与 `ui` 之间加入 `network` 块。
- 设置页回显与日志中的代理密码一律遮成 `••••`；未编辑代理地址这一栏时，保存不会把脱敏串写回配置文件。

## 1.1.0

### Added

- `web_research` 的 `includeContent` 参数：`false` 时只返回摘要/节选，降低上下文占用。
- 设置页显示引擎“最近错误”，方便区分反爬、超时、Key 无效。
- 设置页增加数据流向提示：查询会发往已启用的搜索引擎/API 服务商。
- 免费引擎直连失败时，自动回退到 DSH 的 `ctx.web.fetch()`（可复用代理与安全校验）。

### Changed

- README 增加“优势”“与原版 DSH 对比”“已知限制与应对”。
- 引擎失败状态通过 `web_engines` 输出，便于排查。

## 1.0.1

### Fixed

- `cordis.patch.yml` 同时固定 `web.fetchProvider: http`，修复 `deepseek-fetch-api` 与 `http` 同时可用导致的 `multiple usable web providers` 错误。

## 1.0.0

### Added

- 原生 `web_search` 多引擎搜索提供方：必应、百度、搜狗、360。
- 可选 Tavily、Exa、Firecrawl、Brave、Serper、DuckDuckGo、SearXNG。
- `web_research`、`web_collect`、`web_engines` 工具。
- 中文设置页、配置持久化、API Key 脱敏、试搜。
- 离线测试、真实网络冒烟测试、GitHub Actions CI。
