# 会后回访 · 双屏沟通工具（题 178-4）
# 服务端仅使用 Python 标准库（静态托管 + JSON 接口 + 延迟注入），无需 pip 安装；
# 前端为原生 ES Module，无需 npm 构建，dist 已由 build.py 从 src 重建。
FROM python:3.12-slim

WORKDIR /app

COPY lab.py ./lab.py
COPY dist ./dist

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=2s --retries=5 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=2).status == 200 else 1)"

# 与附件复现入口一致的用法：python lab.py dist；容器内监听 0.0.0.0:8080
CMD ["python", "lab.py", "dist", "--host", "0.0.0.0", "--port", "8080"]
