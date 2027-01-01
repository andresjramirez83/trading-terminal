#!/usr/bin/env bash
# Installs only the read-only scanner. The trading process is left running.
set -euo pipefail
cd /opt/trading-terminal/frontend
node22=$(npm exec --yes --package=node@22 -- node -p process.execPath)
"$node22" --experimental-strip-types --test tests/major-sweep-low.test.mjs tests/sweep-phone.test.mjs tests/sweep-startup.test.mjs
"$node22" --env-file=../backend/.env --experimental-strip-types scripts/sweep-phone.mjs --test-phone
install -d -m 755 /opt/adaline-sweeps
install -m 755 "$node22" /opt/adaline-sweeps/node.new
mv /opt/adaline-sweeps/node.new /opt/adaline-sweeps/node
cat > /etc/systemd/system/adaline-sweeps.service <<'UNIT'
[Unit]
Description=Adaline watchlist and US stock low sweep notifications
After=network-online.target trading-backend.service
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
StateDirectory=adaline-sweeps
WorkingDirectory=/opt/trading-terminal/frontend
EnvironmentFile=/opt/trading-terminal/backend/.env
ExecStart=/opt/adaline-sweeps/node --experimental-strip-types scripts/sweep-phone.mjs
Restart=always
RestartSec=30
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=true
Nice=8
CPUQuota=85%
MemoryMax=1200M
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable adaline-sweeps.service
systemctl restart adaline-sweeps.service
sleep 12
journalctl -u adaline-sweeps.service -n 12 --no-pager
systemctl is-active adaline-sweeps.service
