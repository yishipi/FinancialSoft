from datetime import date, datetime
import asyncio
import json
from urllib.parse import parse_qs

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.cache import SingleflightTtlCache


NOW = int(datetime.fromisoformat("2026-11-30T16:00:00+08:00").timestamp() * 1000)
BAR = ["2026-11-30", "10.2", "10.5", "10.8", "10.1", "120"]


def client(handler, *, token="", now=None, holidays=()):
    timestamp = int(datetime.fromisoformat(now).timestamp() * 1000) if now else NOW
    return TestClient(create_app(clock=lambda: timestamp, transport=httpx.MockTransport(handler), token=token, holidays=holidays))


def quote_line(code, *, name="示例股票", price="10.5", stamp="20261130150000", limit_down="9.0", limit_up="11.0",
               payload_code=None, previous="10", opening="10.2", high="10.8", low="10.1", volume="120", volume_ratio="",
               pe="", pb=""):
    fields = [""] * 50
    for index, value in {
        1: name, 2: payload_code or code[2:], 3: price, 4: previous, 5: opening, 6: volume, 30: stamp,
        32: "5.0", 33: high, 34: low, 37: "120", 39: pe, 46: pb, 47: limit_up, 48: limit_down, 49: volume_ratio,
    }.items():
        fields[index] = value
    return f'v_{code}="{"~".join(fields)}";\r\n'


def tencent_quotes(*lines):
    return httpx.Response(200, headers={"Content-Type": "text/html; charset=GBK"}, content="".join(lines).encode("gb18030"))


def tencent_bars(code, **keys):
    return httpx.Response(200, json={"code": 0, "data": {code: keys}})


def sina_bars(rows):
    keys = ("day", "open", "close", "high", "low", "volume")
    return httpx.Response(200, json=[dict(zip(keys, row)) for row in rows])


def capability(api, vendor, name):
    data = api.get("/v1/health").json()["data"]
    return data["providers"][vendor]["capabilities"].get(name)


def test_health_distinguishes_process_ready_from_upstream_readiness():
    with client(lambda _request: httpx.Response(503)) as api:
        assert api.get("/v1/health").json()["data"]["providers"]["tencent"]["capabilities"] == {}
        failed = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]})
        assert failed.status_code == 502
        assert failed.json()["error"]["retryable"] is True
        provider = api.get("/v1/health").json()["data"]["providers"]["tencent"]
        assert provider["capabilities"]["quotes"] == {"ready": False, "lastAttemptAt": NOW, "lastSuccessAt": None}


def test_batch_verifies_market_code_and_reports_each_missing_symbol():
    def upstream(request):
        assert request.url.path == "/q=sh000001,sz000001,bj920002,sh588000"
        return tencent_quotes(
            quote_line("sz000001", name="平安银行"), quote_line("sh000001", name="上证指数"),
            quote_line("bj920002", payload_code="920003"), quote_line("sh510300"),
        )

    with client(upstream) as api:
        response = api.post("/v1/quotes/batch", json={"symbols": ["1.000001", "CN.SZ.000001", "0.920002", "sh588000"]})
        result = response.json()
        assert result["upstreamVendor"] == "tencent"
        assert result["degraded"] is True
        assert result["data"]["missing"] == ["bj920002", "sh588000"]
        sh, sz = result["data"]["items"]
        assert (sh["market"], sh["kind"], sh["name"]) == ("SH", "index", "上证指数")
        assert (sz["market"], sz["kind"], sz["name"]) == ("SZ", "stock", "平安银行")
        assert sh["volume"] == 120 and sh["amount"] == 1_200_000
        assert sh["quoteObservedAt"] == NOW - 3_600_000
        assert sh["receivedAt"] == result["serverTime"] == NOW


def test_duplicate_upstream_quote_is_ambiguous():
    with client(lambda _: tencent_quotes(quote_line("sh600519"), quote_line("sh600519", price="10.7"))) as api:
        result = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]}).json()
        assert result["data"] == {"items": [], "missing": ["sh600519"]}


@pytest.mark.parametrize(("price", "stamp", "limit_down", "expected_flag", "name_verified"), [
    ("", "20261130150000", "9.0", "missing_price", True),
    ("10.5", "20261201150000", "9.0", "missing_quote_time", False),
    ("10.5", "20261130150000", "10.3", "outside_reported_limits", True),
])
def test_quote_failures_do_not_substitute_prices_or_erase_st_identity(price, stamp, limit_down, expected_flag, name_verified):
    def upstream(_request):
        return tencent_quotes(quote_line("sh600519", name="*ST示例", price=price, stamp=stamp, limit_down=limit_down))

    with client(upstream) as api:
        row = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]}).json()["data"]["items"][0]
        assert row["nameVerified"] is name_verified
        assert row["name"] == "*ST示例"
        assert row["quoteUnverified"] is True
        assert row["qualityFlags"] == [expected_flag]
        if expected_flag == "missing_quote_time":
            assert row["quoteObservedAt"] is None and row["quoteDate"] is None
        else:
            assert row["price"] is None and row["prevClose"] == 10


def test_qfq_requires_explicit_adjusted_data_from_same_instrument():
    def upstream(request):
        assert request.url.params["param"] == "sz000001,day,,,10,qfq"
        if request.url.host == "proxy.finance.qq.com":
            return tencent_bars("sh000001", qfqday=[BAR])
        return tencent_bars("sz000001", day=[BAR])

    with client(upstream) as api:
        failed = api.get("/v1/kline/daily", params={"symbol": "sz000001", "mode": "qfq", "limit": 10})
        assert failed.status_code == 502
        assert failed.json()["error"]["code"] == "data_missing"


def test_qfq_values_are_source_provided():
    adjusted = ["2026-11-27", "8.5", "8.7", "8.8", "8.2", "100"]
    with client(lambda _: tencent_bars("sh600519", day=[BAR], qfqday=[BAR, adjusted])) as api:
        result = api.get("/v1/kline/daily", params={"symbol": "sh600519", "mode": "qfq"}).json()
        data = result["data"]
        assert data["instrumentId"] == "CN.SH.600519"
        assert data["mode"] == "qfq" and data["upstreamVendor"] == "tencent"
        assert data["lastBarDate"] == "2026-11-30"
        assert data["bars"][0]["close"] == 8.7


