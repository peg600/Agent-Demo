"""Wire types shared by the API and both workers. Only query strings coerce."""

import re
from datetime import date, datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import AfterValidator, BaseModel, BeforeValidator, ConfigDict, Field
from pydantic.alias_generators import to_camel


class WireModel(BaseModel):
    model_config = ConfigDict(
        strict=True,
        extra="forbid",
        alias_generator=to_camel,
        validate_by_alias=True,
        validate_by_name=False,
        serialize_by_alias=True,
        allow_inf_nan=False,
        hide_input_in_errors=True,
    )

    def model_post_init(self, context):
        # Zod default(...) materializes the key. Optional fields without a
        # default remain absent, including explicit nulls in partial updates.
        for name, field in type(self).model_fields.items():
            if not field.is_required() and (field.default_factory or field.default is not None):
                self.model_fields_set.add(name)

    def wire(self) -> dict:
        """Preserve explicit nulls (especially patches) and omit absent fields."""
        return self.model_dump(by_alias=True, mode="json", exclude_unset=True)


def _defined(value):
    if value is None:
        raise ValueError("Omit an absent optional field instead of passing null")
    return value


# Zod optional() differs from nullable() and nullish(). Defaults skip validation.
type OptionalField[T] = Annotated[T | None, AfterValidator(_defined)]


def utf16_length(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def text(limit: int, minimum: int = 1, *, trim: bool = False):
    def validate(value: str) -> str:
        if trim:
            value = value.strip(
                "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
            )
        if not minimum <= utf16_length(value) <= limit:
            raise ValueError(f"Expected {minimum} to {limit} UTF-16 units")
        return value

    return Annotated[str, AfterValidator(validate)]


def _instant(value: str) -> str:
    if not re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?(Z|[+-][0-9]{2}:[0-5][0-9])",
        value,
    ):
        raise ValueError("Expected an ISO timestamp with offset")
    datetime.fromisoformat(value)
    return value


def _day(value: str) -> str:
    if date.fromisoformat(value).isoformat() != value:
        raise ValueError("Expected YYYY-MM-DD")
    return value


def _url(value: str) -> str:
    parts = urlsplit(value)
    if (
        parts.scheme not in {"http", "https"}
        or not parts.hostname
        or any(c.isspace() for c in parts.netloc)
    ):
        raise ValueError("Expected a source URL")
    _ = parts.port
    return value


def _query_number(value):
    if isinstance(value, str) and re.fullmatch("[0-9]{1,16}", value):
        return int(value)
    return value


def _true(value):
    if value is not True:
        raise ValueError("Expected literal true")
    return value


def _v2(value):
    if type(value) is not int or value != 2:
        raise ValueError("Unknown schema version")
    return value


def query_number(lo: int, hi: int):
    return Annotated[int, Field(ge=lo, le=hi), BeforeValidator(_query_number)]


TrueFlag = Annotated[Literal[True], BeforeValidator(_true)]
V2 = Annotated[Literal[2], BeforeValidator(_v2)]
Uuid = Annotated[
    str,
    Field(
        pattern=r"(?i)^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    ),
]
TaskId = Annotated[str, Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,39}$")]
AuctionId = Annotated[
    str,
    Field(
        pattern=r"^(?:demo-[a-z0-9-]{1,70}|gd-[0-9]{4}-[a-z]{2}[0-9]{3}(?:-[0-9]{3}-[0-9]{3})?)$"
    ),
]
Instant = Annotated[str, AfterValidator(_instant)]
Day = Annotated[str, AfterValidator(_day)]
HttpUrl = Annotated[str, AfterValidator(_url)]
Positive = Annotated[int, Field(gt=0, le=2**53 - 1)]
Nonnegative = Annotated[int, Field(ge=0, le=2**53 - 1)]
LotId = Annotated[str, Field(pattern=r"^[1-9][0-9]{0,29}$")]
Digest = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
