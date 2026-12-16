"""Structured Responses API. Only the runtime may retry a request."""

import json
import os
from urllib.parse import urlsplit

import httpx
from pydantic import TypeAdapter

from gard.runtime import Fault


class DeepSeek:
    def __init__(self, *, transport=None):
        self.base = os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com").rstrip("/")
        url = urlsplit(self.base)
        if self.base != "https://api.deepseek.com" and (
            url.hostname not in {"127.0.0.1", "localhost", "::1"}
            or url.username
            or url.password
            or url.path
            or url.query
            or url.fragment
            or url.scheme not in {"http", "https"}
        ):
            raise Fault("AGENT_CONFIG")
        self.transport = transport

    async def generate(self, name, schema, system, data, *, max_tokens, usage):
        token = os.getenv("DEEPSEEK_API_KEY", "").strip()
        if not token or not token.isascii() or not token.isprintable() or " " in token:
            raise Fault("MODEL_NOT_CONFIGURED")
        body = {
            "model": os.getenv("DEEPSEEK_CHAT_MODEL") or "deepseek-flash",
            "input": json.dumps(data, ensure_ascii=False, separators=(",", ":")),
            "instructions": system,
            "reasoning": {
                "effort": "high"
                if name in {"customer_plan", "customer_plan_v2", "grounded_answer"}
                else "none"
            },
            "text": {
                "format": {
                    "type": "json_schema",
                    "name": name,
                    "schema": TypeAdapter(schema).json_schema(),
                }
            },
            "max_output_tokens": max_tokens,
        }
        try:
            async with httpx.AsyncClient(
                timeout=60, trust_env=False, transport=self.transport, follow_redirects=False
            ) as client:
                response = await client.post(
                    self.base + "/responses",
                    json=body,
                    headers={"Authorization": "Bearer " + token},
                )
        except httpx.TransportError:
            raise Fault("MODEL_UNAVAILABLE", retryable=True) from None
        if not response.is_success:
            raise Fault(
                "MODEL_UNAVAILABLE", retryable=response.status_code in (408, 500, 502, 503, 504)
            )
        try:
            payload = response.json()
            tokens = payload.get("usage") or {}
            for key in ("input_tokens", "output_tokens", "total_tokens"):
                if type(tokens.get(key)) is int and tokens[key] >= 0:
                    usage[key] = tokens[key]
            (message,) = [m for m in payload["output"] if m["type"] == "message"]
            if (
                message["status"] != "completed"
                or payload["status"] != "completed"
                or message["role"] != "assistant"
                or not all(p["type"] == "output_text" for p in message["content"])
            ):
                raise ValueError
            return json.loads("".join(p["text"] for p in message["content"]))
        except (TypeError, ValueError, KeyError, AttributeError):
            raise Fault("MODEL_OUTPUT") from None
