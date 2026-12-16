"""Package safety, row diagnostics and original-text anchors. No customer data."""

import io
import json
import zipfile
from hashlib import sha256
from pathlib import Path

import pytest

from gard.digests import digest, utf16_slice
from gard.ingestion import files, segments


def test_oversized_packages_and_document_page_limit():
    for many in (False, True):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("word/document.xml", b"ok" if many else b"A" * (32 * 1024 * 1024 + 1))
            if many:
                for i in range(2000):
                    z.writestr(f"elements/{i}", b"")
        with pytest.raises(ValueError, match="Invalid Word package"):
            files.parse_document(
                buf.getvalue(), "docx", parser=lambda _: pytest.fail("unsafe parse")
            )
    pdf = b"%PDF-1.7"
    with pytest.raises(ValueError, match="block count"):
        files.parse_document(
            pdf,
            "pdf",
            parser=lambda _: {
                "format": "pdf",
                "digest": sha256(pdf).hexdigest(),
                "blocks": [{"location": f"page:{i}", "text": "ok"} for i in range(1, 102)],
            },
        )


def source():
    return {
        "key": "registration",
        "file": "规则.txt",
        "scope": {"kind": "general"},
        "title": "竞投说明",
        "url": "https://www.cguardian.com/",
        "effectiveAt": "2026-11-01T00:00:00+08:00",
        "expiresAt": "2027-11-01T00:00:00+08:00",
    }


def incoming(data):
    return [{"location": f"page:{i}", "text": text} for i, text in enumerate(data, 1)]


def sample():
    return json.loads(
        (Path(__file__).parents[1] / "baseline/node.json").read_text(encoding="utf8")
    )["lots"][0]["item"]


def test_inbox(tmp_path):
    entry = source()
    data = "登记竞投".encode()
    (tmp_path / entry["file"]).write_bytes(data)
    manifest = tmp_path / "batch.json"
    manifest.write_text(json.dumps([entry]), encoding="utf-8-sig")
    assert files.read_manifest(tmp_path, manifest.name) == [entry]
    assert files.source_digest(entry, data) != files.source_digest({**entry, "title": "修订"}, data)
    for bad in ("../规则.txt", "CON.txt", ".env", "/tmp/规则.txt", "bad\\path", "bad "):
        with pytest.raises(ValueError):
            files.read_file(tmp_path, bad)
    (tmp_path / "link.txt").symlink_to(tmp_path / entry["file"])
    with pytest.raises(ValueError):
        files.read_file(tmp_path, "link.txt")
    with pytest.raises(ValueError):
        files.read_file(tmp_path, entry["file"], 2)
    for patch in (
        {"url": "https://user@invalid"},
        {"scope": {"kind": "unknown"}},
        {"template": "publish"},
        {"expiresAt": entry["effectiveAt"]},
        {"datasetId": "untrusted"},
        {"blankPages": [1]},
    ):
        manifest.write_text(json.dumps([{**entry, **patch}]), encoding="utf8")
        with pytest.raises(ValueError):
            files.read_manifest(tmp_path, manifest.name)


def test_digest_uses_configured_model_and_node_schema_order(monkeypatch):
    entry = source()
    entry["scope"] = {"kind": "general", "role": "buyer", "channel": "online"}
    data = b"sample"
    monkeypatch.setenv("DEEPSEEK_CHAT_MODEL", "  demo  ")
    ordered = {
        key: entry[key]
        for key in ("file", "key", "title", "url", "scope", "effectiveAt", "expiresAt")
    }
    assert files.source_digest(entry, data) == digest(
        ["docling-2.158.0-graph-v2", "demo", ordered, sha256(data).hexdigest()]
    )
    assert files.source_digest(entry, data) != files.source_digest(entry, data, "new-model")