def test_short_or_invalid_raw_history_switches_to_an_independent_vendor():
    seen = []

    def upstream(request):
        seen.append(request.url.host)
        if request.url.host != "quotes.sina.cn":
            assert request.url.params["param"] == "sh000001,day,,2026-11-30,300,"
        if request.url.host == "proxy.finance.qq.com":
            return tencent_bars("sh000001", day=[["2026-11-27", *BAR[1:]]])
        if request.url.host == "ifzq.gtimg.cn":
            return tencent_bars("sh000001", day=[BAR, BAR])
        return httpx.Response(200, json=[dict(zip(("day", "open", "close", "high", "low", "volume"), [*BAR[:5], "12000"]))])

    with client(upstream) as api:
        result = api.get("/v1/kline/daily", params={"symbol": "sh000001", "through": "2026-11-30"}).json()
        assert seen == ["proxy.finance.qq.com", "ifzq.gtimg.cn", "quotes.sina.cn"]
        assert result["upstreamVendor"] == result["data"]["upstreamVendor"] == "sina"
        assert result["data"]["bars"][0]["volume"] == 120


@pytest.mark.parametrize("vendor", ["sina", "auto"])
def test_sina_daily_pads_for_later_sessions_and_returns_only_through(vendor):
    def upstream(request):
        if request.url.host != "quotes.sina.cn":
            return httpx.Response(502)
        assert request.url.params["datalen"] == "3"
        return sina_bars([[day, *BAR[1:]] for day in ("2026-11-27", "2026-11-30", "2026-12-01")])

    with client(upstream, now="2026-12-01T16:00:00+08:00") as api:
        response = api.get(f"/v1/kline/daily?symbol=sh000001&provider={vendor}&limit=2&through=2026-11-30")
        assert response.status_code == 200
        result = response.json()["data"]
        assert result["upstreamVendor"] == "sina"
        assert result["lastBarDate"] == "2026-11-30"
        assert [bar["date"] for bar in result["bars"]] == ["2026-11-27", "2026-11-30"]


def test_beijing_unadjusted_history_keeps_market_and_empty_adjustment_parameter():
    def upstream(request):
        assert request.url.params["param"] == "bj920002,day,,,10,"
        return tencent_bars("bj920002", day=[BAR])

    with client(upstream) as api:
        result = api.get("/v1/kline/daily?symbol=0.920002&limit=10").json()
        assert result["data"]["instrumentId"] == "CN.BJ.920002"
        assert result["data"]["mode"] == "raw"


def test_token_and_request_validation_happen_without_upstream_requests():
    def unexpected(_request):
        pytest.fail("invalid request reached an upstream provider")

    with client(unexpected, token="private-local-token") as api:
        assert api.get("/v1/health").status_code == 200
        assert api.get("/v1/kline/daily?symbol=sh600519").status_code == 401
        headers = {"X-Gateway-Token": "private-local-token"}
        assert api.get("/v1/kline/daily?symbol=600519", headers=headers).json()["error"]["code"] == "invalid_symbol"
        assert api.get("/v1/kline/daily?symbol=sh600519&limit=801", headers=headers).status_code == 400
        assert api.get("/v1/kline/daily?symbol=bj920002&provider=sina", headers=headers).json()["error"]["code"] == "unsupported_mode"
        assert api.post("/v1/quotes/batch", json={"symbols": ["sh600519", "1.600519"]}, headers=headers).status_code == 400


@pytest.mark.parametrize(("now", "stamp", "stale"), [
    ("2026-11-30T14:30:00+08:00", "20261130093000", True),
    ("2026-11-30T14:30:00+08:00", "20261127150000", True),
    ("2026-11-30T12:45:00+08:00", "20261130113000", False),
    ("2026-11-30T09:14:00+08:00", "20261127150000", False),
    ("2026-11-28T12:00:00+08:00", "20261127150000", False),
    ("2026-10-05T12:00:00+08:00", "20260930150000", False),
])
def test_quote_session_freshness_does_not_invalidate_observed_name(now, stamp, stale):
    with client(lambda _: tencent_quotes(quote_line("sh600519", stamp=stamp)), now=now) as api:
        result = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]}).json()
        row = result["data"]["items"][0]
        assert row["nameVerified"] is True
        assert row["quoteUnverified"] is stale
        assert ("stale_quote" in row["qualityFlags"]) is stale
        assert result["degraded"] is stale
        health = api.get("/v1/health").json()["data"]["providers"]["tencent"]["capabilities"]
        assert health == {} if stale else health["quotes"]["ready"] is True


@pytest.mark.parametrize(("now", "stamp"), [
    ("2026-11-30T09:21:00+08:00", "20261130092000"),
    ("2026-11-30T09:30:00+08:00", "20261130093000"),
])
def test_auction_and_zero_trade_keep_usable_price_without_fabricating_ohlc(now, stamp):
    def upstream(_):
        return tencent_quotes(quote_line("sh600519", opening="0", high="0", low="0", stamp=stamp, volume="0"))

    with client(upstream, now=now) as api:
        row = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]}).json()["data"]["items"][0]
        assert row["price"] == 10.5
        assert row["open"] is row["high"] is row["low"] is None
        assert row["quoteTradePending"] is True
        assert row["quoteUnverified"] is False


@pytest.mark.parametrize(("price", "high", "lower", "upper", "flag"), [
    ("12", "0", "", "", "outside_exchange_limits"),
    ("10.5", "0", "5", "15", "outside_exchange_limits"),
    ("10.5", "0", "10.7", "10.3", "outside_reported_limits"),
    ("10.5", "0", "", "10.3", "outside_reported_limits"),
    ("10.5", "10.3", "", "", "invalid_ohlc"),
    ("10.5", "-1", "", "", "invalid_ohlc"),
    ("10.5", "NaN", "", "", "invalid_ohlc"),
    ("10.5", "10.8", "-1", "", "outside_reported_limits"),
    ("10.5", "10.8", "", "-1", "outside_reported_limits"),
    ("10.5", "10.8", "", "Infinity", "outside_reported_limits"),
])
def test_partial_prices_and_reported_band_are_checked_against_legal_limits(price, high, lower, upper, flag):
    def upstream(_):
        return tencent_quotes(quote_line("sh600519", price=price, opening="0", high=high, low="0", limit_down=lower, limit_up=upper))

    with client(upstream) as api:
        row = api.post("/v1/quotes/batch", json={"symbols": ["600519.SH"]}).json()["data"]["items"][0]
        assert row["price"] is None and row["quoteUnverified"] is True
        assert row["qualityFlags"] == [flag]
        assert capability(api, "tencent", "quotes")["ready"] is False


def test_tencent_index_no_limit_marker_keeps_the_quote():
    with client(lambda _: tencent_quotes(quote_line("sh000001", limit_up="-1", limit_down="-1"))) as api:
        result = api.post("/v1/quotes/batch", json={"symbols": ["sh000001"]}).json()
        row = result["data"]["items"][0]
        assert row["price"] == 10.5 and row["quoteUnverified"] is False
        assert row["limitUp"] is row["limitDown"] is None


