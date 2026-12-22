FROM python:3.13-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/src \
    APP_ENV=production
WORKDIR /app
COPY requirements.lock ./
# --no-deps：只安装锁文件中列出的包，pip 不会按元数据补装被排除的 orjson（见 pyproject [tool.uv]）。
RUN pip install --no-cache-dir --require-hashes --only-binary=:all: --no-deps -r requirements.lock \
    && groupadd --gid 10001 app \
    && useradd --uid 10001 --gid app --no-create-home app
COPY src ./src
COPY alembic ./alembic
COPY alembic.ini ./
COPY scripts/cleanup_audio.py ./scripts/cleanup_audio.py
USER 10001:10001
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--proxy-headers", "--forwarded-allow-ips=*"]
