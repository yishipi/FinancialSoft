import asyncio
import json
import math
import re
from datetime import date, datetime, timedelta

import httpx

from .errors import GatewayError, InvalidUpstreamData, prefer_upstream_error
from .cache import SingleflightTtlCache
from .market_rules import RULES, SHANGHAI, TICKS, TradingCalendar, exchange_limits, parse_calendar_date, trading_minute
from .symbols import Symbol


TENCENT_HEADERS = {"Referer": "https://gu.qq.com/"}
EM_HEADERS = {
    "Referer": "https://quote.eastmoney.com/",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
}
CNINFO_HEADERS = {
    "Referer": "https://www.cninfo.com.cn/",
    "User-Agent": EM_HEADERS["User-Agent"],
}
TENCENT_DAILY = (
    "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get",
    "https://ifzq.gtimg.cn/appstock/app/fqkline/get",
)
SINA_DAILY = "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData"
MAX_SINA_DAILY_BARS = 800
EM_KLINE = "https://push2his.eastmoney.com/api/qt/stock/kline/get"
EM_ULIST = "https://push2.eastmoney.com/api/qt/ulist.np/get"
EM_FFLOW = "https://push2.eastmoney.com/api/qt/stock/fflow/kline/get"
EM_NOTICES = "https://np-anotice-stock.eastmoney.com/api/security/ann"
SOHU_DAILY = "https://q.stock.sohu.com/hisHq"
CNINFO_ANN = "https://www.cninfo.com.cn/new/hisAnnouncement/query"
CNINFO_COMPANIES = "https://www.cninfo.com.cn/new/data/szse_stock.json"
CORE_INDEX_SECIDS = tuple(RULES["coreIndexSecids"])
INTRADAY_KLT = {"5m": 5, "15m": 15, "30m": 30, "60m": 60}
INTRADAY_TS = re.compile(r"^([0-9]{4}-[0-9]{2}-[0-9]{2})[ T]([01][0-9]|2[0-3]):([0-5][0-9])(?::00)?$")
QUOTE_LINE = re.compile(r'^v_((?:sh|sz|bj)[0-9]{6})="([^"\r\n]*)";\s*$', re.MULTILINE)
NO_QUOTE = re.compile(r'\s*v_pv_none_match="1";\s*')