@pytest.mark.parametrize(("price", "previous"), [("-5", "10"), ("NaN", "10"), ("10.5", "-5"), ("10.5", "NaN")])
def test_illegal_price_or_previous_close_pauses_provider_health(price, previous):
    responses = iter([tencent_quotes(quote_line("sh600519")), tencent_quotes(quote_line("sh600519", price=price, previous=previous))])
    with client(lambda _: next(responses)) as api:
        payload = {"symbols": ["sh600519"]}
        assert api.post("/v1/quotes/batch", json=payload).status_code == 200
        assert capability(api, "tencent", "quotes")["ready"] is True
        response = api.post("/v1/quotes/batch", json=payload)
        assert response.json()["data"]["items"][0]["qualityFlags"] == ["invalid_ohlc"]
        assert capability(api, "tencent", "quotes")["ready"] is False


def test_etf_volume_ratio_precision_and_beijing_legacy_code():
    def upstream(request):
        assert request.url.path == "/q=sh510300,bj830799,sz000001"
        return tencent_quotes(
            quote_line("sh510300", previous="4.08", price="4.125", opening="4.09", high="4.13", low="4.08",
                       limit_down="", limit_up="", volume_ratio="1.24"),
            quote_line("bj830799", price="12.8", opening="12", high="12.9", low="11.5", limit_down="7", limit_up="13"),
            quote_line("sz000001"),
        )

    with client(upstream) as api:
        items = api.post("/v1/quotes/batch", json={"symbols": ["sh510300", "0.830799", "000001.SZ"]}).json()["data"]["items"]
        assert (items[0]["change"], items[0]["pctChange"], items[0]["volumeRatio"]) == (0.045, 1.1, 1.24)
        assert (items[1]["instrumentId"], items[1]["kind"], items[1]["price"]) == ("CN.BJ.830799", "stock", 12.8)
        assert items[2]["instrumentId"] == "CN.SZ.000001"


@pytest.mark.parametrize(("failure", "status", "code"), [
    ("waf", 502, "market_verification_required"),
    ("waf_429", 502, "market_verification_required"),
    ("bad_gateway", 502, "provider_unavailable"),
    ("limit", 429, "rate_limited"),
    ("timeout", 504, "gateway_timeout"),
])
def test_upstream_errors_keep_machine_readable_status_in_quote_and_daily(failure, status, code):
    def upstream(request):
        if failure == "timeout":
            raise httpx.ReadTimeout("upstream did not respond", request=request)
        if failure == "limit":
            return httpx.Response(429)
        if failure == "bad_gateway":
            return httpx.Response(502, headers={"Content-Type": "text/html"}, text="<html>Bad Gateway</html>")
        return httpx.Response(429 if failure == "waf_429" else 200, headers={"Content-Type": "text/html"},
                              text='<html><script src="https://waf.tencent.com/"></script></html>')

    with client(upstream) as api:
        results = [api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]}),
                   api.get("/v1/kline/daily?symbol=sh600519&provider=tencent")]
        for response in results:
            error = response.json()["error"]
            assert response.status_code == status
            assert error["code"] == code and error["retryable"] is True


def test_signed_valuations_and_auction_matching_boundary():
    with client(lambda _: tencent_quotes(quote_line("sh600519", pe="-5.5", pb="-1.2", stamp="20261130092400")),
                now="2026-11-30T09:26:00+08:00") as api:
        item = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]}).json()["data"]["items"][0]
        assert (item["peDynamic"], item["pb"]) == (-5.5, -1.2)
        assert item["quoteUnverified"] is True


def test_tencent_empty_symbol_array_does_not_damage_health():
    responses = iter([tencent_bars("sh600519", day=[BAR]), httpx.Response(200, json={"code": 0, "data": {"sh600519": []}})])
    with client(lambda _: next(responses, httpx.Response(200, json={"code": 0, "data": []}))) as api:
        path = "/v1/kline/daily?symbol=sh600519&provider=tencent"
        assert api.get(path).status_code == 200
        assert api.get(path).status_code == 502
        assert capability(api, "tencent", "daily:raw")["ready"] is True


def test_no_match_and_suspension_leave_previous_source_health_intact():
    responses = iter([tencent_quotes(quote_line("sh600519")), tencent_quotes('v_pv_none_match="1";'),
                      tencent_quotes(quote_line("sh600519", price="", volume="0")),
                      tencent_quotes(quote_line("sh600519", limit_down="-1")),
                      tencent_quotes(quote_line("sh600519")), httpx.Response(200, text="invalid reply")])

    with client(lambda _: next(responses)) as api:
        def health():
            return api.get("/v1/health").json()["data"]["providers"]["tencent"]["capabilities"]["quotes"]

        api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]})
        original = health()
        missing = api.post("/v1/quotes/batch", json={"symbols": ["sh688999"]})
        assert missing.json()["data"] == {"items": [], "missing": ["sh688999"]}
        paused = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]})
        assert paused.json()["data"]["items"][0]["quoteTradePending"] is True
        assert health() == original
        dirty = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]})
        assert dirty.status_code == 200 and health()["ready"] is False
        recovered = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]})
        assert recovered.status_code == 200 and health()["ready"] is True
        failure = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]})
        assert failure.status_code == 502 and health()["ready"] is False


def test_through_requires_exact_session_and_allows_other_source_to_fill_gap():
    seen = []

    def upstream(request):
        seen.append(request.url.host)
        if request.url.host == "quotes.sina.cn":
            return httpx.Response(200, json=[{"day": BAR[0], "open": BAR[1], "close": BAR[2], "high": BAR[3], "low": BAR[4], "volume": "12000"}])
        return tencent_bars("sh600519", day=[[day, *BAR[1:]] for day in ("2026-11-27", "2026-12-01")])

    with client(upstream, now="2026-12-01T16:00:00+08:00") as api:
        daily = api.get("/v1/kline/daily?symbol=sh600519&through=2026-11-30")
        assert daily.status_code == 200 and daily.json()["upstreamVendor"] == "sina"
        assert seen == ["proxy.finance.qq.com", "ifzq.gtimg.cn", "quotes.sina.cn"]


