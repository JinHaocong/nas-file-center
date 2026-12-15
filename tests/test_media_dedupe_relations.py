"""Direct-match evidence, versioned cache reuse and follow-up reviews."""
import json
import shutil

import numpy as np
from PIL import Image
from PIL import ImageEnhance
from PIL.PngImagePlugin import PngInfo
from sqlalchemy import select

from app.media_dedupe import matching
from app.media_dedupe.models import MediaDedupeGroup
from app.media_dedupe.report import remaining_reviews
from tests.test_media_dedupe_api import _prepare, _run
from tests.test_media_dedupe_cleanup import _enqueue
from tests.test_media_dedupe_matching import _item, _scene
from tests.test_media_organizer_batch import _run_next


def _triple(root):
    for i, factor in enumerate((.45, .55, .65)):
        image = ImageEnhance.Brightness(_scene()).enhance(factor)
        # B is the high-resolution bridge between the two smaller variants.
        image.resize([(480, 320), (720, 480), (576, 384)][i]).save(root / f"{'ABC'[i]}.png")


def _within(tmp_path):
    client, settings, incoming, _, config = _prepare(tmp_path)
    _triple(incoming)
    return client, settings, incoming, {**config, "mode": "within", "library": ""}


def test_direct_selection_and_remaining_pair_survive_the_first_recycle(tmp_path):
    client, settings, incoming, config = _within(tmp_path)
    url = _run(client, settings, config)
    group, = client.get(url + "/results").json()["items"]
    a, b, c = group["versions"]
    assert group["recommended_id"] == b["id"]
    assert [item["letter"] for item in (a, b, c)] == ["A", "B", "C"]
    assert [(pair["left_id"], pair["right_id"]) for pair in group["pairs"]] == [
        (a["id"], b["id"]), (b["id"], c["id"]),
    ]
    endpoint = url + "/groups/" + group["id"] + "/decision"
    bad = {"type": "plan", "keep_id": a["id"], "selected_ids": [c["id"]]}
    assert client.put(endpoint, json=bad).status_code == 409
    assert client.put(endpoint, json={"type": "plan", "keep_id": b["id"], "selected_ids": [a["id"]]}).is_success
    draft = client.post(url + "/plan", json={}).json()
    frozen = client.post(url + "/plan/freeze", json={"plan_id": draft["id"]}).json()
    assert _run_next(settings, _enqueue(client, url, frozen))
    assert sorted(p.name for p in incoming.iterdir()) == ["B.png", "C.png"]
    next_group, = client.get(url + "/results").json()["items"]
    assert [v["letter"] for v in next_group["versions"]] == ["B", "C"]
    assert [v["id"] for v in next_group["versions"]] == [b["id"], c["id"]]
    assert next_group["pairs"] == [group["pairs"][1]]
    assert all(client.get(v["thumbnail_url"]).is_success for v in next_group["versions"])
    assert client.get(url + "/results?tab=record").json()["total"] == 1
    assert client.put(endpoint, json=bad).status_code == 409


def test_plan_must_recheck_pair_evidence_and_stale_content(tmp_path):
    client, settings, incoming, config = _within(tmp_path)
    url = _run(client, settings, config)
    group, = client.get(url + "/results").json()["items"]
    a, b, c = group["versions"]
    valid = {"type": "plan", "keep_id": b["id"], "selected_ids": [c["id"]]}
    assert client.put(url + "/groups/" + group["id"] + "/decision", json=valid).is_success
    with client.app.state.service.SessionLocal() as session:
        row = session.scalar(select(MediaDedupeGroup))
        row.decision_json = json.dumps({**valid, "keep_id": a["id"]})
        session.commit()
    assert client.post(url + "/plan", json={}).status_code == 409
    assert client.put(url + "/groups/" + group["id"] + "/decision", json=valid).is_success
    draft = client.post(url + "/plan", json={}).json()
    (incoming / b["name"]).write_bytes(b"changed")
    result = client.post(url + "/plan/freeze", json={"plan_id": draft["id"]})
    assert result.status_code == 409
    assert "MEDIA_DEDUPE_STALE" in result.text
    assert (incoming / c["name"]).exists()