class WebMarketSources:
    """抓取并校验网页行情，保留实际供应商和来源原始时间。"""

    def __init__(self, http: httpx.AsyncClient, clock, calendar: TradingCalendar, *, capture_shadow_evidence: bool = False):
        self.http = http
        self.clock = clock
        self.calendar = calendar
        self.capture_shadow_evidence = capture_shadow_evidence
        self._em_sem = asyncio.Semaphore(3)
        self._cninfo_catalog = SingleflightTtlCache(max_entries=1)

    async def quotes(self, symbols: list[Symbol]) -> list[dict]:
        """区分腾讯明确无匹配的正常响应与无法解析的响应。"""
        by_code = {symbol.tencent_code: symbol for symbol in symbols}
        url = "https://qt.gtimg.cn/q=" + ",".join(by_code)
        response = await self.get(url, headers=TENCENT_HEADERS)
        received_at = self.clock()
        items = {}
        seen = set()
        body = response.content.decode("gb18030", errors="replace")
        recognized = bool(NO_QUOTE.fullmatch(body))
        for code, payload in QUOTE_LINE.findall(body):
            if code not in by_code:
                continue
            if code in seen:
                items.pop(code, None)
                continue
            seen.add(code)
            fields = payload.split("~")
            if not payload:
                recognized = True
            if len(fields) >= 35 and fields[2] == by_code[code].code:
                recognized = True
                items[code] = tencent_quote(by_code[code], fields, received_at, self.calendar)
        if not recognized:
            raise GatewayError(502, "provider_unavailable", "腾讯批量报价响应无法解析")
        return [items[code] for code in by_code if code in items]

    async def daily(self, vendor: str, symbol: Symbol, mode: str, limit: int, through: str) -> list[dict]:
        """返回实际覆盖所需日期的单源日 K 候选窗口。"""
        if vendor == "tencent":
            return await self.tencent_daily(symbol, mode, limit, through)
        if vendor == "eastmoney":
            return await self.eastmoney_daily(symbol, mode, limit, through)
        if vendor == "sohu":
            return await self.sohu_daily(symbol, limit, through)
        return await self.sina_daily(symbol, limit, through)

    async def sina_daily(self, symbol: Symbol, limit: int, through: str) -> list[dict]:
        """补足新浪尾部窗口，再截取指定交易日及以前的日 K。"""
        today = self.current_date()
        end_day = date.fromisoformat(through) if through else today
        fetch_limit = limit
        day = today
        while day > end_day and fetch_limit <= MAX_SINA_DAILY_BARS:
            fetch_limit += self.calendar.is_open_day(day)
            day -= timedelta(days=1)
        if fetch_limit > MAX_SINA_DAILY_BARS:
            return []
        response = await self.get(SINA_DAILY, headers={"Referer": "https://finance.sina.com.cn/"}, params={
            "symbol": symbol.tencent_code, "scale": 240, "ma": "no", "datalen": fetch_limit,
        })
        payload = json_body(response)
        if payload is None:
            return []
        if not isinstance(payload, list):
            raise InvalidUpstreamData("新浪日 K 响应无法解析")
        keys = ("day", "open", "close", "high", "low", "volume")
        rows = [[row.get(key) for key in keys] if isinstance(row, dict) else None for row in payload]
        bars = daily_bars(rows, len(rows), calendar=self.calendar, not_after=today, volume_divisor=100)
        window = [bar for bar in bars if bar["date"] <= end_day.isoformat()][-limit:]
        return window if covers_date(window, through) else []

    async def eastmoney_daily(self, symbol: Symbol, mode: str, limit: int, through: str) -> list[dict]:
        """东方财富直连日 K，覆盖沪深与北交所不复权及股票/ETF 前复权。"""
        payload = await self.eastmoney_json(EM_KLINE, {
                "secid": symbol.secid,
                "fields1": "f1,f2,f3,f4,f5,f6",
                "fields2": "f51,f52,f53,f54,f55,f56",
                "klt": 101,
                "fqt": 1 if mode == "qfq" else 0,
                "lmt": limit,
                "end": through.replace("-", "") if through else "20500101",
        })
        data = eastmoney_symbol_data(payload, symbol)
        if data is None:
            return []
        klines = data.get("klines")
        if klines is None:
            return []
        if not isinstance(klines, list):
            raise InvalidUpstreamData("东财日 K 序列格式无效")
        rows = [parse_em_kline_row(line) for line in klines]
        end_day = date.fromisoformat(through) if through else self.current_date()
        bars = daily_bars(rows, limit, calendar=self.calendar, not_after=end_day)
        return bars if covers_date(bars, through) else []

    async def sohu_daily(self, symbol: Symbol, limit: int, through: str) -> list[dict]:
        """以指定交易日为窗口终点读取搜狐沪深不复权日 K。"""
        end_day = date.fromisoformat(through) if through else self.current_date()
        start_day = end_day - timedelta(days=max(limit * 2 + 30, 120))
        payload = json_body(await self.get(SOHU_DAILY, headers={"Referer": "https://q.stock.sohu.com/"}, params={
            "code": f"cn_{symbol.code}",
            "start": start_day.strftime("%Y%m%d"),
            "end": end_day.strftime("%Y%m%d"),
            "stat": 0,
            "order": "A",
            "period": "d",
            "rt": "json",
        }), encoding="gb18030")
        if not payload or payload == {}:
            return []
        if not isinstance(payload, list) or not isinstance(payload[0], dict):
            raise InvalidUpstreamData("搜狐日 K 响应无法解析")
        result = payload[0]
        if result.get("code") != f"cn_{symbol.code}" or isinstance(result.get("status"), bool):
            raise InvalidUpstreamData("搜狐日 K 证券身份或状态不符")
        if result.get("status") not in (0, "0"):
            return []
        hq = result.get("hq")
        if not isinstance(hq, list):
            return []
        rows = []
        for row in hq:
            if not isinstance(row, list) or len(row) < 8:
                raise InvalidUpstreamData("搜狐日 K 响应包含格式无效的柱")
            # 搜狐列序：[date, open, close, change, pct, low, high, volume, ...]
            rows.append([row[0], row[1], row[2], row[6], row[5], row[7]])
        bars = daily_bars(rows, limit, calendar=self.calendar, not_after=end_day)
        return bars if covers_date(bars, through) else []

    async def eastmoney_intraday(self, symbol: Symbol, period: str, limit: int) -> list[dict]:
        """东方财富分钟 K（不复权），按交易日历与开市时段校验每根柱。"""
        klt = INTRADAY_KLT[period]
        payload = await self.eastmoney_json(EM_KLINE, {
                "secid": symbol.secid,
                "fields1": "f1,f2,f3",
                "fields2": "f51,f52,f53,f54,f55,f56",
                "klt": klt,
                "fqt": 0,
                "lmt": limit,
                "end": "20500101",
        })
        data = eastmoney_symbol_data(payload, symbol)
        if data is None:
            return []
        klines = data.get("klines")
        if klines is None:
            return []
        if not isinstance(klines, list):
            raise InvalidUpstreamData("东财分钟 K 序列格式无效")
        rows = [line.split(",") if isinstance(line, str) else None for line in klines]
        return intraday_bars(rows, limit, period, calendar=self.calendar, now=self.current_time())

    async def sina_intraday(self, symbol: Symbol, period: str, limit: int) -> list[dict]:
        """新浪沪深分钟 K（不复权），作为分钟 K 独立备源。"""
        scale = INTRADAY_KLT[period]
        payload = json_body(await self.get(SINA_DAILY, headers={"Referer": "https://finance.sina.com.cn/"}, params={
            "symbol": symbol.tencent_code,
            "scale": scale,
            "ma": "no",
            "datalen": limit,
        }))
        if payload is None:
            return []
        if not isinstance(payload, list):
            raise InvalidUpstreamData("新浪分钟 K 响应无法解析")
        rows = []
        for row in payload:
            if not isinstance(row, dict):
                raise InvalidUpstreamData("新浪分钟 K 响应包含格式无效的柱")
            vol = numeric(row.get("volume"))
            rows.append([row.get("day"), row.get("open"), row.get("close"), row.get("high"),
                         row.get("low"), vol / 100 if vol is not None else None])
        return intraday_bars(rows, limit, period, calendar=self.calendar, now=self.current_time())

    async def intraday(self, vendor: str, symbol: Symbol, period: str, limit: int) -> list[dict]:
        if vendor == "sina":
            return await self.sina_intraday(symbol, period, limit)
        return await self.eastmoney_intraday(symbol, period, limit)

    async def eastmoney_overview(self) -> dict:
        """五大核心指数快照与沪深两市涨跌平广度。"""
        payload = await self.eastmoney_json(EM_ULIST, {
            "fltt": 2,
            "invt": 2,
            "secids": ",".join(CORE_INDEX_SECIDS),
            "fields": "f2,f3,f4,f5,f6,f12,f13,f14,f15,f16,f17,f18,f104,f105,f106,f124",
        })
        diff = payload.get("data", {}).get("diff") if isinstance(payload, dict) and isinstance(payload.get("data"), dict) else None
        if not isinstance(diff, list) or not diff:
            raise GatewayError(502, "provider_unavailable", "东财大盘全景响应为空")
        received_at = self.clock()
        now = datetime.fromtimestamp(received_at / 1000, SHANGHAI)
        by_secid = {}
        for row in diff:
            if not isinstance(row, dict):
                continue
            code = str(row.get("f12") or "")
            market_code = row.get("f13")
            secid = f"{market_code}.{code}" if type(market_code) is int and market_code in (0, 1) else ""
            if secid not in CORE_INDEX_SECIDS:
                continue
            price = numeric(row.get("f2"), allow_zero=False)
            prev_close = numeric(row.get("f18"), allow_zero=False)
            if price is None or prev_close is None:
                continue
            observed = parse_unix_time(row.get("f124"), received_at)
            quote_date = observed.date().isoformat() if observed else None
            quote_observed_at = int(observed.timestamp() * 1000) if observed else None
            raw_ohlc = [row.get(field) for field in ("f17", "f15", "f16")]
            ohlc = [numeric(value, minimum=-math.inf) for value in raw_ohlc]
            malformed = any(value not in (None, "", "-", "--") and number is None
                            for value, number in zip(raw_ohlc, ohlc))
            opening, high, low = (number or None for number in ohlc)
            unverified = (malformed or not valid_quote_ohlc(price, opening, high, low) or
                          observed is None or not self.calendar.quote_is_current(observed, now))
            previous = by_secid.get(secid)
            if previous and (unverified, -(quote_observed_at or 0)) >= (
                previous["quoteUnverified"], -(previous["quoteObservedAt"] or 0)
            ):
                continue
            by_secid[secid] = {
                "secid": secid,
                "code": code,
                "name": str(row.get("f14") or ""),
                "source": "gateway-eastmoney",
                "upstreamVendor": "eastmoney",
                "quoteDate": quote_date,
                "quoteObservedAt": quote_observed_at,
                "receivedAt": received_at,
                "quoteUnverified": unverified,
                "price": price,
                "prevClose": prev_close,
                "open": opening,
                "high": high,
                "low": low,
                "change": numeric(row.get("f4"), minimum=-math.inf),
                "pctChange": numeric(row.get("f3"), minimum=-100),
                "volume": numeric(row.get("f5")),
                "amount": numeric(row.get("f6")),
                **{key: int(count) if count is not None and count.is_integer() else None
                   for key, field in zip(("upCount", "downCount", "flatCount"), ("f104", "f105", "f106"))
                   for count in (numeric(row.get(field)),)},
            }
            if self.capture_shadow_evidence:
                by_secid[secid]["breadthEvidence"] = {"provider": "eastmoney", "receivedAt": received_at, "row": row}
        indices = [by_secid[secid] for secid in CORE_INDEX_SECIDS if secid in by_secid]
        if not indices:
            raise GatewayError(502, "provider_unavailable", "东财大盘指数解析为空")
        return {"indices": indices, "breadth": overview_breadth(indices)}

    async def eastmoney_fund_flow(self, symbol: Symbol) -> dict | None:
        """东方财富分钟级主力净流入（附带精确分钟观测时间戳）。"""
        payload = await self.eastmoney_json(EM_FFLOW, {
            "lmt": 2,
            "klt": 1,
            "secid": symbol.secid,
            "fields1": "f1,f2,f3",
            "fields2": "f51,f52,f53,f54,f55,f56",
        })
        data = eastmoney_symbol_data(payload, symbol)
        if data is None:
            return None
        if "klines" not in data:
            raise InvalidUpstreamData("主力资金流缺少序列字段")
        klines = data["klines"]
        if klines is None or klines == []:
            return None
        if not isinstance(klines, list):
            raise InvalidUpstreamData("主力资金流序列格式无效")
        line = klines[-1]
        if not isinstance(line, str):
            raise InvalidUpstreamData("主力资金流观测格式无效")
        cols = line.split(",")
        if len(cols) < 2:
            raise InvalidUpstreamData("主力资金流观测字段不完整")
        observed = parse_intraday_time(cols[0])
        inflow = numeric(cols[1], minimum=-math.inf)
        if observed is None or inflow is None:
            raise InvalidUpstreamData("主力资金流包含无效时间或金额")
        received_at = self.clock()
        now = datetime.fromtimestamp(received_at / 1000, SHANGHAI)
        if observed > now + timedelta(seconds=60):
            raise InvalidUpstreamData("主力资金流包含未来时间")
        minute = trading_minute(observed)
        if not (570 <= minute <= 690 or 780 <= minute <= 900) or not self.calendar.quote_is_current(observed, now):
            return None
        result = {
            **symbol.fields(),
            "source": "gateway-eastmoney",
            "upstreamVendor": "eastmoney",
            "quoteDate": observed.date().isoformat(),
            "quoteObservedAt": int(observed.timestamp() * 1000),
            "receivedAt": received_at,
            "quoteUnverified": False,
            "mainNetInflow": inflow,
        }
        if self.capture_shadow_evidence:
            result["evidence"] = {"secid": symbol.secid, "receivedAt": received_at, "row": line}
        return result

    async def eastmoney_announcements(self, symbol: Symbol, limit: int) -> list[dict]:
        """核验东财公告的证券身份和日期，合法空列表仍可缓存。"""
        payload = await self.eastmoney_json(EM_NOTICES, {
                "sr": -1,
                "page_size": limit,
                "page_index": 1,
                "ann_type": "A",
                "client_source": "web",
                "stock_list": symbol.code,
        })
        raw_list = payload.get("data", {}).get("list") if isinstance(payload, dict) and isinstance(payload.get("data"), dict) else None
        if not isinstance(raw_list, list):
            raise InvalidUpstreamData("东财公告列表格式无效")
        market_id = symbol.secid[0]
        items = []
        for entry in raw_list[:limit]:
            codes = entry.get("codes") if isinstance(entry, dict) else None
            if not isinstance(codes, list) or not any(
                isinstance(member, dict) and member.get("stock_code") == symbol.code
                and str(member.get("market_code")) == market_id
                for member in codes
            ):
                raise InvalidUpstreamData("东财公告返回的证券身份缺失或不匹配")
            title = str(entry.get("title") or "").strip()
            notice_date = str(entry.get("notice_date") or "")[:10]
            art_code = str(entry.get("art_code") or "").strip()
            if title:
                if parse_calendar_date(notice_date) is None:
                    raise InvalidUpstreamData("东财公告日期缺失或无效")
                items.append({
                    "date": notice_date,
                    "title": title,
                    "url": f"https://data.eastmoney.com/notices/detail/{symbol.code}/{art_code}.html" if art_code else "",
                })
        return items

    async def cninfo_announcements(self, symbol: Symbol, limit: int) -> list[dict]:
        """巨潮名录仅用于沪深股票，返回已核验证券身份和日期的公告。"""
        if symbol.kind != "stock" or symbol.market not in ("SH", "SZ"):
            raise GatewayError(400, "unsupported_mode", "巨潮公司公告仅支持沪深股票", affects_health=False)
        catalog = await self._cninfo_catalog.get_or_load("stock-organizations", 3600, self.cninfo_organizations, cache_if=bool)
        org_id = catalog.get(symbol.code)
        if not org_id:
            return []
        column = "sse" if symbol.market == "SH" else "szse"
        plate = "sh" if symbol.market == "SH" else "sz"
        try:
            response = await self.http.post(CNINFO_ANN, headers=CNINFO_HEADERS, data={
                "stock": f"{symbol.code},{org_id}",
                "tabName": "fulltext",
                "pageSize": str(limit),
                "pageNum": "1",
                "column": column,
                "plate": plate,
                "isHLtitle": "false",
            })
            if response.status_code == 429:
                raise GatewayError(429, "rate_limited", "巨潮公告请求频率受限，请稍后重试")
            response.raise_for_status()
        except httpx.TimeoutException as error:
            raise GatewayError(504, "gateway_timeout", "巨潮公告响应超时，请稍后重试") from error
        except httpx.HTTPError as error:
            raise GatewayError(502, "provider_unavailable", "巨潮公告暂不可用") from error
        payload = json_body(response)
        rows = payload.get("announcements") if isinstance(payload, dict) else None
        if rows is None and isinstance(payload, dict) and type(payload.get("totalAnnouncement")) is int and payload["totalAnnouncement"] == 0:
            return []
        if not isinstance(rows, list):
            raise InvalidUpstreamData("巨潮公告列表格式无效")
        if any(not isinstance(row, dict) or str(row.get("secCode") or "").strip() != symbol.code for row in rows):
            raise InvalidUpstreamData("巨潮公告返回了未核验或不匹配的证券代码")
        items = []
        for row in rows[:limit]:
            title = str(row.get("announcementTitle") or "").strip()
            if not title:
                continue
            day = announcement_date(row.get("announcementTime"))
            if not day:
                raise InvalidUpstreamData("巨潮公告日期缺失或无效")
            adj = str(row.get("adjunctUrl") or "").lstrip("/")
            items.append({
                "date": day,
                "title": title,
                "url": f"https://static.cninfo.com.cn/{adj}" if adj else "",
            })
        return items

    async def cninfo_organizations(self) -> dict[str, str]:
        """巨潮的股票名录包含沪深公司编号，交给单飞缓存复用。"""
        payload = json_body(await self.get(CNINFO_COMPANIES, headers=CNINFO_HEADERS))
        rows = payload.get("stockList") if isinstance(payload, dict) else None
        if not isinstance(rows, list) or not rows:
            raise InvalidUpstreamData("巨潮证券名录格式无效")
        catalog = {row["code"]: row["orgId"] for row in rows if isinstance(row, dict) and
                isinstance(row.get("code"), str) and re.fullmatch(r"[0-9]{6}", row["code"]) and
                isinstance(row.get("orgId"), str) and re.fullmatch(r"[A-Za-z0-9_-]+", row["orgId"])}
        if not catalog:
            raise InvalidUpstreamData("巨潮证券名录缺少可用的公司编号")
        return catalog

    async def tencent_daily(self, symbol: Symbol, mode: str, limit: int, through: str) -> list[dict]:
        """同一供应商的镜像共用覆盖判据，保留最有用的失败原因。"""
        adjustment = "qfq" if mode == "qfq" else ""
        # 腾讯日 K 要求六段参数，不复权时保留末位空参数。
        param = f"{symbol.tencent_code},day,,{through},{limit},{adjustment}"
        end_day = date.fromisoformat(through) if through else self.current_date()
        key = "qfqday" if adjustment else "day"
        failure = None
        valid_response = False
        invalid_data = False
        for url in TENCENT_DAILY:
            try:
                payload = json_body(await self.get(url, headers=TENCENT_HEADERS, params={"param": param}))
                rows = tencent_daily_rows(payload, symbol.tencent_code, key)
                bars = daily_bars(rows, limit, calendar=self.calendar, not_after=end_day, keep_ex_right=bool(adjustment))
                valid_response = True
                if covers_date(bars, through):
                    return bars
            except GatewayError as error:
                failure = prefer_upstream_error(failure, error)
                invalid_data = invalid_data or isinstance(error, InvalidUpstreamData)
        if failure:
            if valid_response and not invalid_data:
                # 正常缺柱和其他镜像访问失败只影响该标的的本次请求。
                raise GatewayError(failure.status, failure.code, str(failure), affects_health=False) from failure
            raise failure
        return []

    def current_date(self) -> date:
        return self.current_time().date()

    def current_time(self) -> datetime:
        return datetime.fromtimestamp(self.clock() / 1000, SHANGHAI)

    async def eastmoney_json(self, url: str, params: dict):
        """东财所有能力共享并发配额。"""
        async with self._em_sem:
            return json_body(await self.get(url, headers=EM_HEADERS, params=params))

    async def get(self, url: str, **kwargs) -> httpx.Response:
        """在 HTTP 边界识别风控页、限流和超时，保留各自恢复方式。"""
        try:
            try:
                response = await self.http.get(url, **kwargs)
            except httpx.RemoteProtocolError:
                retry_headers = {**(kwargs.get("headers") or {}), "Connection": "close"}
                response = await self.http.get(url, **{**kwargs, "headers": retry_headers})
            body = response.content.lstrip(b"\xef\xbb\xbf \t\r\n")
            # 腾讯正常报价也用 text/html，必须结合内容形态判断验证页。
            is_tencent = url.startswith("https://qt.gtimg.cn/") or url in TENCENT_DAILY
            if is_tencent and (b"waf.tencent." in body.lower() or (response.is_success and body.startswith(b"<"))):
                raise GatewayError(502, "market_verification_required", "腾讯行情要求验证，请完成验证后重试")
            if response.status_code == 429:
                raise GatewayError(429, "rate_limited", "行情源请求频率受限，请稍后重试")
            response.raise_for_status()
            return response
        except httpx.TimeoutException as error:
            raise GatewayError(504, "gateway_timeout", "行情源响应超时，请稍后重试") from error
        except httpx.HTTPError as error:
            raise GatewayError(502, "provider_unavailable", "行情源暂不可用") from error


