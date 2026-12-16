#!/bin/bash
# cfs-delegate-setup.sh: move pv-pool agents onto one shared CephFS volume and mount it on the S3 endpoints,
# so the endpoints can read blocks straight from CephFS (RHSTOR-9608 prototype image). PERF TESTING ONLY.
# See docs/design/rhstor-9608-read-path-prototypes.md.
#
# usage:  cfs_delegate_setup.sh <pv-pool-backingstore> [<pv-pool-backingstore> ...]
# env:    NS        namespace                     (default openshift-storage)
#         PVC       shared RWX CephFS PVC name    (default nb-blocks-cephfs)
#         PVC_SIZE  size, only to create the PVC  (e.g. 3Ti; required if the PVC does not exist)
#         SC        CephFS storage class          (default ocs-storagecluster-cephfs)
#         NSSTORE   NSFS namespacestore name      (default nb-blocks) -> endpoints mount the PVC at /nsfs/$NSSTORE
#         WAIT_MIN  minutes to wait for the agents (default 60; the first start copies the agent's data)
#
# What it does:
#   1. Creates the RWX CephFS PVC.
#   2. Creates an NSFS NamespaceStore on that PVC. noobaa-operator then mounts the PVC on every endpoint pod
#      at /nsfs/$NSSTORE and keeps it there (HPA scale-out included). No bucket uses this namespacestore.
#   3. Scales noobaa-operator to 0 while it recreates the agent pods, and back to its old count afterwards
#      (also on error).
#   4. Recreates the agent pods of the given backing stores (first one pod as a pilot, then the rest) with:
#        - /noobaa_storage = subdirectory <pod-name> of the shared PVC (was: the pod's own RBD PVC),
#        - an init container that copies the pod's RBD volume into that subdirectory (agent identity and
#          blocks, with xattrs; on later runs only files that are new or newer on RBD), then opens the node
#          directory to other uids (chmod 0755),
#        - CONFIG_JS_BLOCK_STORE_FS_DELEGATE_IDENTITY=true (the agent writes noobaa_node_identity.json).
#      The RBD PVC stays attached as volume 1, as noobaa-operator expects, but the agent no longer uses it.
#      Each new pod spec is checked with a server-side dry run before any pod is deleted.
#   5. Checks each agent (CephFS mount, identity file), restores the operator, checks that the backing stores
#      are Ready and that an endpoint pod sees every agent's identity file under /nsfs/$NSSTORE.
#
# Re-running is safe: pods that are already converted are skipped.
# The backing stores must be idle (no S3 I/O) while this runs.
set -euo pipefail

NS=${NS:-openshift-storage}
PVC=${PVC:-nb-blocks-cephfs}
PVC_SIZE=${PVC_SIZE:-}
SC=${SC:-ocs-storagecluster-cephfs}
NSSTORE=${NSSTORE:-nb-blocks}
WAIT_MIN=${WAIT_MIN:-60}
WORK=${WORK:-./cfs-setup-$(date +%Y%m%d-%H%M%S)}
INIT_NAME=nb-cfs-migrate
MNT=/nsfs/$NSSTORE

