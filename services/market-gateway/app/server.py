"""Windows 友好启动入口：将 /v1/shutdown 直接绑定到 uvicorn.Server.should_exit。"""

import os
from ipaddress import ip_address
import uvicorn

from .main import create_app


def main():
    host = os.getenv("MARKET_GATEWAY_HOST", "127.0.0.1").strip() or "127.0.0.1"
    port = int(os.getenv("MARKET_GATEWAY_PORT", "43229"))
    token = os.getenv("MARKET_GATEWAY_TOKEN", "")
    try:
        loopback = ip_address(host).is_loopback
    except ValueError:
        loopback = host.lower() == "localhost"
    if not loopback and not token.strip():
        raise SystemExit("绑定非回环地址时必须设置 MARKET_GATEWAY_TOKEN")
    server_ref: dict[str, uvicorn.Server] = {}

    def trigger_shutdown():
        server = server_ref.get("server")
        if server is not None:
            server.should_exit = True

    capture_shadow_evidence = loopback and os.getenv("MARKET_GATEWAY_SHADOW_EVIDENCE") == "1"
    app = create_app(on_shutdown=trigger_shutdown, token=token, capture_shadow_evidence=capture_shadow_evidence)
    config = uvicorn.Config(app, host=host, port=port, proxy_headers=False, log_level="warning")
    server = uvicorn.Server(config)
    server_ref["server"] = server
    server.run()


if __name__ == "__main__":
    main()