def json_body(response: httpx.Response, *, encoding: str | None = None):
    try:
        if encoding:
            return json.loads(response.content.decode(encoding))
        return response.json()
    except ValueError as error:
        raise InvalidUpstreamData("行情源响应无法解析") from error


def breadth_counts(index: dict | None):
    if index is None or index["quoteUnverified"]:
        return None
    counts = [index[key] for key in ("upCount", "downCount", "flatCount")]
    return counts if None not in counts and sum(counts) > 0 else None


def overview_breadth(indices: list[dict]) -> dict | None:
    """按尚有效的两市观测重算广度，缓存读取也使用同一规则。"""
    by_secid = {index["secid"]: index for index in indices}
    core = [by_secid.get(secid) for secid in ("1.000001", "0.399001")]
    counts = [breadth_counts(index) for index in core]
    if not all(counts):
        return None
    up, down, flat = map(sum, zip(*counts))
    return {
        "up": up, "down": down, "flat": flat,
        "upRatio": round(100.0 * up / (up + down), 2) if up + down else None,
        "coverage": "sh-sz",
        "quoteObservedAt": min(index["quoteObservedAt"] for index in core),
        "upstreamVendor": "eastmoney",
    }


def announcement_date(value) -> str:
    stamp = numeric(value, allow_zero=False)
    try:
        return datetime.fromtimestamp(stamp / 1000, SHANGHAI).date().isoformat() if stamp is not None else ""
    except (ValueError, OverflowError, OSError):
        return ""


