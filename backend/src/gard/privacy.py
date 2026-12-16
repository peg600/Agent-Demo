import re
import unicodedata

# Keep catalogue keys and dates intact when masking adjacent phone digits in model history.
_PROTECTED = re.compile(
    r"((?:demo-[a-z0-9-]{1,70}|gd-\d{4}-[a-z]{2}\d{3}(?:-\d{3}-\d{3})?)|(?:19|20)\d{2}-\d{2}-\d{2})",
    re.IGNORECASE,
)
_PHONE = re.compile(r"(?:\+\s*)?\(?\d[\d ().‐‑–-]*\d")


def redact(text):
    value = unicodedata.normalize("NFKC", text)
    value = re.sub(r"[^\s,，。！？；：、!?<>:]+@[^\s,，。！？；：、!?<>:]+", "[联系方式]", value)

    def mask(match):
        span = match.group()
        return "[联系方式]" if len(re.sub(r"\D", "", span)) >= 7 else span

    safe = "".join(
        part if index % 2 else _PHONE.sub(mask, part)
        for index, part in enumerate(_PROTECTED.split(value))
    )
    return safe if "[联系方式]" in safe else text


async def model_history(db, key, seq):
    rows = await (await db.execute(
        """SELECT role,coalesce(chat_follow_up,content) AS content FROM app.messages m
        WHERE conversation_id=%s AND sequence<%s AND role IN ('user','assistant')
        AND (role='user' OR (sources='[]'::jsonb AND NOT EXISTS (
            SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=m.run_id AND t.result->'data' ? 'lots'
        ))) ORDER BY sequence DESC LIMIT 20""",
        (key, seq),
    )).fetchall()
    result = []
    remaining = 20000
    for row in rows:
        raw = redact(row["content"]).encode("utf-16-le")[: 2 * min(remaining, 4000)]
        content = raw.decode("utf-16-le", errors="ignore")
        if content:
            result.append({"role": row["role"], "content": content})
            remaining -= len(raw) // 2
    return list(reversed(result))