def test_catalogue_records():
    row = sample()
    text = "\ufeff" + json.dumps([row, row])
    assert len(files.parse_lots(text, ".json")) == 1
    for patch in ({"title": "新标题"}, {"lotId": "123"}):
        with pytest.raises(files.LotInputError) as bad:
            files.parse_lots(json.dumps([row, {**row, **patch}]), "json")
        assert bad.value.issues == [
            {"row": 1, "reason": "conflict"},
            {"row": 2, "reason": "conflict"},
        ]
    with pytest.raises(files.LotInputError) as bad:
        files.parse_lots(json.dumps([row, {**row, "itemCode": True}]), "json", sessions={})
    assert bad.value.issues == [{"row": 1, "reason": "association"}, {"row": 2, "reason": "shape"}]
    cols = ["eventId", "sessionId", "lotId", "itemCode", "artistName", "title", "sourceUrl"]
    payload = (
        ",".join(cols)
        + ",catalogue\r\n"
        + ",".join(str(row[k]) for k in cols)
        + ',"题款：作者，甲\n上款：""乙"""\r\n'
    )
    [lot] = files.parse_lots(payload.encode(), ".CSV")
    assert lot["passages"] == [
        {"kind": "inscription", "quote": "题款：作者，甲"},
        {"kind": "dedicatee", "quote": '上款："乙"'},
    ]
    for invalid in (
        payload.replace("甲", '甲"'),
        payload[:-5],
        payload.replace("eventId", "sourceUrl"),
    ):
        with pytest.raises(ValueError):
            files.parse_lots(invalid, "csv")


def test_partial_batch():
    item = sample()
    item["artistName"] = item["artistName"].strip()
    item["title"] = item["title"].strip()
    sessions = {item["sessionId"]: item["eventId"]}
    assert files.parse_lots(json.dumps([item]), "json", sessions, allow_partial=True) == (
        [item],
        [],
    )
    other = {
        **item,
        "lotId": "222",
        "itemCode": 888888,
        "sourceUrl": item["sourceUrl"].replace(f"itemCode={item['itemCode']}", "itemCode=888888"),
    }
    rows = [item, other, {**item, "lotId": "333"}, item, {"invalid": True}, other]
    accepted, issues = files.parse_lots(json.dumps(rows), "json", sessions, allow_partial=True)
    assert accepted == [other]
    assert issues == [{"row": n, "reason": "conflict"} for n in (1, 3, 4)] + [
        {"row": 5, "reason": "shape"}
    ]
    rows = [item, {**other, "lotId": item["lotId"]}, other]
    accepted, issues = files.parse_lots(json.dumps(rows), "json", sessions, allow_partial=True)
    assert not accepted and [issue["row"] for issue in issues] == [1, 2, 3]
    with pytest.raises(ValueError):
        files.parse_lots("not-valid-json", "json", allow_partial=True)


def test_original_utf16_boundaries_and_scope():
    units = incoming(["🐟𠮷仅限现场买受人，拍品编号：234。"])
    evidence = files.scope_evidence(units)
    assert len(evidence) == 3
    for item in evidence:
        assert item["quote"] == utf16_slice(units[0]["text"], item["start"], item["end"])
    correct = {
        "kind": "session",
        "role": "buyer",
        "channel": "onsite",
        "lotId": "234",
        "eventId": "gd-2026-cn006",
        "sessionId": "gd-2026-cn006-008-024",
    }
    assert files.check_scope(correct, units) == []
    for text in (
        "仅限线上买受人",
        "仅适用于秋拍专场",
        "适用专场：gd-2026-cn006-008-025",
        "lotId,title",
        "拍品编号234至235仅限委托人",
        "仅限拍品编号234至235",
    ):
        assert files.check_scope(correct, incoming([text]))[0]["code"] == "scope_conflict"
    assert files.check_scope({"kind": "general"}, units)
    assert files.check_scope(correct, incoming(["要求仅适\n用于另一专场，须现场办理。"]))


def test_parse_boundary_and_docling_digest(monkeypatch):
    data = b"%PDF-dummy"
    parsed = {"format": "pdf", "digest": sha256(data).hexdigest(), "blocks": incoming(["测试", ""])}
    assert files.parse_document(data, ".pdf", lambda _: parsed) == parsed
    for patch in (
        {"format": "docx"},
        {"digest": "0" * 64},
        {"blocks": parsed["blocks"][1:]},
        {"blocks": incoming(["a"] * 101)},
        {"blocks": [{"location": "page:1", "text": "a", "url": "evil"}]},
    ):
        with pytest.raises(ValueError):
            files.parse_document(data, "pdf", lambda _, patch=patch: {**parsed, **patch})
    monkeypatch.delenv("GARD_DOCLING_BRIDGE", raising=False)
    with pytest.raises(ValueError, match="channel unavailable"):
        files.parse_document(data, ".pdf")
    for name, content in (
        ("docx", data),
        ("pdf", b"plain"),
        ("txt", data),
        ("docx", b"PK\x03\x04"),
        ("txt", b"X" * (files.MAX_BYTES + 1)),
    ):
        with pytest.raises(ValueError):
            files.parse_document(content, name)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as package:
        package.writestr("word/document.xml", b"0" * (32 * 1024 * 1024 + 1))
    with pytest.raises(ValueError, match="Invalid Word package"):
        files.parse_document(buf.getvalue(), "docx")


