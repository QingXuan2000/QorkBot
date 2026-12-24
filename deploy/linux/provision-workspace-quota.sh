#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'qorkbot-workspace-quota: %s\n' "$*" >&2
  exit 1
}

if (( $# != 5 && $# != 7 )); then
  fail "usage: provision-workspace-quota.sh BOT_ID WORKSPACE PROJECT_ID HARD_BYTES HARD_INODES [--rebind-from OLD_BOT_ID]"
fi
if (( EUID != 0 )); then
  fail "must run as root"
fi

bot_id=$1
workspace_input=$2
project_id=$3
hard_bytes=$4
hard_inodes=$5
old_bot_id=
if (( $# == 7 )); then
  [[ $6 == --rebind-from && $7 =~ ^[a-z0-9][a-z0-9._-]{0,63}$ && $7 != "$bot_id" ]] || fail "invalid rebind source"
  old_bot_id=$7
fi

[[ $bot_id =~ ^[a-z0-9][a-z0-9._-]{0,63}$ ]] || fail "bot id is invalid"
[[ $workspace_input == /* && ! -L $workspace_input ]] || fail "workspace must be an absolute, non-symlink directory path"
[[ $project_id =~ ^[1-9][0-9]{0,9}$ ]] || fail "project id must be an integer from 1 through 4294967295"
(( 10#$project_id <= 4294967295 )) || fail "project id is out of range"
[[ $hard_bytes =~ ^[1-9][0-9]{0,15}$ ]] || fail "hard byte limit must be a positive integer"
[[ $hard_inodes =~ ^[1-9][0-9]{0,11}$ ]] || fail "hard inode limit must be a positive integer"
(( 10#$hard_bytes >= 4096 && 10#$hard_bytes <= 9007199254740991 )) || fail "hard byte limit is out of range"
(( 10#$hard_inodes <= 1000000000000 )) || fail "hard inode limit is out of range"

workspace=$(realpath -e -- "$workspace_input") || fail "workspace does not exist"
workspace_digest=$(printf '%s' "$workspace" | sha256sum | awk '{ print $1 }')
[[ $workspace == "$workspace_input" && $workspace != / && -d $workspace ]] || fail "workspace must be canonical and must not be filesystem root"
[[ $workspace != *$'\n'* && $workspace != *$'\t'* ]] || fail "workspace path may not contain tabs or newlines"
if [[ -z $old_bot_id ]]; then
  [[ -z $(find "$workspace" -mindepth 1 -maxdepth 1 -print -quit) ]] || fail "workspace must be empty before quota provisioning"
fi

for command_name in findmnt tune2fs chattr lsattr setquota repquota stat find flock awk grep realpath mktemp sha256sum head; do
  command -v "$command_name" >/dev/null 2>&1 || fail "required command is missing: $command_name"
done

filesystem=$(findmnt -n -o FSTYPE --target "$workspace") || fail "cannot identify workspace filesystem"
source_device=$(findmnt -n -o SOURCE --target "$workspace") || fail "cannot identify workspace filesystem device"
mount_options=$(findmnt -n -o OPTIONS --target "$workspace") || fail "cannot inspect workspace mount options"
[[ $filesystem == ext4 ]] || fail "only ext4 project quotas are supported by this provisioner"
case ",$mount_options," in
  *,prjquota,*) ;;
  *) fail "workspace filesystem must be mounted with prjquota" ;;
esac

features=$(tune2fs -l "$source_device" 2>/dev/null | awk -F: '$1 == "Filesystem features" { print $2 }') || fail "cannot inspect ext4 features"
[[ " $features " == *" project "* && " $features " == *" quota "* ]] || fail "ext4 must have project and quota features enabled"
project_quota_inode=$(tune2fs -l "$source_device" 2>/dev/null | awk -F: '$1 == "Project quota inode" { gsub(/[[:space:]]/, "", $2); print $2 }')
[[ $project_quota_inode =~ ^[1-9][0-9]*$ ]] || fail "ext4 project quota inode is not initialized"

registry_dir=${QORKBOT_QUOTA_REGISTRY_DIR:-/etc/qorkbot}
registry=$registry_dir/project-quotas.tsv
lock=$registry_dir/.provision.lock
[[ $registry_dir == /* && $registry_dir != / && ! -L $registry_dir ]] || fail "quota registry directory must be an absolute non-symlink path"
mkdir -p "$registry_dir"
[[ ! -L $registry && ! -L $lock ]] || fail "quota registry or lock path may not be a symlink"
exec 9>"$lock"
chmod 0600 "$lock"
flock -x 9
if [[ -f $registry ]]; then
  [[ $(head -n 1 "$registry") == $'bot_id\tproject_id\tworkspace_sha256\thard_bytes\thard_inodes' ]] || fail "quota registry schema is invalid"
  if [[ -n $old_bot_id ]]; then
    awk -F '\t' -v old="$old_bot_id" -v bot="$bot_id" -v id="$project_id" -v digest="$workspace_digest" -v bytes="$hard_bytes" -v inodes="$hard_inodes" '
      NR == 1 { next }
      $1 == old && $2 == id && $3 == digest && $4 == bytes && $5 == inodes { matches++; next }
      $1 == bot || $1 == old || $2 == id || $3 == digest { conflict=1 }
      END { exit !(matches == 1 && !conflict) }' "$registry" || fail "rebind requires one matching existing quota registration"
  elif awk -F '\t' -v bot="$bot_id" -v id="$project_id" -v digest="$workspace_digest" '$1 == bot || $2 == id || $3 == digest { found=1 } END { exit !found }' "$registry"; then
    fail "bot id, project id or workspace is already registered"
  fi
elif [[ -n $old_bot_id ]]; then
  fail "rebind requires an existing quota registry"
fi
if [[ -z $old_bot_id ]]; then
  quota_report=$(repquota -P -n -v "$source_device") || fail "cannot inspect existing project quota ids"
  if awk -v id="$project_id" '$1 == id { found=1 } END { exit !found }' <<<"$quota_report"; then
    fail "project id already has quota state on this filesystem"
  fi
  hard_kib=$(( (10#$hard_bytes + 1023) / 1024 ))
  setquota -P "$project_id" 0 "$hard_kib" 0 "$hard_inodes" "$source_device"
  chattr -p "$project_id" +P "$workspace"
else
  hard_kib=$(( (10#$hard_bytes + 1023) / 1024 ))
fi

attributes=$(lsattr -pd -- "$workspace") || fail "cannot verify workspace project id"
read -r observed_project_id observed_flags _ <<<"$attributes"
[[ $observed_project_id == "$project_id" && $observed_flags == *P* ]] || fail "workspace project id or inheritance flag did not persist"

read -r block_size total_blocks total_inodes < <(stat -f -c '%S %b %c' -- "$workspace")
[[ $block_size =~ ^[1-9][0-9]*$ && $total_blocks =~ ^[0-9]+$ && $total_inodes =~ ^[0-9]+$ ]] || fail "cannot verify project-scoped filesystem capacity"
expected_bytes=$(( ((hard_kib * 1024 + block_size - 1) / block_size) * block_size ))
actual_bytes=$(( total_blocks * block_size ))
(( actual_bytes == expected_bytes && total_inodes == hard_inodes )) || fail "filesystem did not expose the configured project limits through statfs"

registry_tmp=$(mktemp "$registry.XXXXXX")
trap 'rm -f -- "$registry_tmp"' EXIT
if [[ -n $old_bot_id ]]; then
  awk -F '\t' -v OFS='\t' -v old="$old_bot_id" -v bot="$bot_id" 'NR > 1 && $1 == old { $1=bot } { print }' "$registry" >"$registry_tmp"
elif [[ -f $registry ]]; then
  cat "$registry" >"$registry_tmp"
else
  printf 'bot_id\tproject_id\tworkspace_sha256\thard_bytes\thard_inodes\n' >"$registry_tmp"
fi
if [[ -z $old_bot_id ]]; then
  printf '%s\t%s\t%s\t%s\t%s\n' "$bot_id" "$project_id" "$workspace_digest" "$hard_bytes" "$hard_inodes" >>"$registry_tmp"
fi
chmod 0644 "$registry_tmp"
mv -f -- "$registry_tmp" "$registry"
trap - EXIT

printf 'botId=%s\nworkspace=%s\nprojectId=%s\nhardLimitBytes=%s\nhardLimitInodes=%s\nfilesystem=%s\n' \
  "$bot_id" "$workspace" "$project_id" "$hard_bytes" "$hard_inodes" "$filesystem"
