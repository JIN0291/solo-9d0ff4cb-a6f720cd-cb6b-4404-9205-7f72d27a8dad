"""遗留队列补报核对：下载进程故障后的值班流程。

场景
----
下载进程故障后，遗留队列里保存着一批“现有上报请求”（一个 JSON 数组，
最多 100 条，每条带 ``event_id``）。值班员在演练页粘贴后，本模块按
``event_id`` 同时核对 A/B 两份分片台账，逐条给出结论：

* 队列内同号，且 ``artifact`` 与 ``bytes`` 都相同 → **保留第一条**，
  后续同值副本折叠（不产生多条补报）；
* 队列内同号但 ``artifact`` 或 ``bytes`` 不同 → ``conflict``
  （队列内同号异值）；
* 与任一分片台账同号但载荷不同 → ``conflict``（与台账同号异值）；
* 同号同值且台账已存在 → ``arrived``（已到账）；
* 其余 → ``pending``（未到账，且无冲突，可进入补报清单）。

门禁与只读
----------
* 仅当控制面为 ``dual`` 且没有 ``paused/draining/merging`` 退役操作时
  才允许核对（由路由层调用 :func:`ensure_queue_gate` 强制）；
* 核对对实际台账**只读**：单个 SQLite 连接以 ``mode=ro`` 打开 A 库，
  再以只读 URI ATTACH B 库，在**一个读事务**内读取两库，保证
  “两库同一时点”；连接上的任何写入都会被 SQLite 拒绝；
* 任一库文件缺失、损坏或查询失败（读不全）→ 抛
  :class:`~drill.errors.LedgerReadError`，由路由返回 500，
  绝不产出看似正确的核对/下载清单。

下载清单由 :func:`classify_queue` 在下载请求到达时基于最新快照重新计算，
只包含 ``pending`` 的首见请求对象，JSON 形态与 ``POST /api/report``
的请求体一致，可直接用于补报。
"""

from __future__ import annotations

import sqlite3
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .config import SHARD_NAMES
from .errors import LedgerReadError, QueueGateError, ValidationError
from .storage import ShardStore, now_iso

MAX_QUEUE_ITEMS = 100
MAX_EVENT_ID_LEN = 128
MAX_ARTIFACT_LEN = 200
MAX_BYTES = 10**15

STATUS_PENDING = "pending"
STATUS_ARRIVED = "arrived"
STATUS_CONFLICT = "conflict"

STATUS_LABELS = {
    STATUS_PENDING: "未到账 · 可补报",
    STATUS_ARRIVED: "已到账",
    STATUS_CONFLICT: "冲突",
}


# ----------------------------------------------------------------- parsing


def _coerce_bytes(value: Any, index: int) -> int:
    """把队列条目的 bytes 规范化为非负整数（与 /api/report 口径接近）。"""
    where = f"队列第 {index + 1} 条"
    if isinstance(value, bool):
        raise ValidationError(f"{where} bytes 必须是非负整数，不能是布尔值")
    if isinstance(value, int):
        result = value
    elif isinstance(value, float):
        if not value.is_integer():
            raise ValidationError(f"{where} bytes 必须是整数，收到：{value!r}")
        result = int(value)
    elif isinstance(value, str):
        text = value.strip()
        if not text.lstrip("-").isdigit():
            raise ValidationError(f"{where} bytes 必须是非负整数，收到：{value!r}")
        result = int(text)
    else:
        raise ValidationError(f"{where} bytes 必须是非负整数，收到：{value!r}")
    if result < 0 or result > MAX_BYTES:
        raise ValidationError(f"{where} bytes 超出允许范围 [0, {MAX_BYTES}]")
    return result