def test_invalid_daily_requests_stop_before_upstream_and_leave_health_intact():
    seen = []

    def upstream(request):
        seen.append(request.url.host)
        pytest.fail("invalid date or mode reached the upstream provider")

    with client(upstream, holidays=[date(2026, 11, 27)]) as api:
        for query, code in [("symbol=sh000001&mode=qfq", "unsupported_mode"),
                            ("symbol=sh600519&through=2099-01-01", "invalid_request"),
                            ("symbol=sh600519&through=2026-11-28", "invalid_request"),
                            ("symbol=sh600519&through=2026-10-01", "invalid_request"),
                            ("symbol=sh600519&through=2026-11-27", "invalid_request"),
                            ("symbol=sh600519&through=0", "invalid_request"),
                            ("symbol=sh600519&through=2026-02-29", "invalid_request")]:
            rejected = api.get("/v1/kline/daily?" + query)
            assert rejected.status_code == 400 and rejected.json()["error"]["code"] == code
        assert seen == []
        assert capability(api, "tencent", "daily:qfq") is None
        assert capability(api, "tencent", "daily:raw") is None


@pytest.mark.parametrize(("vendor", "mode"), [("tencent", "qfq"), ("sina", "raw")])
@pytest.mark.parametrize("bad_rows", [
    [["2026-11-28", *BAR[1:]], BAR],
    [["2026-10-01", *BAR[1:]], BAR],
    [["2026-11-27", *BAR[1:]], BAR],
    [BAR, BAR],
    [[BAR[0], "10.2", "10.5", "9.8", "10.1", "120"]],
], ids=["weekend", "built-in-holiday", "configured-holiday", "duplicate", "bad-ohlc"])
def test_bad_daily_windows_turn_capability_red_until_valid_window_returns(vendor, mode, bad_rows):
    rows = [BAR]

    def upstream(_):
        return tencent_bars("sh600519", qfqday=rows) if vendor == "tencent" else sina_bars(rows)

    request = f"/v1/kline/daily?symbol=sh600519&mode={mode}&provider={vendor}&through={BAR[0]}"
    name = f"daily:{mode}"
    with client(upstream, holidays=[date(2026, 11, 27)]) as api:
        assert api.get(request).status_code == 200
        success_at = capability(api, vendor, name)["lastSuccessAt"]
        rows = bad_rows
        for _ in range(2):
            result = api.get(request)
            assert result.status_code == 502 and result.json()["error"]["code"] == "provider_unavailable"
            health = capability(api, vendor, name)
            assert health["ready"] is False and health["lastSuccessAt"] == success_at
        rows = [BAR]
        assert api.get(request).status_code == 200
        assert capability(api, vendor, name)["ready"] is True


@pytest.mark.parametrize("invalid_payload", [
    {"code": 0},
    {"code": False, "data": {"sh600519": {"qfqday": [BAR]}}},
], ids=["missing-data", "boolean-status"])
def test_tencent_daily_rejects_invalid_envelope_without_confusing_empty_series(invalid_payload):
    valid = {"code": 0, "data": {"sh600519": {"qfqday": [BAR]}}}
    payload = valid
    request = "/v1/kline/daily?symbol=sh600519&mode=qfq&provider=tencent"
    with client(lambda _: httpx.Response(200, json=payload)) as api:
        assert api.get(request).status_code == 200
        healthy = capability(api, "tencent", "daily:qfq")

        payload = {"code": 0, "data": {"sh600519": {"day": []}}}
        assert api.get(request).status_code == 502
        assert capability(api, "tencent", "daily:qfq") == healthy

        payload = invalid_payload
        for _ in range(2):
            result = api.get(request)
            assert result.status_code == 502
            assert result.json()["error"]["code"] == "provider_unavailable"
            health = capability(api, "tencent", "daily:qfq")
            assert health["ready"] is False and health["lastSuccessAt"] == healthy["lastSuccessAt"]

        payload = valid
        assert api.get(request).status_code == 200
        assert capability(api, "tencent", "daily:qfq")["ready"] is True


@pytest.mark.parametrize("invalid_other_mirror", [False, True])
def test_daily_health_separates_symbol_gap_mirror_limit_and_corruption(invalid_other_mirror):
    def upstream(request):
        code = request.url.params["param"].split(",")[0]
        if code == "sh600519":
            return tencent_bars(code, qfqday=[BAR])
        if request.url.host == "proxy.finance.qq.com":
            if invalid_other_mirror:
                return tencent_bars(code, qfqday=[BAR, BAR])
            return tencent_bars(code, qfqday=[["2026-11-27", *BAR[1:]]])
        return httpx.Response(429)

    with client(upstream) as api:
        path = "/v1/kline/daily?mode=qfq&through=2026-11-30&provider=tencent&symbol="
        assert api.get(path + "sh600519").status_code == 200
        before = capability(api, "tencent", "daily:qfq")
        failed = api.get(path + "sh600000")
        assert failed.status_code == 429 and failed.json()["error"]["code"] == "rate_limited"
        after = capability(api, "tencent", "daily:qfq")
        assert after["ready"] is (not invalid_other_mirror)
        assert after["lastSuccessAt"] == before["lastSuccessAt"]


def test_valid_zero_volume_auction_quote_recovers_source_health():
    responses = iter([httpx.Response(503), tencent_quotes(quote_line(
        "sh600519", stamp="20261130091700", volume="0", opening="0", high="0", low="0",
    ))])
    with client(lambda _: next(responses), now="2026-11-30T09:17:00+08:00") as api:
        path = "/v1/quotes/batch"
        body = {"symbols": ["sh600519"]}
        assert api.post(path, json=body).status_code == 502
        assert capability(api, "tencent", "quotes")["ready"] is False
        row = api.post(path, json=body).json()["data"]["items"][0]
        assert row["quoteUnverified"] is False and row["quoteTradePending"] is True
        assert capability(api, "tencent", "quotes")["ready"] is True


def test_configured_holidays_allow_mixed_separators_and_ignore_invalid_tokens(monkeypatch):
    monkeypatch.setenv("MARKET_GATEWAY_HOLIDAYS", "2026-11-25 2026-11-26;误输，2026-11-27；2026-02-30,2026-11-30")
    with client(lambda _: pytest.fail("configured holiday reached provider"), holidays=None) as api:
        assert api.get("/v1/health").status_code == 200
        for day in ("2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"):
            result = api.get(f"/v1/kline/daily?symbol=sh600519&through={day}")
            assert result.status_code == 400 and result.json()["error"]["code"] == "invalid_request"


