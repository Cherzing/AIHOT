# 静态发布：GitHub Actions + Neon + Cloudflare Pages

这套部署**不需要服务器，也不需要自己的电脑常开，全程 0 元、不需要国外信用卡**。

代价是：站点是每 6 小时拍一次的静态快照，没有站内搜索、没有后台、没有 API/MCP。
RSS 和网页都能正常读。

## 它是怎么跑的

每一轮（默认一天 3 次）在 GitHub 的 runner 上：

```
装依赖 → 构建网页 → 数据库迁移和种子 → 起 api + web
      → worker 跑 45 分钟（采集、评分、写作、出刊）
      → 抓取整站 HTML → 改写链接和图片 → 传到 Cloudflare Pages
```

数据库不在 runner 上，在 Neon：所以**每次运行都是接着上一轮继续**，采集位置、去重、队列、日报记录都在。

## 准备三样东西

| 要什么 | 去哪办 | 花钱吗 |
|---|---|---|
| Neon 数据库 | neon.com | 免费，不要卡 |
| Cloudflare Pages | cloudflare.com | 免费，不要卡 |
| 你自己的 fork | github.com | 免费 |

---

## 第一步：Neon 建库

1. 注册 <https://neon.com>，**用 GitHub 或邮箱注册，不需要信用卡**。
2. 新建一个项目，**区域选新加坡（ap-southeast-1）或东京**，离国内近，抓海外源也方便。
3. 在项目的 **Connection Details** 里，选 **`psql` / 直连（Direct connection）**，
   复制那条连接串，形如：

   ```
   postgresql://neondb_owner:xxxxxxxx@ep-cool-name-123456.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
   ```

> ⚠️ **不要用带 `-pooler` 的那个地址。** AIHOT 用的是 `postgres.js`，默认走预编译语句，
> 而且 api 和 worker 之间靠 `LISTEN/NOTIFY` 通信，这两样在 PgBouncer 事务池下都会坏。
> 一定要用直连主机名。

免费层额度：1 GB 存储、100 CU-小时/月。按早上那轮 90 分钟、另外两轮各 45 分钟算，
每天约 3 小时、一个月约 22 CU-小时，够用。

---

## 第二步：Cloudflare Pages 建项目

1. 注册 <https://dash.cloudflare.com>，不用绑卡。
2. 左侧 **Workers & Pages → Create → Pages → Upload assets**（也就是 Direct Upload，别选连 Git）。
3. 项目名比如 `myhot`，建完就能拿到地址 `https://myhot.pages.dev` —— **记住它，后面要用**。
   第一次可以先传一个空的或随便一个 `index.html`，让项目存在。

然后建一个 API Token：

1. 右上角头像 → **My Profile → API Tokens → Create Token**
2. 用模板 **Edit Cloudflare Workers** 也行，或者自定义：权限选
   **Account → Cloudflare Pages → Edit**，账户选你自己的账户。
3. 复制 token（只显示一次）。
4. **Account ID** 在 Workers & Pages 首页右侧，或地址栏 `/accounts/<这一串>/` 里。

---

## 第三步：配置 GitHub

1. **Fork** 这个仓库到你自己的账号下（保持 **public**，公开仓库的 Actions 分钟数不计量）。
2. 把这个目录里的三个文件放进 fork：

   ```
   .github/workflows/static-publish.yml
   scripts/static/run-pipeline.sh
   scripts/static/export.mjs
   ```

3. 进 fork 的 **Settings → Actions → General**，确认 Actions 是启用的
   （fork 默认会提示 "I understand my workflows, go ahead and enable them"）。

4. **Settings → Secrets and variables → Actions**：

   **Secrets（密钥）** —— 必须配：

   | 名字 | 值 |
   |---|---|
   | `DATABASE_URL` | 第一步复制的 Neon 直连连接串 |
   | `ADMIN_PASSWORD` | 自己编，**至少 12 位** |
   | `SESSION_SECRET` | 随机 32 字节十六进制 |
   | `IMG_PROXY_SIGN_SECRET` | 随机 32 字节十六进制 |
   | `LLM_API_KEY` | 你的模型 API Key |
   | `CLOUDFLARE_API_TOKEN` | 第二步的 token |

   选填：`LLM_BASE_URL`、`LLM_MODEL`（不填默认 DeepSeek）、`EMBEDDING_*`（决定事件归组准不准）。

   生成随机值（本机或任意 Linux）：

   ```bash
   openssl rand -hex 32
   ```

   **Variables（变量）** —— 配两个：

   | 名字 | 值 |
   |---|---|
   | `PUBLIC_BASE` | `https://myhot.pages.dev`（你的 Pages 地址，**不带结尾斜杠**） |
   | `CLOUDFLARE_PROJECT` | `myhot`（项目名） |

5. 再配 `CLOUDFLARE_ACCOUNT_ID` 到 **Secrets**（工作流里是从 `secrets` 读的）。

---

## 第一次运行

进 **Actions → 静态发布 → Run workflow**，把 `worker_minutes` 填 **240**。

第一次要把示范信源里的一百多条存量全部分析一遍（约 930 次模型调用），45 分钟跑不完，
所以给足 4 小时。跑不完也没关系，剩下的会留在队列里，下一轮接着做。

