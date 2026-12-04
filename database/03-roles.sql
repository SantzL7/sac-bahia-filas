-- Papéis de menor privilégio para os serviços (executado a cada `docker compose up` pelo serviço db-init).
-- O usuário `sac` (dono do banco) fica só para administração; API e Worker usam papéis restritos.
-- Idempotente: pode rodar várias vezes. As senhas vêm do ambiente (\getenv) e não aparecem na linha de comando.
\set ON_ERROR_STOP on
\getenv api_pw DB_API_PASSWORD
\getenv worker_pw DB_WORKER_PASSWORD

SELECT 'CREATE ROLE sac_api LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sac_api') \gexec
SELECT 'CREATE ROLE sac_worker LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sac_worker') \gexec

ALTER ROLE sac_api WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  CONNECTION LIMIT 30 PASSWORD :'api_pw';
ALTER ROLE sac_worker WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  CONNECTION LIMIT 15 PASSWORD :'worker_pw';

-- Ninguém além dos papéis do projeto conecta ou cria objetos.
REVOKE ALL ON DATABASE sac FROM PUBLIC;
GRANT CONNECT ON DATABASE sac TO sac_api, sac_worker;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO sac_api, sac_worker;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM sac_api, sac_worker;

-- API: lê o cadastro, emite/chama/finaliza senhas e grava eventos na outbox. Nunca apaga nada.
GRANT SELECT ON postos, guiches TO sac_api;
GRANT SELECT, UPDATE (proximo_numero) ON filas TO sac_api;        -- UPDATE também permite o FOR UPDATE
GRANT SELECT, INSERT ON senhas TO sac_api;
GRANT UPDATE (status, guiche_id, chamada_em, finalizada_em) ON senhas TO sac_api;
GRANT INSERT ON eventos TO sac_api;

-- Worker: lê a outbox, marca eventos como publicados e registra o processamento. Não vê as senhas.
GRANT SELECT, UPDATE (publicado_em, tentativas) ON eventos TO sac_worker;
GRANT SELECT, INSERT ON eventos_processados TO sac_worker;
