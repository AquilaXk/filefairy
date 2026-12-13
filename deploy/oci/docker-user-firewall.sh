#!/usr/bin/env bash
# Configures host DOCKER-USER iptables rules for the shared OCI host (docs/deploy-oci.md).
#
# Rules enforced (in strict top-to-bottom order before any trailing RETURN):
#   1. Drop all container traffic to OCI instance metadata service (169.254.169.254/32, and IPv6
#      fd00:c1::a9fe:a9fe/128 when ip6tables DOCKER-USER is present).
#   2. Allow return traffic (ESTABLISHED,RELATED) to and from EasyConvert's egress subnet.
#   3. Block new forwarded connections between EasyConvert's egress subnet and sibling private
#      RFC1918 / link-local / CGNAT CIDRs in both directions while permitting public internet egress.
#   4. INPUT (host services): drop new connections that containers open to the host itself through a
#      Docker bridge (SSH and every other host port; checked 2026-12-03: the containers reached the host's
#      SSH through both bridge gateways), keeping replies to connections the host opened. No container
#      needs a host TCP service: the image gate is an AF_UNIX socket and metrics bind to `backend`.
#
# Usage (run as root on the OCI host):
#   sudo bash deploy/oci/docker-user-firewall.sh --check
#   sudo bash deploy/oci/docker-user-firewall.sh --apply
#
# The egress subnet is fixed at 172.30.240.0/24 to match the literal in docker-compose.prod.yml.
# Environment overrides:
#   SIBLING_BRIDGES_CIDRS      space-separated private CIDRs isolated from EasyConvert egress
#                              (default "172.16.0.0/12 10.0.0.0/8 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10")
#   CONTAINER_BRIDGE_IFACE     iptables interface pattern of the Docker bridges (default br-+, Compose networks)
set -euo pipefail

MODE="${1:---check}"
EGRESS_SUBNET="172.30.240.0/24"
SIBLING_CIDRS="${SIBLING_BRIDGES_CIDRS:-172.16.0.0/12 10.0.0.0/8 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10}"
IMDS_CIDR="169.254.169.254/32"
IMDS6_CIDR="fd00:c1::a9fe:a9fe/128"
IPT_WAIT="${IPTABLES_WAIT_SECONDS:-5}"
BRIDGE_IFACE="${CONTAINER_BRIDGE_IFACE:-br-+}"

usage() {
  printf 'usage: %s [--check | --apply]\n' "$0" >&2
  exit 2
}

case "$MODE" in
  --check|--apply) ;;
  *) usage ;;
esac

command -v iptables >/dev/null 2>&1 || { echo "docker-user-firewall: iptables not found" >&2; exit 1; }
iptables -w "$IPT_WAIT" -S DOCKER-USER >/dev/null 2>&1 \
  || { echo "docker-user-firewall: DOCKER-USER chain does not exist (start Docker first)" >&2; exit 1; }

# Emits "<comment-tag>|<iptables rule args>" in the exact top-to-bottom enforcement order.
desired_v4_specs() {
  printf '%s|%s\n' "easyconvert-block-imds" "-d ${IMDS_CIDR} -m comment --comment easyconvert-block-imds -j DROP"
  printf '%s|%s\n' "easyconvert-egress-return-out" "-s ${EGRESS_SUBNET} -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment easyconvert-egress-return-out -j RETURN"
  printf '%s|%s\n' "easyconvert-egress-return-in" "-d ${EGRESS_SUBNET} -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment easyconvert-egress-return-in -j RETURN"
  local idx=0 cidr
  for cidr in $SIBLING_CIDRS; do
    idx=$((idx + 1))
    printf '%s|%s\n' "easyconvert-block-sibling-out-${idx}" "-s ${EGRESS_SUBNET} -d ${cidr} -m comment --comment easyconvert-block-sibling-out-${idx} -j DROP"
    printf '%s|%s\n' "easyconvert-block-sibling-in-${idx}" "-s ${cidr} -d ${EGRESS_SUBNET} -m comment --comment easyconvert-block-sibling-in-${idx} -j DROP"
  done
}

# Lists 1-based rule lines of a chain (excluding the chain declaration).
chain_rules() {
  local tool="$1" chain="$2"
  "$tool" -w "$IPT_WAIT" -S "$chain" | grep "^-A ${chain} " || true
}