def test_shutdown_requires_configured_token_and_invokes_callback():
    called = []
    app = create_app(
        clock=lambda: NOW,
        transport=httpx.MockTransport(lambda _: pytest.fail("unexpected upstream call")),
        token="ephemeral-shutdown-token",
        holidays=[],
        on_shutdown=lambda: called.append(True),
    )
    with TestClient(app) as api:
        assert api.post("/v1/shutdown").status_code == 401
        assert api.post("/v1/shutdown", headers={"X-Gateway-Token": "wrong"}).status_code == 401
        accepted = api.post("/v1/shutdown", headers={"X-Gateway-Token": "ephemeral-shutdown-token"})
        assert accepted.status_code == 202
        assert accepted.json()["data"] == {"shuttingDown": True}
        assert called == [True]
    with TestClient(app, client=("192.0.2.5", 1234)) as api:
        assert api.post("/v1/shutdown", headers={"X-Gateway-Token": "ephemeral-shutdown-token"}).status_code == 403
        assert called == [True]


def test_singleflight_cache_reuses_recent_quotes_and_daily_bars():
    calls = {"quotes": 0, "daily": 0}

    def upstream(request):
        if request.url.host == "qt.gtimg.cn":
            calls["quotes"] += 1
            return tencent_quotes(quote_line("sh600519"))
        calls["daily"] += 1
        return tencent_bars("sh600519", day=[BAR])

    app = create_app(clock=lambda: NOW, transport=httpx.MockTransport(upstream), token="", holidays=[], cache_enabled=True)
    with TestClient(app) as api:
        assert api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]}).status_code == 200
        assert api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]}).status_code == 200
        assert api.get("/v1/kline/daily?symbol=sh600519&provider=tencent").status_code == 200
        assert api.get("/v1/kline/daily?symbol=sh600519&provider=tencent").status_code == 200
        assert calls == {"quotes": 1, "daily": 1}


def test_negative_ohlc_with_missing_price_degrades_quotes_health():
    with client(lambda _: tencent_quotes(quote_line("sh600519", price="", high="-1"))) as api:
        res = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]})
        row = res.json()["data"]["items"][0]
        assert row["qualityFlags"] == ["invalid_ohlc"]
        assert capability(api, "tencent", "quotes")["ready"] is False


def test_eastmoney_daily_covers_beijing_raw_and_etf_qfq_and_rejects_mismatch():
    def upstream(request):
        secid = request.url.params["secid"]
        fqt = request.url.params["fqt"]
        if secid == "0.920002":
            assert fqt == "0"
            return httpx.Response(200, json={"data": {"code": "920002", "market": 0, "klines": ["2026-11-30,45.0,49.97,50.5,44.8,8000"]}})
        if secid == "1.510300":
            assert fqt == "1"
            return httpx.Response(200, json={"data": {"code": "510300", "market": 1, "klines": ["2026-11-30,4.16,4.183,4.20,4.15,120000"]}})
        return httpx.Response(200, json={"data": {"code": "600000", "market": 1, "klines": ["2026-11-30,10,10.5,10.8,9.9,100"]}})

    with client(upstream) as api:
        bj = api.get("/v1/kline/daily?symbol=bj920002&mode=raw&provider=eastmoney&limit=10").json()
        assert bj["upstreamVendor"] == "eastmoney"
        assert bj["data"]["bars"][0]["close"] == 49.97

        etf = api.get("/v1/kline/daily?symbol=sh510300&mode=qfq&provider=eastmoney&limit=10").json()
        assert etf["upstreamVendor"] == "eastmoney"
        assert etf["data"]["bars"][0]["close"] == 4.183

        mismatch = api.get("/v1/kline/daily?symbol=sh600519&mode=raw&provider=eastmoney&limit=10")
        assert mismatch.status_code == 502
        assert capability(api, "eastmoney", "daily:raw")["ready"] is False


def test_sohu_daily_maps_low_high_columns_and_rejects_unsupported_modes():
    def upstream(request):
        assert request.url.params["code"] == "cn_600519"
        return httpx.Response(200, json=[{
            "code": "cn_600519",
            "status": 0,
            "hq": [["2026-11-30", "1465.00", "1465.50", "-6.86", "-0.47%", "1456.36", "1490.00", "47754", "700797.00", "0.38%"]],
        }])

    with client(upstream) as api:
        res = api.get("/v1/kline/daily?symbol=sh600519&mode=raw&provider=sohu&limit=10").json()
        bar = res["data"]["bars"][0]
        assert res["upstreamVendor"] == "sohu"
        assert (bar["open"], bar["close"], bar["high"], bar["low"], bar["volume"]) == (1465.0, 1465.5, 1490.0, 1456.36, 47754.0)
        assert api.get("/v1/kline/daily?symbol=bj920002&mode=raw&provider=sohu").status_code == 400
        assert api.get("/v1/kline/daily?symbol=sh510300&provider=sohu").status_code == 400
        assert api.get("/v1/kline/daily?symbol=sh600519&mode=qfq&provider=sohu").status_code == 400


def test_sohu_daily_anchors_the_window_to_historical_through():
    def upstream(request):
        assert request.url.params["end"] == "20250630"
        assert request.url.params["start"] == "20250302"
        assert {key: request.url.params[key] for key in ("stat", "order", "period", "rt")} == {
            "stat": "0", "order": "A", "period": "d", "rt": "json",
        }
        payload = [{
            "code": "cn_600519", "status": 0, "stat": ["股价统计"],
            "hq": [[day, "10", "10.1", "0.1", "1%", "9.9", "10.2", "1000"] for day in ("2025-06-27", "2025-06-30")],
        }]
        return httpx.Response(200, headers={"Content-Type": "application/json; charset=GBK"},
                              content=json.dumps(payload, ensure_ascii=False).encode("gbk"))

    with client(upstream) as api:
        response = api.get("/v1/kline/daily?symbol=sh600519&provider=sohu&limit=10&through=2025-06-30")
        assert response.status_code == 200
        assert response.json()["data"]["lastBarDate"] == "2025-06-30"


@pytest.mark.parametrize("mode", ["raw", "qfq"])
def test_tencent_daily_sends_the_historical_cutoff(mode):
    def upstream(request):
        adjustment = "qfq" if mode == "qfq" else ""
        assert request.url.params["param"] == f"sh600519,day,,2025-06-30,10,{adjustment}"
        return tencent_bars("sh600519", **{f"{adjustment}day": [["2025-06-30", *BAR[1:]]]})

    with client(upstream) as api:
        response = api.get(f"/v1/kline/daily?symbol=sh600519&provider=tencent&mode={mode}&limit=10&through=2025-06-30")
        assert response.status_code == 200
        assert response.json()["data"]["lastBarDate"] == "2025-06-30"