def test_unchanged_pairs_reused_after_task_cleanup_only_changed_files_recomputed(tmp_path, monkeypatch):
    client, settings, incoming, config = _within(tmp_path)
    first = _run(client, settings, config)
    stats = client.get(first).json()["progress"]
    assert stats["pair_current"] == stats["pair_total"] == 3
    assert stats["pair_cached"] == 0
    assert client.delete("/api/tasks/" + first.split("/")[-1]).is_success
    compare = matching.compare_pair
    calls = []

    def observed(a, b):
        calls.append((a["path"], b["path"]))
        return compare(a, b)

    monkeypatch.setattr(matching, "compare_pair", observed)
    again = _run(client, settings, config)
    stats = client.get(again).json()["progress"]
    assert stats["cached"] == stats["pair_cached"] == 3
    assert calls == []
    ImageEnhance.Brightness(_scene()).enhance(.56).save(incoming / "B.png")
    changed = _run(client, settings, config)
    stats = client.get(changed).json()["progress"]
    assert stats["cached"] == 2 and stats["pair_cached"] == 1
    assert len(calls) == 2
    assert all(str(incoming / "B.png") in pair for pair in calls)


def test_candidate_recall_does_not_change_at_64_and_includes_non_band_matches(tmp_path):
    _triple(tmp_path)
    a, b = [_item(tmp_path / name) for name in ("A.png", "B.png")]
    # Make the fast hash bands disjoint while keeping a valid, close colour match.
    a["fp"].update(phashes=["0000000000000000"], orientations=[])
    b["fp"].update(phashes=["ffffffffffffffff"], orientations=[])
    assert matching.compare_pair(a, b)
    others = [dict(a, id=f"other-{i}", fp={"sha256": f"other-{i}"}) for i in range(65)]
    for count in (64, 65):
        group, = matching.find_groups([a, b, *others[:count-2]], compare=False, checkpoint=lambda: None)
        assert [m["id"] for m in group["members"]] == ["A.png", "B.png"]


def test_rotation_eligibility_is_symmetric_when_one_variant_has_an_exact_copy(tmp_path):
    x, y = np.indices((32, 32))
    rng = np.random.default_rng(115)
    pixels = np.stack([x * 7 + 10, y * 7 + 10, ((x + y) % 32) * 7 + 10], -1)
    pixels = np.clip(pixels + rng.uniform(-5, 5, pixels.shape), 0, 255).astype(np.uint8)
    noise = rng.uniform(-8, 8, (8, *pixels.shape))[-1]
    rotated = np.rot90(np.clip(pixels + noise, 0, 255).astype(np.uint8))
    Image.fromarray(rotated).save(tmp_path / "A.png")
    Image.fromarray(pixels).save(tmp_path / "B.png")
    shutil.copyfile(tmp_path / "A.png", tmp_path / "C.png")
    a, b, c = [_item(tmp_path / name) for name in ("A.png", "B.png", "C.png")]
    assert matching.compare_pair(a, b)["level"] == matching.compare_pair(b, c)["level"] == "possible"
    for items in ([a, b, c], [b, a, c]):
        group, = matching.find_groups(items, compare=False, checkpoint=lambda: None)
        assert group["level"] == "possible" and len(group["members"]) == 3
        assert len(group["pairs"]) == 1


def test_identical_pixels_keep_distinct_byte_verdicts_and_rebind_after_removal(tmp_path):
    client, settings, incoming, _, config = _prepare(tmp_path)
    for n in range(5):
        metadata = PngInfo()
        metadata.add_text("Comment", str(n))
        _scene().save(incoming / f"{n}.png", pnginfo=metadata)
    shutil.copyfile(incoming / "1.png", incoming / "copy.png")
    url = _run(client, settings, {**config, "mode": "within", "library": ""})
    group, = client.get(url + "/results").json()["items"]
    assert group["level"] == "high"
    assert len(group["versions"]) == 6 and group["pairs"] == []
    assert client.get(url).json()["progress"]["pair_total"] == 5
    first, second, *_, copy = group["versions"]
    assert copy["byte_id"] == second["byte_id"] != first["id"]
    assert "_pixel_sha256" not in second
    with client.app.state.service.SessionLocal() as session:
        row = session.scalar(select(MediaDedupeGroup))
        original = json.loads(row.body_json)
        remove = {v["id"] for v in group["versions"]} - {second["id"], copy["id"]}
        rest, = remaining_reviews(row.scan_id, "scope", original, remove, second["id"])
        assert rest["level"] == "exact" and rest["entry_count"] == 2
    endpoint = url + "/groups/" + group["id"] + "/decision"
    assert client.put(endpoint, json={"type": "plan", "keep_id": second["id"],
                                     "selected_ids": [first["id"]]}).is_success


def test_compare_exact_matches_do_not_expand_cartesian_product(tmp_path):
    _scene().save(tmp_path / "a.png")
    example = _item(tmp_path / "a.png")
    library = [dict(example, id=f"lib-{i}", side="library") for i in range(1000)]
    incoming = [dict(example, id=f"new-{i}") for i in range(1000)]
    total, _ = matching._candidates(library + incoming, True, lambda: None)
    assert total == len(incoming)