# Checks that every desired spec matches `-C`, occupies positions 1..N in exact order, and no stale easyconvert-* rules remain.
check_chain() {
  local tool="$1" chain="$2" specs_fn="$3" quiet="${4:-0}"
  local -a tags=() rules=() actual=()
  local line tag rule
  while IFS='|' read -r tag rule; do
    [ -n "$tag" ] || continue
    tags+=("$tag")
    rules+=("$rule")
  done < <("$specs_fn")

  while IFS= read -r line; do
    [ -n "$line" ] && actual+=("$line")
  done < <(chain_rules "$tool" "$chain")

  local issues=0 i total="${#tags[@]}"
  for ((i = 0; i < total; i++)); do
    tag="${tags[$i]}"
    rule="${rules[$i]}"
    # shellcheck disable=SC2086
    if ! "$tool" -w "$IPT_WAIT" -C "$chain" $rule 2>/dev/null; then
      [ "$quiet" -eq 1 ] || echo "missing: $tool ${chain} $rule" >&2
      issues=$((issues + 1))
      continue
    fi
    if [ "$i" -ge "${#actual[@]}" ] || [[ "${actual[$i]}" != *"--comment ${tag}"* && "${actual[$i]}" != *"--comment \"${tag}\""* ]]; then
      [ "$quiet" -eq 1 ] || echo "misordered: $tool ${chain} expected [$((i + 1))] ${tag}" >&2
      issues=$((issues + 1))
      continue
    fi
    [ "$quiet" -eq 1 ] || echo "ok: $tool ${chain} [$((i + 1))] $rule"
  done

  # Fail closed if stale easyconvert-* rules linger below the desired prefix.
  local j
  for ((j = total; j < ${#actual[@]}; j++)); do
    if [[ "${actual[$j]}" == *"--comment easyconvert-"* || "${actual[$j]}" == *"--comment \"easyconvert-"* ]]; then
      [ "$quiet" -eq 1 ] || echo "stale: $tool ${chain} [$((j + 1))] ${actual[$j]}" >&2
      issues=$((issues + 1))
    fi
  done

  return "$issues"
}

# Applies desired rules without leaving an unprotected window: inserts 1..N first, then deletes old easyconvert-* rules at > N.
apply_chain() {
  local tool="$1" chain="$2" specs_fn="$3"
  if check_chain "$tool" "$chain" "$specs_fn" 1; then
    check_chain "$tool" "$chain" "$specs_fn" 0
    return 0
  fi

  local -a rules=()
  local tag rule pos=1
  while IFS='|' read -r tag rule; do
    [ -n "$tag" ] || continue
    rules+=("$rule")
    # shellcheck disable=SC2086
    "$tool" -w "$IPT_WAIT" -I "$chain" "$pos" $rule
    echo "applied: $tool ${chain} [$pos] $rule"
    pos=$((pos + 1))
  done < <("$specs_fn")

  local total="${#rules[@]}"
  local -a actual=()
  local line
  while IFS= read -r line; do
    [ -n "$line" ] && actual+=("$line")
  done < <(chain_rules "$tool" "$chain")

  local j
  for ((j = ${#actual[@]} - 1; j >= total; j--)); do
    if [[ "${actual[$j]}" == *"--comment easyconvert-"* || "${actual[$j]}" == *"--comment \"easyconvert-"* ]]; then
      "$tool" -w "$IPT_WAIT" -D "$chain" "$((j + 1))"
      echo "pruned: $tool ${chain} [$((j + 1))] ${actual[$j]}"
    fi
  done
}

desired_v6_specs() {
  printf '%s|%s\n' "easyconvert-block-imds6" "-d ${IMDS6_CIDR} -m comment --comment easyconvert-block-imds6 -j DROP"
}

# INPUT rules ahead of the host's own: replies on a bridge pass, any other packet a container sends to the host is dropped.
desired_input_specs() {
  printf '%s|%s\n' "easyconvert-host-input-return" "-i ${BRIDGE_IFACE} -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment easyconvert-host-input-return -j ACCEPT"
  printf '%s|%s\n' "easyconvert-host-input-drop" "-i ${BRIDGE_IFACE} -m comment --comment easyconvert-host-input-drop -j DROP"
}

status=0
has_v6_docker_user() { command -v ip6tables >/dev/null 2>&1 && ip6tables -w "$IPT_WAIT" -S DOCKER-USER >/dev/null 2>&1; }
# The host's IPv6 INPUT is guarded whenever ip6tables can read it, whether or not Docker manages IPv6 forwarding.
has_v6_input() { command -v ip6tables >/dev/null 2>&1 && ip6tables -w "$IPT_WAIT" -S INPUT >/dev/null 2>&1; }
if [ "$MODE" = "--apply" ]; then
  apply_chain iptables DOCKER-USER desired_v4_specs
  apply_chain iptables INPUT desired_input_specs
  if has_v6_docker_user; then apply_chain ip6tables DOCKER-USER desired_v6_specs; fi
  if has_v6_input; then apply_chain ip6tables INPUT desired_input_specs; fi
else
  check_chain iptables DOCKER-USER desired_v4_specs 0 || status=1
  check_chain iptables INPUT desired_input_specs 0 || status=1
  if has_v6_docker_user; then check_chain ip6tables DOCKER-USER desired_v6_specs 0 || status=1; fi
  if has_v6_input; then check_chain ip6tables INPUT desired_input_specs 0 || status=1; fi
  if [ "$status" -ne 0 ]; then
    echo "docker-user-firewall: required DOCKER-USER or INPUT rules are missing, stale, or out of order; run with --apply as root and persist via netfilter-persistent save" >&2
    exit 1
  fi
fi
