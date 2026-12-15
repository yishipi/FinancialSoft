import os
import time
from contextlib import asynccontextmanager
from datetime import date, datetime
from hmac import compare_digest
from typing import Annotated, Literal

import httpx
from fastapi import Depends, FastAPI, Header, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .cache import SingleflightTtlCache
from .errors import GatewayError, prefer_upstream_error
from .market_rules import SHANGHAI, TradingCalendar, parse_calendar_date, parse_configured_holidays
from .providers import WebMarketSources, overview_breadth
from .symbols import Symbol, parse_symbol


SymbolText = Annotated[str, StringConstraints(min_length=1, max_length=32)]
QuoteVendor = Literal["auto", "tencent"]
DailyVendor = Literal["auto", "tencent", "sina", "eastmoney", "sohu"]
DailyMode = Literal["raw", "qfq"]
IntradayPeriod = Literal["5m", "15m", "30m", "60m"]
IntradayVendor = Literal["auto", "eastmoney", "sina"]


class BatchRequest(BaseModel):
    """带市场标识的批量报价请求，限制单次上游负载。"""

    model_config = ConfigDict(extra="forbid")
    symbols: list[SymbolText] = Field(min_length=1, max_length=80)
    provider: QuoteVendor = "auto"


class CalendarRequest(BaseModel):
    holidays: Annotated[str, StringConstraints(max_length=2000)]


