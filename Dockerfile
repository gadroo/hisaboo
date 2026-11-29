FROM python:3.12-alpine
WORKDIR /app
COPY run.py voice_proxy.py ./
COPY speech ./speech
COPY web ./web
ENV HOST=0.0.0.0 PORT=8040 PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 65532:65532
EXPOSE 8040
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8040/', timeout=2)"
CMD ["python", "run.py"]