def tencent_daily_rows(payload, code: str, key: str):
    """先校验腾讯日 K 响应，再提取指定标的和复权口径。"""
    if (not isinstance(payload, dict) or "data" not in payload or
            type(payload.get("code")) is not int or payload["code"] != 0):
        raise InvalidUpstreamData("腾讯日 K 响应无法解析")
    nodes = payload["data"]
    if nodes is None or nodes == []:
        return None
    if not isinstance(nodes, dict):
        raise InvalidUpstreamData("腾讯日 K 标的集合格式无效")
    node = nodes.get(code)
    if node is None or node == []:
        return None
    if not isinstance(node, dict):
        raise InvalidUpstreamData("腾讯日 K 标的响应格式无效")
    return node.get(key)


def numeric(value, *, minimum: float = 0, allow_zero: bool = True) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        number = float(value)
    except (ValueError, OverflowError):
        return None
    if not math.isfinite(number) or number < minimum or (number == 0 and not allow_zero):
        return None
    return number


def valid_ohlc(opening, close, high, low) -> bool:
    return None not in (opening, close, high, low) and low <= min(opening, close) <= max(opening, close) <= high


def tencent_quote(symbol: Symbol, fields: list[str], received_at: int, calendar: TradingCalendar) -> dict:
    """独立核验盘口、报价时效及该报价时点的证券简称。"""
    observed = parse_tencent_time(fields[30], received_at)
    name = fields[1].strip()
    name = name if name and name != symbol.code and "\ufffd" not in name else None
    now = datetime.fromtimestamp(received_at / 1000, SHANGHAI)
    quote_date = observed.date().isoformat() if observed else None

    (price, previous), invalid_price = optional_quote_prices(fields, (3, 4))
    (opening, high, low), invalid_ohlc = optional_quote_prices(fields, (5, 33, 34))
    (limit_up, limit_down), invalid_limits = optional_quote_prices(fields, (47, 48))
    if symbol.kind == "index":
        # 腾讯指数盘口用 -1 明确表示不适用涨跌停。
        limit_up = None if limit_up == -1 else limit_up
        limit_down = None if limit_down == -1 else limit_down
    day = quote_date or now.date().isoformat()
    if invalid_price or invalid_ohlc or any(value is not None and value < 0 for value in (price, previous, opening, high, low)):
        price_error = "invalid_ohlc"
    elif invalid_limits:
        price_error = "outside_reported_limits"
    else:
        price_error = quote_price_error(symbol, name, day, price, previous, opening, high, low, limit_down, limit_up)
    flags = [price_error] if price_error else []
    if price_error:
        price = None
    if observed is None:
        flags.append("missing_quote_time")
    elif not calendar.quote_is_current(observed, now):
        flags.append("stale_quote")

    (volume, volume_ratio), invalid_volume = optional_quote_prices(fields, (6, 49), allow_zero=True)
    if invalid_volume or any(value is not None and value < 0 for value in (volume, volume_ratio)):
        flags.append("invalid_volume")
        price = None
        volume = volume if volume is not None and volume >= 0 else None
        volume_ratio = volume_ratio if volume_ratio is not None and volume_ratio >= 0 else None
    amount = quote_number(fields, 37)
    minute = trading_minute(observed) if observed else -1
    pct_change = numeric((price / previous - 1) * 100, minimum=-100) if price is not None else None
    return {
        **symbol.fields(),
        "source": "gateway-tencent",
        "upstreamVendor": "tencent",
        "name": name,
        "nameVerified": bool(name and observed),
        "quoteDate": quote_date,
        "quoteObservedAt": int(observed.timestamp() * 1000) if observed else None,
        "receivedAt": received_at,
        "quoteUnverified": bool(flags),
        "quoteTradePending": volume == 0 or 555 <= minute < 565 or 897 <= minute < 900,
        "price": price,
        "prevClose": numeric(previous, allow_zero=False),
        "open": numeric(opening, allow_zero=False),
        "high": numeric(high, allow_zero=False),
        "low": numeric(low, allow_zero=False),
        "volume": volume,
        "volumeRatio": volume_ratio,
        "amount": amount * 10_000 if amount is not None and math.isfinite(amount * 10_000) else None,
        "change": round(price - previous, -TICKS[symbol.kind].as_tuple().exponent) if price is not None else None,
        "pctChange": round(pct_change, 2) if pct_change is not None else None,
        "turnoverRate": quote_number(fields, 38),
        "peDynamic": quote_number(fields, 39, minimum=-math.inf),
        "pb": quote_number(fields, 46, minimum=-math.inf),
        "limitUp": numeric(limit_up, allow_zero=False),
        "limitDown": numeric(limit_down, allow_zero=False),
        "qualityFlags": flags,
    }


