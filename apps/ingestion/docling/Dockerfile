FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
ENV PYTHONDONTWRITEBYTECODE=1 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 HOME=/tmp
RUN python -m pip install --no-cache-dir --disable-pip-version-check --only-binary=:all: --timeout 90 --retries 3 \
    'docling-slim[convert-core,format-docx,format-pdf-docling]==2.158.0' \
    'docling-parse==7.29.1' 'python-docx==1.2.0' 'reportlab==5.1.3'
WORKDIR /tmp
COPY parse.py /opt/gard/parse.py
USER 65534:65534
CMD ["python", "/opt/gard/parse.py"]
