# @spec spec://common/INFRA-006-continuous-deployment#observability
# Mirror the two preflights using the report's samples. The jobs share a lock,
# so each operation has its own margin. Never consume a backup or modify the host.
BEGIN { gib = 1048576 }
function margin(job, bytes, required,    kib, left, state) {
    if (bytes !~ /^[0-9]+$/ || required <= 0) {
        print "storage_job=" job " state=UNKNOWN"
        return
    }
    kib = int(bytes / 1024)
    left = kib - required
    state = left < 0 ? "BLOCKED" : (left <= 5 * gib ? "WARN" : "OK")
    if (state != "OK") printf "<4>"
    printf "storage_job=%s state=%s required_kib=%.0f margin_kib=%.0f\n", job, state, required, left
}
{ print }
/^database_bytes=[1-9][0-9]*[|]/ {
    split($0, fields, /[=|]/)
    db = fields[2]
    reserve = int(volume / 10240)
    if (reserve < 5 * gib) reserve = 5 * gib
    # Backup uses >= its limit, application rehearsal uses strictly >.
    margin("backup", backup, volume > 0 ? reserve + 3 * int((db + 1023) / 1024) + gib : 0)
    margin("rehearsal", root, 21 * gib + int(db / 512) + 1)
}
