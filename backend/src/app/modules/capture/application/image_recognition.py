"""图片识别用例的输入边界：检查大小、格式后才允许调用外部 OCR。"""

from app.shared.domain.errors import InvalidInput

MAX_IMAGE_BYTES = 5 * 1024 * 1024


def validate_image(content: bytes, content_type: str) -> str:
    """验证 MIME 与文件签名；返回规范类型，不写文件或数据库。

    这是请求边界的快速检查，不代替供应商完整解码；无法识别的图片交由供应商拒绝。
    """
    kind = content_type.split(";", 1)[0].strip().lower()
    if not content or len(content) > MAX_IMAGE_BYTES:
        raise InvalidInput("图片不能为空且不能超过 5 MB。")
    matches = {
        "image/jpeg": content.startswith(b"\xff\xd8\xff"),
        "image/png": content.startswith(b"\x89PNG\r\n\x1a\n"),
        "image/webp": content.startswith(b"RIFF") and content[8:12] == b"WEBP",
    }
    if not matches.get(kind, False):
        raise InvalidInput("只支持 JPEG、PNG 或 WebP 图片，且文件内容必须匹配格式。")
    return kind