class ProviderHealth:
    """记录最近一次可判断的来源结果，单标缺价或历史缺柱不改变全局状态。"""

    def __init__(self, clock):
        self.clock = clock
        self.providers = {"tencent": {}, "sina": {}, "eastmoney": {}, "sohu": {}, "cninfo": {}}

    def record(self, vendor: str, capability: str, ready: bool):
        previous = self.providers[vendor].get(capability, {})
        attempted_at = self.clock()
        self.providers[vendor][capability] = {
            "ready": ready,
            "lastAttemptAt": attempted_at,
            "lastSuccessAt": attempted_at if ready else previous.get("lastSuccessAt"),
        }

    def snapshot(self) -> dict:
        return {
            vendor: {"upstreamVendor": vendor, "capabilities": dict(capabilities)}
            for vendor, capabilities in self.providers.items()
        }


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def create_app(*, clock=now_ms, transport=None, token: str | None = None, holidays=None,
               on_shutdown=None, cache_enabled: bool | None = None, capture_shadow_evidence: bool = False) -> FastAPI:
    """装配独立行情服务。返回的日 K 仅是单一来源候选窗口。"""
    configured_token = os.getenv("MARKET_GATEWAY_TOKEN", "") if token is None else token
    instance_id = os.getenv("MARKET_GATEWAY_INSTANCE", "")
    if holidays is None:
        holidays = parse_configured_holidays(os.getenv("MARKET_GATEWAY_HOLIDAYS", ""))
    calendar = TradingCalendar(holidays)
    use_cache = (transport is None) if cache_enabled is None else cache_enabled
    quote_ttl = float(os.getenv("MARKET_GATEWAY_QUOTE_CACHE_SEC", "2")) if use_cache else 0.0
    daily_ttl = float(os.getenv("MARKET_GATEWAY_DAILY_CACHE_SEC", "15")) if use_cache else 0.0
    overview_ttl = float(os.getenv("MARKET_GATEWAY_OVERVIEW_CACHE_SEC", "3")) if use_cache else 0.0
    flow_ttl = float(os.getenv("MARKET_GATEWAY_FLOW_CACHE_SEC", "5")) if use_cache else 0.0
    ann_ttl = float(os.getenv("MARKET_GATEWAY_ANN_CACHE_SEC", "300")) if use_cache else 0.0

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.started = time.monotonic()
        app.state.health = ProviderHealth(clock)
        app.state.cache = SingleflightTtlCache()
        async with httpx.AsyncClient(transport=transport, timeout=httpx.Timeout(4, connect=2)) as http:
            app.state.sources = WebMarketSources(http, clock, calendar, capture_shadow_evidence=capture_shadow_evidence)
            yield

    app = FastAPI(title="FinancialSoft 行情网关", lifespan=lifespan)

    def authorize(x_gateway_token: Annotated[str, Header()] = ""):
        if configured_token and not compare_digest(configured_token.encode(), x_gateway_token.encode()):
            raise GatewayError(401, "unauthorized", "行情网关令牌无效")

    def authorize_local_control(request: Request, token_header: str):
        host = request.client.host if request.client else ""
        if host not in ("127.0.0.1", "::1", "testclient"):
            raise GatewayError(403, "forbidden", "仅允许本机回环控制行情网关")
        if not configured_token or not compare_digest(configured_token.encode(), token_header.encode()):
            raise GatewayError(401, "unauthorized", "需要有效的行情网关令牌")

    async def load_upstream(request, key, ttl, vendor, capability, loader, *, ready=bool, cache_if=bool):
        """健康记录只跟随真实上游请求，同一次单飞也只记录一次。"""
        state = request.app.state
        cache = state.cache

        async def observe():
            try:
                value = await loader()
            except GatewayError as error:
                if error.affects_health and state.cache is cache:
                    state.health.record(vendor, capability, False)
                raise
            outcome = ready(value)
            if outcome is not None and state.cache is cache:
                state.health.record(vendor, capability, outcome)
            return value

        return await cache.get_or_load(key, ttl, observe, cache_if=cache_if)

    def recheck_quote(row, now):
        """保留结构拒绝结果，并按接口返回时点撤下缓存内已过期的观测。"""
        if row["quoteUnverified"]:
            return row
        observed = row.get("quoteObservedAt")
        if observed is not None and calendar.quote_is_current(datetime.fromtimestamp(observed / 1000, SHANGHAI), now):
            return row
        result = {**row, "quoteUnverified": True}
        if "qualityFlags" in row:
            result["qualityFlags"] = [*row["qualityFlags"], "stale_quote"]
        return result

    def response(data: dict, vendor: str | None = None, warnings: tuple[str, ...] = ()) -> dict:
        result = {"ok": True, "serverTime": clock(), "data": data}
        if vendor:
            result.update(source=f"gateway-{vendor}", upstreamVendor=vendor, degraded=bool(warnings), warnings=list(warnings))
        return result

    @app.exception_handler(GatewayError)
    async def gateway_error(_request: Request, error: GatewayError):
        return JSONResponse(status_code=error.status, content={
            "ok": False,
            "serverTime": clock(),
            "error": {"code": error.code, "message": str(error), "retryable": error.retryable},
        })

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, _error: RequestValidationError):
        return await gateway_error(request, GatewayError(400, "invalid_request", "请求参数格式或范围无效"))

    @app.get("/v1/health")
    async def health(request: Request, x_gateway_token: Annotated[str, Header()] = ""):
        if x_gateway_token:
            authorize(x_gateway_token)
        data = {
            "status": "ok",
            "uptimeSec": int(time.monotonic() - request.app.state.started),
            "providers": request.app.state.health.snapshot(),
        }
        if instance_id and configured_token and x_gateway_token:
            data["instanceId"] = instance_id
        return response(data)

    @app.put("/v1/calendar")
    async def update_calendar(payload: CalendarRequest, request: Request, x_gateway_token: Annotated[str, Header()] = ""):
        authorize_local_control(request, x_gateway_token)
        calendar.set_additional_holidays(parse_configured_holidays(payload.holidays))
        request.app.state.cache = SingleflightTtlCache()
        return response({"updated": True})

    @app.post("/v1/quotes/batch", dependencies=[Depends(authorize)])
    async def batch_quotes(payload: BatchRequest, request: Request):
        """返回每个请求标的的结果，明确无匹配不代表供应商故障。"""
        symbols = [requested_symbol(value) for value in payload.symbols]
        codes = [symbol.tencent_code for symbol in symbols]
        if len(set(codes)) != len(codes):
            raise GatewayError(400, "invalid_request", "批量请求不能重复提交同一证券")
        vendor = "tencent" if payload.provider == "auto" else payload.provider
        cache_key = f"quotes:{vendor}:{','.join(sorted(codes))}"
        cached_items = await load_upstream(request, cache_key, quote_ttl, vendor, "quotes",
            lambda: request.app.state.sources.quotes(symbols), ready=quote_health,
            cache_if=lambda rows: quote_health(rows) is True)
        by_code = {item["tencentCode"]: item for item in cached_items}
        now = request.app.state.sources.current_time()
        items = [recheck_quote(by_code[code], now) for code in codes if code in by_code]
        found = {item["tencentCode"] for item in items}
        missing = [code for code in codes if code not in found]
        warnings = []
        if missing:
            warnings.append("missing_symbols")
        if any(item["quoteUnverified"] or not item["nameVerified"] for item in items):
            warnings.append("unverified_quotes_or_names")
        return response({"items": items, "missing": missing}, vendor, tuple(warnings))

    @app.get("/v1/kline/daily", dependencies=[Depends(authorize)])
    async def daily_kline(
        request: Request,
        symbol: Annotated[str, Query(min_length=1, max_length=32)],
        mode: DailyMode = "raw",
        limit: Annotated[int, Query(ge=2, le=800)] = 300,
        provider: DailyVendor = "auto",
        through: Annotated[str | None, Query(pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")] = None,
    ):
        """筛选指定价格口径和交易日都满足的日 K 候选。"""
        instrument = requested_symbol(symbol)
        sources = request.app.state.sources
        required_date = validate_through(through, sources.current_date(), calendar)
        if instrument.kind == "index" and mode == "qfq":
            raise GatewayError(400, "unsupported_mode", "指数仅提供不复权日 K")
        if provider == "sina" and not supports_sina(instrument, mode):
            raise GatewayError(400, "unsupported_mode", "新浪仅提供沪深不复权日 K")
        if provider == "sohu" and not supports_sohu(instrument, mode):
            raise GatewayError(400, "unsupported_mode", "搜狐仅提供沪深个股不复权日 K")
        candidates = [provider] if provider != "auto" else ["tencent"]
        if provider == "auto" and supports_sina(instrument, mode):
            candidates.append("sina")
        capability = f"daily:{mode}"
        failure = None
        for vendor in candidates:
            cache_key = f"daily:{vendor}:{instrument.tencent_code}:{mode}:{limit}:{required_date}"
            try:
                bars = await load_upstream(request, cache_key, daily_ttl, vendor, capability,
                    lambda v=vendor: sources.daily(v, instrument, mode, limit, required_date), ready=available_if_present)
            except GatewayError as error:
                failure = prefer_upstream_error(failure, error)
                continue
            if bars:
                return response({
                    **instrument.fields(),
                    "source": f"gateway-{vendor}",
                    "upstreamVendor": vendor,
                    "mode": mode,
                    "lastBarDate": bars[-1]["date"],
                    "bars": bars,
                }, vendor)
        if failure:
            raise failure
        raise GatewayError(502, "data_missing", "未取得满足日期和价格口径要求的日 K", affects_health=False)

    @app.get("/v1/kline/intraday", dependencies=[Depends(authorize)])
    async def intraday_kline(
        request: Request,
        symbol: Annotated[str, Query(min_length=1, max_length=32)],
        period: IntradayPeriod = "30m",
        limit: Annotated[int, Query(ge=10, le=800)] = 240,
        provider: IntradayVendor = "auto",
    ):
        """返回单源不复权分钟 K 候选窗口，auto 模式下东财失败时沪深自动切换新浪。"""
        instrument = requested_symbol(symbol)
        if provider == "sina" and instrument.market not in ("SH", "SZ"):
            raise GatewayError(400, "unsupported_mode", "新浪仅提供沪深分钟 K")
        candidates = [provider] if provider != "auto" else ["eastmoney"]
        if provider == "auto" and instrument.market in ("SH", "SZ"):
            candidates.append("sina")
        failure = None
        for vendor in candidates:
            cache_key = f"intraday:{vendor}:{instrument.tencent_code}:{period}:{limit}"
            try:
                bars = await load_upstream(request, cache_key, daily_ttl, vendor, "intraday",
                    lambda v=vendor: request.app.state.sources.intraday(v, instrument, period, limit), ready=available_if_present)
            except GatewayError as error:
                failure = prefer_upstream_error(failure, error)
                continue
            if bars:
                return response({
                    **instrument.fields(),
                    "source": f"gateway-{vendor}",
                    "upstreamVendor": vendor,
                    "period": period,
                    "lastTs": bars[-1]["ts"],
                    "bars": bars,
                }, vendor)
        if failure:
            raise failure
        raise GatewayError(502, "data_missing", "未取得满足要求的分钟 K", affects_health=False)

    @app.get("/v1/market/overview", dependencies=[Depends(authorize)])
    async def market_overview(request: Request):
        """大盘核心指数快照与沪深涨跌平广度。"""
        def overview_current(payload):
            return any(not item["quoteUnverified"] for item in payload["indices"])

        data = await load_upstream(request, "overview:eastmoney", overview_ttl, "eastmoney", "overview",
            request.app.state.sources.eastmoney_overview, ready=overview_current, cache_if=overview_current)
        now = request.app.state.sources.current_time()
        indices = [recheck_quote(item, now) for item in data["indices"]]
        data = {"indices": indices, "breadth": overview_breadth(indices)}
        warnings = []
        if not data.get("breadth"):
            warnings.append("missing_breadth")
        if any(item.get("quoteUnverified") for item in data.get("indices", [])):
            warnings.append("unverified_indices")
        return response(data, "eastmoney", tuple(warnings))

    @app.get("/v1/fund-flow", dependencies=[Depends(authorize)])
    async def fund_flow(
        request: Request,
        symbol: Annotated[str, Query(min_length=1, max_length=32)],
    ):
        """单标分钟级主力资金净流入。"""
        instrument = requested_symbol(symbol)
        cache_key = f"fundflow:eastmoney:{instrument.tencent_code}"
        data = await load_upstream(request, cache_key, flow_ttl, "eastmoney", "fundFlow",
            lambda: request.app.state.sources.eastmoney_fund_flow(instrument), ready=available_if_present)
        if data is None or recheck_quote(data, request.app.state.sources.current_time())["quoteUnverified"]:
            raise GatewayError(502, "data_missing", "暂无可用的主力资金流数据", affects_health=False)
        return response(data, "eastmoney")

    @app.get("/v1/announcements", dependencies=[Depends(authorize)])
    async def announcements(
        request: Request,
        symbol: Annotated[str, Query(min_length=1, max_length=32)],
        limit: Annotated[int, Query(ge=1, le=20)] = 6,
    ):
        """公司公告优先东财，沪深股票可回退巨潮。"""
        instrument = requested_symbol(symbol)
        if instrument.kind == "index":
            raise GatewayError(400, "unsupported_mode", "指数不提供公司公告", affects_health=False)
        sources = request.app.state.sources
        candidates = [("eastmoney", sources.eastmoney_announcements)]
        if instrument.kind == "stock" and instrument.market in ("SH", "SZ"):
            candidates.append(("cninfo", sources.cninfo_announcements))
        failure = None
        for vendor, load in candidates:
            try:
                items = await load_upstream(request, f"ann:{vendor}:{instrument.tencent_code}:{limit}",
                    ann_ttl, vendor, "announcements", lambda: load(instrument, limit),
                    ready=lambda _: True, cache_if=lambda _: True)
            except GatewayError as error:
                failure = prefer_upstream_error(failure, error)
                continue
            return response({**instrument.fields(), "upstreamVendor": vendor, "items": items}, vendor)
        raise failure

    @app.post("/v1/shutdown")
    async def shutdown(request: Request, x_gateway_token: Annotated[str, Header()] = ""):
        """仅接受带一次性令牌的本机回环停机指令，用于 Windows 下优雅退出。"""
        authorize_local_control(request, x_gateway_token)
        if callable(on_shutdown):
            on_shutdown()
        return JSONResponse(status_code=202, content=response({"shuttingDown": True}))

    return app


def requested_symbol(value: str) -> Symbol:
    try:
        return parse_symbol(value)
    except ValueError as error:
        raise GatewayError(400, "invalid_symbol", str(error)) from None


def supports_sina(symbol: Symbol, mode: str) -> bool:
    return mode == "raw" and symbol.market in ("SH", "SZ")


def supports_sohu(symbol: Symbol, mode: str) -> bool:
    return mode == "raw" and symbol.market in ("SH", "SZ") and symbol.kind == "stock"


def available_if_present(rows):
    return True if rows else None


def quote_health(rows):
    if any(not row["quoteUnverified"] for row in rows):
        return True
    bad = {"invalid_ohlc", "outside_reported_limits", "outside_exchange_limits", "invalid_volume"}
    if rows and all(bad.intersection(row["qualityFlags"]) for row in rows):
        return False
    return None


def validate_through(value: str | None, today: date, calendar: TradingCalendar) -> str:
    """指定日 K 日期必须是截至今天的有效交易日。"""
    if value is None:
        return ""
    required = parse_calendar_date(value)
    if required is None:
        raise GatewayError(400, "invalid_request", "日 K 指定日期必须是有效日期")
    if required > today:
        raise GatewayError(400, "invalid_request", "日 K 指定日期不能晚于当前交易日历日期")
    if not calendar.is_open_day(required):
        raise GatewayError(400, "invalid_request", "日 K 指定日期是休市日")
    return value


app = create_app()
