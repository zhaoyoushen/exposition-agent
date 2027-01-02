"""真机测试专用启动方式（EA-DEVICE-01），入口是 ``device_test.app:app``。

这个目录故意放在 ``backend/src`` 之外：生产镜像只复制 ``src`` 和迁移文件，所以镜像里没有这些代码。
"""