def test_eastmoney_daily_rejects_data_after_requested_through():
    def upstream(request):
        assert request.url.params["end"] == "20250630"
        assert request.url.params["lmt"] == "2"
        return httpx.Response(200, json={"data": {"code": "600519", "market": 1,
            "klines": ["2025-06-27,10,10,10,10,1000", "2025-06-30,10,10,10,10,1000",
                       "2025-07-01,10,10,10,10,1000"]}})

    with client(upstream) as api:
        response = api.get("/v1/kline/daily?symbol=sh600519&provider=eastmoney&limit=2&through=2025-06-30")
        assert response.status_code == 502
        health = api.get("/v1/health").json()["data"]["providers"]["eastmoney"]["capabilities"]["daily:raw"]
        assert health["ready"] is False


def test_intraday_kline_validates_session_and_falls_back_to_sina():
    bars_payload = ["2026-11-30 10:00,10.0,10.2,10.3,9.9,500", "2026-11-30 15:00,10.2,10.5,10.6,10.1,800"]

    def upstream(request):
        if "quotes.sina.cn" in str(request.url):
            return httpx.Response(200, json=[{"day": "2026-11-30 15:00:00", "open": "10.2", "close": "10.5", "high": "10.6", "low": "10.1", "volume": "80000"}])
        return httpx.Response(200, json={"data": {"code": "600519", "market": 1, "klines": bars_payload}})

    with client(upstream) as api:
        ok = api.get("/v1/kline/intraday?symbol=sh600519&period=30m&limit=10").json()
        assert ok["upstreamVendor"] == "eastmoney"
        assert ok["data"]["lastTs"] == "2026-11-30 15:00"
        assert len(ok["data"]["bars"]) == 2
        assert capability(api, "eastmoney", "intraday")["ready"] is True

        bars_payload.append("2026-11-30 12:00,10.2,10.3,10.4,10.1,100")
        rejected = api.get("/v1/kline/intraday?symbol=sh600519&period=30m&limit=10&provider=eastmoney")
        assert rejected.status_code == 502
        assert capability(api, "eastmoney", "intraday")["ready"] is False

        fallback = api.get("/v1/kline/intraday?symbol=sh600519&period=30m&limit=10").json()
        assert fallback["upstreamVendor"] == "sina"
        assert fallback["data"]["bars"][0]["volume"] == 800.0
        assert capability(api, "sina", "intraday")["ready"] is True


def test_overview_fund_flow_and_announcements_with_cninfo_fallback():
    fail_em_notices = False
    notice_code = "600519"
    catalog_calls = 0
    ts_close = int(datetime.fromisoformat("2026-11-30T15:00:00+08:00").timestamp())

    def upstream(request):
        nonlocal catalog_calls
        if "ulist.np/get" in str(request.url):
            return httpx.Response(200, json={"data": {"diff": [
                {"f12": "000001", "f13": 1, "f14": "上证指数", "f2": 3674.49, "f3": 1.89, "f4": 68.1, "f5": 1000, "f6": 2e11,
                 "f15": 3680, "f16": 3610, "f17": 3620, "f18": 3606.39, "f104": 1800, "f105": 400, "f106": 50, "f124": ts_close},
                {"f12": "399001", "f13": 0, "f14": "深证成指", "f2": 11153.74, "f3": 3.14, "f4": 339.5, "f5": 2000, "f6": 3e11,
                 "f15": 11200, "f16": 10900, "f17": 10950, "f18": 10814.24, "f104": 2200, "f105": 600, "f106": 50, "f124": ts_close},
            ]}})
        if "fflow/kline/get" in str(request.url):
            return httpx.Response(200, json={"data": {"code": "600519", "market": 1, "klines": ["2026-11-30 15:00,-12500000.0,0,0,0,0"]}})
        if "np-anotice-stock" in str(request.url):
            if fail_em_notices:
                return httpx.Response(503)
            return httpx.Response(200, json={"data": {"list": [{
                "title": "股份回购进展公告", "notice_date": "2026-11-30 00:00:00", "art_code": "AN123",
                "codes": [{"stock_code": "600519", "market_code": "1"}],
            }]}})
        if request.url.path.endswith("szse_stock.json"):
            catalog_calls += 1
            return httpx.Response(200, json={"stockList": [{"code": "600519", "orgId": "gssh0600519"}]})
        if "cninfo.com.cn" in str(request.url):
            assert parse_qs(request.content.decode())["stock"] == ["600519,gssh0600519"]
            return httpx.Response(200, json={"announcements": [{"secCode": notice_code, "announcementTitle": "巨潮官方公告", "announcementTime": NOW, "adjunctUrl": "finalpage/2026-11-30/1.PDF"}]})
        return httpx.Response(404)

    with client(upstream) as api:
        ov = api.get("/v1/market/overview").json()
        assert ov["upstreamVendor"] == "eastmoney"
        assert ov["degraded"] is False
        assert ov["data"]["breadth"] == {"up": 4000, "down": 1000, "flat": 100, "upRatio": 80.0,
                                            "coverage": "sh-sz", "quoteObservedAt": ts_close * 1000, "upstreamVendor": "eastmoney"}
        assert all("breadthEvidence" not in row for row in ov["data"]["indices"])

        ff = api.get("/v1/fund-flow?symbol=sh600519").json()
        assert ff["data"]["mainNetInflow"] == -12500000.0
        assert ff["data"]["quoteUnverified"] is False
        assert "evidence" not in ff["data"]
        assert capability(api, "eastmoney", "fundFlow")["ready"] is True

        ann1 = api.get("/v1/announcements?symbol=sh600519").json()
        assert ann1["upstreamVendor"] == "eastmoney"
        assert ann1["data"]["items"][0]["title"] == "股份回购进展公告"

        fail_em_notices = True
        ann2 = api.get("/v1/announcements?symbol=sh600519").json()
        assert ann2["upstreamVendor"] == "cninfo"
        assert ann2["data"]["items"][0]["title"] == "巨潮官方公告"
        assert capability(api, "cninfo", "announcements")["ready"] is True
        assert capability(api, "eastmoney", "announcements")["ready"] is False
        notice_code = "000001"
        assert api.get("/v1/announcements?symbol=sh600519").status_code == 502
        assert capability(api, "cninfo", "announcements")["ready"] is False
        assert catalog_calls == 1


