import json
import re
import unicodedata
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from importlib.resources import files

from .symbols import Symbol


SHANGHAI = timezone(timedelta(hours=8), "Asia/Shanghai")
RULES = json.loads(files(__package__).joinpath("market_rules.json").read_text(encoding="utf-8"))
EXCHANGE_HOLIDAYS = frozenset(date.fromisoformat(value) for value in RULES["holidays"])
TICKS = {kind: Decimal(str(value)) for kind, value in RULES["ticks"].items()}
LIMITS = RULES["limits"]


class TradingCalendar:
    """统一校验上海交易日期和报价时效，支持额外配置的休市日。"""

    def __init__(self, additional_holidays=()):
        self.set_additional_holidays(additional_holidays)

    def set_additional_holidays(self, holidays):
        self.holidays = EXCHANGE_HOLIDAYS.union(holidays)

    def is_open_day(self, day: date) -> bool:
        return day.weekday() < 5 and day not in self.holidays

    def quote_is_current(self, observed: datetime, now: datetime) -> bool:
        if observed > now + timedelta(seconds=60):
            return False
        day, current_minute = now.date(), trading_minute(now)
        minute = trading_minute(observed)
        if current_minute < 555 or not self.is_open_day(day):
            day -= timedelta(days=1)
            while not self.is_open_day(day):
                day -= timedelta(days=1)
            return observed.date() == day and minute >= 900
        if observed.date() != day:
            return False
        if current_minute < 570:
            return minute >= 565 if current_minute >= 565 else minute >= 555 and current_minute - minute <= 5
        if current_minute >= 900:
            return minute >= 900
        return minute >= 565 and elapsed_minutes(current_minute) - elapsed_minutes(minute) <= 5


def parse_calendar_date(value: str) -> date | None:
    """只接受有效的 YYYY-MM-DD 日期。"""
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.isoformat() == value else None


def parse_configured_holidays(value: str) -> set[date]:
    """按 Node 的分隔符读取休市配置，忽略拼写有误的项目。"""
    return {day for part in re.split(r"[\s,;，；]+", value) if (day := parse_calendar_date(part)) is not None}


def trading_minute(value: datetime) -> int:
    return value.hour * 60 + value.minute


def elapsed_minutes(value: int) -> int:
    return max(0, min(120, value - 570)) + max(0, min(120, value - 780))


def exchange_limits(symbol: Symbol, name: str | None, day: str, previous: float) -> tuple[float, float] | None:
    """使用交易所最小报价单位计算有效涨跌停，ST 资格仍由业务消费方处理。"""
    if symbol.kind == "index" or (symbol.kind == "stock" and is_restricted_stock(name)):
        return None
    rate = LIMITS["defaultRate"]
    if symbol.kind == "etf":
        since = LIMITS["fundSpecialSince"].get(symbol.code)
        if since and day >= since:
            rate = LIMITS["fundSpecialRate"]
    elif symbol.market == "BJ":
        rate = LIMITS["beijingRate"]
    elif symbol.code.startswith(("688", "689")):
        rate = LIMITS["starRate"]
    elif symbol.code.startswith(("300", "301")) and day >= LIMITS["reformDate"]:
        rate = LIMITS["growthRate"]
    tick = TICKS[symbol.kind]
    previous_ticks = int((Decimal(str(previous)) / tick).to_integral_value(rounding=ROUND_HALF_UP))
    lower = (previous_ticks * (100 - rate) + 50) // 100
    upper = (previous_ticks * (100 + rate) + 50) // 100
    return float(lower * tick), float(upper * tick)


def is_restricted_stock(name: str | None) -> bool:
    normalized = "".join(unicodedata.normalize("NFKC", name or "").split())
    return bool(re.search(r"^(?:(?:XD|XR|DR))*S?\*?ST|退市|退$", normalized, re.IGNORECASE))
