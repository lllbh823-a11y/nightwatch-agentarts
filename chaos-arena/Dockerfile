FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /arena
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY services ./services
COPY arena_controller.py .
USER 65534:65534
EXPOSE 8100 8101 8102 8103 8104
CMD ["python", "-m", "uvicorn", "arena_controller:app", "--host", "0.0.0.0", "--port", "8100", "--loop", "asyncio", "--http", "h11", "--ws", "none", "--timeout-graceful-shutdown", "2", "--no-access-log"]
