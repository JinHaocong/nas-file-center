"""Keep grouping separate from the evidence authorizing each individual selection."""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable

RANK = {"similar": 1, "possible": 2, "high": 3, "exact": 4}


def components(members: list[dict], pairs: list[dict]) -> Iterable[tuple[list[dict], list[dict]]]:
    """Connected versions share a review panel. Only direct edges authorize a disposition."""
    parent = {m["id"]: m["id"] for m in members}

    def root(key):
        while key != parent[key]:
            parent[key] = parent[parent[key]]
            key = parent[key]
        return key

    for member in members:
        if representative := member.get("match_id"):
            parent[member["id"]] = representative
    for pair in pairs:
        a, b = root(pair["left_id"]), root(pair["right_id"])
        if a != b:
            parent[b] = a

    groups = defaultdict(list)
    edges = defaultdict(list)
    for member in members:
        groups[root(member["id"])].append(member)
    for pair in pairs:
        edges[root(pair["left_id"])].append(pair)
    for key, group in groups.items():
        if len(group) > 1:
            yield group, edges[key]


def validate_links(body: dict, keeper: str, selected: set[str]) -> None:
    """Protect old star-shaped reports as well as new non-transitive groups."""
    versions = body["versions"]
    if "pairs" not in body:
        # Legacy reports only compared each secondary version to the first.
        first = versions[0]["id"]
        if keeper != first and selected != {first} and body.get("level") != "exact":
            raise ValueError("旧扫描没有这两个版本的直接比对结果，请重新扫描")
        return
    by_id = {v["id"]: v for v in versions}
    lead = by_id[keeper].get("match_id", keeper)
    adjacent = {lead}
    for pair in body["pairs"]:
        if pair["level"] not in RANK:
            continue
        if pair["left_id"] == lead:
            adjacent.add(pair["right_id"])
        elif pair["right_id"] == lead:
            adjacent.add(pair["left_id"])
    for key in selected | {keeper}:
        entry = by_id[key]
        representative = entry.get("match_id", key)
        if representative not in adjacent or representative not in by_id:
            raise ValueError("待回收版本与保留版本没有直接匹配，请逐对核对")
        if representative != key:
            # Equivalence requires complete hashes of every member of a Live Photo.
            original = by_id[representative]
            same_pixels = (
                body["kind"] == "image" and entry.get("byte_id") and entry.get("_pixel_sha256")
                and entry["_pixel_sha256"] == original.get("_pixel_sha256")
            )
            same_bytes = [f["sha256"] for f in entry["_files"]] == [f["sha256"] for f in original["_files"]]
            if not entry["_files"] or not (same_bytes or same_pixels):
                raise ValueError("媒体副本内容已变化，请重新扫描")


def letter(index: int) -> str:
    """A, ..., Z, AA, ... stay stable when a completed review is split."""
    result = ""
    while index >= 0:
        index, digit = divmod(index, 26)
        result = chr(65 + digit) + result
        index -= 1
    return result
