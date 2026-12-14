(() => {
  const finish = () => {
    document.body?.classList.remove('theme-pending');
    document.body?.classList.add('theme-ready');
  };
  window.NIE_SLA_THEME_BOOT_FALLBACK = window.setTimeout(finish, 5000);
  window.NIE_SLA_THEME_BOOTSTRAP = fetch('/api/themes', {
    cache: 'no-store',
    credentials: 'omit',
    headers: { accept: 'application/json' },
  }).then(async response => {
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }).catch(error => ({ ok: false, error: String(error?.message || error) }));

  if (window.NIE_SLA_TURNSTILE_BOOTSTRAP) return;
  const loadTurnstile = () => {
    if (window.turnstile?.render) return Promise.resolve(window.turnstile);
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-nie-sla-turnstile]');
      const script = existing || document.createElement('script');
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        reject(new Error('Turnstile 加载失败'));
      };
      script.addEventListener('load', () => {
        if (settled) return;
        if (window.turnstile?.render) { settled = true; resolve(window.turnstile); } else fail();
      }, { once: true });
      script.addEventListener('error', fail, { once: true });
      if (!existing) {
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        script.dataset.nieSlaTurnstile = '1';
        document.head.appendChild(script);
      }
      window.setTimeout(fail, 10_000);
    });
  };
  window.NIE_SLA_TURNSTILE_BOOTSTRAP = (async () => {
    let overlay = null;
    try {
      const config = await fetch('/api/turnstile/config', { cache: 'no-store', credentials: 'omit' }).then(r => r.json());
      if (!config?.enabled || !config?.site_key) return;
      if (sessionStorage.getItem('ts_verified')) return;
      const verifiedCookie = document.cookie.split(';').some(c => c.trim().startsWith('ts_ok='));
      if (verifiedCookie) return;
      const turnstile = await loadTurnstile();
      await new Promise((resolve, reject) => {
        overlay = document.createElement('div');
        overlay.id = 'turnstile-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:var(--page_background,#f4f8fc);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:20px;font-family:inherit';
        const title = document.createElement('p');
        title.textContent = '人机验证';
        title.style.cssText = 'font-size:18px;font-weight:600;color:var(--ink,#101827)';
        const widget = document.createElement('div');
        const status = document.createElement('p');
        status.textContent = '请完成验证以继续访问状态页。';
        status.style.cssText = 'font-size:13px;color:var(--muted,#64748b)';
        overlay.appendChild(title);
        overlay.appendChild(widget);
        overlay.appendChild(status);
        document.body.appendChild(overlay);
        let widgetId = null;
        let verifying = false;
        window.onTurnstileSuccess = async (token) => {
          if (verifying) return;
          verifying = true;
          status.textContent = '正在验证...';
          try {
            const res = await fetch('/api/turnstile/verify', {
              method: 'POST',
              credentials: 'omit',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ token }),
            });
            const data = await res.json().catch(() => ({}));
            if (data.ok) {
              sessionStorage.setItem('ts_verified', '1');
              overlay.remove();
              resolve();
              return;
            }
            status.textContent = data.error || '验证失败，请重试';
          } catch (_) {
            status.textContent = '网络异常，请重试';
          }
          verifying = false;
          try { if (widgetId !== null) turnstile.reset(widgetId); } catch (_) {}
        };
        try {
          widgetId = turnstile.render(widget, {
            sitekey: String(config.site_key),
            language: 'zh-cn',
            callback: (token) => window.onTurnstileSuccess(token),
            'expired-callback': () => { status.textContent = '验证已过期，请重新完成验证。'; },
            'error-callback': () => { status.textContent = '验证失败，请重试。'; },
            'timeout-callback': () => { status.textContent = '验证超时，请重试。'; },
          });
        } catch (error) {
          reject(error);
        }
      });
    } catch (_) {
      // The public status page is not locked behind this experience overlay;
      // if Turnstile assets cannot load, remove the overlay rather than
      // trapping visitors on an unusable screen.
      try { overlay?.remove(); } catch (_) {}
    }
  })();
})();
