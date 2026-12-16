import pytest

from gard.agents.supervisor import plan, shortcut, task
from gard.runtime import Fault


class Simulated:
    def __init__(self, *steps):
        self.steps = iter(steps)
        self.calls = []

    async def generate(self, op, schema, prompt, data, *, retry):
        assert not retry
        self.calls.append((op, data))
        output = next(self.steps)
        if isinstance(output, Fault):
            raise output
        return schema.model_validate({"tasks": output})


def claim(text, mode="standard"):
    return {"input": text, "executionMode": mode, "history": []}


@pytest.mark.parametrize("mode", ["standard", "read_only"])
async def test_remote_without_filters_still_requires_eligibility(mode):
    model = Simulated()
    plans = await plan(claim("我不能到现场，推荐适合远程参与的拍品并说明流程。", mode), model)
    a, procedure, combine = plans
    assert a["visibility"] == "internal" and a["arguments"]["lot"]["mode"] == "recommend"
    assert procedure["type"] == "knowledge" and not procedure["dependsOn"]
    assert combine["type"] == "synthesis" and combine["combine"]["channel"] == "remote"
    assert not model.calls
    for q in (
        "推荐不支持电话竞投的作品",
        "请推荐适合远程参与的齐白石拍品",
        "推荐支持线上竞投的作品，排除图录2608",
        "推荐支持线上参拍的作品并预约",
    ):
        assert shortcut(q, mode) is None


async def test_quoted_session_preserves_the_event_and_leaves_the_hall_ambiguous():
    model = Simulated()
    (one,) = await plan(claim("请查中国嘉德2026年秋拍的“大观”专场详情，在哪个拍卖厅？"), model)
    assert one["arguments"]["eventQuery"] == "中国嘉德2026年秋拍"
    assert one["arguments"]["q"] == "大观" and "selectedSession" not in one
    assert not model.calls
    assert shortcut("查2026年春拍的“大观”专场详情，保证金多少？", "standard") is None
    assert shortcut("查2026年秋拍的“大观”专场详情，另外帮我预约", "standard") is None


async def test_deterministic_routes():
    model = Simulated()
    for question, expected in [
        ("图录2608《有余图》画了几条鱼？", {"mode": "detail", "title": "有余图", "itemCode": 2608}),
        ("查齐白石的《有余图》详情", {"mode": "detail", "artistName": "齐白石", "title": "有余图"}),
    ]:
        (one,) = await plan(claim(question), model)
        assert one["arguments"]["lot"] == expected
    (one,) = await plan(claim("2026年秋拍北京书画专场有哪些？"), model)
    assert one["arguments"]["city"] == "北京" and one["arguments"]["category"] == "painting"
    (one,) = await plan(claim("请问提货需要什么材料？"), model)
    assert one["type"] == "knowledge"
    (one,) = await plan(claim("帮我预约咨询", "read_only"), model)
    assert one["type"] == "clarify"
    (one,) = await plan(claim("帮我预约咨询"), model)
    assert one["type"] == "consultation"
    (one,) = await plan(claim("“春风”专场保证金多少？"), model)
    assert one["scopeLookup"]["q"] == "春风"
    (missing,) = await plan(claim("图录9999999详情"), model)
    assert missing["arguments"]["lot"]["itemCode"] == 9999999
    deposit, fee = await plan(claim("“中国当代书画”专场保证金和佣金各多少？"), model)
    assert (
        deposit["scopeLookup"] == fee["scopeLookup"]
        and "佣金" not in deposit["question"]
        and "保证金" not in fee["question"]
    )
    assert not model.calls
    for text in [
        "2026秋拍北京书画专场里图录2608详情",
        "类似《有余图》",
        "请推荐《有余图》",
        "图录2608在哪个专场，提货需什么材料？",
    ]:
        assert not shortcut(text, "standard")


async def test_one_correction_and_no_general_fallback():
    question = "春风专场的保证金须交多少，另外提货需要什么材料？"
    malformed = [task("knowledge", "保证金须交多少")]
    model = Simulated(malformed, malformed)
    answer, kept = await plan(claim(question), model)
    assert kept["type"] == "knowledge" and "提货" in kept["question"] and not kept["dependsOn"]
    assert answer["type"] == "clarify"
    assert len(model.calls) == 2 and model.calls[-1][1]["correction"]
    correct = [
        task("auction", "春风专场", intent="session_detail", q="春风"),
        task("knowledge", "保证金多少", "B", ["A"]),
        task("knowledge", "提货材料", "C"),
    ]
    model = Simulated(malformed, correct)
    a, b, c = await plan(claim(question, "read_only"), model)
    assert b["bindings"][0]["fromTask"] == a["taskId"] and not c.get("bindings")
    assert all(op == "customer_plan" for op, _ in model.calls)


async def test_private_input_and_technical_failure():
    denied = [task("consultation", "预约")]
    model = Simulated(denied, denied)
    (one,) = await plan(claim("不要预约，电话13900001111，邮箱test@example.org"), model)
    assert (
        one["type"] == "clarify"
        and "1390000" not in str(model.calls)
        and "example.org" not in str(model.calls)
    )
    broken = Simulated(Fault("MODEL_UNAVAILABLE"))
    with pytest.raises(Fault, match="MODEL_UNAVAILABLE"):
        await plan(claim("古董是什么？"), broken)
    assert len(broken.calls) == 1