[ $# -ge 1 ] || { sed -n '2,12p' "$0"; exit 1; }
command -v oc >/dev/null && command -v jq >/dev/null || { echo "needs oc and jq"; exit 1; }
mkdir -p "$WORK"
log() { echo "$(date +%H:%M:%S) $*" | tee -a "$WORK/setup.log"; }
die() { log "ERROR: $*"; exit 1; }
log "work dir: $WORK (pod specs before/after are saved here)"

# ---- 0. checks ----------------------------------------------------------------------------------------
EP_IMG=$(oc get deploy noobaa-endpoint -n "$NS" -o jsonpath='{.spec.template.spec.containers[?(@.name=="endpoint")].image}')
[ -n "$EP_IMG" ] || die "no noobaa-endpoint deployment in $NS"
PODS=()
for BS in "$@"; do
  T=$(oc get backingstore "$BS" -n "$NS" -o jsonpath='{.spec.type}') || die "backingstore $BS not found"
  [ "$T" = pv-pool ] || die "backingstore $BS is type '$T', not pv-pool"
  N=$(oc get backingstore "$BS" -n "$NS" -o jsonpath='{.spec.pvPool.numVolumes}')
  BP=()
  while read -r p; do [ -n "$p" ] && BP+=("$p"); done < <(oc get pod -n "$NS" -l "pool=$BS" -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}')
  [ "${#BP[@]}" = "$N" ] || die "backingstore $BS has ${#BP[@]} agent pods, expected $N. Wait until it is Ready."
  for p in "${BP[@]}"; do
    IMG=$(oc get pod "$p" -n "$NS" -o jsonpath='{.spec.containers[0].image}')
    [ "$IMG" = "$EP_IMG" ] || die "agent $p runs $IMG, the endpoints run $EP_IMG. Install the image first and wait for the agents to restart."
  done
  PODS+=("${BP[@]}")
  log "backingstore $BS: $N agents"
done

# ---- 1. shared RWX PVC -----------------------------------------------------------------------------------
if ! oc get pvc "$PVC" -n "$NS" >/dev/null 2>&1; then
  [ -n "$PVC_SIZE" ] || die "PVC $PVC does not exist: set PVC_SIZE (e.g. PVC_SIZE=3Ti) to create it"
  log "creating PVC $PVC ($PVC_SIZE, $SC, ReadWriteMany)"
  oc apply -f - <<EOF >/dev/null
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: $PVC, namespace: $NS}
spec:
  accessModes: [ReadWriteMany]
  storageClassName: $SC
  resources: {requests: {storage: $PVC_SIZE}}
EOF
fi
oc get pvc "$PVC" -n "$NS" -o jsonpath='{.spec.accessModes}' | grep -q ReadWriteMany || die "PVC $PVC is not ReadWriteMany"
BIND=$(oc get sc "$(oc get pvc "$PVC" -n "$NS" -o jsonpath='{.spec.storageClassName}')" -o jsonpath='{.volumeBindingMode}' 2>/dev/null || true)
if [ "$BIND" = WaitForFirstConsumer ]; then
  log "PVC $PVC: storage class binds on first use; not waiting for Bound"
else
  for i in $(seq 1 60); do [ "$(oc get pvc "$PVC" -n "$NS" -o jsonpath='{.status.phase}')" = Bound ] && break; sleep 5; done
  [ "$(oc get pvc "$PVC" -n "$NS" -o jsonpath='{.status.phase}')" = Bound ] || die "PVC $PVC is not Bound"
  log "PVC $PVC Bound ($(oc get pvc "$PVC" -n "$NS" -o jsonpath='{.status.capacity.storage}'))"
fi

# ---- 2. NSFS namespacestore = the endpoint mount ----------------------------------------------------------
if ! oc get namespacestore "$NSSTORE" -n "$NS" >/dev/null 2>&1; then
  log "creating NSFS namespacestore $NSSTORE on $PVC (endpoints mount it at $MNT)"
  oc apply -f - <<EOF >/dev/null
apiVersion: noobaa.io/v1alpha1
kind: NamespaceStore
metadata: {name: $NSSTORE, namespace: $NS}
spec:
  type: nsfs
  nsfs: {pvcName: $PVC, fsBackend: CEPH_FS}
