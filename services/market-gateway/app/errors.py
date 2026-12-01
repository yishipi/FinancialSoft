class GatewayError(Exception):
    """可安全返回给调用方的请求或上游错误。"""

    def __init__(self, status: int, code: str, message: str, *, affects_health: bool = True):
        super().__init__(message)
        self.status = status
        self.code = code
        self.affects_health = affects_health

    @property
    def retryable(self) -> bool:
        return self.status == 429 or self.status >= 500


class InvalidUpstreamData(GatewayError):
    """供应商已返回响应，但数据未通过契约或整窗校验。"""

    def __init__(self, message: str):
        super().__init__(502, "provider_unavailable", message)


def prefer_upstream_error(previous: GatewayError | None, current: GatewayError) -> GatewayError:
    """回退失败时保留能解释恢复方式的错误。"""
    priority = {"gateway_timeout": 1, "rate_limited": 2, "market_verification_required": 3}
    if previous is None or priority.get(current.code, 0) > priority.get(previous.code, 0):
        return current
    return previous
