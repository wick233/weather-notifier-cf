# weather-notifier-cf（Cloudflare Workers + D1 版）

基于 **Cloudflare Workers + D1（云端 SQLite）+ Static Assets** 构建的和风天气定时早报与突发天气监控工具：
* **每天北京时间 06:00**：自动推送未来 3 天天气预报 + 当前生效气象灾害预警。
* **全天高频突发监控（默认每 5 分钟，可在网页自选 5 / 10 / 15 / 30 / 60 分钟）**：结合和风天气官方实时预警（`weatheralert/v1`）、分钟级降水（`minutely/5m`）和逐小时预报（`weather/24h`），监测**下雨、下雪、雨夹雪、冰雹、冻雨、暴雪/暴雨**等天气突变，自带状态去重、升级突破冷却提醒与夜间免打扰。
* **带账号登录的 Web 设置页**：支持浏览器一键获取 GPS 定位、手动搜索城市、Bark 测试与绑定、查看预计月接口消耗，以及 iPhone「快捷指令」个人专属自动更新定位接口（`POST /api/location?token=...`）。

---

## 一、部署前需要提前准备的内容

在开始部署（或让 AI 帮你自动部署）前，请先准备好以下 4 项：

1. **本地环境**
   * 已安装 **Node.js 20+** 与 `npm`
   * 已登录 Cloudflare CLI：运行 `npx wrangler login` 完成授权（或准备好包含 `Workers Scripts:Edit`、`Workers Routes:Edit`、`D1:Edit`、`Zone:Read` 权限的 `CLOUDFLARE_API_TOKEN`）
2. **Cloudflare 托管的 HTTPS 域名**
   * 浏览器调用 GPS 定位（`navigator.geolocation`）**必须使用 HTTPS 域名**。
   * 域名需已接入 Cloudflare，并添加一条开启**橙色云代理（Proxied）**的 DNS 记录（如二级域名 `weather` 指向 `192.0.2.1` 或你的源站 IP）。
   * 注意 Cloudflare 免费版资源上限：每账号最多 **10 个 D1 数据库**、**5 个 Cron Triggers**（如果 Cron 名额已满，请直接看第四节解决办法）。
