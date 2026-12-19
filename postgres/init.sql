CREATE USER keycloak WITH PASSWORD 'keycloak-lab-db';
CREATE DATABASE keycloak OWNER keycloak;

CREATE USER requests WITH PASSWORD 'requests-lab-db';
CREATE DATABASE requests OWNER requests;

\connect requests
SET ROLE requests;

CREATE TABLE requests (
    id uuid PRIMARY KEY,
    subject text NOT NULL,
    owner text NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_at timestamptz NOT NULL DEFAULT now()
);