def test_cache_hit_does_not_change_provider_health_and_calendar_change_invalidates_cache():
    token = "test-token"
    held = "/v1/kline/daily?symbol=sh600519&provider=tencent"
    calls = []

    def upstream(request):
        code = request.url.params["param"].split(",")[0]
        calls.append(code)
        return tencent_bars(code, day=[BAR]) if code == "sh600519" else httpx.Response(503)

    app = create_app(clock=lambda: NOW, transport=httpx.MockTransport(upstream), token=token, holidays=[], cache_enabled=True)
    with TestClient(app, headers={"X-Gateway-Token": token}) as api:
        assert api.get(held).status_code == 200
        assert api.get(held.replace("600519", "600000")).status_code == 502
        assert capability(api, "tencent", "daily:raw")["ready"] is False
        assert api.get(held).status_code == 200
        assert calls.count("sh600519") == 1
        assert capability(api, "tencent", "daily:raw")["ready"] is False
        assert api.put("/v1/calendar", json={"holidays": "2026-11-30"}).status_code == 200
        assert api.get(held).status_code == 502


def test_cancelled_singleflight_waiter_releases_failed_task():
    async def exercise():
        cache = SingleflightTtlCache()
        started, finish = asyncio.Event(), asyncio.Event()
        unhandled = []
        asyncio.get_running_loop().set_exception_handler(lambda _, ctx: unhandled.append(ctx))

        async def fail():
            started.set()
            await finish.wait()
            raise RuntimeError("source failed")

        waiter = asyncio.create_task(cache.get_or_load("quote", 10, fail))
        await started.wait()
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        finish.set()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        result = await cache.get_or_load("quote", 10, lambda: asyncio.sleep(0, result="recovered"))
        assert not unhandled
        return result

    assert asyncio.run(exercise()) == "recovered"


def test_gateway_rejects_negative_turnover_and_future_minute_or_flow():
    def upstream(request):
        ident = {"code": "600519", "market": 1}
        if request.url.host == "qt.gtimg.cn":
            return tencent_quotes(quote_line("sh600519", stamp="20261130100000", volume="-1", volume_ratio="-1"))
        if "fflow" in request.url.path:
            return httpx.Response(200, json={"data": {**ident, "klines": ["2026-11-30 14:30,12500"]}})
        return httpx.Response(200, json={"data": {**ident, "klines": ["2026-11-30 15:00,10.2,10.5,10.8,10.1,120"]}})

    with client(upstream, now="2026-11-30T10:00:00+08:00") as api:
        quote = api.post("/v1/quotes/batch", json={"symbols": ["sh600519"]}).json()["data"]["items"][0]
        assert quote["quoteUnverified"] and quote["price"] is None and "invalid_volume" in quote["qualityFlags"]
        assert api.get("/v1/kline/intraday?symbol=sh600519&period=60m&provider=eastmoney").status_code == 502
        flow = api.get("/v1/fund-flow?symbol=sh600519")
        assert flow.status_code == 502 and flow.json()["error"]["code"] == "provider_unavailable"
        assert capability(api, "eastmoney", "fundFlow")["ready"] is False


@pytest.mark.parametrize("provider", ["eastmoney", "sina"])
def test_intraday_accepts_an_open_period_but_delivers_only_completed_bars(provider):
    stamps = ["2026-11-27 15:00", "2026-11-30 10:00", "2026-11-30 10:30"]

    def upstream(_):
        rows = [[stamp, *BAR[1:]] for stamp in stamps]
        if provider == "sina":
            return sina_bars(rows)
        return httpx.Response(200, json={"data": {"code": "600519", "market": 1, "klines": [",".join(row) for row in rows]}})

    url = f"/v1/kline/intraday?symbol=sh600519&period=30m&provider={provider}"
    with client(upstream, now="2026-11-30T10:05:00+08:00") as api:
        result = api.get(url)
        assert result.status_code == 200
        assert [bar["ts"] for bar in result.json()["data"]["bars"]] == stamps[:2]
        assert capability(api, provider, "intraday")["ready"] is True
        stamps.append("2026-11-30 11:00")
        assert api.get(url).status_code == 502
        assert capability(api, provider, "intraday")["ready"] is False


@pytest.mark.parametrize("now,expected_count", [
    ("2026-11-30T10:29:59+08:00", 1),
    ("2026-11-30T10:30:00+08:00", 1),
    ("2026-11-30T10:30:59+08:00", 1),
    ("2026-11-30T10:31:00+08:00", 2),
])
def test_intraday_finalizes_after_the_close_minute(now, expected_count):
    stamps = ["2026-11-27 15:00", "2026-11-30 10:30"]

    def upstream(_):
        return httpx.Response(200, json={"data": {"code": "600519", "market": 1,
                                                  "klines": [",".join([stamp, *BAR[1:]]) for stamp in stamps]}})

    with client(upstream, now=now) as api:
        result = api.get("/v1/kline/intraday?symbol=sh600519&period=60m&provider=eastmoney")
        assert result.status_code == 200
        assert [bar["ts"] for bar in result.json()["data"]["bars"]] == stamps[:expected_count]


def test_fund_flow_missing_and_auction_do_not_damage_health_but_invalid_data_does():
    observed = ["2026-11-30 10:00,100"]
    data = {"code": "600519", "market": 1, "klines": observed}
    received_at = int(datetime.fromisoformat("2026-11-30T10:00:00+08:00").timestamp() * 1000)
    app = create_app(clock=lambda: received_at, token="", capture_shadow_evidence=True,
                     transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"data": data})))
    with TestClient(app) as api:
        url = "/v1/fund-flow?symbol=sh600519"
        response = api.get(url)
        assert response.status_code == 200
        assert response.json()["data"]["evidence"] == {"secid": "1.600519", "receivedAt": received_at, "row": observed[0]}
        initial = capability(api, "eastmoney", "fundFlow")
        for values in ([], ["2026-11-30 09:25,100"]):
            data["klines"] = values
            assert api.get(url).json()["error"]["code"] == "data_missing"
            assert capability(api, "eastmoney", "fundFlow") == initial
        data["klines"] = ["invalid,100"]
        assert api.get(url).json()["error"]["code"] == "provider_unavailable"
        assert capability(api, "eastmoney", "fundFlow")["ready"] is False