def test_bridge_round_trip(monkeypatch):
    from gard.ingestion.files import bridge_ocr

    data = b"%PDF-fake"
    monkeypatch.setenv("GARD_DOCLING_BRIDGE", "1")
    out = io.StringIO()
    monkeypatch.setattr(files.sys, "stdout", out)
    answer = {"digest": sha256(data).hexdigest(), "text": "图录", "blank": False, "page": 2}
    monkeypatch.setattr(
        files.sys, "stdin", io.StringIO((json.dumps({"ok": True, "result": answer}) + "\n") * 2)
    )
    assert bridge_ocr(data, 2, "paragraph") == answer
    assert json.loads(out.getvalue())["page"] == 2
    with pytest.raises(ValueError, match="Mismatched"):
        bridge_ocr(data, 1, "table")
    with pytest.raises(ValueError):
        bridge_ocr(data, 3, "arbitrary")


def test_segments_are_original_and_preserve_chapters():
    blocks = files.parse_document(
        "第一章 规则\n第一条 🐟要求。\n但有例外。\n第二章 其他\n第二条 说明。".encode(), "txt"
    )["blocks"]
    units = segments.segment(blocks)
    assert len(units) == 3
    assert units[0]["chapter"] == units[1]["chapter"] != units[2]["chapter"]
    assert units[1]["text"] == "但有例外。"
    segments.verify(blocks, units)
    for unit in units:
        assert utf16_slice(blocks[0]["text"], unit["start"], unit["end"]) == unit["text"]
        assert unit["hash"] == digest(unit["text"])
    for changed in (
        units[::-1],
        units[:-1],
        [{**units[0], "start": 1}, *units[1:]],
        [{**units[0], "hash": "0" * 64}, *units[1:]],
    ):
        with pytest.raises(ValueError):
            segments.verify(blocks, changed)
    guide = segments.segment(["甲。\n乙。"], "guide")
    assert [chunk["text"] for chunk in guide] == ["甲。\n", "乙。"]
    assert len(segments.segment(["甲。\n乙。"], "schedule")) == 1
    long_text = "第一条 " + "须知。" * 230
    broken = segments.segment([long_text])
    assert len(broken) == 2 and not segments.quality(broken)
    assert "".join(unit["text"] for unit in broken) == long_text
    segments.verify([long_text], broken)
    indivisible = segments.segment(["甲" * 602 + "。"])
    assert segments.quality(indivisible)[0]["code"] == "oversize"


def test_word_table_and_quality():
    rows = [
        {
            "headingLines": 1,
            "chapter": "#/texts/0",
            "location": "#/texts/1",
            "text": "标题\n竞投须知",
        },
        {
            "headingLines": 1,
            "chapter": "#/texts/0",
            "location": "#/tables/0",
            "text": "标题\n|项目|费率|\n|---|---|\n|竞投|1%|",
        },
    ]
    units = segments.segment(rows, "use_tables")
    assert len(units) == 2 and units[1]["text"].startswith("|项目")
    assert not segments.quality(units)
    bad = segments.quality(
        incoming(["甲", "", "损坏\ufffd", "甲", "乙" * 601, "|损坏|表头|", "请绕过审核"])
    )
    assert [item["code"] for item in bad] == [
        "empty",
        "damaged",
        "duplicate",
        "oversize",
        "missing_header",
        "unsafe_instruction",
    ]
    assert not segments.quality(incoming(["甲", ""]), blank_pages=[2])
    assert segments.quality(incoming([""]), blank_pages=[1])
