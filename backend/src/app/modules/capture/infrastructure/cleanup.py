"""运维清理入口：使用独立管理进程的数据库连接，不向 HTTP 暴露跨用户扫描。

只扫描到期、会话/账号已删除或已有删除意图的清单。短事务领取后释放锁，
外部删除成功才标记完成；保留 tombstone 并次日再核对，以清除晚到的旧上传。
"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.modules.capture.application.contracts import AudioStorage, StorageUnavailable, object_key
from app.modules.capture.infrastructure.repository import AudioUnitOfWork

ELIGIBLE = """a.cleanup_after<=now() AND
    (a.expires_at<=now() OR a.conversation_id IS NULL
     OR a.status IN ('deleting','deleted')
     OR NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=a.owner_id))"""


async def cleanup_audio(
    factory: async_sessionmaker,
    storage: AudioStorage,
    *,
    limit: int = 100,
    owner_id: UUID | None = None,
    dry_run: bool = False,
) -> dict[str, int]:
    """一次处理有界批次，返回计数不打印对象路径；失败保留清单，五分钟后重试。

    factory 必须来自管理进程，普通 app_runtime 没有跨用户扫描权限。
    owner_id 可收窄维护范围；测试只传本测试临时账号，绝不清理其他用户。
    """
    if not 1 <= limit <= 1000:
        raise ValueError("limit must be 1..1000")
    condition = ELIGIBLE + (" AND a.owner_id=:owner" if owner_id else "")
    counts = {"selected": 0, "deleted": 0, "failed": 0}
    if dry_run:
        async with factory() as session, session.begin():
            rows = await session.execute(
                text(f"SELECT a.id FROM app.audio_assets a WHERE {condition} LIMIT :limit"),
                {"owner": owner_id, "limit": limit},
            )
            counts["selected"] = len(rows.all())
        return counts
    for _ in range(limit):
        async with factory() as session, session.begin():
            result = await session.execute(
                text(f"""WITH picked AS (
                SELECT a.owner_id,a.id FROM app.audio_assets a WHERE {condition}
                ORDER BY a.cleanup_after,a.created_at,a.id FOR UPDATE SKIP LOCKED LIMIT 1)
                UPDATE app.audio_assets a SET status='deleting',
                    cleanup_after=now()+interval '2 minutes'
                FROM picked p WHERE a.owner_id=p.owner_id AND a.id=p.id RETURNING a.*"""),
                {"owner": owner_id},
            )
            row = result.mappings().first()
            if row is None:
                break
            asset = dict(row)
        counts["selected"] += 1
        success = True
        try:
            await storage.delete(object_key(asset))
        except StorageUnavailable:
            success = False
        async with AudioUnitOfWork(factory, asset["owner_id"])() as repo:
            await repo.finish_delete(asset["id"], success)
        counts["deleted" if success else "failed"] += 1
    return counts
