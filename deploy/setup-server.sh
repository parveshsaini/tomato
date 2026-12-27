#!/usr/bin/env bash
# Prepares a fresh Ubuntu server: setup-server.sh <hostname>. Safe to run again.
set -euo pipefail
hostname=${1:?Usage: setup-server.sh <hostname>}
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
apt() { apt-get -q -y -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confold "$@"; }

# Docker, from its own repository.
. /etc/os-release
install -m 0755 -d /etc/apt/keyrings /etc/docker
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list
# This log format deletes old logs. The default keeps them until the disk is full.
echo '{ "log-driver": "local" }' > /etc/docker/daemon.json

apt update
apt upgrade --with-new-pkgs
apt install docker-ce docker-ce-cli containerd.io docker-compose-plugin git

# Swap, so that a short memory peak slows us down instead of killing a container.
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# The code is here only for the Compose file, the Caddy settings and the release script.
[ -d /srv/tomato ] || git clone --quiet https://github.com/parveshsaini/tomato /srv/tomato

# Kept if it exists: Postgres only takes this password when its data is first created.
if [ ! -f /etc/tomato.env ]; then
  (
    umask 077
    cat > /etc/tomato.env << SETTINGS
SITE_ADDRESS=$hostname
POSTGRES_PASSWORD=$(openssl rand -hex 32)
# Lets anyone on the internet create test teams.
EVAL_HOOKS_ENABLED=false
# For the dashboard, at the site's own address. For a demo, OPEN_DASHBOARD=true lets everyone in.
ADMIN_PASSWORD=$(openssl rand -hex 16)
# The refund agent's own. The control plane makes a team for it.
AGENT_API_KEY=$(openssl rand -hex 32)
# The fake LLM. For the real ones, put their keys in the place of this line.
MOCK_PROVIDER_URL=http://mock-provider:4010/v1
SETTINGS
  )
fi
echo "The server is ready"