def extract_queue_items(payload: Any) -> list[dict[str, Any]]:
    """从请求体取出并校验队列数组。

    接受两种形态：裸 JSON 数组 ``[...]``（页面文本框直接解析后发送），
    或 ``{"items": [...]}``。返回规范化后的请求对象列表（保持输入顺序与
    原始字段，仅把 event_id/artifact/bytes 归一化）。
    """
    if isinstance(payload, list):
        raw_items = payload
    elif isinstance(payload, dict) and isinstance(payload.get("items"), list):
        raw_items = payload["items"]
    else:
        raise ValidationError(
            "请求体必须是由现有上报请求组成的 JSON 数组，或 {\"items\": [...]} 包装"
        )

    if len(raw_items) == 0:
        raise ValidationError("遗留队列为空：请粘贴至少 1 条上报请求（最多 100 条）")
    if len(raw_items) > MAX_QUEUE_ITEMS:
        raise ValidationError(
            f"队列最多 {MAX_QUEUE_ITEMS} 条，本次粘贴了 {len(raw_items)} 条，请拆分后再核对"
        )

    items: list[dict[str, Any]] = []
    for index, raw in enumerate(raw_items):
        if not isinstance(raw, dict):
            raise ValidationError(f"队列第 {index + 1} 条必须是 JSON 对象（一条上报请求）")
        event_id = str(raw.get("event_id", "")).strip()
        if not event_id:
            raise ValidationError(f"队列第 {index + 1} 条缺少 event_id：每条队列记录都必须带编号")
        if len(event_id) > MAX_EVENT_ID_LEN:
            raise ValidationError(
                f"队列第 {index + 1} 条 event_id 最长 {MAX_EVENT_ID_LEN} 字符"
            )
        artifact = str(raw.get("artifact", "")).strip()
        if not artifact:
            raise ValidationError(f"队列第 {index + 1} 条（event_id={event_id}）缺少 artifact 制品名")
        if len(artifact) > MAX_ARTIFACT_LEN:
            raise ValidationError(f"队列第 {index + 1} 条 artifact 最长 {MAX_ARTIFACT_LEN} 字符")
        byte_count = _coerce_bytes(raw.get("bytes"), index)

        # 保留原始请求的全部字段（entry/note/client_ts/…），仅归一化比较键，
        # 这样下载清单仍然是“沿用上报 JSON”的可直接重放请求。
        request = dict(raw)
        request["event_id"] = event_id
        request["artifact"] = artifact
        request["bytes"] = byte_count
        items.append(request)
    return items


# -------------------------------------------------------------------- gate


def ensure_queue_gate(manager: Any) -> dict[str, Any]:
    """核对门禁：双分片正常读写且未发起（活动）退役。

    ``paused`` 检查点时路由模式仍是 ``dual``，所以除模式外还要检查
    ``active_op_id`` 指向的操作阶段。失败回滚后活动操作清空、模式恢复
    dual，门禁自动重新打开。
    """
    coord = manager.coord
    mode = coord.get_kv("routing_mode", "dual") or "dual"
    active_id = coord.get_kv("active_op_id", "") or ""
    active = coord.get_op(active_id) if active_id else None
    phase = active["phase"] if active is not None else None

    if mode == "retired":
        raise QueueGateError(
            "已有分片退役生效，当前为保留单库运行，遗留队列核对仅适用于"
            "“双分片正常读写且未发起退役”的阶段；如需重新演练请先重置演练数据"
        )
    if mode == "switching" or phase in ("paused", "draining", "merging"):
        op_desc = f"（操作 {active['id']}，阶段 {phase}）" if active is not None else ""
        raise QueueGateError(
            f"存在进行中的退役流程{op_desc}：请先继续/完成或模拟失败回滚，"
            "待双分片恢复正常读写后再核对遗留队列"
        )
    if mode != "dual":
        raise QueueGateError(f"当前路由模式为 {mode}，不是双分片正常读写，无法核对遗留队列")

    return {"mode": "dual", "active_op_id": "", "shards": list(SHARD_NAMES)}


# ------------------------------------------------------------- ledger read


@dataclass
class LedgerSnapshot:
    at: str
    rows_by_shard: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    sqlite_version: str = ""
    read_shards: tuple[str, ...] = SHARD_NAMES


def _readonly_uri(path: Any) -> str:
    # absolute() 规范化；quote 保留 "/"，转义空格与特殊字符。
    return "file:" + urllib.parse.quote(str(Path(path).resolve()), safe="/") + "?mode=ro"


def _read_shard_rows(conn: sqlite3.Connection, schema: str, shard: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT rowid AS _rowid, event_id, artifact, bytes, note, client_ts, "
        f"entry, created_at FROM {schema}.increments ORDER BY rowid"
    ).fetchall()
    return [dict(r) for r in rows]