跑完之后：

- 打开 `https://myhot.pages.dev` 应该能看到首页
- `https://myhot.pages.dev/feed.xml` 是你的 RSS，丢进 Reeder / Inoreader / Feedly 订阅
- `https://myhot.pages.dev/feed/daily.xml` 只有日报

之后它自己按 `30 23,7,15 * * *`（UTC）跑 —— 北京时间 **07:30 / 15:30 / 23:30**。
07:30 那一轮跑 90 分钟，正好覆盖 08:00 的日报出刊和 09:00 的运营摘要；另外两轮各 45 分钟。

---

## 先在本地验一遍（建议，能省很多来回）

CI 一轮十几分钟，调试时很难受。本机跑通再推：

```bash
# 1. 用同一个 Neon 库（或者另建一个测试库）
export DATABASE_URL='postgresql://...'
export ADMIN_PASSWORD='至少十二位密码'
export SESSION_SECRET=$(openssl rand -hex 32)
export IMG_PROXY_SIGN_SECRET=$(openssl rand -hex 32)
export LLM_API_KEY='...'
export NODE_ENV=production
export SITE_URL=http://127.0.0.1:3000
export API_BASE_URL=http://127.0.0.1:3001
export AIHOT_DATA_DIR=/tmp/aihot-data

npm ci
node scripts/migrate.ts && node scripts/seed.ts
npm run build -w @aihot/web

node apps/api/src/main.ts &      # 3001
node apps/web/server.ts &        # 3000
node apps/worker/src/main.ts     # 手动 Ctrl+C 停

PUBLIC_BASE=https://myhot.pages.dev node scripts/static/export.mjs
```

`out/` 里就是静态站，随便找个静态服务器看看：

```bash
npx serve out
```

---

## 平时怎么改

静态站没有后台，所有改动都走 Git：

| 想改 | 改哪 |
|---|---|
| 信源 | `industry/sources.json`（第一次导入后也会写进数据库；担心冲突就在导入前改） |
| 分类、标签、主题 | `industry/taxonomy.ts`、`industry/topics.json` |
| 站名、文案、出刊时间 | `site/site.ts` |
| 每一步用哪个模型 | `site/models.ts`、环境变量 `*_MODEL` |
| 精选门槛 | `industry/selection.ts` |

改完提交，下一轮生效。

要看运行情况（哪些信源失败、模型花了多少），用 **Neon 的 SQL Editor** 直接查库，
或者看 Actions 里上传的 `pipeline-logs` 产物。

---

## 已知限制（这些是设计取舍，不是 bug）

| 限制 | 说明 |
|---|---|
| **没有站内搜索** | 搜索是服务端做的，静态站没有。用 RSS 阅读器的搜索代替 |
| **没有后台 `/admin`** | 参数改文件、查数据用 Neon SQL Editor |
| **没有 API / MCP** | 同上，静态站只剩网页和 RSS |
| **6 小时滞后** | 一天 3 次快照，突发新闻最多慢 8 小时 |
| **图片直接连原站** | 导出时把图片代理地址还原成原图地址。少数站有防盗链会显示不出来，不影响读文字 |
| **客户端交互没了** | 去掉了 hydration 脚本，所有链接整页跳转；主题、灯箱、无限滚动这些会退化 |
| **Cloudflare Pages 单次部署 2 万个文件上限** | 站点很大时要调小 `ALL_MAX_PAGE`，或改抓取范围 |
| **Neon 免费层 1 GB** | 长期跑注意体积 |

还有一个坑：**GitHub 会在仓库 60 天没有活动后静默停掉定时任务**。工作流里有一步每月写一次
`.github/keepalive` 保活，但如果你把 `permissions` 改小了、或禁用了 push，这步会失败，
记得偶尔看一眼 Actions。

---

## 排错

| 现象 | 可能原因 |
|---|---|
| `worker 异常退出` | 看 Actions 产物里的 `worker.log`，多半是模型 key 或额度 |
| 页面全 404 | `PUBLIC_BASE` 和 `CLOUDFLARE_PROJECT` 对不上 |
| `wrangler` 报 project not found | 第二步没建项目，或者项目名拼错 |
| 数据库连不上 | 用了 `-pooler` 地址，或者 Neon 项目被暂停（免费层闲置会挂起，访问即恢复） |
| 一个页面都没抓到 | api/web 起不来，看 `api.log`；多半是 `ADMIN_PASSWORD` 少于 12 位导致生产环境拒绝启动 |
| 图片裂开 | 原站防盗链。可以改成下载图片，但要改 `export.mjs` 的图片处理段 |

---

## 如果连 Cloudflare 也不想用

把「部署到 Cloudflare Pages」那步换成推 `gh-pages` 分支即可，仓库自带 `GITHUB_TOKEN`，
连 token 都不用建：

```yaml
      - name: 发布到 GitHub Pages
        uses: peaceiris/actions-gh-pages@v4
        with:
          github_token: ${{ secrets.GITHUB_TOKEN }}
          publish_dir: ./out
```

代价是 `github.io` 在**国内解析不稳定**，而 `pages.dev` 一般正常。所以默认选 Cloudflare。
