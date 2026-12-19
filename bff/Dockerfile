FROM python:3.12-bookworm
WORKDIR /app
RUN pip install --no-cache-dir Flask==3.1.1 gunicorn==23.0.0 'PyJWT[crypto]==2.10.1' 'psycopg[binary]==3.2.9' requests==2.32.5
COPY app.py .
USER nobody
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "--threads", "8", "app:app"]