def read_ledger_snapshot(store: ShardStore) -> LedgerSnapshot:
    """以两库同一读事务时点读取全部已入账行（全程只读）。

    任一库不存在 / 无法挂载 / 查询失败都抛 :class:`LedgerReadError`。
    """
    paths = {name: store.shards[name].path for name in SHARD_NAMES}
    missing = [name for name, path in paths.items() if not path.exists()]
    if missing:
        names = "、".join(f"shard_{name}.db" for name in missing)
        raise LedgerReadError(
            f"双分片台账读不全：{names} 不存在；核对必须同时读到 A/B 两库，已中止"
        )

    # 主连接只读打开 A；ATTACH 的 B 同样使用 mode=ro URI。
    conn = sqlite3.connect(
        _readonly_uri(paths["a"]), uri=True, timeout=10.0, isolation_level=None
    )
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA busy_timeout=10000")
        try:
            conn.execute("ATTACH DATABASE ? AS shard_b", (_readonly_uri(paths["b"]),))
        except sqlite3.Error as exc:  # pragma: no cover - 环境相关
            raise LedgerReadError(f"无法只读挂载 shard_b.db：{exc}") from exc

        rows_by_shard: dict[str, list[dict[str, Any]]] = {}
        try:
            # 显式单个读事务：两条 SELECT 看到同一快照时点，
            # 期间其他连接的提交不会造成“两库不同时点”。
            conn.execute("BEGIN")
            rows_by_shard["a"] = _read_shard_rows(conn, "main", "a")
            rows_by_shard["b"] = _read_shard_rows(conn, "shard_b", "b")
            conn.execute("COMMIT")
        except sqlite3.Error as exc:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            raise LedgerReadError(
                "读取 A/B 两库台账失败（任一库读不全即报错，不输出核对结果）："
                f"{type(exc).__name__}: {exc}"
            ) from exc
    finally:
        conn.close()

    return LedgerSnapshot(
        at=now_iso(),
        rows_by_shard=rows_by_shard,
        sqlite_version=sqlite3.sqlite_version,
        read_shards=SHARD_NAMES,
    )


def index_ledger(snapshot: LedgerSnapshot) -> dict[str, list[dict[str, Any]]]:
    """按 event_id 索引两库行；同一编号在两库（或同库重复）的出现都保留。"""
    index: dict[str, list[dict[str, Any]]] = {}
    for shard in snapshot.read_shards:
        for row in snapshot.rows_by_shard.get(shard, []):
            index.setdefault(str(row["event_id"]), []).append(
                {
                    "shard": shard,
                    "event_id": str(row["event_id"]),
                    "artifact": str(row["artifact"]),
                    "bytes": int(row["bytes"]),
                    "entry": str(row.get("entry") or shard),
                    "created_at": str(row.get("created_at") or ""),
                }
            )
    return index


# ------------------------------------------------------------- classify


def _ledger_brief(occ: dict[str, Any]) -> dict[str, Any]:
    return {
        "shard": occ["shard"],
        "artifact": occ["artifact"],
        "bytes": occ["bytes"],
        "entry": occ["entry"],
        "created_at": occ["created_at"],
    }


