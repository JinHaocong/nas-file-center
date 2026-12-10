import pytest

from tests.test_gate6b_utility_api import utility_api_env  # noqa: F401


@pytest.fixture
def scoped_utility(utility_api_env):
    env = utility_api_env
    saved_scope = env["root"] / "incoming"
    selected = saved_scope / "selected"
    selected_wrapper = selected / "wrapper"
    other_wrapper = saved_scope / "outside-selection"
    sibling_scope = env["root"] / "incoming-other"
    for wrapper in (selected_wrapper, other_wrapper, sibling_scope):
        wrapper.mkdir(parents=True)
        (wrapper / "item.txt").write_text("sample")
    create = env["admin"].post("/api/workflows", json={
        "name": "Utility with saved scope",
        "definition": {"mode": "utility", "steps": [{
            "id": "collapse", "type": "single_child_wrapper_collapse",
            "root_id": env["root_id"], "subpath": "incoming",
        }]},
    })
    assert create.status_code == 201, create.text
    return env["member"], create.json()["id"], saved_scope, selected, sibling_scope


def test_utility_preview_is_bound_to_the_selected_descendant(scoped_utility):
    client, workflow_id, saved_scope, selected, _ = scoped_utility
    path = f"/api/workflows/{workflow_id}/preview"

    response = client.post(path, json={"utility_directory": str(selected)})

    assert response.status_code == 200, response.text
    preview = response.json()
    assert preview["utility_summary"]["scope_path"] == str(selected)
    assert [(item["operation"], item["source_path"], item["target_path"])
            for item in preview["items"]] == [
        ("move", str(selected / "wrapper/item.txt"), str(selected / "item.txt")),
        ("rmdir_empty", str(selected / "wrapper"), None),
    ]
    default = client.post(path, json={}).json()
    assert default["utility_summary"]["scope_path"] == str(saved_scope)
    assert default["compile_digest"] != preview["compile_digest"]
    assert (selected / "wrapper/item.txt").read_text() == "sample"
    assert not (selected / "item.txt").exists()


def test_utility_preview_rejects_sibling_with_the_same_name_prefix(scoped_utility):
    client, workflow_id, saved_scope, _, sibling_scope = scoped_utility

    response = client.post(f"/api/workflows/{workflow_id}/preview", json={
        "utility_directory": str(sibling_scope),
    })

    assert response.status_code == 422, response.text
    assert response.json()["error"] == {
        "code": "UTILITY_SCOPE_OUTSIDE_WORKFLOW",
        "message": "选中目录超出工作流范围",
        "details": {"directory": str(sibling_scope), "scope_path": str(saved_scope)},
    }


@pytest.mark.parametrize("kind", ["noncanonical", "symlink"])
def test_utility_preview_rejects_directory_aliases(scoped_utility, kind):
    client, workflow_id, saved_scope, selected, _ = scoped_utility
    if kind == "symlink":
        request_path = saved_scope / "alias"
        request_path.symlink_to(selected, target_is_directory=True)
    else:
        request_path = str(selected) + "/../selected"

    response = client.post(f"/api/workflows/{workflow_id}/preview", json={
        "utility_directory": str(request_path),
    })

    assert response.status_code == 422, response.text
    assert (selected / "wrapper/item.txt").is_file()


def test_scoped_utility_input_stays_out_of_the_public_generate_contract(scoped_utility):
    client, workflow_id, _, selected, _ = scoped_utility

    response = client.post(f"/api/workflows/{workflow_id}/generate-plan", json={
        "expected_compile_digest": "a" * 64, "utility_directory": str(selected),
        "selected_candidate_ids": ["b" * 64],
    })

    assert response.status_code == 422, response.text