def quote_price_error(symbol, name, day, price, previous, opening, high, low, reported_down, reported_up) -> str | None:
    """允许竞价未形成开高低，校验已提供的价格以及交易所与供应商限价。"""
    reported = [value for value in (reported_down, reported_up) if value is not None]
    inverted = reported_down is not None and reported_up is not None and reported_down > reported_up
    if inverted or any(value < 0 for value in reported):
        return "outside_reported_limits"
    if price is None:
        return "missing_price"
    supplied = [value for value in (opening, high, low) if value is not None]
    if previous is None or not valid_quote_ohlc(price, opening, high, low):
        return "invalid_ohlc"

    values = [price, previous, *supplied]
    if any(not within_limits(value, reported_down, reported_up) for value in values):
        return "outside_reported_limits"
    inferred = exchange_limits(symbol, name, day, previous)
    if inferred and any(not within_limits(value, *inferred) for value in values + reported):
        return "outside_exchange_limits"
    return None


def valid_quote_ohlc(price, opening, high, low) -> bool:
    traded = (price,) if opening is None else (price, opening)
    return (all(value is None or value > 0 for value in (opening, high, low)) and
            (low is None or low <= min(traded)) and (high is None or high >= max(traded)))


def within_limits(value: float, lower: float | None, upper: float | None) -> bool:
    return (lower is None or value >= lower - 1e-8) and (upper is None or value <= upper + 1e-8)