def classify_queue(items: list[dict[str, Any]], snapshot: LedgerSnapshot) -> dict[str, Any]:
    """对已校验队列做去重、冲突判定与两库核对。

    返回 ``{"items": 逐条结论, "eligible": 可下载请求对象(首见), "summary": 汇总}``。
    """
    ledger = index_ledger(snapshot)

    groups: list[dict[str, Any]] = []
    by_id: dict[str, dict[str, Any]] = {}
    for index, request in enumerate(items):
        event_id = request["event_id"]
        artifact = request["artifact"]
        byte_count = int(request["bytes"])
        if event_id not in by_id:
            group = {
                "event_id": event_id,
                "kept_index": index,
                "request": request,
                "artifact": artifact,
                "bytes": byte_count,
                "copies": [],
                "queue_conflict": False,
            }
            by_id[event_id] = group
            groups.append(group)
        group = by_id[event_id]
        group["copies"].append(
            {"index": index, "artifact": artifact, "bytes": byte_count}
        )
        # 与“保留的第一条”比较制品和字节数；任一不同即队列内同号异值。
        if (artifact, byte_count) != (group["artifact"], group["bytes"]):
            group["queue_conflict"] = True

    result_items: list[dict[str, Any]] = []
    eligible: list[dict[str, Any]] = []
    counts = {STATUS_PENDING: 0, STATUS_ARRIVED: 0, STATUS_CONFLICT: 0}
    queue_conflict_groups = 0
    ledger_conflict_groups = 0

    for group in groups:
        event_id = group["event_id"]
        occurrences = ledger.get(event_id, [])
        matches = [
            occ
            for occ in occurrences
            if occ["artifact"] == group["artifact"] and occ["bytes"] == group["bytes"]
        ]
        mismatches = [
            occ
            for occ in occurrences
            if not (occ["artifact"] == group["artifact"] and occ["bytes"] == group["bytes"])
        ]

        if group["queue_conflict"]:
            queue_conflict_groups += 1
        if mismatches:
            ledger_conflict_groups += 1

        if group["queue_conflict"] or mismatches:
            status = STATUS_CONFLICT
        elif matches:
            status = STATUS_ARRIVED
        else:
            status = STATUS_PENDING
        counts[status] += 1

        reasons: list[str] = []
        if group["queue_conflict"]:
            variants = "；".join(
                f"第 {c['index'] + 1} 条 {c['artifact']} / {c['bytes']}B"
                for c in group["copies"]
            )
            divergent = "；".join(
                f"第 {c['index'] + 1} 条 {c['artifact']} / {c['bytes']}B"
                for c in group["copies"]
                if (c["artifact"], c["bytes"]) != (group["artifact"], group["bytes"])
            )
            reasons.append(
                f"队列内同号异值：按规则保留首条（第 {group['kept_index'] + 1} 条，"
                f"{group['artifact']} / {group['bytes']}B），但同编号还存在不同载荷：{divergent}；"
                f"该编号全部队列记录为：{variants}"
            )
        if mismatches:
            detail = "；".join(
                f"shard_{o['shard']} 台账为 {o['artifact']} / {o['bytes']}B"
                for o in mismatches
            )
            reasons.append(f"与两库台账同号异值：{detail}（队列载荷 "
                           f"{group['artifact']} / {group['bytes']}B）")
        if status == STATUS_ARRIVED:
            shards = "、".join(f"shard_{o['shard']}" for o in matches)
            reasons.append(f"两库台账已存在同号同值记录（{shards}），判定已到账，无需补报")
        if status == STATUS_PENDING:
            reasons.append("A/B 两库均无该 event_id 的同号同值入账记录，列入补报清单")

        row = {
            "index": group["kept_index"],
            "event_id": event_id,
            "artifact": group["artifact"],
            "bytes": group["bytes"],
            "status": status,
            "status_label": STATUS_LABELS[status],
            "eligible": status == STATUS_PENDING,
            "queue_copy_count": len(group["copies"]),
            "queue_variants": group["copies"],
            "queue_conflict": group["queue_conflict"],
            "ledger_matches": [_ledger_brief(o) for o in matches],
            "ledger_mismatches": [_ledger_brief(o) for o in mismatches],
            "reasons": reasons,
            "request": group["request"],
        }
        result_items.append(row)
        if status == STATUS_PENDING:
            eligible.append(group["request"])

    summary = {
        "input_count": len(items),
        "unique_event_count": len(groups),
        "duplicate_rows_collapsed": len(items) - len(groups),
        "queue_conflict_groups": queue_conflict_groups,
        "ledger_conflict_groups": ledger_conflict_groups,
        "arrived_count": counts[STATUS_ARRIVED],
        "pending_count": counts[STATUS_PENDING],
        "conflict_count": counts[STATUS_CONFLICT],
        "eligible_count": len(eligible),
        "snapshot_at": snapshot.at,
        "read_shards": list(snapshot.read_shards),
        "sqlite_version": snapshot.sqlite_version,
    }
    return {"items": result_items, "eligible": eligible, "summary": summary}


def reconcile_queue(manager: Any, payload: Any) -> dict[str, Any]:
    """一站式：校验输入 → 门禁 → 两库快照 → 核对分类（预览用）。"""
    items = extract_queue_items(payload)
    gate = ensure_queue_gate(manager)
    snapshot = read_ledger_snapshot(manager.store)
    result = classify_queue(items, snapshot)
    return {"ok": True, "gate": gate, **result}
