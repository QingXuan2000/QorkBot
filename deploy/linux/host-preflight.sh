#!/usr/bin/env bash
# Read-only preflight for a QorkBot Gateway production host.
# Usage: host-preflight.sh [DATA_DIR] [WORKSPACE] [SERVICE_USER]
# Exit status is non-zero when a required production capability is missing.
set -euo pipefail

data_dir=${1:-/var/lib/qorkbot}
workspace=${2:-}
service_user=${3:-qorkbot}

errors=0
warnings=0
pass() { printf 'PASS  %s\n' "$1"; }
warn() { printf 'WARN  %s\n' "$1"; warnings=$((warnings + 1)); }
fail() { printf 'FAIL  %s\n' "$1" >&2; errors=$((errors + 1)); }

if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  source /etc/os-release
  if [[ ${ID:-} == ubuntu && ${VERSION_ID:-} == 26.04 ]]; then
    pass "Ubuntu 26.04 LTS"
  else
    fail "Expected Ubuntu 26.04 LTS; found ${PRETTY_NAME:-unknown}."
  fi
else
  fail "Cannot read /etc/os-release."
fi

if [[ -d /run/systemd/system ]]; then
  pass "systemd is the running init ($(systemctl --version | head -n 1))"
else
  fail "systemd is not the running init."
fi

apparmor_enabled=$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null || printf 'N')
if [[ $apparmor_enabled == Y ]]; then
  pass "AppArmor kernel support is enabled"
  if [[ -r /sys/kernel/security/apparmor/profiles ]] && grep -Fxq 'qorkbot-gateway (enforce)' /sys/kernel/security/apparmor/profiles; then
    pass "qorkbot-gateway AppArmor profile is enforced"
  else
    fail "qorkbot-gateway AppArmor profile is not loaded in enforce mode."
  fi
else
  fail "AppArmor is not enabled (kernel parameter: $apparmor_enabled); production isolation requires an enforced host."
fi

for command_name in bwrap flock setquota repquota chattr lsattr tune2fs findmnt stat sha256sum systemd-analyze loginctl; do
  if command -v "$command_name" >/dev/null 2>&1; then
    pass "$command_name available"
  else
    fail "required command is missing: $command_name"
  fi
done

if [[ -r /sys/fs/cgroup/cgroup.controllers ]]; then
  controllers=$(cat /sys/fs/cgroup/cgroup.controllers)
  if [[ " $controllers " == *" cpu "* ]]; then
    pass "cgroup v2 with cpu controller ($controllers)"
  else
    fail "cgroup v2 cpu controller is not delegated at the root (found: $controllers)"
  fi
else
  fail "cgroup v2 unified hierarchy is not available."
fi

if id -u "$service_user" >/dev/null 2>&1; then
  service_uid=$(id -u "$service_user")
  if [[ -e /run/user/$service_uid/bus ]]; then
    pass "service user $service_user has a running user manager bus"
  else
    fail "service user $service_user has no /run/user/$service_uid/bus; start user@$service_uid.service."
  fi
  user_service="user@${service_uid}.service"
  delegated=$(systemctl show "$user_service" --property=Delegate --value 2>/dev/null || true)
  user_cgroup=$(systemctl show "$user_service" --property=ControlGroup --value 2>/dev/null || true)
  if [[ $delegated == yes && $user_cgroup == /* && -r /sys/fs/cgroup${user_cgroup}/cgroup.controllers ]]; then
    user_controllers=$(cat "/sys/fs/cgroup${user_cgroup}/cgroup.controllers")
    for controller in cpu memory pids; do
      if [[ " $user_controllers " == *" $controller "* ]]; then
        pass "$controller available to $user_service"
      else
        fail "$controller is not available to $user_service."
      fi
    done
  else
    fail "$user_service lacks a delegated, readable cgroup."
  fi
  if [[ -e /var/lib/systemd/linger/$service_user ]]; then
    pass "linger is enabled for $service_user"
  else
    fail "linger is not enabled for $service_user (loginctl enable-linger $service_user)."
  fi
else
  fail "service user does not exist: $service_user"
fi

if [[ -e $data_dir ]]; then
  data_fstype=$(findmnt -n -o FSTYPE --target "$data_dir" 2>/dev/null || printf 'unknown')
  case "$data_fstype" in
    ext4|xfs|btrfs) pass "data directory filesystem is local ($data_fstype)" ;;
    nfs|nfs4|cifs|smb3|9p|drvfs) fail "data directory is on an unsupported filesystem: $data_fstype" ;;
    *) warn "data directory filesystem is not a known local type: $data_fstype" ;;
  esac
  probe="$data_dir/.qorkbot-preflight-$$"
  if ( : >"$probe" ) 2>/dev/null; then
    if flock -n "$probe" true; then pass "data directory supports flock"; else fail "data directory does not support flock."; fi
    rm -f -- "$probe"
  else
    warn "cannot write a lock probe under $data_dir (run as root or as the service account)."
  fi
  available_kib=$(df -Pk -- "$data_dir" | awk 'NR == 2 { print $4 }')
  if [[ $available_kib =~ ^[0-9]+$ ]] && (( available_kib < 5 * 1024 * 1024 )); then
    warn "data directory has less than 5 GiB free (${available_kib} KiB); Admission will fail closed."
  fi
else
  warn "data directory does not exist yet: $data_dir"
fi

if [[ -n $workspace ]]; then
  if [[ ! -d $workspace ]]; then
    fail "workspace does not exist: $workspace"
  else
    workspace_fstype=$(findmnt -n -o FSTYPE --target "$workspace" 2>/dev/null || printf 'unknown')
    workspace_options=$(findmnt -n -o OPTIONS --target "$workspace" 2>/dev/null || true)
    workspace_device=$(findmnt -n -o SOURCE --target "$workspace" 2>/dev/null || true)
    if [[ $workspace_fstype == ext4 ]]; then
      pass "workspace filesystem is ext4"
    else
      fail "workspace filesystem must be ext4 for project quotas; found $workspace_fstype."
    fi
    case ",$workspace_options," in
      *,prjquota,*) pass "workspace is mounted with prjquota" ;;
      *) fail "workspace filesystem is not mounted with prjquota." ;;
    esac
    if [[ -n $workspace_device ]]; then
      features=$(tune2fs -l "$workspace_device" 2>/dev/null | awk -F: '$1 == "Filesystem features" { print $2 }' || true)
      if [[ " $features " == *" project "* && " $features " == *" quota "* ]]; then
        pass "ext4 project and quota features are enabled"
      else
        fail "ext4 project/quota features are missing (needs offline maintenance)."
      fi
      quota_inode=$(tune2fs -l "$workspace_device" 2>/dev/null | awk -F: '$1 == "Project quota inode" { gsub(/[[:space:]]/, "", $2); print $2 }' || true)
      if [[ $quota_inode =~ ^[1-9][0-9]*$ ]]; then
        pass "ext4 project quota inode is initialized"
      else
        fail "ext4 project quota inode is not initialized."
      fi
    fi
  fi
else
  warn "no workspace path supplied; workspace quota prerequisites were not checked."
fi

printf '\n%d failure(s), %d warning(s).\n' "$errors" "$warnings"
(( errors == 0 ))