def quote_number(fields: list[str], index: int, **kwargs) -> float | None:
    return numeric(fields[index], **kwargs) if index < len(fields) else None


def optional_quote_prices(fields: list[str], indexes: tuple[int, ...], *, allow_zero=False) -> tuple[list[float | None], bool]:
    """保留负值用于校验，仅空字符串和零表示价格缺失。"""
    raw = [fields[index].strip() if index < len(fields) else "" for index in indexes]
    values = [numeric(value, minimum=-math.inf) for value in raw]
    invalid = any(value and number is None for value, number in zip(raw, values))
    return (values if allow_zero else [number or None for number in values]), invalid


def parse_tencent_time(value: str, received_at: int) -> datetime | None:
    if not re.fullmatch(r"[0-9]{14}", value):
        return None
    try:
        observed = datetime.strptime(value, "%Y%m%d%H%M%S").replace(tzinfo=SHANGHAI)
        return observed if observed.timestamp() * 1000 <= received_at + 60_000 else None
    except (ValueError, OverflowError, OSError):
        return None


def covers_date(bars: list[dict], required_date: str) -> bool:
    return bool(bars) and (not required_date or any(bar["date"] == required_date for bar in bars))


def daily_bars(rows, limit: int, *, calendar: TradingCalendar, not_after: date,
               volume_divisor: int = 1, keep_ex_right: bool = False) -> list[dict]:
    """空序列表示缺失，非空序列中的坏数据触发整窗失败。"""
    if rows is None:
        return []
    if not isinstance(rows, list):
        raise InvalidUpstreamData("日 K 序列格式无效")
    by_day = {}
    for row in rows:
        if not isinstance(row, list) or len(row) < 6 or not isinstance(row[0], str):
            raise InvalidUpstreamData("日 K 响应包含格式无效的柱")
        day = row[0]
        parsed = parse_calendar_date(day)
        if parsed is None or parsed > not_after or not calendar.is_open_day(parsed) or day in by_day:
            raise InvalidUpstreamData("日 K 响应包含无效、休市或重复日期")
        opening, close, high, low = [numeric(value, allow_zero=False) for value in row[1:5]]
        volume = numeric(row[5])
        if not valid_ohlc(opening, close, high, low) or volume is None or (volume == 0 and high != low):
            raise InvalidUpstreamData("日 K 响应包含无效的价格或成交量")
        by_day[day] = {"date": day, "open": opening, "close": close, "high": high, "low": low, "volume": volume / volume_divisor}
        event = row[6] if keep_ex_right and len(row) > 6 else None
        if isinstance(event, dict) and event.get("cqr") == day:
            previous = event.get("djr")
            if isinstance(previous, str) and previous < day and parse_calendar_date(previous) is not None:
                by_day[day]["exRightPreviousDate"] = previous
                distribution = event.get("FHcontent")
                if isinstance(distribution, str) and len(distribution) <= 120:
                    by_day[day]["exRightDistribution"] = distribution.strip()
    return [by_day[day] for day in sorted(by_day)[-limit:]]


