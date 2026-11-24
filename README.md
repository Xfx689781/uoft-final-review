# UofT Final Exam Review（多大期末复习）· 独立部署版

这一版不依赖 claude.ai。网站和一个小后端一起部署在 Cloudflare 上，后端用你自己的 Anthropic API key 调用 Claude，同学打开网址就能用，不需要任何账号。

```
public/index.html    网站本身（和 claude.ai 上那版功能相同）
src/worker.js        后端：转发 AI 请求、每日限额、翻译缓存，以及给 Google 看的页面
src/courses.js       课程和知识点数据（后端生成每门课的页面时用）
wrangler.toml        配置：用哪个模型、每天的次数上限
```

## 部署步骤（约 15 分钟）

**1. 申请 Claude API key**

1. 打开 https://platform.claude.com ，注册并充值（按用量扣费）。
2. 在 API Keys 页面新建一个 key（以 `sk-ant-` 开头），复制保存。key 只显示一次。
3. **在 Limits / Billing 里设一个每月花费上限**，比如 $30。这是最后一道保险：就算出了意外，也不会超过这个数。

**2. 准备 Cloudflare 和 Node.js**

1. 注册 Cloudflare 免费账号：https://dash.cloudflare.com/sign-up
2. 安装 Node.js（LTS 版）：https://nodejs.org
3. 打开终端（Mac：Terminal；Windows：PowerShell），进入这个文件夹：
   ```
   cd 你解压的路径/uoft-standalone
   ```

**3. 登录并部署**

```
npx wrangler login
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler deploy
```

- `login` 会打开浏览器，点允许即可。
- `secret put` 会让你粘贴第 1 步的 key。key 加密存在 Cloudflare 服务器上，不会出现在网页代码里，同学看不到。第一次运行时如果提示 Worker 还不存在，选 yes 创建。
- `deploy` 完成后会显示网址，形如 `https://uoft-final-review.你的子域名.workers.dev`。这就是发给同学的链接。

以后改了任何文件，再运行一次 `npx wrangler deploy` 即可更新。

## 用自己的域名（推荐）

`workers.dev` 网址能用，但又长又不好记，在 Google 上也不如独立域名显得可信。建议买一个，比如 `uoftfinalreview.com`：

1. Cloudflare 后台 → **Domain Registration → Register Domains**，搜索并购买。Cloudflare 按成本价卖，`.com` 一年大约十几美元。
2. 后台 → **Workers & Pages** → 点 `uoft-final-review` → **Settings → Domains & Routes → Add → Custom domain**，填入你的域名。几分钟后生效，证书自动配好。

## 让 Google 搜得到

网站已经为搜索引擎做好了：

- 每个学科、每门课都有独立网址，例如 `/mat223h1`、`/eco`。
- 每页都有对应的标题和描述，例如「MAT223 final exam review – Linear Algebra I practice questions」，中文关键词「多大 MAT223 期末复习题」也在里面。
- 每门课的页面直接写出全部知识点，Google 不用运行 JavaScript 也能读到。
- 自动生成 `/sitemap.xml`（全部 284 个网址）和 `/robots.txt`。

你需要做的：

1. 打开 https://search.google.com/search-console ，用 Google 账号登录。
2. **添加资源 → 网域**，填你的域名。按提示把一条 TXT 记录加到 Cloudflare 的 DNS 里（Cloudflare 后台 → 你的域名 → DNS → Add record）。
3. 验证通过后，左边 **Sitemaps** → 填 `sitemap.xml` → 提交。
4. 收录一般要几天到几周。想快一点，可以在 **网址检查** 里输入首页和几门热门课的网址，点「请求编入索引」。

能不能排到前面，主要看有没有别的网站链到你。把链接发到 r/UofT、各课程的 Discord、微信群、小红书，被分享得越多，排名越靠前。

## 费用和限额

**费用全部来自 Claude API**，Cloudflare 免费额度足够。下面是按 2026 年 11 月的官方价格（Sonnet 5.5 每百万 token 输入 $2 / 输出 $10，Opus 5.5 输入 $4 / 输出 $20）估算的，实际 token 用量会因题目长短浮动：

| 操作 | 大约花费 |
|---|---|
| 生成 5 道普通题（Sonnet） | 约 $0.05 |
| 生成 5 道难题 / 压轴题 / 模拟考试 / 300–400 级课程（Opus） | 约 $0.10 |
| 检查一次答案 | 不到 $0.01 |
| 翻译界面和课程 | 每种语言每门课只付一次，之后所有人共用缓存 |

**默认限额**（在 `wrangler.toml` 里改，改完重新 deploy）：

- `DAILY_LIMIT_PER_IP = "25"`：同一网络每天最多 25 次 AI 请求。一次请求 = 一批最多 5 道题，或一次批改，或一批翻译。注意：同一个 Wi-Fi（比如图书馆、宿舍）下的人共用这个额度。
- `DAILY_LIMIT_TOTAL = "300"`：全站每天最多 300 次。按上表估算，最坏情况每天约 $30。
- 限额每天多伦多时间零点重置。额度用完后，网页会提示同学明天再来。

**想省钱**：把 `MODEL_COMPLEX` 改成 `"claude-sonnet-5-5"`，难题和模拟考试的花费约减半，代价是压轴题质量可能下降。

**查看今天用了多少**：打开 `你的网址/api/usage`。

## 安全措施

- API key 只存在服务器上，不在网页里。
- 后端只接受这个网站自己发出的出题、批改和翻译请求，别人没法把它当成免费的 Claude 来用。
- 有单个网络和全站两层每日上限，再加上 Anthropic 后台的月度花费上限。

## 以后加登录

后面如果要加登录（比如只允许 @mail.utoronto.ca 邮箱），可以在 Cloudflare 后台给这个网站开 Cloudflare Access：免费支持最多 50 个用户，用一次性邮件验证码登录，不用改代码。人数更多时，再在后端加一个登录系统，改成按账号限额。
