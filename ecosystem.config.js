module.exports = {
  apps: [
    {
      name: "odoo-bridge",
      script: "index.js",
      args: "-p 9000 -c odoo-config.yaml",
      cwd: ".", // current working directory
      autorestart: true,
      watch: false,
    },
    {
      name: "ngrok-odoo",
      script: "ngrok",
      args: "http 9898 --config ngrok-odoo.yml",
      cwd: ".", // current working directory
      interpreter: "none", // tell PM2 this is a shell command, not Node
      autorestart: true,
    },
  ],
};
