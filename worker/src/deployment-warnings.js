// Non-secret deployment diagnostics shown by the admin onboarding self-check.
// They never expose values or credentials.
export function deploymentWarnings(env = {}) {
  const warnings = [];
  if (!String(env.INTERNAL_CRON_SECRET || '').trim()) {
    warnings.push({
      code: 'internal_cron_secret_missing',
      message: '未配置 INTERNAL_CRON_SECRET：请用 wrangler secret put INTERNAL_CRON_SECRET 设置随机密钥；否则内部调度无法按预期分发，遥测历史读取会回退到直接读 R2。',
    });
  }
  const workersDev = String(env.ALLOW_WORKERS_DEV ?? 'true').trim().toLowerCase();
  if (workersDev !== 'false' && workersDev !== '0') {
    warnings.push({
      code: 'workers_dev_enabled',
      message: '默认的 *.workers.dev 入口仍启用。如已绑定自定义域名并配置 WAF 或 Access，请设置 ALLOW_WORKERS_DEV=false 并在部署配置中关闭 workers_dev，避免绕过自定义域名策略。',
    });
  }
  return warnings;
}
