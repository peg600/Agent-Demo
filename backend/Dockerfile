FROM python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26
WORKDIR /project/backend
ENV PYTHONPATH=/project/backend/src:/opt/deps PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
COPY --from=packages / /opt/deps/
COPY src/ ./src/
COPY baseline/schema.json ./baseline/schema.json
COPY alembic/ ./alembic/
COPY alembic.ini pyproject.toml uv.lock ./
USER 65534:65534
RUN python -c "import gard.api, gard.chat_worker, gard.ingestion.cli, gard.evaluate"
CMD ["python","-m","gard.launch","api"]
