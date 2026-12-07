#!/usr/bin/env bash
# Run one isolated validation stage on the approved Linux host. One fresh
# directory per stage; only the caller may promote reviewed outputs.
set -Eeuo pipefail
umask 077
root=/opt/yixun/face-auth/build/p2-b2
die() { printf 'P2-B.2: %s\n' "$*" >&2; exit 1; }

(( $# >= 5 )) || die 'usage: run_with_watchdog.sh STAGE IMAGE_ID TOOLS INPUT APP [extra Python arguments]'
stage=$1 image=$2 tools=$3 input=$4 app=$5
shift 5
case "$stage" in
    convert-v1se|convert-v2) script=convert_minifasnet.py ;;
    equivalence) script=verify_equivalence.py ;;
    structure-check|production-smoke) script=verify_prod_onnx.py ;;
    *) die 'unknown stage' ;;
esac
[[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]] || die 'pass the locally verified immutable image ID'
docker image inspect "$image" >/dev/null || die 'local image is missing'
for dir in "$root/out" "$root/logs" "$tools" "$input" "$app"; do
    [[ "$dir" =~ ^/opt/yixun/face-auth/build/p2-b2/[A-Za-z0-9/_-]+$ &&
       -d "$dir" && "$(realpath -- "$dir")" == "$dir" ]] || die 'mount outside reviewed staging tree'
done
(cd "$tools" && sha256sum --check --strict --status "$root/logs/plan-a-tools.sha256") ||
    die 'frozen tools do not match pre-run inventory'
(cd "$app" && sha256sum --check --strict --status "$root/logs/plan-a-app.sha256") ||
    die 'frozen service source does not match pre-run inventory'
[[ "$(id -u)" != 0 ]] || die 'run from a non-root host account'
[[ -r /sys/fs/cgroup/cgroup.controllers ]] || die 'cgroup v2 accounting required'
mem_kib() { awk '$1 == "MemAvailable:" {print $2; found=1} END {if (!found) exit 1}' /proc/meminfo; }
disk_bytes() { df -B1 --output=avail "$root" | awk 'NR == 2 {print $1}'; }
start_mem=$(mem_kib)
start_disk=$(disk_bytes)
(( start_mem * 1024 >= 3006477108 && start_disk >= 10 * 1024**3 )) || die 'host resource startup gate'
[[ "$(awk '$1=="SwapTotal:"{print $2}' /proc/meminfo)" == 0 ]] || die 'host swap must be zero'

exec 9>"$root/run.lock"
flock -n 9 || die 'another conversion/verification stage holds the lock'
out=$(mktemp -d "$root/out/$stage.XXXXXXXX")
run=$(basename "$out")
log="$root/logs/$run"
printf 'run=%s stage=%s image=%s\n' "$run" "$stage" "$image"
printf 'elapsed_s,host_mem_available_kib,cgroup_mem_bytes,container_rss_kib,disk_available_bytes,cpu_usage_usec\n' > "$log.resources.csv"
cid=
state=FAILED
cleanup() {
    local rc=$?
    trap - EXIT
    if [[ -n "$cid" ]]; then
        if [[ "$(docker inspect -f '{{.State.Running}}' "$cid" 2>/dev/null)" == true ]]; then
            docker kill "$cid" >/dev/null || rc=1
        fi
        docker logs "$cid" > "$log.container.log" 2>&1 || rc=1
        docker inspect -f '{{json .State}}' "$cid" > "$log.state.json" || rc=1
        docker rm "$cid" >/dev/null || rc=1
    fi
    if (( rc != 0 )) || [[ "$state" != PASS ]]; then
        printf 'FAILED; DO NOT PROMOTE THIS OUTPUT\n' > "$out/FAILED"
        chmod 0700 "$out"
        printf 'p2b2 stage failed; inspect %s.*\n' "$log" >&2
        exit 1
    fi
    printf 'PASS; pending independent promotion review\n' > "$out/PASS"
    printf 'output=%s log_prefix=%s\n' "$out" "$log"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
cid=$(docker run --pull=never --detach --name "p2b2-$run" \
    --network=none --user "$(id -u):$(id -g)" --cap-drop=ALL \
    --security-opt=no-new-privileges:true --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=128m,mode=1777 \
    --cpus=2 --memory=2g --memory-swap=2g --pids-limit=128 \
    --mount "type=bind,src=$tools,dst=/tools,readonly" \
    --mount "type=bind,src=$input,dst=/input,readonly" \
    --mount "type=bind,src=$app,dst=/source,readonly" \
    --mount "type=bind,src=$out,dst=/output" \
    --env PYTHONPATH=/source --env TORCH_FORCE_WEIGHTS_ONLY_LOAD=1 --workdir /tools \
    "$image" /opt/venv/bin/python -B "/tools/$script" "$@")

elapsed=0
samples=0
SECONDS=0
while :; do
    status=$(docker inspect -f '{{.State.Running}} {{.State.Pid}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$cid")
    read -r running pid return_code oom <<< "$status"
    if [[ "$running" == false ]]; then
        (( SECONDS < 900 && samples > 0 && return_code == 0 )) && [[ "$oom" == false ]] || die 'process failed or no watchdog samples'
        state=PASS
        exit 0
    fi
    elapsed=$SECONDS
    (( elapsed < 900 )) || die 'wall time stop line'
    cg=$(awk -F: '$1=="0" && $2=="" {print $3}' "/proc/$pid/cgroup" 2>/dev/null) || cg=
    if [[ "$cg" != /* || "$cg" == / || "$cg" == *..* || ! -r "/sys/fs/cgroup$cg/memory.current" ]]; then
        [[ "$(docker inspect -f '{{.State.Running}}' "$cid")" == false ]] && continue
        die 'watchdog cannot access container cgroup'
    fi
    mem=$(mem_kib)
    disk=$(disk_bytes)
    if ! read -r current < "/sys/fs/cgroup$cg/memory.current" ||
       ! cpu=$(awk '$1=="usage_usec"{print $2;found=1} END{if(!found)exit 1}' "/sys/fs/cgroup$cg/cpu.stat") ||
       ! rss=$(awk '$1=="VmRSS:"{print $2;found=1} END{if(!found)exit 1}' "/proc/$pid/status"); then
        [[ "$(docker inspect -f '{{.State.Running}}' "$cid")" == false ]] && continue
        die 'watchdog sample failed'
    fi
    [[ "$mem $disk $current $cpu $rss" =~ ^[0-9]+\ [0-9]+\ [0-9]+\ [0-9]+\ [0-9]+$ ]] || die 'watchdog sample invalid'
    printf '%s,%s,%s,%s,%s,%s\n' "$elapsed" "$mem" "$current" "$rss" "$disk" "$cpu" >> "$log.resources.csv"
    samples=$((samples + 1))
    (( mem >= 600 * 1024 && current < 1932735284 &&
       rss * 1024 < 1825361101 && disk >= 5 * 1024**3 )) || die 'memory or disk stop line'
    sleep 1
done
