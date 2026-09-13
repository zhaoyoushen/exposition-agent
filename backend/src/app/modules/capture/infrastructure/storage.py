"""Supabase 私有 bucket 适配器；高权限存储凭证仅在服务端使用，业务归属先由用例验证。"""

import httpx

from app.modules.capture.application.contracts import MAX_AUDIO_BYTES, StorageUnavailable

BUCKET = "exhibition-audio"


class SupabaseAudioStorage:
    def __init__(self, client: httpx.AsyncClient, origin: str, key: str):
        self.client, self.origin, self.key = client, origin.rstrip("/"), key

    def headers(self) -> dict:
        if not self.key:
            raise StorageUnavailable()
        return {"apikey": self.key, "Authorization": f"Bearer {self.key}"}

    async def delete(self, key: str) -> None:
        """精确删除一个派生路径；重复删除不存在的对象也可成功，支持重放。"""
        try:
            response = await self.client.request(
                "DELETE",
                f"{self.origin}/storage/v1/object/{BUCKET}",
                headers=self.headers(),
                json={"prefixes": [key]},
                timeout=45,
            )
            response.raise_for_status()
        except httpx.HTTPError:
            raise StorageUnavailable() from None

    async def put(self, key: str, content: bytes, content_type: str) -> None:
        """只写入服务端派生的不可变路径；相同内容可重复上传，不自动重试网络请求。"""
        try:
            response = await self.client.post(
                f"{self.origin}/storage/v1/object/{BUCKET}/{key}",
                headers={**self.headers(), "Content-Type": content_type, "x-upsert": "true"},
                content=content,
                timeout=45,
            )
            response.raise_for_status()
        except httpx.HTTPError:
            raise StorageUnavailable() from None

    async def get(self, key: str) -> bytes:
        """通过鉴权下载并限制响应字节数，绝不返回公开对象地址。"""
        try:
            async with self.client.stream(
                "GET",
                f"{self.origin}/storage/v1/object/{BUCKET}/{key}",
                headers=self.headers(),
                timeout=45,
            ) as response:
                response.raise_for_status()
                content = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(content) + len(chunk) > MAX_AUDIO_BYTES:
                        raise StorageUnavailable()
                    content.extend(chunk)
                return bytes(content)
        except httpx.HTTPError:
            raise StorageUnavailable() from None
