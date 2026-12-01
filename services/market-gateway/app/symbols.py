import re
from dataclasses import dataclass


SH_ETF = re.compile(r"51[0-35-8]|520[5-9]|526|530|551|56[0-35-7]|58[1789]")
BEIJING_PREFIXES = ("4", "8", "92")


@dataclass(frozen=True)
class Symbol:
    """保留交易所与证券代码，供不同来源请求及核对响应身份。"""

    market: str
    code: str
    kind: str

    @property
    def tencent_code(self) -> str:
        return f"{self.market.lower()}{self.code}"

    @property
    def secid(self) -> str:
        return f"{int(self.market == 'SH')}.{self.code}"

    def fields(self) -> dict:
        return {
            "instrumentId": f"CN.{self.market}.{self.code}",
            "tencentCode": self.tencent_code,
            "secid": self.secid,
            "market": self.market,
            "code": self.code,
            "kind": self.kind,
        }


def parse_symbol(value: str) -> Symbol:
    """仅接受带市场标识的沪深北股票、沪深 ETF 和指数。"""
    identifier = value.strip().upper()
    standard = re.fullmatch(r"(?:CN\.(SH|SZ|BJ)\.|(SH|SZ|BJ)[.\-_:]?)([0-9]{6})", identifier)
    suffix = re.fullmatch(r"([0-9]{6})[.\-_:]?(SH|SZ|BJ)", identifier)
    secid = re.fullmatch(r"([01])\.([0-9]{6})", identifier)
    if standard:
        first, second, code = standard.groups()
        market = first or second
    elif suffix:
        code, market = suffix.groups()
    elif secid:
        exchange, code = secid.groups()
        market = "SH" if exchange == "1" else "BJ" if code.startswith(BEIJING_PREFIXES) else "SZ"
    else:
        raise ValueError("请提供含市场的证券代码，例如 sh600519 或 CN.SH.600519")

    kind = symbol_kind(market, code)
    if not kind:
        raise ValueError(f"不支持证券 {market}.{code}")
    return Symbol(market, code, kind)


def symbol_kind(market: str, code: str) -> str | None:
    if market == "SH":
        if code.startswith("000"):
            return "index"
        if SH_ETF.match(code):
            return "etf"
        if re.match(r"60[0135]|68[89]", code):
            return "stock"
    if market == "SZ":
        if code.startswith("399"):
            return "index"
        if code.startswith(("158", "159")) and code != "159900":
            return "etf"
        if re.match(r"00[0-3]|30[01]", code):
            return "stock"
    # 保留北交所旧代码的行情查询身份，交易资格仍由 Node 按当前代码判断。
    if market == "BJ" and code.startswith(BEIJING_PREFIXES):
        return "stock"
    return None