def eastmoney_symbol_data(payload, symbol: Symbol) -> dict | None:
    """校验东财响应体及标的身份，避免串标。"""
    if not isinstance(payload, dict):
        raise InvalidUpstreamData("东财响应无法解析")
    data = payload.get("data")
    if data is None:
        return None
    if not isinstance(data, dict):
        raise InvalidUpstreamData("东财响应格式无效")
    expected_market = 1 if symbol.market == "SH" else 0
    if str(data.get("code") or "") != symbol.code or data.get("market") != expected_market:
        raise InvalidUpstreamData("东财响应标的身份不匹配")
    return data


def parse_em_kline_row(line) -> list | None:
    if not isinstance(line, str):
        return None
    cols = line.split(",")
    if len(cols) < 6:
        return None
    # 东财列序：date, open, close, high, low, volume
    return [cols[0], cols[1], cols[2], cols[3], cols[4], cols[5]]


def parse_unix_time(value, received_at: int) -> datetime | None:
    number = numeric(value, allow_zero=False)
    if number is None:
        return None
    try:
        observed = datetime.fromtimestamp(number, SHANGHAI)
        return observed if observed.timestamp() * 1000 <= received_at + 60_000 else None
    except (ValueError, OverflowError, OSError):
        return None


def parse_intraday_time(value: str) -> datetime | None:
    match = INTRADAY_TS.fullmatch(value.strip()) if isinstance(value, str) else None
    if not match:
        return None
    day = parse_calendar_date(match.group(1))
    if day is None:
        return None
    return datetime(day.year, day.month, day.day, int(match.group(2)), int(match.group(3)), tzinfo=SHANGHAI)


