# 01：从 .NET 到 Python 项目

对应 M0。先按照 [README](../../README.md) 启动，打开开发联调页并点一次“检查连接”，再沿本文读代码。

## 1. 当前用了哪个 Python

本机使用 Anaconda base 的 Python 3.13.9：`D:\DevApp\anaconda\python.exe`。Anaconda 是提供 Python、包与环境管理的一套工具，不是另一种 Python 语言。

执行 `python -c "import sys; print(sys.executable)"` 能看到当前解释器；不同终端的 PATH 可能让 `python` 指向不同位置。用 `python -m pytest` 明确让当前解释器执行 pytest，比直接运行一个来源不清楚的 pytest 命令更容易排错。

本次按用户要求使用已有 base，没有另建项目虚拟环境。虚拟环境的作用是隔离包版本，并不等于容器；未来有依赖冲突时可以单独建 Conda 环境或 .venv。

## 2. 项目和依赖

| 文件或工具 | 职责 | .NET 阅读类比 |
|---|---|---|
| pyproject.toml | 项目元数据、Python 版本范围、依赖和工具配置 | csproj 的部分职责 |
| uv.lock | 锁定解析后的依赖版本 | packages.lock.json 的部分职责 |
| requirements-dev.lock | 从 uv.lock 导出，安装到现有 Conda 环境 | 本项目的安装清单，不是第二套版本来源 |
| uv | 解析和安装包 | 与 NuGet 有部分相似职责，不是 Python 运行时 |
| src/app | 可导入的应用包 | 项目命名空间的一种阅读类比 |
| __init__.py | 标识常规 Python 包，本项目放模块说明 | 不是 C# 构造函数 |

这里不使用 `uv sync` 管理整个 Anaconda base；只安装锁定清单中的项目依赖。包版本变化仍会影响共享该环境的程序，因此当前 Pydantic 固定在已验证的版本。

## 3. 从入口到响应

```text
浏览器按钮 checkConnection()
  → getHealth()
  → apiRequest('/health')
  → fetch('/api/v1/health')
  → Next.js rewrite
  → FastAPI 中间件生成 request_id
  → get_health()
  → HealthResponse 验证和 JSON 序列化
  → 页面展示成功状态
```

前端 TypeScript 的类型只在编译阶段检查；后端传回的 JSON 来自网络，所以 getHealth 还需要运行时检查。后端 Pydantic 模型则承担运行时校验和序列化边界。

## 4. main.py：相当于从 Program.cs 开始

`create_app()` 创建 FastAPI 实例、注册中间件和路由。保留工厂函数让测试可以创建自己的实例并注入 Settings，避免一个全局共享应用影响全部测试。

`app = create_app()` 是 ASGI 服务器加载的实例。命令中的 `app.main:app` 表示“导入 app 包中的 main 模块，读取其中的 app 对象”；`--app-dir src` 告诉 Uvicorn 在哪里查找包。

Uvicorn 承载 ASGI 应用，职责上可借助 Kestrel 的经验理解，但两者的 API 和运行模型不同。`--reload` 用于开发时文件变化重启，不用于生产。

## 5. Python 语法的几个入口

- `def create_app(...) -> FastAPI`：`->` 是返回类型标注，不会像 C# 编译器那样自动强制所有运行时返回值。
- `Settings | None`：允许配置对象或 None，类似“可选引用”的阅读直觉。
- `@router.get(...)`：装饰器把函数登记到路由；可联想特性路由，但装饰器是在 Python 中执行的可调用逻辑。
- `"""..."""`：函数/类的 docstring，IDE 和帮助工具可读取，适合写职责和失败语义。
- `async def`：调用后获得 coroutine，需要 await 或事件循环调度才执行，不等同于“自动另开一个线程”。
- `await call_next(request)`：等待后续处理时让出执行权；中间件可以在响应返回后补请求 ID。

## 6. 为何健康接口没有四层

健康检查没有客户业务规则、数据库或大模型，只需 presentation 下的路由。为这条接口增加 Repository、UnitOfWork、领域 Service 会妨碍阅读。

等到 M1/M2 真正出现数据库和模型边界，再建立应用用例、Protocol 和基础设施实现。Clean Architecture 的重点是依赖方向，而不是目录数量。

## 7. 亲手做三个实验

1. 点两次“检查连接”：请求 ID 和服务端时间改变，说明发生了两次真实请求。
2. 在 backend/.env 设置 `APP_NAME=My Learning API` 并重启后端：再次检查可看到配置变化。
3. 停止后端，再检查：页面显示错误；重启后再点即可恢复。观察 api-client.ts 如何处理代理返回的非 JSON 错误。

这些实验没有调用大模型，也不会保存客户数据。下一阶段完成登录和数据库，M2 再沿真实链路学习 LangChain 的提示词、模型调用与结构化输出。

## 8. 参考

日志阅读补充：`logging.getLogger("uvicorn.error")` 复用服务端日志输出，职责类似 .NET 的 `ILogger`，但这里没有使用 DI 注入或结构化日志作用域。`logger.info("request_id=%s", value)` 延迟格式化消息；`logger.exception` 会附带异常堆栈和正文，可能带出客户数据，因此兜底只使用 `logger.error` 记录异常类型。请求编号放在 `request.state`，仅属于当前请求；文字路由显式把它与数据库返回的实际运行编号关联，不把整个处理结果字典写入日志。

- [FastAPI 错误处理](https://fastapi.tiangolo.com/tutorial/handling-errors/)
- [uv 使用现有环境](https://docs.astral.sh/uv/pip/environments/)
- [Next.js 项目安装与结构](https://nextjs.org/docs/app/getting-started/installation)
