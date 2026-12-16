import json

import pytest

from gard.db.connections import BACKEND, source
from gard.digests import (
    action_hash,
    chunk_hash,
    digest,
    document_id,
    lot_fingerprint,
    stringify,
    utf16_slice,
)
from gard.probes import (
    general,
    inspect_indexes,
    valid_vector,
    validate_chunk,
    verify_hit,
    verify_lot,
)

GOLD = json.loads((BACKEND / "baseline/node.json").read_text(encoding="utf8"))


@pytest.mark.parametrize("case", GOLD["lots"])
def test_node_fingerprints(case):
    actual = lot_fingerprint(case["item"], case["embedding"])
    assert actual == case["expected"]
    assert document_id({**case["item"], **actual}) == case["id"]


def test_js_order_numbers_and_double_encoding():
    action = GOLD["action"]
    value = action["input"]
    assert stringify(value, canonical=True) == action["canonical"]
    assert digest(value, canonical=True) == action["sortedHash"]
    assert action_hash(value) == action["hash"]
    assert stringify({"empty": None, "n": -0.0}) == '{"empty":null,"n":0}'
    assert digest({}) != digest({"empty": None})
    assert chunk_hash(GOLD["chunk"]["text"]) == GOLD["chunk"]["hash"]


@pytest.mark.parametrize(
    ("start", "end"), [(0, 1), (1, 2), (2, 3), (3, 4), (-1, 2), (4, 4), (0, 6), (False, 2)]
)
def test_utf16_boundaries(start, end):
    text = "𠮷🐟尾"
    assert utf16_slice(text, 2, 5) == "🐟尾"
    with pytest.raises(ValueError):
        utf16_slice(text, start, end)


def test_corrupt_feature_and_mismatched_index():
    sample = GOLD["lots"][1]
    row = json.loads(json.dumps(sample["item"]))
    row["extraction"]["features"][0]["start"] += 1
    with pytest.raises(ValueError):
        lot_fingerprint(row, sample["embedding"])
    with pytest.raises(ValueError, match="ID/index"):
        verify_lot({"_source": row, "_index": "stale", "_id": "x"}, {}, {})


@pytest.mark.parametrize(
    "override",
    [
        {"available": False},
        {"document_id": "b"},
        {"dataset_id": "y"},
        {"id": "other"},
        {"content": "修改"},
    ],
)
def test_wrong_chunk_is_not_citable(override):
    chunk = {"id": "a", "document_id": "d", "dataset_id": "x", "content": "条款"}
    args = ({"datasetId": "x", "documentId": "d"}, {"a": chunk_hash("条款")})
    validate_chunk(chunk, *args)
    with pytest.raises(ValueError):
        validate_chunk({**chunk, **override}, *args)


@pytest.mark.parametrize(
    "url",
    [
        "postgresql://gard_dev@remote:5433/gard_agent",
        "postgresql://gard_dev@127.0.0.1:55433/gard_python",
        "postgresql://gard_dev@127.0.0.1:5433/gard_agent?options=ignored",
    ],
)
def test_source_guard(url):
    with pytest.raises(ValueError, match="Unexpected daily"):
        source(url)


@pytest.mark.parametrize("value", [True, False, 0, 1e-300, 1e100, float("inf"), float("nan")])
def test_float32_compatibility(value):
    assert not valid_vector([value, 0])
    assert valid_vector([1e-20, 0])


@pytest.mark.parametrize("flag", [0, 1, None, "false"])
def test_availability_is_a_boolean(flag):
    with pytest.raises(ValueError):
        validate_chunk(
            {
                "available": flag,
                "document_id": "d",
                "dataset_id": "x",
                "id": "c",
                "content": "条款",
            },
            {"datasetId": "x", "documentId": "d"},
            {"c": chunk_hash("条款")},
        )


def test_general_rule_threshold_and_scope():
    assert (
        general({})
        and general({"scope": {"kind": "unknown"}})
        and general({"scope": {"kind": "general"}})
    )
    for scope in [
        {"kind": "session"},
        {"kind": "general", "role": "buyer"},
        {"kind": "general", "channel": "online"},
    ]:
        assert not general({"scope": scope})
    hit = {"dataset_id": "x", "document_id": "d", "id": "a", "content": "条款", "similarity": 0.2}
    eligible = {("x", "d"): ({"datasetId": "x", "documentId": "d"}, {"a": chunk_hash("条款")})}
    verify_hit(hit, eligible)
    for invalid in [
        {"similarity": 0.199},
        {"similarity": float("nan")},
        {"similarity": True},
        {"document_id": "session"},
        {"content": " "},
    ]:
        with pytest.raises(ValueError):
            verify_hit({**hit, **invalid}, eligible)


def test_do_not_send_or_log_bad_header():
    with pytest.raises(ValueError, match="^Invalid RAGFlow configuration$"):
        inspect_indexes([], {}, {"rag": "dummy\ninvalid"})