def test_overview_rechecks_cached_quotes_and_rejects_inconsistent_price_bounds():
    def stamp(t):
        return int(datetime.fromisoformat(f"2026-11-30T{t}+08:00").timestamp() * 1000)

    now = stamp("13:06:59")
    stamp_ms = stamp("13:01:00")
    calls = 0
    high = 3010

    def upstream(_):
        nonlocal calls
        calls += 1
        rows = [{"f12": code, "f13": market, "f2": 3000, "f18": 2990, "f15": high, "f124": stamp_ms // 1000,
                 "f104": 9, "f105": 1, "f106": 1} for code, market in [("000001", 1), ("399001", 0)]]
        return httpx.Response(200, json={"data": {"diff": rows}})

    app = create_app(clock=lambda: now, transport=httpx.MockTransport(upstream), token="", cache_enabled=True, capture_shadow_evidence=True)
    with TestClient(app) as api:
        url = "/v1/market/overview"
        data = api.get(url).json()["data"]
        assert data["breadth"]["upRatio"] == 90
        for index in data["indices"]:
            evidence = index["breadthEvidence"]
            assert evidence["provider"] == "eastmoney" and evidence["receivedAt"] == now
            assert evidence["row"]["f12"] == index["code"] and evidence["row"]["f104"] == index["upCount"]
        now = stamp("13:07:00")
        stale = api.get(url).json()
        assert stale["degraded"] and stale["data"]["breadth"] is None and calls == 1
        assert stale["data"]["indices"][0]["breadthEvidence"]["receivedAt"] == stamp("13:06:59")
    high = 2950
    with client(upstream, now="2026-11-30T13:01:00+08:00") as api:
        bad = api.get(url).json()
        assert bad["degraded"] and bad["data"]["breadth"] is None
        assert capability(api, "eastmoney", "overview")["ready"] is False


def test_index_announcements_are_rejected_before_upstream_and_preserve_stock_health():
    requested = []

    def upstream(request):
        assert request.url.host == "np-anotice-stock.eastmoney.com"
        code = request.url.params["stock_list"]
        requested.append(code)
        if code == "510300":
            return httpx.Response(503)
        assert code == "000001"
        return httpx.Response(200, json={"data": {"list": [{"title": "平安银行公告", "notice_date": "2026-11-30",
            "codes": [{"stock_code": "000001", "market_code": "0"}]}]}})

    with client(upstream) as api:
        stock = api.get("/v1/announcements?symbol=sz000001")
        assert stock.status_code == 200
        assert stock.json()["data"]["instrumentId"] == "CN.SZ.000001"
        for symbol in ("sh000001", "sz399001"):
            rejected = api.get(f"/v1/announcements?symbol={symbol}")
            assert rejected.status_code == 400
            assert rejected.json()["error"]["code"] == "unsupported_mode"
        assert requested == ["000001"]
        assert capability(api, "eastmoney", "announcements")["ready"] is True
        assert api.get("/v1/announcements?symbol=sh510300").status_code == 502
        assert requested == ["000001", "510300"]


def test_unverified_announcement_is_rejected_and_cninfo_can_recover():
    def upstream(request):
        if request.url.host == "np-anotice-stock.eastmoney.com":
            return httpx.Response(200, json={"data": {"list": [{"title": "平安银行公告",
                "codes": [{"stock_code": "000001", "market_code": "0"}, {"stock_code": "600519", "market_code": "0"}]}]}})
        if request.url.path.endswith("szse_stock.json"):
            return httpx.Response(200, json={"stockList": [{"code": "600519", "orgId": "gssh0600519"}]})
        assert parse_qs(request.content.decode())["stock"] == ["600519,gssh0600519"]
        return httpx.Response(200, json={"announcements": [
            {"secCode": "600519", "announcementTitle": "核验后的公告", "announcementTime": NOW},
        ]})

    with client(upstream) as api:
        response = api.get("/v1/announcements?symbol=sh600519")
        assert response.status_code == 200
        assert response.json()["upstreamVendor"] == "cninfo"
        assert response.json()["data"]["items"][0]["title"] == "核验后的公告"
        assert capability(api, "eastmoney", "announcements")["ready"] is False


def test_announcement_dates_are_required_in_both_providers():
    timestamp = None

    def upstream(request):
        if request.url.host == "np-anotice-stock.eastmoney.com":
            return httpx.Response(200, json={"data": {"list": [{"title": "日期无效的公告", "notice_date": "2026-11-31",
                "codes": [{"stock_code": "600519", "market_code": "1"}]}]}})
        if request.url.path.endswith("szse_stock.json"):
            return httpx.Response(200, json={"stockList": [{"code": "600519", "orgId": "gssh0600519"}]})
        return httpx.Response(200, json={"announcements": [
            {"secCode": "600519", "announcementTitle": "巨潮公告", "announcementTime": timestamp},
        ]})

    with client(upstream) as api:
        url = "/v1/announcements?symbol=sh600519"
        assert api.get(url).status_code == 502
        assert capability(api, "eastmoney", "announcements")["ready"] is False
        assert capability(api, "cninfo", "announcements")["ready"] is False
        timestamp = NOW
        result = api.get(url)
        assert result.status_code == 200
        assert result.json()["data"]["items"] == [{"date": "2026-11-30", "title": "巨潮公告", "url": ""}]


def test_beijing_announcements_never_query_cninfo_and_exright_marker_is_kept():
    def upstream(request):
        if request.url.host == "np-anotice-stock.eastmoney.com":
            return httpx.Response(200, json={"data": {"list": None}})
        assert request.url.host != "www.cninfo.com.cn"
        return tencent_bars("sh689009", qfqday=[[*BAR, {
            "cqr": BAR[0], "djr": "2026-11-27", "FHcontent": "10派2.5元送1股转2股",
        }]])

    with client(upstream) as api:
        assert api.get("/v1/announcements?symbol=bj920002").status_code == 502
        bars = api.get("/v1/kline/daily?symbol=sh689009&mode=qfq&provider=tencent").json()["data"]["bars"]
        assert bars[0]["exRightPreviousDate"] == "2026-11-27"
        assert bars[0]["exRightDistribution"] == "10派2.5元送1股转2股"


def test_overview_does_not_aggregate_single_stale_market_or_cache_stale_result():
    calls = 0

    def upstream(request):
        nonlocal calls
        calls += 1
        assert "1.000852" in request.url.params["secids"] and "1.000688" not in request.url.params["secids"]
        observed = int(datetime.fromisoformat("2026-11-30T09:50:00+08:00").timestamp())
        row = {"f12": "000001", "f13": 1, "f2": 3000, "f18": 3000, "f104": 90, "f105": 10, "f106": 1, "f124": observed}
        return httpx.Response(200, json={"data": {"diff": [row, row]}})

    now = int(datetime.fromisoformat("2026-11-30T10:10:00+08:00").timestamp() * 1000)
    app = create_app(clock=lambda: now, transport=httpx.MockTransport(upstream), token="", holidays=[], cache_enabled=True)
    with TestClient(app) as api:
        for _ in range(2):
            overview = api.get("/v1/market/overview").json()
            assert overview["degraded"] and overview["data"]["breadth"] is None
            assert len(overview["data"]["indices"]) == 1
            assert capability(api, "eastmoney", "overview")["ready"] is False
        assert calls == 2
