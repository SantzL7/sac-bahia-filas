"""Prova o menor privilégio: API e Worker usam credenciais restritas no PostgreSQL e no RabbitMQ.

Cada verificação tenta uma operação que o serviço NÃO deve conseguir fazer (e algumas que deve).
"""
import subprocess
import sys

from testing import ROOT, local_env

ENV = local_env()


def psql(usuario, senha, sql):
    """Executa SQL como o usuário dado, dentro do contêiner do PostgreSQL (senha via ambiente)."""
    r = subprocess.run(['docker', 'compose', 'exec', '-T', '-e', f'PGPASSWORD={senha}', 'postgres',
                        'psql', '-h', '127.0.0.1', '-U', usuario, '-d', 'sac', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql],
                       capture_output=True, text=True, encoding='utf-8', errors='replace', cwd=ROOT)
    return r.returncode, (r.stdout + r.stderr).strip()


def negado(usuario, senha, sql, motivo):
    rc, saida = psql(usuario, senha, sql)
    assert rc != 0 and 'permission denied' in saida, f'{usuario} deveria ser barrado ({motivo}): {saida}'
    print(f'PASS: {usuario} barrado — {motivo}')


def permitido(usuario, senha, sql, motivo):
    rc, saida = psql(usuario, senha, sql)
    assert rc == 0, f'{usuario} deveria conseguir ({motivo}): {saida}'
    print(f'PASS: {usuario} consegue — {motivo}')
    return saida


def node_no_servico(servico, codigo):
    r = subprocess.run(['docker', 'compose', 'exec', '-T', servico, 'node', '-e', codigo],
                       capture_output=True, text=True, encoding='utf-8', errors='replace', cwd=ROOT)
    return (r.stdout + r.stderr).strip()


PUBLICAR = """
const amqp=require('amqplib');
(async()=>{const c=await amqp.connect(process.env.AMQP_URL);const ch=await c.createChannel();
ch.on('error',e=>{console.log('REFUSED '+e.code);process.exit(0)});
ch.publish('sac.events','senha.teste',Buffer.from('{}'));
setTimeout(()=>{console.log('ALLOWED');process.exit(0)},3000);})().catch(e=>{console.log('ERRO '+e.message)});
"""

PAINEL = """
const u=new URL(process.env.AMQP_URL);
fetch('http://rabbitmq:15672/api/whoami',{headers:{Authorization:'Basic '+Buffer.from(
  decodeURIComponent(u.username)+':'+decodeURIComponent(u.password)).toString('base64')}})
 .then(r=>console.log('HTTP '+r.status)).catch(e=>console.log('ERRO '+e.message));
"""


def main():
    api, worker = ENV['DB_API_PASSWORD'], ENV['DB_WORKER_PASSWORD']

    # PostgreSQL: papéis sem superusuário e com permissões por tabela/coluna.
    for usuario, senha in (('sac_api', api), ('sac_worker', worker)):
        saida = permitido(usuario, senha, 'SELECT rolsuper FROM pg_roles WHERE rolname=current_user', 'conectar')
        assert saida == 'f', f'{usuario} não pode ser superusuário: {saida}'
        print(f'PASS: {usuario} não é superusuário')
    negado('sac_api', api, 'DELETE FROM senhas', 'apagar senhas')
    negado('sac_api', api, 'UPDATE senhas SET numero=numero', 'alterar o número de uma senha (coluna não liberada)')
    negado('sac_api', api, 'SELECT COUNT(*) FROM eventos_processados', 'ler a tabela interna do Worker')
    negado('sac_api', api, 'CREATE TABLE intrusa(id int)', 'criar tabelas')
    permitido('sac_api', api, 'SELECT COUNT(*) FROM senhas', 'ler senhas')
    negado('sac_worker', worker, 'SELECT COUNT(*) FROM senhas', 'ler dados das senhas')
    negado('sac_worker', worker, 'DELETE FROM eventos', 'apagar a outbox')
    permitido('sac_worker', worker, 'SELECT COUNT(*) FROM eventos WHERE publicado_em IS NULL', 'ler a outbox')

    # RabbitMQ: a API não publica eventos de negócio e nenhum serviço acessa o painel de administração.
    saida = node_no_servico('api', PUBLICAR)
    assert 'REFUSED 403' in saida, f'API deveria ser barrada ao publicar em sac.events: {saida}'
    print('PASS: sac_api barrado no RabbitMQ — publicar em sac.events (ACCESS_REFUSED 403)')
    for servico in ('api', 'worker'):
        saida = node_no_servico(servico, PAINEL)
        assert 'HTTP 401' in saida, f'{servico} não deveria entrar no painel do RabbitMQ: {saida}'
        print(f'PASS: usuário do {servico} barrado no painel de administração do RabbitMQ (401)')
    print('PRIVILEGE_OK')


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        print('FAIL:', e, file=sys.stderr)
        sys.exit(1)
