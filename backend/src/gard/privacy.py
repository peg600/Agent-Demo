import re
import unicodedata

# Keep catalogue keys and dates intact when masking adjacent phone digits in model history.
_PROTECTED = re.compile(
    r"((?:demo-[a-z0-9-]{1,70}|gd-\d{4}-[a-z]{2}\d{3}(?:-\d{3}-\d{3})?)|(?:19|20)\d{2}-\d{2}-\d{2})",
    re.IGNORECASE,
)
_PHONE = re.compile(r"(?:\+\s*)?\(?\d[\d ().‐‑–-]*\d")


# Drop private labels even when the field is malformed and cannot be parsed as a
# phone or email. Exclude the value up to the next sentence, not unrelated text.
_PERSONAL = re.compile(
    r"(?:我叫|叫我|我姓|我的姓名|我的名字|我的称呼|我的微信|我的邮箱|我的手机|我的号码"
    r"|(?:姓名|联系人|手机号|电话|联系电话|联系方式|电子邮箱|邮箱|微信号?|通讯地址)"
    r"\s*(?:[:：=]|是|为|改为|改成))\s*[^，,。！？；;!?\n]+",
    re.IGNORECASE,
)


def redact(text):
    value = unicodedata.normalize("NFKC", text)
    value = _PERSONAL.sub("[个人信息]", value)
    value = re.sub(r"[^\s,，。！？；：、!?<>:]+@[^\s,，。！？；：、!?<>:]+", "[联系方式]", value)

    def mask(match):
        span = match.group()
        return "[联系方式]" if len(re.sub(r"\D", "", span)) >= 7 else span

    safe = "".join(
        part if index % 2 else _PHONE.sub(mask, part)
        for index, part in enumerate(_PROTECTED.split(value))
    )
    return safe if "[联系方式]" in safe or "[个人信息]" in safe else text


async def model_history(db, key, seq):
    # Never fall back from a form response to its original message body. Even
    # unrecognized values, free text and confirmation messages stay out of history.
    rows = await (
        await db.execute(
            """SELECT m.role,m.chat_follow_up,coalesce(m.chat_follow_up,m.content) AS content
            FROM app.messages m JOIN app.workflow_runs r
                ON r.id=m.run_id AND r.conversation_id=m.conversation_id
            WHERE m.conversation_id=%s AND m.sequence<%s AND (
                (m.role='user' AND m.chat_follow_up IS NOT NULL)
                OR (m.output_key='final'
                    AND NOT EXISTS (SELECT FROM app.form_drafts d WHERE d.run_id=r.id)
                    AND NOT EXISTS (SELECT FROM app.workflow_tasks t WHERE t.run_id=r.id
                          AND t.plan->>'type'='consultation')
                    AND ((m.role='user' AND m.id=r.user_message_id)
                        OR (m.role='assistant' AND m.sources='[]'::jsonb AND NOT EXISTS (
                            SELECT FROM app.workflow_tasks t WHERE t.run_id=r.id AND t.result->'data' ? 'lots'
                        ))))
            ) ORDER BY m.sequence DESC LIMIT 20""",
            (key, seq),
        )
    ).fetchall()
    result = []
    remaining = 20000
    for row in rows:
        sanitized = redact(row["content"])
        if row["chat_follow_up"] is not None and sanitized != row["content"]:
            continue
        raw = sanitized.encode("utf-16-le")[: 2 * min(remaining, 4000)]
        content = raw.decode("utf-16-le", errors="ignore")
        if content:
            result.append({"role": row["role"], "content": content})
            remaining -= len(raw) // 2
    return list(reversed(result))
