// 打开「飞书内容群」这个通知目标。
//
// AIHOT 默认把三个内容目标建成关闭状态，正常部署是在后台「设置 → 通知目的地」里点开；
// 静态发布没有后台，所以用这一步直接把数据库里的开关打开。
//
// 只在配置了 webhook 时运行（工作流里按 secret 是否为空决定）。重复运行是安全的。
import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("缺少 DATABASE_URL");
  process.exit(1);
}
if (!process.env.FEISHU_PUSH_WEBHOOK_URL) {
  console.log("没有配置 FEISHU_PUSH_WEBHOOK_URL，跳过");
  process.exit(0);
}

const sql = postgres(url, { max: 1, connect_timeout: 20 });
try {
  const rows = await sql`
    INSERT INTO notify_targets (key, purpose, kind, enabled, enabled_at, config_ref, note)
    VALUES ('feishu-content-main', 'content', 'feishu_webhook', true, now(),
            'FEISHU_PUSH_WEBHOOK_URL', '飞书内容主群')
    ON CONFLICT (key) DO UPDATE
      SET enabled = true,
          -- 保留第一次启用的时间：比它更早的内容不会被补发进群。
          enabled_at = COALESCE(notify_targets.enabled_at, now()),
          updated_at = now()
    RETURNING key, enabled`;
  console.log(JSON.stringify(rows));
} finally {
  await sql.end({ timeout: 5 });
}
