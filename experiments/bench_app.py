"""Use the original BFF with an isolated experimental realm."""

import os

import app as service
import jwt

realm = os.environ["EXPERIMENT_REALM"]
service.ISSUER = f"{service.PUBLIC_URL}/realms/{realm}"
service.PROVIDER = f'{os.environ["PROVIDER_URL"]}/realms/{realm}/protocol/openid-connect'
service.keys = jwt.PyJWKClient(f"{service.PROVIDER}/certs", timeout=5)
app = service.app