def intraday_bars(rows: list, limit: int, period: str, *, calendar: TradingCalendar, now: datetime) -> list[dict]:
    """校验交易日与周期收盘时刻，只缓存收盘分钟已结束的柱。"""
    by_ts = {}
    seen = set()
    bar_length = timedelta(minutes=INTRADAY_KLT[period])
    completed_before = now.astimezone(SHANGHAI).replace(second=0, microsecond=0)
    for cols in rows:
        if not isinstance(cols, list) or len(cols) < 6:
            raise InvalidUpstreamData("分钟 K 响应列数不足")
        observed = parse_intraday_time(cols[0])
        if observed is None:
            raise InvalidUpstreamData("分钟 K 响应包含无效时间戳")
        day = observed.date()
        minute = trading_minute(observed)
        in_grid = any(0 < minute - start <= 120 and (minute - start) % INTRADAY_KLT[period] == 0 for start in (570, 780))
        close_time = f"{observed.hour:02d}:{observed.minute:02d}"
        ts = f"{day.isoformat()} {close_time}"
        if observed - bar_length > now + timedelta(seconds=60) or not calendar.is_open_day(day) or not in_grid or ts in seen:
            raise InvalidUpstreamData("分钟 K 响应包含未来、非周期收盘或重复时间戳")
        seen.add(ts)
        if observed >= completed_before:
            continue
        opening, close, high, low = [numeric(value, allow_zero=False) for value in cols[1:5]]
        volume = numeric(cols[5])
        if not valid_ohlc(opening, close, high, low) or volume is None or (volume == 0 and high != low):
            raise InvalidUpstreamData("分钟 K 响应包含无效的价格或成交量")
        by_ts[ts] = {
            "ts": ts,
            "date": day.isoformat(),
            "time": close_time,
            "open": opening,
            "close": close,
            "high": high,
            "low": low,
            "volume": volume,
        }
    return [by_ts[ts] for ts in sorted(by_ts)[-limit:]]
