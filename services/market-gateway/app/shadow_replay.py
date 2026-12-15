"""离线重放影子报告的东财输入，使用网关生产解析路径。"""

import asyncio
import json
import sys

import httpx

from .errors import GatewayError
from .market_rules import TradingCalendar, parse_configured_holidays
from .providers import WebMarketSources


async def replay(samples, holidays):
    calendar = TradingCalendar(parse_configured_holidays(holidays))
    results = []
    for sample in samples:
        def response(_request):
            return httpx.Response(200, json={"data": {"diff": [sample["row"]]}})

        async with httpx.AsyncClient(transport=httpx.MockTransport(response)) as client:
            source = WebMarketSources(client, lambda: sample["receivedAt"], calendar)
            try:
                parsed = (await source.eastmoney_overview())["indices"][0]
                results.append(None if parsed["quoteUnverified"] else parsed)
            except GatewayError:
                results.append(None)
    return results


def main():
    request = json.load(sys.stdin)
    json.dump(asyncio.run(replay(request["samples"], request["holidays"])), sys.stdout, ensure_ascii=True)


if __name__ == "__main__":
    main()
