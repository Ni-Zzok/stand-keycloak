import base64
import hashlib
import os
import secrets
from threading import Lock
from time import monotonic
from urllib.parse import urlencode
from uuid import uuid4

import jwt
import psycopg
import requests
from flask import Flask, abort, g, jsonify, redirect, request
from psycopg.rows import dict_row

PUBLIC_URL = os.environ["PUBLIC_URL"]
ISSUER = f"{PUBLIC_URL}/realms/requests"
PROVIDER = f'{os.environ["PROVIDER_URL"]}/realms/requests/protocol/openid-connect'
CLIENT_ID = "requests-bff"
CLIENT_AUTH = (CLIENT_ID, os.environ["OIDC_CLIENT_SECRET"])
REDIRECT_URI = f"{PUBLIC_URL}/auth/callback"
ALLOWED_ROLES = {"employee", "operator"}

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 8192
keys = jwt.PyJWKClient(f"{PROVIDER}/certs", timeout=5)


class ExpiringStore:
    def __init__(self):
        self.records = {}
        self.lock = Lock()

    def put(self, value, ttl):
        key = secrets.token_urlsafe(32)
        with self.lock:
            now = monotonic()
            self.records = {
                key: record for key, record in self.records.items() if record[0] > now
            }
            self.records[key] = (now + ttl, value)
        return key

    def get(self, key, *, consume=False):
        with self.lock:
            record = self.records.get(key)
            if consume or (record and record[0] <= monotonic()):
                self.records.pop(key, None)
            if record and record[0] > monotonic():
                return record[1]
        return None


pending_logins = ExpiringStore()
sessions = ExpiringStore()


def connect():
    return psycopg.connect(os.environ["DATABASE_URL"], row_factory=dict_row, connect_timeout=3)


def serialize(row):
    row["created_at"] = row["created_at"].isoformat()
    return row


@app.before_request
def enforce_access():
    if request.method in {"POST", "PATCH"} and request.headers.get("Origin") != PUBLIC_URL:
        abort(403)
    if request.path.startswith("/api/"):
        g.user = sessions.get(request.cookies.get("session"))
        if not g.user:
            abort(401)
        if not g.user["roles"]:
            abort(403)


@app.after_request
def prevent_cache(response):
    response.headers["Cache-Control"] = "no-store"
    return response


@app.errorhandler(401)
@app.errorhandler(403)
@app.errorhandler(404)
def handle_http_error(error):
    messages = {401: "Войдите в систему.", 403: "Нет доступа.", 404: "Заявка не найдена."}
    return jsonify(error=messages[error.code]), error.code


@app.errorhandler(psycopg.Error)
def handle_database_error(error):
    app.logger.error("Database request failed: %s", type(error).__name__)
    return jsonify(error="База заявок временно недоступна."), 503


@app.get("/auth/login")
def login():
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    state, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    pending = pending_logins.put((state, nonce, verifier), 300)
    query = urlencode({
        "client_id": CLIENT_ID,
        "response_type": "code",
        "scope": "openid profile",
        "redirect_uri": REDIRECT_URI,
        "state": state,
        "nonce": nonce,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "prompt": "login",
    })
    response = redirect(f"{ISSUER}/protocol/openid-connect/auth?{query}")
    response.set_cookie("pending_login", pending, max_age=300, httponly=True, samesite="Lax")
    return response


@app.get("/auth/callback")
def callback():
    pending = pending_logins.get(request.cookies.get("pending_login"), consume=True)
    code = request.args.get("code")
    state = request.args.get("state", "")
    if not pending or not code or not state.isascii() or not secrets.compare_digest(pending[0], state):
        return redirect("/?login_error=1")
    try:
        tokens = requests.post(f"{PROVIDER}/token", auth=CLIENT_AUTH, data={
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": REDIRECT_URI,
            "code_verifier": pending[2],
        }, timeout=8)
        tokens.raise_for_status()
        token = tokens.json()["id_token"]
        claims = jwt.decode(token, keys.get_signing_key_from_jwt(token).key,
                            algorithms=["RS256"], issuer=ISSUER, audience=CLIENT_ID,
                            options={"require": ["iss", "aud", "exp", "iat", "sub", "nonce"]})
        if claims["nonce"] != pending[1] or claims.get("azp", CLIENT_ID) != CLIENT_ID:
            raise jwt.InvalidTokenError("Invalid nonce or authorized party")
        role_claim = claims.get("request_roles", [])
        if not isinstance(role_claim, list) or any(not isinstance(role, str) for role in role_claim):
            raise jwt.InvalidTokenError("Invalid roles")
    except (requests.RequestException, jwt.PyJWTError, ValueError, KeyError) as error:
        app.logger.warning("Login failed: %s", type(error).__name__)
        return redirect("/?login_error=1")

    sessions.get(request.cookies.get("session"), consume=True)
    session = sessions.put({
        "subject": claims["sub"],
        "name": claims.get("preferred_username", claims["sub"]),
        "roles": sorted(ALLOWED_ROLES.intersection(role_claim)),
    }, 3600)
    response = redirect("/")
    response.delete_cookie("pending_login")
    response.set_cookie("session", session, max_age=3600, httponly=True, samesite="Lax")
    return response


@app.post("/auth/logout")
def logout():
    sessions.get(request.cookies.get("session"), consume=True)
    response = redirect("/", code=303)
    response.delete_cookie("session")
    return response


@app.get("/api/me")
def profile():
    return jsonify(name=g.user["name"], roles=g.user["roles"])


@app.get("/api/requests")
def list_requests():
    with connect() as connection:
        rows = connection.execute(
            "SELECT id, subject, status, created_at FROM requests "
            "WHERE %s OR owner = %s ORDER BY created_at DESC, id",
            ("operator" in g.user["roles"], g.user["subject"]),
        ).fetchall()
    return jsonify([serialize(row) for row in rows])


@app.get("/api/requests/<uuid:request_id>")
def get_request(request_id):
    with connect() as connection:
        row = connection.execute(
            "SELECT id, subject, status, created_at FROM requests "
            "WHERE id = %s AND (%s OR owner = %s)",
            (request_id, "operator" in g.user["roles"], g.user["subject"]),
        ).fetchone()
    if row is None:
        abort(404)
    return jsonify(serialize(row))


@app.post("/api/requests")
def create_request():
    if "employee" not in g.user["roles"]:
        abort(403)
    data = request.get_json(silent=True)
    subject = data.get("subject") if isinstance(data, dict) else None
    if not isinstance(subject, str) or not 1 <= len(subject.strip()) <= 500:
        return jsonify(error="Укажите тему заявки длиной от 1 до 500 символов."), 400
    with connect() as connection:
        row = connection.execute(
            "INSERT INTO requests (id, subject, owner) VALUES (%s, %s, %s) "
            "RETURNING id, subject, status, created_at",
            (uuid4(), subject.strip(), g.user["subject"]),
        ).fetchone()
    return jsonify(serialize(row)), 201


@app.patch("/api/requests/<uuid:request_id>")
def change_status(request_id):
    if "operator" not in g.user["roles"]:
        abort(403)
    data = request.get_json(silent=True)
    status = data.get("status") if isinstance(data, dict) else None
    if status not in ("open", "closed"):
        return jsonify(error="Допустимые статусы: open и closed."), 400
    with connect() as connection:
        row = connection.execute(
            "UPDATE requests SET status = %s WHERE id = %s RETURNING id, subject, status, created_at",
            (status, request_id),
        ).fetchone()
    if row is None:
        abort(404)
    return jsonify(serialize(row))
