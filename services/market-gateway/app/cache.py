import asyncio
import time
from collections.abc import Awaitable, Callable
from typing import TypeVar

T = TypeVar("T")


class SingleflightTtlCache:
    """短 TTL + 单飞合并内存缓存，避免高频并发请求穿透上游行情接口。"""

    def __init__(self, *, monotonic=time.monotonic, max_entries: int = 512):
        self.monotonic = monotonic
        self.max_entries = max_entries
        self._values: dict[str, tuple[float, object]] = {}
        self._inflight: dict[str, asyncio.Task] = {}

    async def get_or_load(
        self,
        key: str,
        ttl_seconds: float,
        loader: Callable[[], Awaitable[T]],
        *,
        cache_if: Callable[[T], bool] | None = None,
    ) -> T:
        if ttl_seconds <= 0:
            return await loader()
        now = self.monotonic()
        cached = self._values.get(key)
        if cached is not None and cached[0] > now:
            return cached[1]  # type: ignore[return-value]
        task = self._inflight.get(key)
        if task is None:
            task = asyncio.create_task(self._load_and_store(key, ttl_seconds, loader, cache_if))
            # 若所有调用方取消，后台单飞任务仍需回收异常。
            task.add_done_callback(lambda done: None if done.cancelled() else done.exception())
            self._inflight[key] = task
        return await asyncio.shield(task)

    async def _load_and_store(
        self,
        key: str,
        ttl_seconds: float,
        loader: Callable[[], Awaitable[T]],
        cache_if: Callable[[T], bool] | None,
    ) -> T:
        try:
            value = await loader()
            if cache_if is None or cache_if(value):
                self._evict_if_needed()
                self._values[key] = (self.monotonic() + ttl_seconds, value)
            return value
        finally:
            self._inflight.pop(key, None)

    def _evict_if_needed(self):
        if len(self._values) < self.max_entries:
            return
        now = self.monotonic()
        expired = [k for k, (expires_at, _) in self._values.items() if expires_at <= now]
        for k in expired:
            self._values.pop(k, None)
        if len(self._values) >= self.max_entries:
            oldest = next(iter(self._values))
            self._values.pop(oldest, None)

    def clear(self):
        self._values.clear()
