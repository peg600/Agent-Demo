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
