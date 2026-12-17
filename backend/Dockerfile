FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY pyproject.toml ./
COPY strangers ./strangers
RUN pip install --no-cache-dir --no-deps . && useradd --create-home --uid 10001 app
USER app
EXPOSE 8000
CMD ["uvicorn", "strangers.app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--log-level", "warning", "--ws-max-size", "16384", "--ws-max-queue", "16", "--ws-per-message-deflate", "false"]