3. **和风天气（QWeather）开发者凭据**
   * 注册 [和风天气开发者控制台](https://dev.qweather.com/)，在项目/应用设置中获取：
     * `QWEATHER_API_HOST`：你的**专属 API Host**（格式如 `xxxxxx.qweatherapi.com`，非旧版公共域名）
     * `QWEATHER_API_KEY`：你的 API Key（通过 `X-QW-Api-Key` 请求头鉴权）
   * 免费版每月提供 50,000 次请求额度；单人每 5 分钟监控一次每月约消耗 2.6 万次。
4. **手机推送与安全口令**
   * iPhone 安装 **Bark** App，准备好推送 URL 或 Key（例如 `https://api.day.app/你的Key`）。
   * 自定义一个 **注册邀请口令** `WEB_ACCESS_CODE`（防止陌生人打开你的公网页面注册并消耗你的和风天气额度）。
   * *(可选)* 如果需要用外部定时触发 `/api/cron/tick`，建议再额外准备一个独立的 `CRON_SECRET`（未设置时默认复用 `WEB_ACCESS_CODE`）。

---

## 二、AI 一键部署提示词（直接复制使用）

将下面这段提示词中的**尖括号占位符**替换成你自己的信息，发给你的 AI 编程助手（确保当前目录已打开 `weather-notifier-cf`），即可自动完成全套部署与校验：

```text
请帮我把当前目录下的 weather-notifier-cf 部署到我的 Cloudflare 账号上，我的配置信息如下：
- 域名：weather.你的域名.com（主域名 zone_name 为：你的域名.com，已在 Cloudflare 开启橙色云代理）
- QWEATHER_API_HOST：你的专属Host（如 xxxxxx.qweatherapi.com）
- QWEATHER_API_KEY：你的和风天气Key
- WEB_ACCESS_CODE：你自定义的注册邀请口令
- CRON_SECRET：你自定义的定时触发密钥（可选）

请按以下步骤执行并验证（注意不要在输出中打印我的密钥明文）：
1. 检查 node、npm 与 `npx wrangler whoami` 登录状态；如未安装依赖先执行 `npm install`。
2. 修改 `wrangler.toml`：
   - 把 `routes` 改成我的域名 `weather.你的域名.com/*` 与对应的 `zone_name`。
   - 先保留 `[triggers]` 中的 `crons = ["*/5 * * * *"]`（注意本项目已合并为单条 Cron 同时处理 5 分钟监控与北京时间 06:00 早报）。
3. 执行 `npx wrangler d1 create weather-notifier-db` 创建 D1 数据库，将返回的 `database_id` 更新到 `wrangler.toml` 的 `[[d1_databases]]` 中（binding 为 `DB`）。
4. 执行 `npx wrangler d1 migrations apply weather-notifier-db --remote --yes` 初始化数据库表结构。
5. 使用 `npx wrangler secret put` 写入 `QWEATHER_API_HOST`、`QWEATHER_API_KEY`、`WEB_ACCESS_CODE`（以及如有提供的 `CRON_SECRET`）。
6. 执行 `npm run typecheck && npm test` 确认类型检查和单元测试全部通过。
7. 执行 `npx wrangler deploy` 发布：
   - 如果遇到 Cloudflare 报错 `code: 10072`（Free 账号 5 个 Cron Triggers 上限已满），请注释 `wrangler.toml` 中的 `[triggers]` 重新执行 `npx wrangler deploy`，然后告诉我如何通过 `POST https://weather.你的域名.com/api/cron/tick`（请求头 `X-Cron-Secret`）从外部定时触发。
8. 部署完成后，用 `curl` 验证 `https://weather.你的域名.com/healthz`、`https://weather.你的域名.com/api/meta` 以及带密钥和不带密钥的 `POST /api/cron/tick` 是否符合预期，并汇总结果给我。
```

---

## 三、手动部署步骤

```bash
cd weather-notifier-cf
npm install

# 1. 创建 D1 数据库并把输出的 database_id 填入 wrangler.toml（同时修改 routes 里的域名）
npx wrangler d1 create weather-notifier-db
npx wrangler d1 migrations apply weather-notifier-db --remote

# 2. 上传密钥（按提示粘贴即可）
npx wrangler secret put QWEATHER_API_HOST
npx wrangler secret put QWEATHER_API_KEY
npx wrangler secret put WEB_ACCESS_CODE
npx wrangler secret put CRON_SECRET   # 可选，不设则复用 WEB_ACCESS_CODE

# 3. 校验并部署
npm run typecheck
npm test
npx wrangler deploy
```

---

## 四、遇到 Cron Triggers 上限已满（`code: 10072`）的解决办法

Cloudflare Workers **免费版整个账号最多只允许 5 个 Cron Triggers**。本项目已经把“每天北京时间 06:00 早报”和“每 5 分钟突发天气检查”合并成**只需 1 个 Cron Trigger**（`*/5 * * * *`），但如果你的账号下其他 Worker 已经占满了 5 个名额，部署时会报错：
> `This account has reached the Workers Free limit of 5 cron triggers per account [code: 10072]`

可通过以下 **3 种方式**之一解决：

### 方案 1：腾出 1 个 Cloudflare Cron 名额（纯 Cloudflare 零外依赖）
1. 打开 Cloudflare 控制台 → **Workers 和 Pages**，检查旧 Worker 并删掉 **1 个**不需要的 Cron Trigger。
2. 取消 [wrangler.toml](wrangler.toml) 中 `[triggers]` 与 `crons = ["*/5 * * * *"]` 的注释。
3. 重新执行 `npx wrangler deploy` 即可完全脱离任何外部机器定时运行。

### 方案 2：用外部免费定时服务触发（同样零服务器）
1. 保持 [wrangler.toml](wrangler.toml) 中 `[triggers]` 为注释状态并完成 `npx wrangler deploy`。
2. 到 **cron-job.org** 或利用 **GitHub Actions** 创建一个每 5 分钟执行一次的任务：
   * 请求方式：`POST`
   * URL：`https://你的域名/api/cron/tick`
   * 请求头：`X-Cron-Secret: 你的 CRON_SECRET（或 WEB_ACCESS_CODE）`

### 方案 3：用自己现有 Linux 服务器的 `crontab` 触发
参考仓库中的 [trigger_cron.sh](trigger_cron.sh)，每 5 分钟通过 `curl` 调用一次 `POST https://你的域名/api/cron/tick`（所有网页请求、D1 存储、和风天气查询和 Bark 推送依然全部在 Cloudflare Workers 上执行）：
```cron
*/5 * * * * /你的路径/weather-notifier-cf/trigger_cron.sh >> /你的路径/weather-notifier-cf/cron.log 2>&1
```

---

## 五、部署完成后的首次使用
1. 手机浏览器打开 `https://你的域名`，切换到 **「注册新账号」**，填写用户名、密码以及 `WEB_ACCESS_CODE` 邀请口令完成注册（之后登录只需用户名和密码，Cookie 记住 90 天）。
2. 点击 **「📍 获取当前定位」**（或下方手动搜索城市）。
3. 填入你的 **Bark Key 或完整 URL**，点击 **「发送测试推送」** 确认手机能收到天气消息。
4. 选择 **突发天气监控频率**（5 / 10 / 15 / 30 / 60 分钟）并点击 **「保存设置」**。
5. 如需出差时自动切换城市，可按页面底部折叠栏中的 `POST /api/location?token=...` 示例配置苹果「快捷指令」自动化。
