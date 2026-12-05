module.exports = {
  apps: [
    {
      name: 'shipping-platform',
      script: 'server/index.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      env_file: '.env',
      env: {
        NODE_ENV: 'test',
        APP_MODE: 'test',
        PORT: 3000,
      },
      max_memory_restart: '300M',
      error_file: './logs/pm2-error.log',
      out_file: './logs/pm2-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      autorestart: true,
      watch: false,
    },
    {
      // GitHub auto-deploy webhook listener (scripts/webhook.js).
      // Started separately: pm2 start ecosystem.config.js (starts both apps)
      // or: pm2 start scripts/webhook.js --name shipping-webhook
      // Requires GITHUB_WEBHOOK_SECRET in .env (same value as in GitHub
      // repo Settings → Webhooks). See README: النشر التلقائي.
      name: 'shipping-webhook',
      script: 'scripts/webhook.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      env_file: '.env',
      env: {
        NODE_ENV: 'test',
        WEBHOOK_PORT: 3105,
      },
      max_memory_restart: '100M',
      error_file: './logs/pm2-webhook-error.log',
      out_file: './logs/pm2-webhook-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      autorestart: true,
      watch: false,
    },
  ],
};