EOF
fi
# The operator mounts a PVC only once per endpoint pod: if another NSFS namespacestore already uses this PVC,
# the mount is at that namespacestore's path, not at $MNT. Check the exact path.
ep_mounted() {
  oc get deploy noobaa-endpoint -n "$NS" -o json | jq -e --arg pvc "$PVC" --arg mnt "$MNT" '
    .spec.template.spec as $s
    | ([$s.volumes[]? | select(.persistentVolumeClaim.claimName == $pvc) | .name]) as $v
    | [$s.containers[] | select(.name == "endpoint") | .volumeMounts[]?
       | select(.mountPath == $mnt and (.name as $n | $v | index($n)) and ((.subPath // "") == ""))] | length > 0' >/dev/null
}
log "waiting for the endpoint deployment to mount $PVC at $MNT"
for i in $(seq 1 60); do ep_mounted && break; sleep 10; done
ep_mounted || die "the endpoint deployment has no mount of $PVC at $MNT. Check: oc get namespacestore -n $NS (another NSFS namespacestore on the same PVC?)"
oc rollout status deploy/noobaa-endpoint -n "$NS" --timeout=900s >/dev/null || die "endpoint rollout did not finish"
log "endpoints mount $PVC at $MNT"

# ---- 3. hold noobaa-operator while the agent pods are recreated ------------------------------------------
OP_REPL=$(oc get deploy noobaa-operator -n "$NS" -o jsonpath='{.spec.replicas}')
[ -n "$OP_REPL" ] || die "cannot read noobaa-operator replicas"
OP_RESTORED=0
restore_operator() {
  [ "$OP_RESTORED" = 1 ] && return 0
  if [ "$OP_REPL" != 0 ]; then
    if ! oc scale deploy noobaa-operator -n "$NS" --replicas="$OP_REPL" >/dev/null; then
      log "ERROR: could not scale noobaa-operator back. Run: oc scale deploy noobaa-operator -n $NS --replicas=$OP_REPL"
      return 1
    fi
    log "noobaa-operator scaled back to $OP_REPL"
  fi
  OP_RESTORED=1
}
trap restore_operator EXIT
oc scale deploy noobaa-operator -n "$NS" --replicas=0 >/dev/null
STOPPED=0
for i in $(seq 1 60); do
  if OUT=$(oc get pod -n "$NS" -l noobaa-operator=deployment -o name) && [ -z "$OUT" ]; then STOPPED=1; break; fi
  sleep 5
done
[ "$STOPPED" = 1 ] || die "noobaa-operator pod did not go away; not touching the agents"
log "noobaa-operator scaled to 0 (was $OP_REPL)"

# ---- 4. recreate the agent pods --------------------------------------------------------------------------
# Runs in the init container as the agent uid. /old = the pod's RBD volume (read-only), /shared = PVC root.
# cp -u copies only what is missing or newer on RBD, so a re-run after the operator put the pod back on RBD
# also brings over blocks written to RBD meanwhile (blocks are immutable files named by block id).
read -r -d '' MIGRATE <<'SH' || true
set -eu
D=/shared/$POD
mkdir -p "$D"
chmod 2775 "$D"
for f in /old/* /old/.[!.]*; do
  [ -e "$f" ] || continue
  [ "$(basename "$f")" = lost+found ] && continue
  echo "copy $f"
  cp -a -u --preserve=xattr "$f" "$D/"
done
date > "$D/.nb-cfs-migrated"
for d in "$D"/*noobaa_storage*; do
  [ -d "$d" ] && chmod 0755 "$d"
done
ls -la "$D"
du -sh "$D"
SH

make_spec() {  # $1 = pod name, writes $WORK/<pod>.after.json from $WORK/<pod>.before.json
  local p=$1
  jq --arg pvc "$PVC" --arg pod "$p" --arg init "$INIT_NAME" --arg script "$MIGRATE" '
    {apiVersion: "v1", kind: "Pod",
     metadata: {name: .metadata.name, namespace: .metadata.namespace, labels: .metadata.labels,
                annotations: ((.metadata.annotations // {}) | with_entries(select(.key == "openshift.io/required-scc"))),
                ownerReferences: .metadata.ownerReferences},
     spec: (.spec | del(.nodeName, .ephemeralContainers))}
    | .spec.volumes += [{name: "nb-cfs", persistentVolumeClaim: {claimName: $pvc}}]
    | .spec.containers[0].volumeMounts |= map(if .mountPath == "/noobaa_storage"
                                               then {name: "nb-cfs", mountPath: "/noobaa_storage", subPath: $pod}
                                               else . end)
    | .spec.containers[0].env = (((.spec.containers[0].env // [])
                                   | map(select(.name != "CONFIG_JS_BLOCK_STORE_FS_DELEGATE_IDENTITY")))
                                 + [{name: "CONFIG_JS_BLOCK_STORE_FS_DELEGATE_IDENTITY", value: "true"}])
    | .spec.initContainers = [{
        name: $init, image: .spec.containers[0].image, imagePullPolicy: "IfNotPresent",
        securityContext: .spec.containers[0].securityContext,
        resources: {requests: {cpu: "100m", memory: "256Mi"}, limits: {cpu: "2", memory: "1Gi"}},
        env: [{name: "POD", value: $pod}],
        command: ["/bin/sh", "-c", $script],
        volumeMounts: [{name: "noobaastorage", mountPath: "/old", readOnly: true},
                       {name: "nb-cfs", mountPath: "/shared"}]}]
  ' "$WORK/$p.before.json" > "$WORK/$p.after.json"
}

TODO=()
for p in "${PODS[@]}"; do
  J="$WORK/$p.before.json"
  oc get pod "$p" -n "$NS" -o json > "$J"
  if jq -e --arg n "$INIT_NAME" '.spec.initContainers[]? | select(.name == $n)' "$J" >/dev/null; then
    log "$p: already converted, skipped"
    continue
  fi
  jq -e '.spec.volumes[1].name == "noobaastorage" and (.spec.volumes[1].persistentVolumeClaim.claimName | length > 0)' "$J" >/dev/null ||
    die "$p: volume 1 is not the noobaastorage PVC. Unexpected agent pod layout, stopping."
  make_spec "$p"
  # admission check (SCC, quota, schema) under a temporary name, before anything is deleted
  jq '.metadata.name += "-dryrun" | del(.metadata.ownerReferences)' "$WORK/$p.after.json" |
    oc create --dry-run=server -f - >/dev/null 2>"$WORK/$p.dryrun.err" ||
    die "$p: the new pod spec is rejected by the API server: $(tr '\n' ' ' < "$WORK/$p.dryrun.err")"
  TODO+=("$p")
done
[ "${#TODO[@]}" = 0 ] || log "dry run OK for ${#TODO[@]} pod specs"

wait_ready() {  # $1 = pod
  local p=$1 deadline=$(( $(date +%s) + WAIT_MIN * 60 )) rd ec
  while :; do
    rd=$(oc get pod "$p" -n "$NS" -o jsonpath='{.status.containerStatuses[0].ready}' 2>/dev/null || true)
    [ "$rd" = true ] && return 0
    # init container failed now, or is waiting to retry after a failure
    ec=$(oc get pod "$p" -n "$NS" -o json 2>/dev/null | jq -r '.status.initContainerStatuses[0] // {} |
          if (.state.terminated.exitCode // 0) != 0 then .state.terminated.exitCode
          elif .state.waiting and ((.lastState.terminated.exitCode // 0) != 0) then .lastState.terminated.exitCode
          else "" end' || true)
    [ -z "$ec" ] || die "$p: init container failed (exit $ec): $(oc logs "$p" -n "$NS" -c "$INIT_NAME" --previous 2>/dev/null | tail -5 | tr '\n' ' ') $(oc logs "$p" -n "$NS" -c "$INIT_NAME" 2>&1 | tail -5 | tr '\n' ' ')"
    [ "$(date +%s)" -lt "$deadline" ] || die "$p not ready after $WAIT_MIN min (oc describe pod $p -n $NS)"
    sleep 10
  done
}

verify_agent() {  # $1 = pod; 0 if on CephFS with an identity file
  local p=$1 fs id i
  fs=$(oc exec "$p" -n "$NS" -c noobaa-agent -- sh -c 'df -T /noobaa_storage | tail -1 | awk "{print \$2}"' 2>/dev/null | tr -d '\r' || true)
  id=""
  for i in $(seq 1 36); do
    id=$(oc exec "$p" -n "$NS" -c noobaa-agent -- sh -c 'cat /noobaa_storage/*/noobaa_node_identity.json 2>/dev/null || true' 2>/dev/null | tr -d '\r\n' || true)
    [ -n "$id" ] && break
    sleep 5
  done
  if [ "$fs" = ceph ] && [ -n "$id" ]; then log "$p: OK fs=$fs identity=$id"; return 0; fi
  log "$p: NOT OK fs=${fs:-?} identity=${id:-missing}"; return 1
}

convert() {  # pods...
  oc delete pod -n "$NS" "$@" --wait=true --timeout=600s >/dev/null
  local p
  for p in "$@"; do
    oc create -f "$WORK/$p.after.json" >/dev/null || die "create $p failed (spec: $WORK/$p.after.json)"
    log "$p: recreated on the shared PVC (subPath $p)"
  done
}

if [ "${#TODO[@]}" -gt 0 ]; then
  PILOT=${TODO[0]}
  log "pilot: converting $PILOT first"
  convert "$PILOT"
  wait_ready "$PILOT"
  verify_agent "$PILOT" || die "pilot $PILOT failed; the other agents were not touched"
  if [ "${#TODO[@]}" -gt 1 ]; then
    REST=("${TODO[@]:1}")
    log "converting the other ${#REST[@]} agents"
    convert "${REST[@]}"
  fi
fi

# ---- 5. verify ----------------------------------------------------------------------------------------------
log "waiting up to $WAIT_MIN min per agent (the init container copies each agent's RBD data)"
for p in "${PODS[@]}"; do wait_ready "$p"; done
FAIL=0
for p in "${PODS[@]}"; do verify_agent "$p" || FAIL=1; done
[ "$FAIL" = 0 ] || die "some agents are not on CephFS or have no identity file (see above)"

restore_operator || die "noobaa-operator is still scaled to 0"
for i in $(seq 1 24); do
  [ "$(oc get deploy noobaa-operator -n "$NS" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)" = "$OP_REPL" ] && break
  sleep 5
done
log "waiting for the backing stores to be Ready (all agents connected)"
for BS in "$@"; do
  for i in $(seq 1 60); do [ "$(oc get backingstore "$BS" -n "$NS" -o jsonpath='{.status.phase}' || true)" = Ready ] && break; sleep 10; done
  PH=$(oc get backingstore "$BS" -n "$NS" -o jsonpath='{.status.phase}' || true)
  [ "$PH" = Ready ] || die "backingstore $BS is $PH, not Ready (oc describe backingstore $BS -n $NS)"
  log "backingstore $BS Ready"
done

EP=$(oc get pod -n "$NS" -l noobaa-s3=noobaa --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}')
NID=$(oc exec "$EP" -n "$NS" -c endpoint -- sh -c "ls $MNT/*/*/noobaa_node_identity.json 2>/dev/null | wc -l" 2>/dev/null | tr -d ' \r' || true)
FST=$(oc exec "$EP" -n "$NS" -c endpoint -- sh -c "df -T $MNT | tail -1 | awk '{print \$2}'" 2>/dev/null | tr -d '\r' || true)
log "endpoint $EP: $MNT fs=${FST:-?}, identity files visible=${NID:-0} (agents converted: ${#PODS[@]})"
[ "$FST" = ceph ] && [ "${NID:-0}" -ge "${#PODS[@]}" ] || die "the endpoint does not see every agent's identity file under $MNT"
log "SETUP_OK: ${#PODS[@]} agents on $PVC; endpoint delegate root = $MNT"
log "next: set the endpoint env vars (docs/design/rhstor-9608-read-path-prototypes.md)"
